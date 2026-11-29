/**
 * Herstart met aftelberichten (Minecraft). Een aftelling is een rij in `restart_countdowns` (één per server); elke
 * waarschuwing en de herstart zelf worden atomair geclaimd (`sent = <oud>` resp. DELETE … RETURNING), dus ook met
 * twee panelprocessen gaat elk bericht één keer. Een snelle lus (1 s) loopt alleen zolang er aftellingen zijn; de
 * gewone scheduler-tik (15 s) ziet nieuwe rijen van andere processen en is het vangnet na een herstart van het panel.
 *
 * Berichten: `tellraw @a {...}` (Paper/Folia/Fabric/generiek Java). Een Velocity-proxy heeft geen eigen
 * broadcast-commando zonder plugin, dus daar gaat het bericht naar de draaiende backends van zijn netwerk.
 */
import { playersPlatform, type RestartCountdownConfig, type RestartCountdownStatus } from "@panel/api";
import { TRPCError } from "@trpc/server";
import { and, eq } from "drizzle-orm";
import { logActivity } from "./activity";
import { call, daemonFor } from "./daemon";
import { getDb, schema } from "./db";
import { isProxy, proxyMembers } from "./network";
import { fetchServerByUuid, type ServerBundle } from "./servers-data";

type Row = typeof schema.restartCountdowns.$inferSelect;

export const countdownSupported = (b: ServerBundle) => b.server.type === "game" && playersPlatform(b.template.slug) !== null;

const UNITS = {
  nl: { m: ["minuut", "minuten"], s: ["seconde", "seconden"] },
  en: { m: ["minute", "minutes"], s: ["second", "seconds"] },
} as const;

/** "10 minuten", "1 minute", "90 seconden" (hele minuten worden minuten, de rest seconden). */
export function formatDuration(sec: number, lang: "nl" | "en"): string {
  const u = UNITS[lang];
  if (sec >= 60 && sec % 60 === 0) {
    const m = sec / 60;
    return `${m} ${u.m[m === 1 ? 0 : 1]}`;
  }
  return `${sec} ${u.s[sec === 1 ? 0 : 1]}`;
}

export const DEFAULT_MESSAGES = { nl: "De server herstart over {time}.", en: "The server restarts in {time}." } as const;
export const CANCEL_MESSAGES = { nl: "De geplande herstart is geannuleerd.", en: "The scheduled restart has been cancelled." } as const;
export const NOW_MESSAGES = { nl: "De server herstart nu.", en: "The server is restarting now." } as const;

export function countdownText(c: Pick<RestartCountdownConfig, "message" | "language">, sec: number): string {
  const tpl = c.message ?? DEFAULT_MESSAGES[c.language];
  const time = formatDuration(sec, c.language);
  return tpl.includes("{time}") ? tpl.replaceAll("{time}", time) : `${tpl} (${time})`;
}

/** Console-commando voor een bericht aan alle spelers. Stuurtekens zijn al door het schema geweigerd; JSON escapet de rest. */
export function broadcastCommand(text: string): string {
  const clean = text.replace(/[\u0000-\u001f\u007f]/g, " ").slice(0, 300);
  return `tellraw @a ${JSON.stringify({ text: clean, color: "gold" })}`;
}

async function isOnline(b: ServerBundle): Promise<boolean> {
  try {
    return (await daemonFor(b.node).getServer(b.server.uuid, 2000)).state === "online";
  } catch {
    return false;
  }
}

/** Aantal spelers volgens de status-ping; null = onbekend (dan gaan we uit van wel spelers). */
async function playerCount(b: ServerBundle): Promise<number | null> {
  try {
    return (await daemonFor(b.node).players(b.server.uuid, 2000)).online ?? null;
  } catch {
    return null;
  }
}

