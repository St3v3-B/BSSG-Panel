/**
 * Pomp voor het realtime-kanaal: draait alleen zolang er verbindingen zijn en vervangt het pollen per browser door
 * één bron per panelproces.
 * - Statistieken (elke STATS_EVERY_MS): per node één `GET /api/stats` (zoals de meetronde) → `server.stats` per server,
 *   alleen naar wie console.read heeft.
 * - Backups (elke BACKUP_EVERY_MS): servers met een lopende backup/herstel volgens de database → voortgang van de daemon
 *   → `backup.progress`; verandert de set lopende backups van een server, dan `backup.changed` (lijst verversen).
 */
import type { DaemonServerStats, WireBackupProgress } from "@panel/api";
import { eq, inArray } from "drizzle-orm";
import { daemonFor } from "../daemon";
import { getDb, schema } from "../db";
import { defaultFetcher, type NodeStatsFetcher } from "../stats-history";
import { onSubscribers, publish, subscriberCount } from "./bus";

export const STATS_EVERY_MS = 10_000;
export const BACKUP_EVERY_MS = 2_000;
const ACTIVE = ["pending", "running", "restoring"] as const;

type NodeRow = typeof schema.nodes.$inferSelect;
type ProgressFetcher = (node: NodeRow, uuid: string) => Promise<WireBackupProgress | null>;

export const defaultProgress: ProgressFetcher = async (node, uuid) => {
  const p = await daemonFor(node).backupProgress(uuid).catch(() => null);
  if (!p) return null;
  return {
    backupId: p.backup_id,
    operation: p.operation,
    phase: p.phase,
    bytes: p.bytes,
    totalBytes: p.total_bytes,
    percent: Math.max(0, Math.min(100, p.percent)),
    etaSeconds: p.eta_seconds ?? null,
    startedAt: new Date(p.started_at).toISOString(),
    cancellable: p.cancellable,
  };
};

interface State {
  statsTimer: ReturnType<typeof setInterval> | null;
  backupTimer: ReturnType<typeof setInterval> | null;
  busyStats: boolean;
  busyBackups: boolean;
  /** uuid → lopende backup-ids (gesorteerd, als tekst). */
  active: Map<string, string>;
  fetchStats: NodeStatsFetcher;
  fetchProgress: ProgressFetcher;
  off: (() => void) | null;
}
const g = globalThis as unknown as { __panelRealtimePump?: State };
const st = (): State =>
  (g.__panelRealtimePump ??= { statsTimer: null, backupTimer: null, busyStats: false, busyBackups: false, active: new Map(), fetchStats: defaultFetcher, fetchProgress: defaultProgress, off: null });

/** Eén statistiekronde: alle nodes parallel. Geeft het aantal gepubliceerde servers. */
export async function pumpStats(): Promise<number> {
  const s = st();
  const nodes = (await getDb().select().from(schema.nodes)).filter((n) => n.role !== "dns");
  const servers = await getDb().select({ uuid: schema.servers.uuid, nodeId: schema.servers.nodeId }).from(schema.servers);
  const nodeOf = new Map(servers.map((x) => [x.uuid, x.nodeId]));
  let n = 0;
  await Promise.all(
    nodes.map(async (node) => {
      let list: DaemonServerStats[] = [];
      try {
        list = await s.fetchStats(node);
      } catch {
        return; // onbereikbaar: niets te melden (de status komt via de node-monitor)
      }
      for (const x of list) {
        if (nodeOf.get(x.uuid) !== node.id) continue;
        publish(
          {
            type: "server.stats",
            uuid: x.uuid,
            stats: { cpuPct: x.cpu_pct, memoryBytes: x.memory_bytes, memoryLimitBytes: x.memory_limit_bytes, networkRxBytes: x.network_rx_bytes, networkTxBytes: x.network_tx_bytes, diskBytes: x.disk_bytes, diskLimitBytes: x.disk_limit_bytes, uptimeMs: x.uptime_ms },
          },
          { kind: "server", uuid: x.uuid, need: "console.read" },
        );
        n++;
      }
    }),
  );
  return n;
}

/** Eén backupronde. Geeft het aantal servers met een lopende backup. */
export async function pumpBackups(): Promise<number> {
  const s = st();
  const rows = await getDb()
    .select({ id: schema.backups.id, uuid: schema.servers.uuid, node: schema.nodes })
    .from(schema.backups)
    .innerJoin(schema.servers, eq(schema.servers.id, schema.backups.serverId))
    .innerJoin(schema.nodes, eq(schema.nodes.id, schema.servers.nodeId))
    .where(inArray(schema.backups.status, ACTIVE));
  const now = new Map<string, { ids: number[]; node: NodeRow }>();
  for (const r of rows) {
    const cur = now.get(r.uuid) ?? { ids: [], node: r.node };
    cur.ids.push(r.id);
    now.set(r.uuid, cur);
  }
  // Begonnen of klaar: de lijst opnieuw laten ophalen.
  for (const uuid of new Set([...s.active.keys(), ...now.keys()])) {
    const key = now.get(uuid)?.ids.sort((a, b) => a - b).join(",") ?? "";
    if ((s.active.get(uuid) ?? "") !== key) publish({ type: "backup.changed", uuid }, { kind: "server", uuid, need: "backup" });
    if (key) s.active.set(uuid, key);
    else s.active.delete(uuid);
  }
  await Promise.all(
    [...now].map(async ([uuid, { node }]) => {
      const progress = await s.fetchProgress(node, uuid).catch(() => null);
      publish({ type: "backup.progress", uuid, progress }, { kind: "server", uuid, need: "backup" });
    }),
  );
  return now.size;
}

function start(): void {
  const s = st();
  if (!s.statsTimer) {
    s.statsTimer = setInterval(() => {
      if (s.busyStats) return;
      s.busyStats = true;
      pumpStats()
        .catch((e) => console.error("[realtime] stats:", (e as Error).message))
        .finally(() => (s.busyStats = false));
    }, STATS_EVERY_MS);
    s.statsTimer.unref?.();
  }
  if (!s.backupTimer) {
    s.backupTimer = setInterval(() => {
      if (s.busyBackups) return;
      s.busyBackups = true;
      pumpBackups()
        .catch((e) => console.error("[realtime] backups:", (e as Error).message))
        .finally(() => (s.busyBackups = false));
    }, BACKUP_EVERY_MS);
    s.backupTimer.unref?.();
  }
}

function stop(): void {
  const s = st();
  if (s.statsTimer) clearInterval(s.statsTimer);
  if (s.backupTimer) clearInterval(s.backupTimer);
  s.statsTimer = s.backupTimer = null;
  s.active.clear();
}

/** Koppelt de pomp aan het aantal verbindingen (idempotent). */
export function ensurePump(): void {
  const s = st();
  if (s.off) return;
  s.off = onSubscribers((n) => (n > 0 ? start() : stop()));
  if (subscriberCount() > 0) start();
}

export function pumpRunning(): boolean {
  return !!st().statsTimer;
}

/** Alleen tests. */
export function setPumpFetchers(f: { stats?: NodeStatsFetcher; progress?: ProgressFetcher }): void {
  const s = st();
  if (f.stats) s.fetchStats = f.stats;
  if (f.progress) s.fetchProgress = f.progress;
}

/** Alleen tests. */
export function resetPump(): void {
  stop();
  st().off?.();
  g.__panelRealtimePump = undefined;
}
