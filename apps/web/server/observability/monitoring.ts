/**
 * Monitoring: een momentopname van het panel (sessies, realtime, wachtrijen, backups, mail, servers, nodes), een
 * sampler die elke minuut meetreeksen in `monitoring_samples` schrijft (14 dagen bewaard), de monitoringpagina
 * (admin.monitoring.overview) en de Prometheus-tekst voor /api/metrics.
 */
import type { Implementation, MonitoringHistory, MonitoringOverview, MonitoringRange, ServerStatus } from "@panel/api";
import { and, asc, count, eq, gt, gte, inArray, isNull, lt, max, sql } from "drizzle-orm";
import { getDb, schema } from "../db";
import { getNodesLive, isStale, resolveStatus } from "../node-cache";
import { subscriberCount } from "../realtime/bus";
import { sessionIdleMs } from "../session";
import { PromWriter, schedulerStats, takeWindow, writeProcedures } from "./registry";

const DAY = 86_400_000;
export const MONITORING_RETENTION_DAYS = 14;
const SERVER_STATES: ServerStatus[] = ["installing", "install_failed", "offline", "starting", "online", "stopping", "disk_exceeded", "sleeping", "unknown"];

export interface Snapshot {
  activeSessions: number;
  realtimeConnections: number;
  serversByStatus: Record<string, number>;
  nodes: { id: number; name: string; online: boolean; cpuPct: number | null; ramPct: number | null; diskPct: number | null; lastSeenAt: number | null; memTotal: number | null; memUsed: number | null; diskTotal: number | null; diskFree: number | null }[];
  outboxPending: number;
  outboxOldestSeconds: number | null;
  schedulesOverdue: number;
  schedulerLagSeconds: number | null;
  schedulerDurationSeconds: number | null;
  backupLocations: { id: number | null; name: string; lastSuccessAt: Date | null; failed24h: number }[];
  backupsFailed24h: number;
  verifyFailed7d: number;
  panelBackupLastSuccessAt: Date | null;
  mailQueue: number | null;
  mailQuarantine: number;
  mailLimitHits24h: number;
  openErrors: number;
  errorsBySource: Record<string, number>;
  uptimeChecks: number;
  uptimeDown: number;
}

/** Postfix-wachtrij: hooguit eens per 5 minuten bij de daemon gevraagd (vervangbaar in tests). */
export const mailQueueProbe: { fetch: () => Promise<number | null> } = {
  fetch: async () => {
    const { isFeatureEnabled } = await import("../setup/features");
    if (!(await isFeatureEnabled("mail"))) return null;
    const { mailDaemon } = await import("../mail/daemon");
    const d = await mailDaemon();
    const r = await d.mailQueue();
    return (r.items ?? []).length;
  },
};
let mailCache: { at: number; value: number | null } | null = null;
async function mailQueueLength(now: number): Promise<number | null> {
  if (mailCache && now - mailCache.at < 5 * 60_000) return mailCache.value;
  const value = await mailQueueProbe.fetch().catch(() => null);
  mailCache = { at: now, value };
  return value;
}

const pct = (used: number, total: number) => (total > 0 ? Math.round((used * 1000) / total) / 10 : null);