/** Waar het bericht heen gaat: de server zelf, of bij een proxy de draaiende backends. */
async function targets(b: ServerBundle): Promise<ServerBundle[]> {
  if (!isProxy(b)) return [b];
  const out: ServerBundle[] = [];
  for (const { b: m } of await proxyMembers(b.server.id)) if (await isOnline(m)) out.push(m);
  return out;
}

export async function broadcast(b: ServerBundle, text: string): Promise<void> {
  const cmd = broadcastCommand(text);
  for (const t of await targets(b)) await call(() => daemonFor(t.node).sendCommands(t.server.uuid, [cmd])).catch(() => {});
}

const sorted = (w: number[]) => [...w].sort((a, b) => b - a);

export function statusOf(r: Row): RestartCountdownStatus {
  const w = sorted(r.warnings);
  const next = w[r.sent];
  return { restartAt: r.restartAt, warnings: w, nextWarningAt: next !== undefined ? new Date(r.restartAt.getTime() - next * 1000) : null, scheduleId: r.scheduleId, startedAt: r.createdAt };
}

let active = false;
let loop: ReturnType<typeof setInterval> | null = null;
let busy = false;

async function restartNow(b: ServerBundle): Promise<void> {
  await call(() => daemonFor(b.node).power(b.server.uuid, "restart"));
}

/**
 * Start een aftelling die eindigt op `restartAt` (standaard nu + de langste waarschuwing). Staat de server niet aan,
 * of is er met `onlyWithPlayers` niemand online, dan meteen herstarten (null).
 */
export async function startCountdown(b: ServerBundle, c: RestartCountdownConfig, o: { scheduleId?: number | null; userId?: number | null; restartAt?: Date; now?: Date } = {}): Promise<RestartCountdownStatus | null> {
  if (!countdownSupported(b)) throw new TRPCError({ code: "BAD_REQUEST", message: "COUNTDOWN_NOT_SUPPORTED" });
  const now = o.now ?? new Date();
  const lead = Math.max(...c.warnings);
  const [running] = await getDb().select({ id: schema.restartCountdowns.id }).from(schema.restartCountdowns).where(eq(schema.restartCountdowns.serverId, b.server.id));
  if (running) throw new TRPCError({ code: "CONFLICT", message: "COUNTDOWN_RUNNING" });
  if (!(await isOnline(b)) || (c.onlyWithPlayers && (await playerCount(b)) === 0)) {
    await restartNow(b);
    return null;
  }
  const restartAt = o.restartAt && o.restartAt.getTime() > now.getTime() ? o.restartAt : new Date(now.getTime() + lead * 1000);
  const [row] = await getDb()
    .insert(schema.restartCountdowns)
    .values({ serverId: b.server.id, scheduleId: o.scheduleId ?? null, restartAt, warnings: sorted(c.warnings), message: c.message, language: c.language, onlyWithPlayers: c.onlyWithPlayers, startedBy: o.userId ?? null })
    .onConflictDoNothing()
    .returning();
  if (!row) throw new TRPCError({ code: "CONFLICT", message: "COUNTDOWN_RUNNING" });
  wake();
  await processRow(row, now);
  const [cur] = await getDb().select().from(schema.restartCountdowns).where(eq(schema.restartCountdowns.id, row.id));
  return cur ? statusOf(cur) : null;
}

export async function countdownStatus(serverId: number): Promise<RestartCountdownStatus | null> {
  const [r] = await getDb().select().from(schema.restartCountdowns).where(eq(schema.restartCountdowns.serverId, serverId));
  return r ? statusOf(r) : null;
}

/** Annuleren: rij weg en (als er al een waarschuwing uit was) de spelers laten weten dat het niet doorgaat. */
export async function cancelCountdown(b: ServerBundle): Promise<boolean> {
  const [r] = await getDb().delete(schema.restartCountdowns).where(eq(schema.restartCountdowns.serverId, b.server.id)).returning();
  if (!r) return false;
  if (r.sent > 0) await broadcast(b, CANCEL_MESSAGES[r.language === "en" ? "en" : "nl"]);
  if (r.scheduleId) await getDb().update(schema.schedules).set({ lastResult: "error: cancelled" }).where(eq(schema.schedules.id, r.scheduleId));
  return true;
}

