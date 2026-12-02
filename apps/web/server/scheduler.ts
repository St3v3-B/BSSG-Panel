/**
 * Scheduler voor schema's. Bewust geen BullMQ: de planning staat al in Postgres
 * (`schedules.next_run_at`) en een taak is één korte daemonaanroep. Een in-process tikker
 * (elke 15 s) pakt wat vervallen is en claimt elke rij met een atomaire UPDATE
 * (`WHERE next_run_at = <oude waarde>`), zodat ook twee panelprocessen nooit dubbel
 * uitvoeren en een herstart niets kwijtraakt. Gemiste runs (panel was uit) draaien één keer.
 */
import { and, asc, eq, isNull, lte, or } from "drizzle-orm";
import { logActivity } from "./activity";
import { failStaleBackups, startBackup } from "./backups";
import { verifyTick } from "./backup-verify";
import { countdownWatch, startCountdown } from "./countdown";
import { getDb, schema } from "./db";
import { call, daemonFor } from "./daemon";
import { nextRuns } from "./lib/cron";
import { maybeRunRetention } from "./retention";
import { monitorTick } from "./monitor";
import { cleanupOutbox, deliverDue } from "./outbox";
import { cleanupInbox } from "./routers/notify-center";
import { cleanupUptime } from "./status-pages";
import { fetchServerByUuid, type ServerBundle } from "./servers-data";
import { statsTick } from "./stats-history";
import { playerActivityTick } from "./player-activity";
import { alarmsTick } from "./alarms";
import { billingTick } from "./billing/core";
import { mailTick } from "./mail/checks";
import { dmarcTick } from "./mail/dmarc";
import { mailFeaturesTick } from "./mail/features-tick";
import { panelBackupTick } from "./panel-backups";
import { usageTick } from "./usage";
import { updatesTick } from "./updates";
import { nodeUpdatesTick } from "./node-updates";
import { cleanupErrors } from "./observability/errors";
import { cleanupMonitoring, sampleMonitoring } from "./observability/monitoring";
import { schedulerStats } from "./observability/registry";
import { cleanupUptimeChecks, uptimeTick } from "./observability/uptime";
import { autoVerifyTick } from "./auto-verify";

type ScheduleRow = typeof schema.schedules.$inferSelect;
export const TICK_MS = 15_000;

export function nextRunAfter(cron: string, from: Date = new Date()): Date | null {
  try {
    return nextRuns(cron, 1, from)[0] ?? null;
  } catch {
    return null;
  }
}

export const EXEC_TIMEOUT_S = 120;
export const OUTPUT_TAIL = 4000;

/** Langste aftelling vooraf (seconden) van een herstartschema met aftelberichten; 0 = direct. */
export const leadOf = (s: Pick<ScheduleRow, "action" | "countdown">) => (s.action === "restart" && s.countdown?.warnings.length ? Math.max(...s.countdown.warnings) : 0);
/** Een schema mag hooguit zo ver vooruit beginnen (max. waarschuwing in het contract). */
const MAX_LEAD_MS = 3600_000;

/**
 * Voert de actie van een schema uit. Gooit bij een fout; geeft bij `exec` de uitvoer (staart) terug.
 * Herstart met aftellen: start de aftelling die op `restartAt` eindigt (standaard nu + de langste waarschuwing).
 */
export async function runAction(s: ScheduleRow, bundle: ServerBundle, o: { restartAt?: Date } = {}): Promise<string | null> {
  const node = daemonFor(bundle.node);
  switch (s.action) {
    case "restart":
      if (s.countdown) {
        await startCountdown(bundle, s.countdown, { scheduleId: s.id, restartAt: o.restartAt });
        break;
      }
      await call(() => node.power(bundle.server.uuid, "restart"));
      break;
    case "command":
      if (!s.payload) throw new Error("no command set");
      await call(() => node.sendCommands(bundle.server.uuid, [s.payload!]));
      break;
    case "backup":
      // payload: soort (full | incremental); leeg = de standaard van de server.
      await startBackup(bundle, { name: `${s.name} ${new Date().toISOString().slice(0, 16).replace("T", " ")}`, includeDatabases: true, userId: null, scheduleId: s.id, kind: s.payload === "full" || s.payload === "incremental" ? s.payload : null });
      break;
    case "exec": {
      if (!s.payload) throw new Error("no command set");
      const r = await call(() => node.exec(bundle.server.uuid, s.payload!, EXEC_TIMEOUT_S));
      const out = r.output.slice(-OUTPUT_TAIL);
      if (r.timed_out) throw new ExecFailed(`timeout after ${EXEC_TIMEOUT_S}s`, out);
      if (r.exit_code !== 0) throw new ExecFailed(`exit code ${r.exit_code}`, out);
      return out;
    }
  }
  return null;
}

