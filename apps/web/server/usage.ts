/**
 * Verbruiksoverzicht per gebruiker (usage.mine, admin.usage.*): CPU, RAM, schijf en backupopslag van de servers
 * waarvan de gebruiker **eigenaar** is (subuser-servers tellen niet mee: die verbruikt de eigenaar).
 *
 * - CPU/RAM/schijf komen uit de bestaande verbruiksgeschiedenis (`server_stats`, ./stats-history): per stap het
 *   gemiddelde per server, opgeteld over de servers. Geen nieuwe metingen.
 * - Backupopslag: nu = som van voltooide backups (volledig: size_bytes; incrementeel: added_bytes, wat restic echt
 *   toevoegt). Trend: één momentopname per gebruiker per dag (`usage_daily`, 90 dagen bewaard, `usageTick`).
 */
import type { UsageRange, UsageReport, UsageServer, UserUsageRow } from "@panel/api";
import { TRPCError } from "@trpc/server";
import { and, eq, gte, inArray, lt, sql } from "drizzle-orm";
import { getDb, schema } from "./db";
import { liveViews, fetchServers, userPublic } from "./servers-data";
import { HOUR, MINUTE, QUARTER } from "./stats-history";

const D = 86_400_000;
const MB = 1024 * 1024;
export const USAGE_KEEP_DAYS = 90;

export const USAGE_RANGES: Record<UsageRange, { spanS: number; stepS: number; resolution: number; days: number }> = {
  "24h": { spanS: 86_400, stepS: 1800, resolution: MINUTE, days: 1 },
  "7d": { spanS: 7 * 86_400, stepS: 3 * 3600, resolution: QUARTER, days: 7 },
  "30d": { spanS: 30 * 86_400, stepS: 12 * 3600, resolution: HOUR, days: 30 },
};

const floorTo = (ms: number, stepS: number) => Math.floor(ms / (stepS * 1000)) * stepS * 1000;
const num = (v: unknown): number | null => (v === null || v === undefined ? null : Number(v));

/** Opslag die een backup echt inneemt. */
const BACKUP_BYTES = sql`CASE WHEN ${schema.backups.kind} = 'incremental' THEN coalesce(${schema.backups.addedBytes}, 0) ELSE coalesce(${schema.backups.sizeBytes}, 0) END`;

/** Backupopslag per server (alleen voltooide backups). */
async function backupBytesByServer(serverIds: number[]): Promise<Map<number, { bytes: number; count: number }>> {
  const out = new Map<number, { bytes: number; count: number }>();
  if (!serverIds.length) return out;
  const rows = await getDb()
    .select({ id: schema.backups.serverId, bytes: sql<string>`sum(${BACKUP_BYTES})`, n: sql<number>`count(*)::int` })
    .from(schema.backups)
    .where(and(inArray(schema.backups.serverId, serverIds), eq(schema.backups.status, "completed")))
    .groupBy(schema.backups.serverId);
  for (const r of rows) out.set(r.id, { bytes: Number(r.bytes ?? 0), count: r.n });
  return out;
}

const idArray = (ids: number[]) => sql.raw(`ARRAY[${ids.map(Number).join(",") || "0"}]::int[]`);