export async function snapshot(nowMs = Date.now()): Promise<Snapshot> {
  const db = getDb();
  const now = new Date(nowMs);
  const s = schema.sessions;
  const [sess] = await db.select({ n: count() }).from(s).where(and(gt(s.expiresAt, now), gt(s.lastSeenAt, new Date(nowMs - sessionIdleMs()))));

  const servers = await db.select({ uuid: schema.servers.uuid, nodeId: schema.servers.nodeId, status: schema.servers.status }).from(schema.servers);
  const nodeRows = await db.select({ id: schema.nodes.id, name: schema.nodes.name }).from(schema.nodes).orderBy(asc(schema.nodes.id));
  const lives = await getNodesLive(nodeRows.map((n) => n.id));
  const byStatus: Record<string, number> = Object.fromEntries(SERVER_STATES.map((k) => [k, 0]));
  for (const r of servers) {
    const st = resolveStatus(lives.get(r.nodeId) ?? null, r.uuid, r.status, nowMs).status;
    byStatus[st] = (byStatus[st] ?? 0) + 1;
  }
  const nodes = nodeRows.map((n) => {
    const l = lives.get(n.id) ?? null;
    const online = !!l && !isStale(l, nowMs) && l.online;
    const sys = online ? l!.system : null;
    const cpu = (sys as { cpu_used_pct?: number } | null)?.cpu_used_pct;
    return {
      id: n.id,
      name: n.name,
      online,
      cpuPct: typeof cpu === "number" ? Math.round(cpu * 10) / 10 : null,
      ramPct: sys ? pct(sys.memory_used_bytes, sys.memory_total_bytes) : null,
      diskPct: sys ? pct(sys.disk_total_bytes - sys.disk_free_bytes, sys.disk_total_bytes) : null,
      lastSeenAt: l?.lastSeenAt ?? null,
      memTotal: sys?.memory_total_bytes ?? null,
      memUsed: sys?.memory_used_bytes ?? null,
      diskTotal: sys?.disk_total_bytes ?? null,
      diskFree: sys?.disk_free_bytes ?? null,
    };
  });

  const o = schema.notificationOutbox;
  const [ob] = await db.select({ n: count(), oldest: sql<Date | null>`min(${o.createdAt})` }).from(o).where(inArray(o.status, ["pending", "sending"]));
  const sc = schema.schedules;
  const [od] = await db.select({ n: count() }).from(sc).where(and(eq(sc.active, true), lt(sc.nextRunAt, new Date(nowMs - 2 * 60_000))));
  const sch = schedulerStats();

  const b = schema.backups;
  const day = new Date(nowMs - DAY);
  const targets = await db.select({ id: schema.s3Targets.id, name: schema.s3Targets.name }).from(schema.s3Targets).orderBy(asc(schema.s3Targets.id));
  const last = await db.select({ t: b.s3TargetId, at: max(b.completedAt) }).from(b).where(eq(b.status, "completed")).groupBy(b.s3TargetId);
  const failed = await db.select({ t: b.s3TargetId, n: count() }).from(b).where(and(eq(b.status, "failed"), gte(b.createdAt, day))).groupBy(b.s3TargetId);
  const lastBy = new Map(last.map((r) => [r.t, r.at]));
  const failBy = new Map(failed.map((r) => [r.t, r.n]));
  const backupLocations: Snapshot["backupLocations"] = targets.map((t) => ({ id: t.id, name: t.name, lastSuccessAt: lastBy.get(t.id) ?? null, failed24h: failBy.get(t.id) ?? 0 }));
  if (lastBy.has(null) || failBy.has(null)) backupLocations.push({ id: null, name: "-", lastSuccessAt: lastBy.get(null) ?? null, failed24h: failBy.get(null) ?? 0 });
  const [vf] = await db.select({ n: count() }).from(b).where(and(eq(b.verifyStatus, "failed"), gte(b.verifiedAt, new Date(nowMs - 7 * DAY))));
  const pb = schema.panelBackups;
  const [pbl] = await db.select({ at: max(pb.completedAt) }).from(pb).where(eq(pb.status, "completed"));
  const [pbf] = await db.select({ n: count() }).from(pb).where(and(eq(pb.status, "failed"), gte(pb.createdAt, day)));

  const [q] = await db.select({ n: count() }).from(schema.mailQuarantine).where(eq(schema.mailQuarantine.status, "held"));
  const [lh] = await db.select({ n: count() }).from(schema.mailSendLimitHits).where(gte(schema.mailSendLimitHits.at, day));

  const g = schema.errorGroups;
  const errs = await db.select({ source: g.source, n: count() }).from(g).where(isNull(g.resolvedAt)).groupBy(g.source);
  const u = schema.uptimeChecks;
  const ups = await db.select({ state: u.state, n: count() }).from(u).where(eq(u.enabled, true)).groupBy(u.state);

  return {
    activeSessions: sess?.n ?? 0,
    realtimeConnections: subscriberCount(),
    serversByStatus: byStatus,
    nodes,
    outboxPending: ob?.n ?? 0,
    outboxOldestSeconds: ob?.oldest ? Math.max(0, Math.round((nowMs - new Date(ob.oldest).getTime()) / 1000)) : null,
    schedulesOverdue: od?.n ?? 0,
    schedulerLagSeconds: sch.lagMs === null ? null : Math.round(sch.lagMs) / 1000,
    schedulerDurationSeconds: sch.durationMs === null ? null : Math.round(sch.durationMs) / 1000,
    backupLocations,
    backupsFailed24h: failed.reduce((a, r) => a + r.n, 0) + (pbf?.n ?? 0),
    verifyFailed7d: vf?.n ?? 0,
    panelBackupLastSuccessAt: pbl?.at ?? null,
    mailQueue: await mailQueueLength(nowMs),
    mailQuarantine: q?.n ?? 0,
    mailLimitHits24h: lh?.n ?? 0,
    openErrors: errs.reduce((a, r) => a + r.n, 0),
    errorsBySource: Object.fromEntries(errs.map((r) => [r.source, r.n])),
    uptimeChecks: ups.reduce((a, r) => a + r.n, 0),
    uptimeDown: ups.find((r) => r.state === "down")?.n ?? 0,
  };
}

