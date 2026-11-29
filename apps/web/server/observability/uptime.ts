/**
 * Uptime-checks van buitenaf (docs/monitoring.md).
 *
 * - Doel: altijd een domein (`http`) of allocation (`tcp`, `minecraft`) van de server zelf; de gebruiker kiest uit
 *   `uptime.targets`, nooit een vrije URL of host. De probe weigert daarnaast niet-publieke adressen (./probe; op een
 *   andere node doet de daemon hetzelfde).
 * - Planning: `next_check_at` in Postgres; de scheduler-tik claimt vervallen checks met een atomaire UPDATE (zoals
 *   schema's), dus ook twee panelprocessen checken niets dubbel.
 * - Met `from_node_id` checkt ook die node; de check telt dan pas als mislukt als het panel én de node falen (tegen
 *   valse alarmen door een storing bij het panel zelf). Elke uitkomst staat apart in `uptime_results`.
 * - Na `fail_threshold` mislukte checks op rij: state `down` en één melding (`uptime`, down); bij de eerste geslaagde
 *   check daarna een herstelmelding.
 * - Sites met een (geverifieerd) domein krijgen automatisch een check (`auto`); verwijderen zet die alleen uit.
 */
import type { Implementation, PublicUptimeCheck, UptimeCheck, UptimeHistory, UptimeKind, UptimeState } from "@panel/api";
import { TRPCError } from "@trpc/server";
import { and, asc, desc, eq, gte, inArray, isNotNull, isNull, lt, lte, ne, or, sql } from "drizzle-orm";
import { logActivity } from "../activity";
import { daemonFor } from "../daemon";
import { getDb, schema } from "../db";
import { notify, targetForServer } from "../notify";
import { isFullAdmin, requireServer } from "../servers-data";
import { isPrivateAddress } from "../webmail/image-proxy";
import { probe, type ProbeKind, type ProbeResult } from "./probe";

type CheckRow = typeof schema.uptimeChecks.$inferSelect;
type NodeRow = typeof schema.nodes.$inferSelect;
type Ctx = Parameters<Implementation["uptime"]["list"]>[0]["ctx"];

const DAY = 86_400_000;
export const RESULTS_RETENTION_DAYS = 7;
export const DAILY_RETENTION_DAYS = 90;
const CHECK_NOW_MIN_MS = 30_000;

// ---------- doel ----------

export interface ResolvedTarget {
  kind: ProbeKind;
  host: string;
  port: number;
  label: string;
}

/** Waar een check heen gaat; null als het doel niet (meer) bij de server hoort. */
export async function resolveCheckTarget(c: Pick<CheckRow, "kind" | "serverId" | "domainId" | "allocationId">): Promise<ResolvedTarget | null> {
  const db = getDb();
  if (c.kind === "http") {
    if (!c.domainId) return null;
    const [d] = await db.select().from(schema.domains).where(and(eq(schema.domains.id, c.domainId), eq(schema.domains.serverId, c.serverId)));
    if (!d || d.wildcard || d.protocol === "minecraft") return null;
    const https = d.sslStatus === "active";
    return { kind: https ? "https" : "http", host: d.hostname, port: https ? 443 : 80, label: d.hostname };
  }
  if (!c.allocationId) return null;
  const [r] = await db
    .select({ a: schema.allocations, n: schema.nodes })
    .from(schema.allocations)
    .innerJoin(schema.nodes, eq(schema.nodes.id, schema.allocations.nodeId))
    .where(and(eq(schema.allocations.id, c.allocationId), eq(schema.allocations.serverId, c.serverId)));
  if (!r) return null;
  // 0.0.0.0 of een intern adres: van buitenaf via het publieke adres van de node.
  const host = r.a.ip === "0.0.0.0" || r.a.ip === "::" || isPrivateAddress(r.a.ip) ? (r.n.publicIp ?? r.n.fqdn) : r.a.ip;
  return { kind: c.kind === "minecraft" ? "minecraft" : "tcp", host, port: r.a.port, label: `${host}:${r.a.port}` };
}

// ---------- uitvoeren ----------