export async function usageReport(userId: number, range: UsageRange, now = new Date()): Promise<UsageReport> {
  const db = getDb();
  const [u] = await db.select().from(schema.users).where(eq(schema.users.id, userId));
  if (!u) throw new TRPCError({ code: "NOT_FOUND", message: "USER_NOT_FOUND" });
  const { spanS, stepS, resolution, days } = USAGE_RANGES[range];
  const end = floorTo(now.getTime(), stepS) + stepS * 1000;
  const from = end - spanS * 1000;
  const bundles = await fetchServers(eq(schema.servers.ownerId, userId));
  const ids = bundles.map((b) => b.server.id);
  const fromIso = new Date(from).toISOString();
  const endIso = new Date(end).toISOString();

  const [series, perServer, backups, live, daily] = await Promise.all([
    ids.length
      ? db.execute<Record<string, unknown>>(sql`
          SELECT t, sum(cpu) AS cpu, sum(mem) AS mem, sum(disk) AS disk FROM (
            SELECT server_id, extract(epoch FROM b) * 1000 AS t,
              sum(cpu_pct::float8 * samples) / sum(samples) AS cpu,
              sum(memory_bytes::float8 * samples) / sum(samples) AS mem,
              (array_agg(disk_bytes ORDER BY bucket DESC))[1] AS disk
            FROM (
              SELECT *, date_bin(make_interval(secs => ${stepS}::int), bucket, TIMESTAMPTZ '1970-01-01 00:00:00+00') AS b
              FROM server_stats
              WHERE server_id = ANY(${idArray(ids)}) AND resolution = ${resolution}::int
                AND bucket >= ${fromIso}::timestamptz AND bucket < ${endIso}::timestamptz
            ) src GROUP BY server_id, b
          ) per GROUP BY t`)
      : Promise.resolve([] as Record<string, unknown>[]),
    ids.length
      ? db.execute<Record<string, unknown>>(sql`
          SELECT server_id,
            sum(cpu_pct::float8 * samples) / sum(samples) AS cpu_avg, max(cpu_max_pct) AS cpu_max,
            sum(memory_bytes::float8 * samples) / sum(samples) AS mem_avg, max(memory_max_bytes) AS mem_max,
            (array_agg(disk_bytes ORDER BY bucket DESC))[1] AS disk
          FROM server_stats
          WHERE server_id = ANY(${idArray(ids)}) AND resolution = ${resolution}::int
            AND bucket >= ${fromIso}::timestamptz AND bucket < ${endIso}::timestamptz
          GROUP BY server_id`)
      : Promise.resolve([] as Record<string, unknown>[]),
    backupBytesByServer(ids),
    liveViews(bundles),
    db
      .select({ day: schema.usageDaily.day, bytes: schema.usageDaily.backupBytes })
      .from(schema.usageDaily)
      .where(and(eq(schema.usageDaily.userId, userId), gte(schema.usageDaily.day, new Date(floorTo(now.getTime(), 86_400) - days * D)), lt(schema.usageDaily.day, new Date(end))))
      .orderBy(schema.usageDaily.day),
  ]);

  const byT = new Map<number, Record<string, unknown>>();
  for (const r of series as Iterable<Record<string, unknown>>) byT.set(Math.round(Number(r.t)), r);
  const points = [];
  for (let t = from; t < end; t += stepS * 1000) {
    const r = byT.get(t);
    points.push({ t: new Date(t), cpuPct: num(r?.cpu), memoryBytes: r ? Math.round(Number(r.mem)) : null, diskBytes: r ? Math.round(Number(r.disk)) : null });
  }
  const stat = new Map<number, Record<string, unknown>>();
  for (const r of perServer as Iterable<Record<string, unknown>>) stat.set(Number(r.server_id), r);
  const servers: UsageServer[] = bundles.map((b) => {
    const r = stat.get(b.server.id);
    const bk = backups.get(b.server.id);
    return {
      uuid: b.server.uuid,
      name: b.server.name,
      type: b.server.type,
      status: live.get(b.server.uuid)?.status ?? b.server.status,
      cpuAvgPct: num(r?.cpu_avg),
      cpuMaxPct: num(r?.cpu_max),
      memoryAvgBytes: r ? Math.round(Number(r.mem_avg)) : null,
      memoryMaxBytes: num(r?.mem_max),
      diskBytes: num(r?.disk),
      backupBytes: bk?.bytes ?? 0,
      backupCount: bk?.count ?? 0,
      cpuLimitPct: b.server.cpuPct,
      memoryLimitBytes: b.server.ramMb * MB,
      diskLimitBytes: b.server.diskMb * MB,
    };
  });
  const sumOrNull = (xs: (number | null)[]) => (xs.some((x) => x !== null) ? xs.reduce<number>((a, x) => a + (x ?? 0), 0) : null);
  const backupBytes = servers.reduce((a, x) => a + x.backupBytes, 0);
  // Trend: opgeslagen dagen plus vandaag (live).
  const today = new Date(floorTo(now.getTime(), 86_400));
  const backupPoints = daily.filter((d) => d.day.getTime() !== today.getTime()).map((d) => ({ t: d.day, bytes: d.bytes }));
  backupPoints.push({ t: today, bytes: backupBytes });
  return {
    range,
    stepSeconds: stepS,
    from: new Date(from),
    to: new Date(end),
    user: userPublic(u),
    totals: {
      servers: servers.length,
      cpuAvgPct: sumOrNull(servers.map((x) => x.cpuAvgPct)),
      memoryAvgBytes: sumOrNull(servers.map((x) => x.memoryAvgBytes)),
      diskBytes: sumOrNull(servers.map((x) => x.diskBytes)),
      backupBytes,
      cpuLimitPct: servers.reduce((a, x) => a + x.cpuLimitPct, 0),
      memoryLimitBytes: servers.reduce((a, x) => a + x.memoryLimitBytes, 0),
      diskLimitBytes: servers.reduce((a, x) => a + x.diskLimitBytes, 0),
    },
    points,
    backupPoints,
    servers,
  };
}