// ---------- sampler ----------

let lastMinute = 0;

/** Eén meting per minuut (vanuit de scheduler-tik). Geeft het aantal geschreven reeksen, 0 als het al gedaan was. */
export async function sampleMonitoring(nowMs = Date.now()): Promise<number> {
  const minute = Math.floor(nowMs / 60_000) * 60_000;
  if (minute === lastMinute) return 0;
  const elapsedMin = lastMinute ? Math.max(1, (minute - lastMinute) / 60_000) : 1;
  lastMinute = minute;
  const w = takeWindow();
  const snap = await snapshot(nowMs);
  const v: Record<string, number | null> = {
    "trpc.requests": w.requests / elapsedMin,
    "trpc.errors": w.errors / elapsedMin,
    "trpc.p95": w.p95Ms,
    sessions: snap.activeSessions,
    realtime: snap.realtimeConnections,
    "servers.online": (snap.serversByStatus.online ?? 0) + (snap.serversByStatus.sleeping ?? 0),
    "servers.total": Object.values(snap.serversByStatus).reduce((a, n) => a + n, 0),
    "outbox.pending": snap.outboxPending,
    "scheduler.lag": snap.schedulerLagSeconds,
    "mail.queue": snap.mailQueue,
    "errors.open": snap.openErrors,
    "uptime.down": snap.uptimeDown,
  };
  for (const n of snap.nodes) {
    v[`node.${n.id}.cpu`] = n.cpuPct;
    v[`node.${n.id}.ram`] = n.ramPct;
    v[`node.${n.id}.disk`] = n.diskPct;
    v[`node.${n.id}.online`] = n.online ? 1 : 0;
  }
  const at = new Date(minute);
  const rows = Object.entries(v)
    .filter((e): e is [string, number] => typeof e[1] === "number" && Number.isFinite(e[1]))
    .map(([key, value]) => ({ key, at, value }));
  if (rows.length) await getDb().insert(schema.monitoringSamples).values(rows).onConflictDoNothing();
  return rows.length;
}

/** Alleen voor tests. */
export function resetMonitoring(): void {
  lastMinute = 0;
  mailCache = null;
}