/** Vervangbaar in tests. */
export const uptimeDeps: {
  probe: (kind: ProbeKind, host: string, port: number) => Promise<ProbeResult>;
  nodeProbe: (node: NodeRow, kind: ProbeKind, host: string, port: number) => Promise<ProbeResult>;
} = {
  probe: (k, h, p) => probe(k, h, p, 10_000),
  nodeProbe: async (node, kind, host, port) => {
    const r = await daemonFor(node).uptimeProbe({ kind, host, port, timeout_ms: 10_000 });
    return { ok: r.ok, latencyMs: r.latency_ms, error: r.error ?? null, statusCode: r.status_code };
  },
};

const dayKey = (d: Date) => d.toISOString().slice(0, 10);

/** Voert één check uit, legt de uitkomst vast en meldt overgangen. */
export async function runCheck(c: CheckRow, now = new Date()): Promise<CheckRow> {
  const db = getDb();
  const target = await resolveCheckTarget(c);
  const results: { ok: boolean; latencyMs: number | null; error: string | null; nodeId: number | null }[] = [];
  if (!target) {
    results.push({ ok: false, latencyMs: null, error: "target no longer belongs to this server", nodeId: null });
  } else {
    const panel = await uptimeDeps.probe(target.kind, target.host, target.port).catch((e) => ({ ok: false, latencyMs: 0, error: String((e as Error).message ?? e) }) as ProbeResult);
    results.push({ ok: panel.ok, latencyMs: panel.latencyMs, error: panel.error, nodeId: null });
    if (c.fromNodeId) {
      const [node] = await db.select().from(schema.nodes).where(eq(schema.nodes.id, c.fromNodeId));
      if (node) {
        const r = await uptimeDeps.nodeProbe(node, target.kind, target.host, target.port).catch((e) => ({ ok: false, latencyMs: 0, error: `node: ${(e as Error).message ?? e}`.slice(0, 200) }) as ProbeResult);
        results.push({ ok: r.ok, latencyMs: r.latencyMs, error: r.error, nodeId: node.id });
      }
    }
  }
  const ok = results.some((r) => r.ok);
  const okLat = results.filter((r) => r.ok && r.latencyMs !== null).map((r) => r.latencyMs!);
  const latency = okLat.length ? Math.min(...okLat) : null;
  const error = ok ? null : (results.map((r) => r.error).filter(Boolean).join("; ").slice(0, 500) || "failed");
  await db.insert(schema.uptimeResults).values(results.map((r) => ({ checkId: c.id, at: now, ok: r.ok, latencyMs: r.latencyMs, error: r.error?.slice(0, 500) ?? null, nodeId: r.nodeId })));
  const d = schema.uptimeDaily;
  await db
    .insert(d)
    .values({ checkId: c.id, day: dayKey(now), okCount: ok ? 1 : 0, total: 1, latencySumMs: latency ?? 0 })
    .onConflictDoUpdate({ target: [d.checkId, d.day], set: { okCount: sql`${d.okCount} + excluded.ok_count`, total: sql`${d.total} + 1`, latencySumMs: sql`${d.latencySumMs} + excluded.latency_sum_ms` } });

  const fails = ok ? 0 : c.consecutiveFailures + 1;
  let state = c.state as UptimeState;
  let alerted = c.alerted;
  let event: "down" | "up" | null = null;
  if (ok) {
    state = "up";
    if (alerted) {
      alerted = false;
      event = "up";
    }
  } else if (fails >= c.failThreshold) {
    state = "down";
    if (!alerted) {
      alerted = true;
      event = "down";
    }
  }
  const [u] = await db
    .update(schema.uptimeChecks)
    .set({ state, consecutiveFailures: fails, alerted, lastCheckedAt: now, lastLatencyMs: latency, lastError: error })
    .where(eq(schema.uptimeChecks.id, c.id))
    .returning();
  if (event && target) {
    let downMinutes: number | null = null;
    if (event === "up") {
      const [lastOk] = await db
        .select({ at: schema.uptimeResults.at })
        .from(schema.uptimeResults)
        .where(and(eq(schema.uptimeResults.checkId, c.id), eq(schema.uptimeResults.ok, true), lt(schema.uptimeResults.at, now)))
        .orderBy(desc(schema.uptimeResults.at))
        .limit(1);
      downMinutes = lastOk ? Math.round((now.getTime() - lastOk.at.getTime()) / 60_000) : null;
    }
    const t = await targetForServer(c.serverId).catch(() => null);
    if (t) await notify({ kind: "uptime", state: event, checkKind: c.kind as UptimeKind, target: target.label, failures: fails || c.consecutiveFailures, error, downMinutes }, t);
  }
  return u ?? c;
}