/** Een exec die draaide maar mislukte: de uitvoer blijft bewaard. */
export class ExecFailed extends Error {
  constructor(message: string, readonly output: string) {
    super(message);
  }
}

/** Voert één schema uit en schrijft last_run/last_result. */
export async function execute(s: ScheduleRow, userId: number | null = null, o: { restartAt?: Date } = {}): Promise<string> {
  const db = getDb();
  let result = "ok";
  let output: string | null = null;
  try {
    const bundle = await fetchServerByUuid(await uuidOf(s.serverId));
    if (!bundle) throw new Error("server not found");
    output = await runAction(s, bundle, o);
  } catch (e) {
    result = `error: ${((e as Error).message ?? String(e)).slice(0, 300)}`;
    if (e instanceof ExecFailed) output = e.output;
  }
  await db.update(schema.schedules).set({ lastRunAt: new Date(), lastResult: result, lastOutput: s.action === "exec" ? output : null }).where(eq(schema.schedules.id, s.id));
  await logActivity({ action: "server.schedule.run", userId, serverId: s.serverId, metadata: { id: s.id, name: s.name, action: s.action, result } });
  return result;
}

async function uuidOf(serverId: number): Promise<string> {
  const [r] = await getDb().select({ uuid: schema.servers.uuid }).from(schema.servers).where(eq(schema.servers.id, serverId));
  if (!r) throw new Error("server not found");
  return r.uuid;
}

/** Eén tik: alles wat vervallen is claimen en uitvoeren. Geeft het aantal uitgevoerde schema's. */
export async function tick(now: Date = new Date()): Promise<number> {
  const db = getDb();
  // Herstarts met aftellen beginnen vóór het cron-tijdstip; daarom ook wat binnen het komende uur valt ophalen.
  const soon = await db
    .select()
    .from(schema.schedules)
    .where(and(eq(schema.schedules.active, true), or(isNull(schema.schedules.nextRunAt), lte(schema.schedules.nextRunAt, new Date(now.getTime() + MAX_LEAD_MS)))))
    .orderBy(asc(schema.schedules.nextRunAt))
    .limit(100);
  const due = soon.filter((s) => !s.nextRunAt || s.nextRunAt.getTime() - leadOf(s) * 1000 <= now.getTime()).slice(0, 50);
  let ran = 0;
  for (const s of due) {
    // Met aftellen: het volgende tijdstip na dit (nog komende) tijdstip, niet na nu.
    const next = nextRunAfter(s.cron, s.nextRunAt && s.nextRunAt > now ? s.nextRunAt : now);
    const cond = s.nextRunAt ? eq(schema.schedules.nextRunAt, s.nextRunAt) : isNull(schema.schedules.nextRunAt);
    const [claimed] = await db.update(schema.schedules).set({ nextRunAt: next }).where(and(eq(schema.schedules.id, s.id), eq(schema.schedules.active, true), cond)).returning();
    if (!claimed) continue; // een ander proces was eerder
    if (!s.nextRunAt) continue; // zonder next_run alleen plannen, niet meteen draaien
    await execute(claimed, null, { restartAt: s.nextRunAt });
    ran++;
  }
  // Lopende aftellingen (ook van andere panelprocessen of van vóór een herstart).
  if (!process.env.VITEST) await countdownWatch(now).catch((e) => console.error("[scheduler] countdown:", e));
  await failStaleBackups(now).catch((e) => console.error("[scheduler] stale backups:", e));
  // Alleen in het echte proces: de tests roepen tick() zelf aan en willen geen netwerkverkeer.
  if (!process.env.VITEST) await monitorTick().catch((e) => console.error("[scheduler] monitor:", e));
  if (!process.env.VITEST) await maybeRunRetention(now).catch((e) => console.error("[scheduler] retention:", e));
  if (!process.env.VITEST) await billingTick(now).catch((e) => console.error("[scheduler] billing:", e));
  if (!process.env.VITEST) await statsTick().catch((e) => console.error("[scheduler] stats:", e));
  if (!process.env.VITEST) await playerActivityTick(now).catch((e) => console.error("[scheduler] player activity:", e));
  // Na de stats: verbruiksalarmen op de verse metingen.
  if (!process.env.VITEST) await alarmsTick().catch((e) => console.error("[scheduler] alarms:", e));
  if (!process.env.VITEST) await mailTick(now).catch((e) => console.error("[scheduler] mail:", e));
  if (!process.env.VITEST) await dmarcTick(now).catch((e) => console.error("[scheduler] dmarc:", e));
  if (!process.env.VITEST) await mailFeaturesTick(now).catch((e) => console.error("[scheduler] mail features:", e));
  if (!process.env.VITEST) await panelBackupTick(now).catch((e) => console.error("[scheduler] panel backups:", e));
  if (!process.env.VITEST) await usageTick(now).catch((e) => console.error("[scheduler] usage:", e));
  if (!process.env.VITEST) await updatesTick(now.getTime()).catch((e) => console.error("[scheduler] updates:", e));
  if (!process.env.VITEST) await nodeUpdatesTick(now).catch((e) => console.error("[scheduler] node updates:", e));
  if (!process.env.VITEST) await verifyTick(now).catch((e) => console.error("[scheduler] backup restore tests:", e));
  if (!process.env.VITEST) await uptimeTick(now).catch((e) => console.error("[scheduler] uptime:", e));
  if (!process.env.VITEST) await sampleMonitoring(now.getTime()).catch((e) => console.error("[scheduler] monitoring:", e));
  // Systeemstatus: elke 15 minuten alle checks op de achtergrond (zie ./system-status/registry.ts).
  if (!process.env.VITEST) await import("./system-status").then((m) => m.systemStatusTick(now.getTime())).catch((e) => console.error("[scheduler] system status:", e));
  if (!process.env.VITEST) await dnsTick(now).catch((e) => console.error("[scheduler] dns:", e));
  // Domeinen, maildomeinen en zones die op hun TXT-record wachten (hooguit eens per minuut; zie ./auto-verify.ts).
  if (!process.env.VITEST) await autoVerifyTick(now).catch((e) => console.error("[scheduler] auto-verify:", e));
  if (!process.env.VITEST) {
    // Meldingen die nog (opnieuw) verstuurd moeten worden.
    await deliverDue().catch((e) => console.error("[scheduler] outbox:", e));
    await housekeeping(now).catch((e) => console.error("[scheduler] cleanup:", e));
  }
  return ran;
}