export async function cleanupMonitoring(now = new Date()): Promise<void> {
  await getDb().delete(schema.monitoringSamples).where(lt(schema.monitoringSamples.at, new Date(now.getTime() - MONITORING_RETENTION_DAYS * DAY)));
}

// ---------- monitoringpagina ----------

const RANGES: Record<MonitoringRange, { spanMs: number; stepS: number }> = {
  "6h": { spanMs: 6 * 3_600_000, stepS: 300 },
  "24h": { spanMs: DAY, stepS: 900 },
  "7d": { spanMs: 7 * DAY, stepS: 3600 },
  "14d": { spanMs: 14 * DAY, stepS: 7200 },
};
/** Reeksen die per vak opgeteld (niet gemiddeld) gemiddeld worden: allemaal gemiddelde per minuut, behalve "max"-reeksen. */
const MAX_KEYS = new Set(["trpc.p95", "scheduler.lag", "outbox.pending", "mail.queue"]);

export async function history(range: MonitoringRange, nowMs = Date.now()): Promise<MonitoringHistory> {
  const { spanMs, stepS } = RANGES[range];
  const stepMs = stepS * 1000;
  const end = Math.floor(nowMs / stepMs) * stepMs + stepMs;
  const start = end - spanMs;
  const n = Math.round(spanMs / stepMs);
  const m = schema.monitoringSamples;
  const bucket = sql<number>`floor(extract(epoch from ${m.at}) / ${sql.raw(String(Math.floor(stepS)))})::bigint`;
  const rows = await getDb()
    .select({ key: m.key, b: bucket, avg: sql<number>`avg(${m.value})::float8`, mx: sql<number>`max(${m.value})::float8` })
    .from(m)
    .where(and(gte(m.at, new Date(start)), lt(m.at, new Date(end))))
    .groupBy(m.key, bucket);
  const times = Array.from({ length: n }, (_, i) => new Date(start + i * stepMs));
  const series: Record<string, (number | null)[]> = {};
  const first = Math.floor(start / stepMs);
  for (const r of rows) {
    const i = Number(r.b) - first;
    if (i < 0 || i >= n) continue;
    const arr = (series[r.key] ??= Array<number | null>(n).fill(null));
    const val = MAX_KEYS.has(r.key) ? r.mx : r.avg;
    arr[i] = Math.round(val * 100) / 100;
  }
  return { times, stepSeconds: stepS, series };
}

export async function overview(range: MonitoringRange, nowMs = Date.now()): Promise<MonitoringOverview> {
  const snap = await snapshot(nowMs);
  // "Nu" = de laatste minuutmeting (de sampler draait in een ander bundle-exemplaar dan deze procedure).
  const m = schema.monitoringSamples;
  const recent = await getDb()
    .select({ key: m.key, value: m.value, at: m.at })
    .from(m)
    .where(and(inArray(m.key, ["trpc.requests", "trpc.errors", "trpc.p95"]), gte(m.at, new Date(nowMs - 5 * 60_000))))
    .orderBy(sql`${m.at} desc`);
  const latest = (k: string) => recent.find((r) => r.key === k)?.value ?? null;
  const w = { requests: latest("trpc.requests"), errors: latest("trpc.errors"), p95Ms: latest("trpc.p95") };
  return {
    now: {
      activeSessions: snap.activeSessions,
      realtimeConnections: snap.realtimeConnections,
      requestsPerMinute: w?.requests ?? 0,
      errorsPerMinute: w?.errors ?? 0,
      p95Ms: w?.p95Ms ?? null,
      schedulerLagSeconds: snap.schedulerLagSeconds,
      schedulesOverdue: snap.schedulesOverdue,
      outboxPending: snap.outboxPending,
      mailQueue: snap.mailQueue,
      mailQuarantine: snap.mailQuarantine,
      mailLimitHits24h: snap.mailLimitHits24h,
      serversByStatus: snap.serversByStatus,
      openErrors: snap.openErrors,
      uptimeDown: snap.uptimeDown,
      backupsFailed24h: snap.backupsFailed24h,
      verifyFailed7d: snap.verifyFailed7d,
    },
    nodes: snap.nodes.map((n) => ({ id: n.id, name: n.name, online: n.online, cpuPct: n.cpuPct, ramPct: n.ramPct, diskPct: n.diskPct })),
    backupLocations: snap.backupLocations,
    history: await history(range, nowMs),
  };
}