let running = false;

/** Vanuit de scheduler-tik: automatische checks bijwerken en vervallen checks uitvoeren. */
export async function uptimeTick(now = new Date(), opts: { limit?: number; concurrency?: number } = {}): Promise<number> {
  if (running) return 0;
  running = true;
  try {
    await ensureAutoChecks(now);
    const db = getDb();
    const u = schema.uptimeChecks;
    const due = await db.select().from(u).where(and(eq(u.enabled, true), lte(u.nextCheckAt, now))).orderBy(asc(u.nextCheckAt)).limit(opts.limit ?? 100);
    const claimed: CheckRow[] = [];
    for (const c of due) {
      const [x] = await db
        .update(u)
        .set({ nextCheckAt: new Date(now.getTime() + c.intervalSeconds * 1000) })
        .where(and(eq(u.id, c.id), eq(u.nextCheckAt, c.nextCheckAt)))
        .returning();
      if (x) claimed.push(x);
    }
    const conc = opts.concurrency ?? 10;
    let i = 0;
    await Promise.all(
      Array.from({ length: Math.min(conc, claimed.length) }, async () => {
        while (i < claimed.length) {
          const c = claimed[i++]!;
          await runCheck(c, now).catch((e) => console.error("[uptime] check", c.id, e));
        }
      }),
    );
    return claimed.length;
  } finally {
    running = false;
  }
}

let lastAuto = 0;
/** Websites met een geverifieerd domein krijgen een http-check (één keer; daarna beslist de gebruiker). */
export async function ensureAutoChecks(now = new Date(), force = false): Promise<number> {
  if (!force && now.getTime() - lastAuto < 5 * 60_000) return 0;
  lastAuto = now.getTime();
  const db = getDb();
  const rows = await db
    .select({ domainId: schema.domains.id, serverId: schema.domains.serverId })
    .from(schema.domains)
    .innerJoin(schema.servers, eq(schema.servers.id, schema.domains.serverId))
    .leftJoin(schema.uptimeChecks, and(eq(schema.uptimeChecks.domainId, schema.domains.id), eq(schema.uptimeChecks.kind, "http")))
    .where(and(eq(schema.servers.type, "web"), isNotNull(schema.domains.verifiedAt), eq(schema.domains.wildcard, false), ne(schema.domains.protocol, "minecraft"), isNull(schema.domains.redirectTo), isNull(schema.uptimeChecks.id)));
  if (!rows.length) return 0;
  const made = await db
    .insert(schema.uptimeChecks)
    .values(rows.map((r) => ({ serverId: r.serverId, kind: "http", domainId: r.domainId, auto: true, nextCheckAt: now })))
    .onConflictDoNothing()
    .returning({ id: schema.uptimeChecks.id });
  return made.length;
}

/** Alleen voor tests. */
export function resetUptime(): void {
  lastAuto = 0;
  running = false;
}

export async function cleanupUptimeChecks(now = new Date()): Promise<void> {
  const db = getDb();
  await db.delete(schema.uptimeResults).where(lt(schema.uptimeResults.at, new Date(now.getTime() - RESULTS_RETENTION_DAYS * DAY)));
  await db.delete(schema.uptimeDaily).where(lt(schema.uptimeDaily.day, dayKey(new Date(now.getTime() - DAILY_RETENTION_DAYS * DAY))));
}

// ---------- weergave ----------

const pct = (ok: number, total: number) => (total ? Math.round((ok * 10_000) / total) / 100 : null);