const SORT_SQL = { cpu: "cpu", memory: "mem", disk: "disk", backup: "backup", servers: "servers" } as const;

/** Gebruikers met minstens één eigen server, met hun totalen; gesorteerd (hoogste eerst), offset-cursor. */
export async function usageUsers(input: { range: UsageRange; sort: keyof typeof SORT_SQL; search?: string; cursor?: string | null; limit: number }, now = new Date()): Promise<{ items: UserUsageRow[]; nextCursor: string | null }> {
  const { spanS, resolution } = USAGE_RANGES[input.range];
  const fromIso = new Date(now.getTime() - spanS * 1000).toISOString();
  const offset = Math.max(0, Number(input.cursor ?? 0) || 0);
  const q = input.search?.trim() ? `%${input.search.trim().replace(/[\\%_]/g, (c) => `\\${c}`)}%` : null;
  const rows = await getDb().execute<Record<string, unknown>>(sql`
    WITH st AS (
      SELECT server_id,
        sum(cpu_pct::float8 * samples) / sum(samples) AS cpu,
        sum(memory_bytes::float8 * samples) / sum(samples) AS mem,
        (array_agg(disk_bytes ORDER BY bucket DESC))[1] AS disk
      FROM server_stats WHERE resolution = ${resolution}::int AND bucket >= ${fromIso}::timestamptz
      GROUP BY server_id
    ), bk AS (
      SELECT server_id, sum(${BACKUP_BYTES}) AS bytes FROM backups WHERE status = 'completed' GROUP BY server_id
    )
    SELECT u.id, u.discord_id, u.name, u.avatar_url, count(s.id)::int AS servers,
      sum(st.cpu) AS cpu, sum(st.mem) AS mem, sum(st.disk) AS disk, coalesce(sum(bk.bytes), 0) AS backup
    FROM users u
    JOIN servers s ON s.owner_id = u.id
    LEFT JOIN st ON st.server_id = s.id
    LEFT JOIN bk ON bk.server_id = s.id
    WHERE ${q === null ? sql`true` : sql`(u.name ILIKE ${q} OR u.discord_id ILIKE ${q})`}
    GROUP BY u.id
    ORDER BY ${sql.raw(SORT_SQL[input.sort])} DESC NULLS LAST, u.id
    LIMIT ${input.limit + 1}::int OFFSET ${offset}::int`);
  const list = [...(rows as Iterable<Record<string, unknown>>)];
  const items = list.slice(0, input.limit).map((r) => ({
    user: userPublic({ id: Number(r.id), discordId: (r.discord_id as string | null) ?? null, name: (r.name as string | null) ?? null, avatarUrl: (r.avatar_url as string | null) ?? null }),
    servers: Number(r.servers),
    cpuAvgPct: num(r.cpu),
    memoryAvgBytes: r.mem === null ? null : Math.round(Number(r.mem)),
    diskBytes: num(r.disk),
    backupBytes: Number(r.backup ?? 0),
  }));
  return { items, nextCursor: list.length > input.limit ? String(offset + input.limit) : null };
}

/** Dagelijkse momentopname van de backupopslag per gebruiker; opruimen na USAGE_KEEP_DAYS. Hooguit eens per uur. */
let lastSnapshot = 0;
export async function usageTick(now = new Date()): Promise<number> {
  if (now.getTime() - lastSnapshot < 3_600_000) return 0;
  lastSnapshot = now.getTime();
  const db = getDb();
  const day = new Date(floorTo(now.getTime(), 86_400));
  const r = await db.execute(sql`
    INSERT INTO usage_daily (user_id, day, backup_bytes)
    SELECT s.owner_id, ${day.toISOString()}::timestamptz, coalesce(sum(${BACKUP_BYTES}), 0)
    FROM servers s LEFT JOIN backups ON backups.server_id = s.id AND backups.status = 'completed'
    GROUP BY s.owner_id
    ON CONFLICT (user_id, day) DO UPDATE SET backup_bytes = excluded.backup_bytes`);
  await db.delete(schema.usageDaily).where(lt(schema.usageDaily.day, new Date(day.getTime() - USAGE_KEEP_DAYS * D)));
  return (r as unknown as { count?: number }).count ?? 0;
}

/** Alleen tests. */
export const resetUsageTick = () => void (lastSnapshot = 0);