// ---------- Prometheus ----------

const sec = (d: Date | null) => (d ? Math.floor(d.getTime() / 1000) : null);

export async function prometheusText(nowMs = Date.now()): Promise<string> {
  const w = new PromWriter();
  const snap = await snapshot(nowMs);
  w.gauge("panel_up", "The panel answers (always 1).", 1);
  w.gauge("panel_active_sessions", "Signed-in sessions that are not expired or idle.", snap.activeSessions);
  w.gauge("panel_realtime_connections", "Open realtime (SSE) connections of this panel process.", snap.realtimeConnections);
  for (const [state, n] of Object.entries(snap.serversByStatus)) w.gauge("panel_servers", "Servers by live status.", n, { status: state });
  for (const n of snap.nodes) {
    const l = { node: n.name };
    w.gauge("panel_node_online", "1 if the node answers the panel.", n.online ? 1 : 0, l);
    if (n.cpuPct !== null) w.gauge("panel_node_cpu_used_percent", "CPU use of the node (0-100).", n.cpuPct, l);
    if (n.memTotal !== null) w.gauge("panel_node_memory_total_bytes", "Memory of the node.", n.memTotal, l);
    if (n.memUsed !== null) w.gauge("panel_node_memory_used_bytes", "Memory in use on the node.", n.memUsed, l);
    if (n.diskTotal !== null) w.gauge("panel_node_disk_total_bytes", "Data disk of the node.", n.diskTotal, l);
    if (n.diskFree !== null) w.gauge("panel_node_disk_free_bytes", "Free space on the data disk.", n.diskFree, l);
    if (n.lastSeenAt !== null) w.gauge("panel_node_last_seen_timestamp_seconds", "Last successful poll of the node.", Math.floor(n.lastSeenAt / 1000), l);
  }
  w.gauge("panel_outbox_pending", "Notifications (Discord/e-mail) waiting to be sent.", snap.outboxPending);
  if (snap.outboxOldestSeconds !== null) w.gauge("panel_outbox_oldest_seconds", "Age of the oldest waiting notification.", snap.outboxOldestSeconds);
  w.gauge("panel_schedules_overdue", "Active schedules more than 2 minutes late.", snap.schedulesOverdue);
  if (snap.schedulerLagSeconds !== null) w.gauge("panel_scheduler_lag_seconds", "How late the last scheduler tick started.", snap.schedulerLagSeconds);
  if (snap.schedulerDurationSeconds !== null) w.gauge("panel_scheduler_tick_duration_seconds", "Duration of the last scheduler tick.", snap.schedulerDurationSeconds);
  w.counter("panel_scheduler_ticks_total", "Scheduler ticks of this panel process.", schedulerStats().ticks);
  for (const b of snap.backupLocations) {
    const l = { location: b.name };
    const t = sec(b.lastSuccessAt);
    if (t !== null) w.gauge("panel_backup_last_success_timestamp_seconds", "Last completed server backup per backup location.", t, l);
    w.gauge("panel_backups_failed_24h", "Failed server backups in the last 24 hours per backup location.", b.failed24h, l);
  }
  const pb = sec(snap.panelBackupLastSuccessAt);
  if (pb !== null) w.gauge("panel_panel_backup_last_success_timestamp_seconds", "Last completed panel backup (disaster recovery).", pb);
  w.gauge("panel_backup_verify_failed_7d", "Backup restore tests that failed in the last 7 days.", snap.verifyFailed7d);
  if (snap.mailQueue !== null) w.gauge("panel_mail_queue", "Messages in the Postfix queue.", snap.mailQueue);
  w.gauge("panel_mail_quarantine", "Messages held in the mail quarantine.", snap.mailQuarantine);
  w.gauge("panel_mail_send_limit_hits_24h", "Outgoing mail limit hits in the last 24 hours.", snap.mailLimitHits24h);
  for (const [source, n] of Object.entries(snap.errorsBySource)) w.gauge("panel_errors_open", "Open error groups in the error overview by source.", n, { source });
  if (!Object.keys(snap.errorsBySource).length) w.gauge("panel_errors_open", "Open error groups in the error overview by source.", 0, { source: "none" });
  w.gauge("panel_uptime_checks", "Enabled uptime checks.", snap.uptimeChecks);
  w.gauge("panel_uptime_checks_down", "Enabled uptime checks that are down.", snap.uptimeDown);
  writeProcedures(w);
  return w.toString();
}