async function stats(ids: number[], now = new Date()) {
  const out = new Map<number, { h24: number | null; d7: number | null; d30: number | null; days: (number | null)[]; latency30: number | null }>();
  if (!ids.length) return out;
  const db = getDb();
  const r = schema.uptimeResults;
  // Per check: alleen de gecombineerde uitkomst telt (panel óf node ok); per tijdstip groeperen.
  const since24 = new Date(now.getTime() - DAY).toISOString();
  const recent = await db
    .select({ id: r.checkId, from24: sql<number>`count(distinct ${r.at}) filter (where ${r.at} >= ${since24}::timestamptz)::int`, ok24: sql<number>`count(distinct ${r.at}) filter (where ${r.ok} and ${r.at} >= ${since24}::timestamptz)::int`, all7: sql<number>`count(distinct ${r.at})::int`, ok7: sql<number>`count(distinct ${r.at}) filter (where ${r.ok})::int` })
    .from(r)
    .where(and(inArray(r.checkId, ids), gte(r.at, new Date(now.getTime() - 7 * DAY))))
    .groupBy(r.checkId);
  const firstDay = dayKey(new Date(now.getTime() - 29 * DAY));
  const daily = await db.select().from(schema.uptimeDaily).where(and(inArray(schema.uptimeDaily.checkId, ids), gte(schema.uptimeDaily.day, firstDay)));
  const days = Array.from({ length: 30 }, (_, i) => dayKey(new Date(now.getTime() - (29 - i) * DAY)));
  for (const id of ids) {
    const rec = recent.find((x) => x.id === id);
    const mine = daily.filter((x) => x.checkId === id);
    const okSum = mine.reduce((a, x) => a + x.okCount, 0);
    const tot = mine.reduce((a, x) => a + x.total, 0);
    out.set(id, {
      h24: rec ? pct(rec.ok24, rec.from24) : null,
      d7: rec ? pct(rec.ok7, rec.all7) : null,
      d30: pct(okSum, tot),
      days: days.map((d) => {
        const x = mine.find((m) => m.day === d);
        return x ? pct(x.okCount, x.total) : null;
      }),
      latency30: okSum ? Math.round(mine.reduce((a, x) => a + x.latencySumMs, 0) / okSum) : null,
    });
  }
  return out;
}

async function views(rows: CheckRow[], ctx: Ctx | null, canManage: (serverId: number) => boolean): Promise<UptimeCheck[]> {
  if (!rows.length) return [];
  const db = getDb();
  const serverIds = [...new Set(rows.map((r) => r.serverId))];
  const servers = await db.select({ id: schema.servers.id, uuid: schema.servers.uuid, name: schema.servers.name }).from(schema.servers).where(inArray(schema.servers.id, serverIds));
  const nodeIds = [...new Set(rows.map((r) => r.fromNodeId).filter((x): x is number => x !== null))];
  const nodes = nodeIds.length ? await db.select({ id: schema.nodes.id, name: schema.nodes.name }).from(schema.nodes).where(inArray(schema.nodes.id, nodeIds)) : [];
  const st = await stats(rows.map((r) => r.id));
  void ctx;
  return Promise.all(
    rows.map(async (r) => {
      const s = servers.find((x) => x.id === r.serverId)!;
      const n = nodes.find((x) => x.id === r.fromNodeId);
      const t = await resolveCheckTarget(r);
      const x = st.get(r.id);
      const iv = r.intervalSeconds === 300 || r.intervalSeconds === 900 ? r.intervalSeconds : 60;
      return {
        id: r.id,
        server: { uuid: s.uuid, name: s.name },
        kind: r.kind as UptimeKind,
        target: t?.label ?? "?",
        domainId: r.domainId,
        allocationId: r.allocationId,
        enabled: r.enabled,
        auto: r.auto,
        intervalSeconds: iv,
        failThreshold: r.failThreshold,
        fromNode: n ? { id: n.id, name: n.name } : null,
        state: (r.enabled ? r.state : "paused") as UptimeState,
        consecutiveFailures: r.consecutiveFailures,
        lastCheckedAt: r.lastCheckedAt,
        lastLatencyMs: r.lastLatencyMs,
        lastError: r.lastError,
        uptime24h: x?.h24 ?? null,
        uptime7d: x?.d7 ?? null,
        uptime30d: x?.d30 ?? null,
        days: x?.days ?? Array(30).fill(null),
        canManage: canManage(r.serverId),
      } satisfies UptimeCheck;
    }),
  );
}