let lastDnsSync = 0;
/** Eigen DNS: elke 5 minuten alle panelrecords bijwerken (IP's van nodes, nameservers, mail); zie dns/zones.ts. */
async function dnsTick(now: Date): Promise<void> {
  if (now.getTime() - lastDnsSync < 5 * 60_000) return;
  lastDnsSync = now.getTime();
  const { syncAllZones } = await import("./dns/zones");
  await syncAllZones();
  // DNSSEC: staat de DS al bij de registrar (en valideert de zone)? Zie dns/check.ts.
  const { dnssecTick } = await import("./dns/check");
  await dnssecTick(now).catch((e) => console.warn(`[dns] dnssec: ${(e as Error).message}`));
}

let lastCleanup = 0;
/** Eens per uur: oude meldingen, wachtrij-rijen en uptime-metingen opruimen. */
async function housekeeping(now: Date): Promise<void> {
  if (now.getTime() - lastCleanup < 3_600_000) return;
  lastCleanup = now.getTime();
  await cleanupOutbox(now);
  await cleanupInbox(now);
  await cleanupUptime(now);
  await cleanupUptimeChecks(now);
  await cleanupMonitoring(now);
  await cleanupErrors(now);
}

let timer: ReturnType<typeof setInterval> | null = null;
let busy = false;

export function startScheduler(intervalMs = TICK_MS): void {
  if (timer) return;
  let expected = Date.now() + intervalMs;
  timer = setInterval(() => {
    if (busy) return;
    const started = Date.now();
    const st = schedulerStats();
    // Vertraging: hoeveel later dan gepland deze tik begint (door een trage vorige tik of een geblokkeerde event loop).
    st.lagMs = Math.max(0, started - expected);
    expected = started + intervalMs;
    busy = true;
    st.lastTickAt = started;
    tick()
      .catch((e) => console.error("[scheduler] tick failed:", e))
      .finally(() => {
        busy = false;
        st.durationMs = Date.now() - started;
        st.ticks++;
      });
  }, intervalMs);
  timer.unref();
}

export function stopScheduler(): void {
  if (timer) clearInterval(timer);
  timer = null;
}