// ---------- instellingen /api/metrics ----------

export const METRICS_KEY = "metrics";
interface MetricsStored {
  enabled: boolean;
  allowLocal: boolean;
  tokenHash: string | null;
  tokenHint: string | null;
  tokenCreatedAt: string | null;
}
const DEFAULTS: MetricsStored = { enabled: true, allowLocal: true, tokenHash: null, tokenHint: null, tokenCreatedAt: null };

export async function getMetricsStored(): Promise<MetricsStored> {
  const [r] = await getDb().select().from(schema.settings).where(eq(schema.settings.key, METRICS_KEY));
  const v = (r?.value ?? {}) as Partial<MetricsStored>;
  return { ...DEFAULTS, ...v };
}

async function putMetrics(v: MetricsStored): Promise<void> {
  await getDb()
    .insert(schema.settings)
    .values({ key: METRICS_KEY, value: v })
    .onConflictDoUpdate({ target: schema.settings.key, set: { value: v, updatedAt: new Date() } });
}

const view = (v: MetricsStored) => ({ enabled: v.enabled, allowLocal: v.allowLocal, tokenSet: !!v.tokenHash, tokenHint: v.tokenHint, tokenCreatedAt: v.tokenCreatedAt ? new Date(v.tokenCreatedAt) : null });

export function monitoringAdmin(deps: { logActivity: (o: { action: string; userId: number; metadata?: Record<string, unknown>; ip?: string | null }) => Promise<unknown>; newToken: () => { token: string; hash: string } }): Implementation["admin"]["monitoring"] {
  return {
    overview: ({ input }) => overview(input.range),
    metricsSettings: async () => view(await getMetricsStored()),
    setMetricsSettings: async ({ input, ctx }) => {
      const v = { ...(await getMetricsStored()), enabled: input.enabled, allowLocal: input.allowLocal };
      await putMetrics(v);
      await deps.logActivity({ action: "admin.metrics.settings", userId: ctx.session!.userId, metadata: { enabled: v.enabled, allowLocal: v.allowLocal }, ip: ctx.ip });
      return view(v);
    },
    regenerateMetricsToken: async ({ ctx }) => {
      const { token, hash } = deps.newToken();
      await putMetrics({ ...(await getMetricsStored()), tokenHash: hash, tokenHint: token.slice(0, 7), tokenCreatedAt: new Date().toISOString() });
      await deps.logActivity({ action: "admin.metrics.token", userId: ctx.session!.userId, ip: ctx.ip });
      return { token };
    },
    clearMetricsToken: async ({ ctx }) => {
      const v = { ...(await getMetricsStored()), tokenHash: null, tokenHint: null, tokenCreatedAt: null };
      await putMetrics(v);
      await deps.logActivity({ action: "admin.metrics.token_cleared", userId: ctx.session!.userId, ip: ctx.ip });
      return view(v);
    },
  };
}