/** Uptimebalken voor de openbare statuspagina (per server-id). */
export async function publicChecks(serverIds: number[], showAddress: boolean): Promise<Map<number, PublicUptimeCheck[]>> {
  const out = new Map<number, PublicUptimeCheck[]>();
  if (!serverIds.length) return out;
  const rows = await getDb()
    .select()
    .from(schema.uptimeChecks)
    .where(and(inArray(schema.uptimeChecks.serverId, serverIds), eq(schema.uptimeChecks.enabled, true)))
    .orderBy(asc(schema.uptimeChecks.id));
  const st = await stats(rows.map((r) => r.id));
  for (const r of rows) {
    const x = st.get(r.id);
    const label = showAddress ? ((await resolveCheckTarget(r))?.label ?? null) : null;
    const list = out.get(r.serverId) ?? [];
    list.push({ kind: r.kind as UptimeKind, label, state: r.state === "up" || r.state === "down" ? r.state : "unknown", uptime30d: x?.d30 ?? null, latencyMs: r.lastLatencyMs, days: x?.days ?? Array(30).fill(null) });
    out.set(r.serverId, list);
  }
  return out;
}

// ---------- procedures ----------

const notFound = () => new TRPCError({ code: "NOT_FOUND", message: "UPTIME_CHECK_NOT_FOUND" });

/** Check + toegang. `manage`: eigenaar of admin. */
async function checkFor(ctx: Ctx, id: number, manage: boolean) {
  const [r] = await getDb().select({ c: schema.uptimeChecks, uuid: schema.servers.uuid }).from(schema.uptimeChecks).innerJoin(schema.servers, eq(schema.servers.id, schema.uptimeChecks.serverId)).where(eq(schema.uptimeChecks.id, id));
  if (!r) throw notFound();
  const a = await requireServer(ctx, r.uuid, manage ? "owner" : "any", { mutates: manage });
  return { c: r.c, access: a };
}

async function viewOne(ctx: Ctx, c: CheckRow, canManage: boolean): Promise<UptimeCheck> {
  return (await views([c], ctx, () => canManage))[0]!;
}

async function validTargets(serverId: number, type: "game" | "web") {
  const db = getDb();
  const domains = await db.select().from(schema.domains).where(and(eq(schema.domains.serverId, serverId), eq(schema.domains.wildcard, false), ne(schema.domains.protocol, "minecraft"))).orderBy(asc(schema.domains.id));
  const allocs = type === "game" ? await db.select().from(schema.allocations).where(eq(schema.allocations.serverId, serverId)).orderBy(desc(schema.allocations.isPrimary), asc(schema.allocations.port)) : [];
  return { domains, allocs };
}