/** Eén aftelling bijwerken: de laatste vervallen waarschuwing sturen (oudere overslaan) en zo nodig herstarten. */
async function processRow(r: Row, now: Date): Promise<void> {
  const db = getDb();
  const w = sorted(r.warnings);
  const lang = r.language === "en" ? "en" : "nl";
  const t = now.getTime();
  const restartAt = r.restartAt.getTime();
  let due = -1;
  for (let i = 0; i < w.length; i++) if (restartAt - w[i]! * 1000 <= t) due = i;
  let b: ServerBundle | null | undefined;
  const bundle = async () => (b ??= await serverOf(r.serverId));
  if (restartAt <= t) {
    const [claimed] = await db.delete(schema.restartCountdowns).where(and(eq(schema.restartCountdowns.id, r.id))).returning();
    if (!claimed) return;
    const s = await bundle();
    let result = "ok";
    try {
      if (!s) throw new Error("server not found");
      if (claimed.sent > 0 && (!claimed.onlyWithPlayers || (await playerCount(s)) !== 0)) await broadcast(s, NOW_MESSAGES[lang]);
      await restartNow(s);
    } catch (e) {
      result = `error: ${((e as Error).message ?? String(e)).slice(0, 300)}`;
    }
    if (claimed.scheduleId) await db.update(schema.schedules).set({ lastRunAt: new Date(), lastResult: result }).where(eq(schema.schedules.id, claimed.scheduleId));
    await logActivity({ action: "server.restart_countdown.restart", userId: claimed.startedBy, serverId: claimed.serverId, metadata: { scheduleId: claimed.scheduleId, result } });
    return;
  }
  if (due < r.sent) return;
  const [claimed] = await db
    .update(schema.restartCountdowns)
    .set({ sent: due + 1 })
    .where(and(eq(schema.restartCountdowns.id, r.id), eq(schema.restartCountdowns.sent, r.sent)))
    .returning();
  if (!claimed) return;
  const s = await bundle();
  if (!s) return;
  if (r.onlyWithPlayers && (await playerCount(s)) === 0) return; // niemand om te waarschuwen
  await broadcast(s, countdownText({ message: r.message, language: lang }, w[due]!));
}

async function serverOf(serverId: number): Promise<ServerBundle | null> {
  const [r] = await getDb().select({ uuid: schema.servers.uuid }).from(schema.servers).where(eq(schema.servers.id, serverId));
  return r ? await fetchServerByUuid(r.uuid) : null;
}

/** Alle lopende aftellingen bijwerken. Geeft het aantal dat nog loopt. */
export async function countdownTick(now: Date = new Date()): Promise<number> {
  const rows = await getDb().select().from(schema.restartCountdowns);
  for (const r of rows) await processRow(r, now).catch((e) => console.error("[countdown]", r.serverId, e));
  const left = rows.length ? (await getDb().select({ id: schema.restartCountdowns.id }).from(schema.restartCountdowns)).length : 0;
  active = left > 0;
  return left;
}

/** Zet de snelle lus aan (na een nieuwe aftelling of als de gewone tik er een ziet). */
function wake() {
  active = true;
  if (loop || process.env.VITEST) return;
  loop = setInterval(() => {
    if (!active || busy) return;
    busy = true;
    countdownTick()
      .catch((e) => console.error("[countdown] tick failed:", e))
      .finally(() => (busy = false));
  }, 1000);
  loop.unref();
}

/** Vanuit de gewone scheduler-tik: aftellingen van andere processen of van vóór een herstart oppikken. */
export async function countdownWatch(now: Date = new Date()): Promise<void> {
  const left = await countdownTick(now);
  if (left > 0) wake();
}

export function stopCountdownLoop(): void {
  if (loop) clearInterval(loop);
  loop = null;
  active = false;
}