export const uptimeProcedures: Implementation["uptime"] = {
  list: async ({ input, ctx }) => {
    const db = getDb();
    if (input.uuid) {
      const a = await requireServer(ctx, input.uuid, "any");
      const rows = await db.select().from(schema.uptimeChecks).where(eq(schema.uptimeChecks.serverId, a.bundle.server.id)).orderBy(asc(schema.uptimeChecks.id));
      return views(rows, ctx, () => a.canManage);
    }
    const uid = ctx.session!.userId;
    // Eigen servers en servers waar de gebruiker subuser is.
    const subs = db.select({ id: schema.subusers.serverId }).from(schema.subusers).where(eq(schema.subusers.userId, uid));
    const servers = await db.select({ id: schema.servers.id, ownerId: schema.servers.ownerId }).from(schema.servers).where(or(eq(schema.servers.ownerId, uid), inArray(schema.servers.id, subs)));
    if (!servers.length) return [];
    const owned = new Set(servers.filter((s) => s.ownerId === uid).map((s) => s.id));
    const rows = await db.select().from(schema.uptimeChecks).where(inArray(schema.uptimeChecks.serverId, servers.map((s) => s.id))).orderBy(asc(schema.uptimeChecks.serverId), asc(schema.uptimeChecks.id));
    const admin = isFullAdmin(ctx);
    return views(rows, ctx, (sid) => admin || owned.has(sid));
  },
  targets: async ({ input, ctx }) => {
    const a = await requireServer(ctx, input.uuid, "any");
    const s = a.bundle.server;
    const { domains, allocs } = await validTargets(s.id, s.type);
    const existing = await getDb().select().from(schema.uptimeChecks).where(eq(schema.uptimeChecks.serverId, s.id));
    const has = (kind: string, d: number | null, al: number | null) => existing.some((e) => e.kind === kind && e.domainId === d && e.allocationId === al);
    const targets = [
      ...domains.map((d) => ({ kind: "http" as const, domainId: d.id, allocationId: null, label: d.hostname, exists: has("http", d.id, null) })),
      ...allocs.flatMap((al) => {
        const host = al.ip === "0.0.0.0" || al.ip === "::" || isPrivateAddress(al.ip) ? (a.bundle.node.publicIp ?? a.bundle.node.fqdn) : al.ip;
        const label = `${host}:${al.port}`;
        return (["minecraft", "tcp"] as const).map((kind) => ({ kind, domainId: null, allocationId: al.id, label, exists: has(kind, null, al.id) }));
      }),
    ];
    const nodes = await getDb().select({ id: schema.nodes.id, name: schema.nodes.name }).from(schema.nodes).where(ne(schema.nodes.id, s.nodeId)).orderBy(asc(schema.nodes.name));
    return { targets, probeNodes: nodes };
  },
  create: async ({ input, ctx }) => {
    const a = await requireServer(ctx, input.uuid, "owner", { mutates: true });
    const s = a.bundle.server;
    const { domains, allocs } = await validTargets(s.id, s.type);
    const okTarget = input.kind === "http" ? !!input.domainId && domains.some((d) => d.id === input.domainId) : !!input.allocationId && allocs.some((x) => x.id === input.allocationId);
    if (!okTarget) throw new TRPCError({ code: "BAD_REQUEST", message: "UPTIME_TARGET_INVALID" });
    if (input.fromNodeId !== null) {
      const [n] = await getDb().select({ id: schema.nodes.id }).from(schema.nodes).where(eq(schema.nodes.id, input.fromNodeId));
      if (!n || n.id === s.nodeId) throw new TRPCError({ code: "BAD_REQUEST", message: "UPTIME_NODE_INVALID" });
    }
    const [row] = await getDb()
      .insert(schema.uptimeChecks)
      .values({ serverId: s.id, kind: input.kind, domainId: input.kind === "http" ? input.domainId! : null, allocationId: input.kind === "http" ? null : input.allocationId!, intervalSeconds: input.intervalSeconds, failThreshold: input.failThreshold, fromNodeId: input.fromNodeId })
      .onConflictDoNothing()
      .returning();
    if (!row) throw new TRPCError({ code: "CONFLICT", message: "UPTIME_CHECK_EXISTS" });
    await logActivity({ action: "server.uptime.create", userId: ctx.session!.userId, serverId: s.id, metadata: { id: row.id, kind: row.kind }, ip: ctx.ip });
    return viewOne(ctx, row, true);
  },
  update: async ({ input, ctx }) => {
    const { c, access } = await checkFor(ctx, input.id, true);
    if (input.fromNodeId) {
      const [n] = await getDb().select({ id: schema.nodes.id }).from(schema.nodes).where(eq(schema.nodes.id, input.fromNodeId));
      if (!n || n.id === access.bundle.server.nodeId) throw new TRPCError({ code: "BAD_REQUEST", message: "UPTIME_NODE_INVALID" });
    }
    const set: Partial<CheckRow> = {};
    if (input.enabled !== undefined) {
      set.enabled = input.enabled;
      if (input.enabled && !c.enabled) Object.assign(set, { state: "unknown", consecutiveFailures: 0, alerted: false, nextCheckAt: new Date() });
    }
    if (input.intervalSeconds !== undefined) set.intervalSeconds = input.intervalSeconds;
    if (input.failThreshold !== undefined) set.failThreshold = input.failThreshold;
    if (input.fromNodeId !== undefined) set.fromNodeId = input.fromNodeId;
    const [row] = Object.keys(set).length ? await getDb().update(schema.uptimeChecks).set(set).where(eq(schema.uptimeChecks.id, c.id)).returning() : [c];
    await logActivity({ action: "server.uptime.update", userId: ctx.session!.userId, serverId: c.serverId, metadata: { ...input }, ip: ctx.ip });
    return viewOne(ctx, row!, true);
  },
  delete: async ({ input, ctx }) => {
    const { c } = await checkFor(ctx, input.id, true);
    if (c.auto) await getDb().update(schema.uptimeChecks).set({ enabled: false }).where(eq(schema.uptimeChecks.id, c.id));
    else await getDb().delete(schema.uptimeChecks).where(eq(schema.uptimeChecks.id, c.id));
    await logActivity({ action: "server.uptime.delete", userId: ctx.session!.userId, serverId: c.serverId, metadata: { id: c.id, auto: c.auto }, ip: ctx.ip });
    return { ok: true };
  },
  history: async ({ input, ctx }) => {
    const { c } = await checkFor(ctx, input.id, false);
    const now = Date.now();
    const [span, step] = input.range === "24h" ? [DAY, 900] : input.range === "7d" ? [7 * DAY, 3600] : [30 * DAY, DAY / 1000];
    const stepMs = step * 1000;
    const end = Math.floor(now / stepMs) * stepMs + stepMs;
    const start = end - span;
    const n = Math.round(span / stepMs);
    const times = Array.from({ length: n }, (_, i) => new Date(start + i * stepMs));
    const latencyMs: (number | null)[] = Array(n).fill(null);
    const uptimePct: (number | null)[] = Array(n).fill(null);
    if (input.range === "30d") {
      const days = await getDb().select().from(schema.uptimeDaily).where(and(eq(schema.uptimeDaily.checkId, c.id), gte(schema.uptimeDaily.day, dayKey(new Date(start)))));
      for (const d of days) {
        const i = Math.floor((Date.parse(`${d.day}T00:00:00Z`) - start) / stepMs);
        if (i < 0 || i >= n) continue;
        uptimePct[i] = pct(d.okCount, d.total);
        latencyMs[i] = d.okCount ? Math.round(d.latencySumMs / d.okCount) : null;
      }
    } else {
      const r = schema.uptimeResults;
      const bucket = sql<number>`floor(extract(epoch from ${r.at}) / ${sql.raw(String(Math.floor(step)))})::bigint`;
      // Per tijdstip eerst combineren (panel óf node ok), dan per vak.
      const rows = await getDb()
        .select({ b: bucket, total: sql<number>`count(distinct ${r.at})::int`, ok: sql<number>`count(distinct ${r.at}) filter (where ${r.ok})::int`, lat: sql<number | null>`avg(${r.latencyMs}) filter (where ${r.ok})::float8` })
        .from(r)
        .where(and(eq(r.checkId, c.id), gte(r.at, new Date(start))))
        .groupBy(bucket);
      const first = Math.floor(start / stepMs);
      for (const x of rows) {
        const i = Number(x.b) - first;
        if (i < 0 || i >= n) continue;
        uptimePct[i] = pct(x.ok, x.total);
        latencyMs[i] = x.lat === null ? null : Math.round(x.lat);
      }
    }
    const fails = await getDb()
      .select({ at: schema.uptimeResults.at, error: schema.uptimeResults.error, node: schema.nodes.name })
      .from(schema.uptimeResults)
      .leftJoin(schema.nodes, eq(schema.nodes.id, schema.uptimeResults.nodeId))
      .where(and(eq(schema.uptimeResults.checkId, c.id), eq(schema.uptimeResults.ok, false)))
      .orderBy(desc(schema.uptimeResults.at))
      .limit(20);
    const out: UptimeHistory = { times, stepSeconds: step, latencyMs, uptimePct, failures: fails.map((f) => ({ at: f.at, error: f.error, fromNode: f.node ?? null })) };
    return out;
  },
  checkNow: async ({ input, ctx }) => {
    const { c } = await checkFor(ctx, input.id, true);
    if (c.lastCheckedAt && Date.now() - c.lastCheckedAt.getTime() < CHECK_NOW_MIN_MS) throw new TRPCError({ code: "TOO_MANY_REQUESTS", message: "UPTIME_CHECK_TOO_SOON" });
    const row = await runCheck(c, new Date());
    return viewOne(ctx, row, true);
  },
};
