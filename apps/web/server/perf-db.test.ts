/**
 * Databasemeting (alleen met PANEL_DB_BENCH=1; anders overgeslagen): een seed met realistische hoeveelheden
 * (300 servers van 100 gebruikers, 100k activiteitenregels, ~850k stats-rijen, 50k speelsessies, 30k
 * servergebeurtenissen, 20k meldingen) en dan de zware lees-procedures zoals de UI ze aanroept. Per procedure de
 * mediaan van 5 aanroepen, daarna de traagste statements uit pg_stat_statements en EXPLAIN (ANALYZE) van de
 * queries die de migratie met indexen moest verbeteren. Uitvoer op stdout (zie het rapport in de commit).
 *
 *   PANEL_DB_BENCH=1 PANEL_DB_BENCH_OUT=/tmp/db-bench.txt pnpm --filter @panel/web exec vitest run server/perf-db.test.ts
 */
import { appendFileSync } from "node:fs";
import { sql } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { getDb } from "./db";
import { fetchServers } from "./servers-data";
import { OWNER, useHarness, type TestUser } from "./test/harness";

const BENCH = process.env.PANEL_DB_BENCH === "1";
/** Aantal activiteitenregels (PANEL_DB_BENCH_ACTIVITY, standaard 100k). */
const ACTIVITY = Number(process.env.PANEL_DB_BENCH_ACTIVITY ?? 100_000);
/** Uitvoer: naar PANEL_DB_BENCH_OUT (bestand) of de console. */
const log = (...a: unknown[]) => {
  const line = a.map(String).join(" ") + "\n";
  if (process.env.PANEL_DB_BENCH_OUT) appendFileSync(process.env.PANEL_DB_BENCH_OUT, line);
  else log(line);
};
const h = useHarness();

const rows = async <T = Record<string, unknown>>(q: string): Promise<T[]> => (await getDb().execute(sql.raw(q))) as unknown as T[];

async function seed(nodeId: number, templateId: number) {
  const q = (s: string) => getDb().execute(sql.raw(s));
  await q(`insert into users (discord_id, name) select (300000000000000000 + g)::text, 'seed-' || g from generate_series(1, 100) g`);
  await q(`insert into servers (name, owner_id, node_id, template_id, type, cpu_pct, ram_mb, disk_mb, status)
    select 'srv-' || lpad(g::text, 4, '0'), (select id from users where name = 'seed-' || (1 + g % 100)), ${nodeId}, ${templateId}, 'game', 100, 1024, 4096, 'offline'
    from generate_series(1, 300) g`);
  await q(`insert into allocations (node_id, ip, port, server_id, is_primary)
    select ${nodeId}, '127.0.0.1', 20000 + row_number() over (order by s.id, k), s.id, k = 1 from servers s cross join generate_series(1, 2) k where s.name like 'srv-%'`);
  await q(`insert into subusers (server_id, user_id, permissions)
    select s.id, (select id from users where name = 'seed-' || (1 + (s.id * 7) % 100)), '[]'::jsonb from servers s where s.name like 'srv-%' and s.id % 3 = 0
    on conflict do nothing`).catch(() => {});
  await q(`insert into activity_log (user_id, server_id, action, metadata, ip, at)
    select u.id, case when g % 5 = 0 then null else s.id end,
      (array['server.power.start','server.power.stop','server.power.restart','server.files.write','server.backup.create','auth.login','server.console.command','server.crashed','admin.server.update','server.schedule.run'])[1 + g % 10],
      case when g % 5 = 0 then jsonb_build_object('serverUuid', s.uuid::text, 'serverName', s.name) else '{}'::jsonb end,
      '203.0.113.' || (g % 200), now() - (g % 129600) * interval '1 minute'
    from generate_series(1, ${ACTIVITY}) g
    join lateral (select id, uuid, name from servers where name = 'srv-' || lpad((1 + g % 300)::text, 4, '0')) s on true
    join lateral (select id from users where name = 'seed-' || (1 + g % 97)) u on true`);
  // Stats: 24 u per minuut, 7 d per kwartier, 30 d per uur, voor alle 300 servers.
  for (const [res, n] of [[60, 1440], [900, 672], [3600, 720]] as const) {
    await q(`insert into server_stats (server_id, resolution, bucket, samples, cpu_pct, cpu_max_pct, memory_bytes, memory_max_bytes, disk_bytes, rx_bytes_per_sec, tx_bytes_per_sec)
      select s.id, ${res}, date_trunc('minute', now()) - g * interval '${res} seconds', 1, random() * 100, random() * 100, (random() * 1e9)::bigint, 1073741824, (random() * 4e9)::bigint, random() * 1e5, random() * 1e5
      from servers s cross join generate_series(0, ${n - 1}) g where s.name like 'srv-%'`);
  }
  await q(`insert into player_sessions (server_id, name, joined_at, left_at, end_reason)
    select s.id, 'player' || (g % 400), now() - (g % 129600) * interval '1 minute', now() - (g % 129600) * interval '1 minute' + interval '37 minutes', 'leave'
    from generate_series(1, 50000) g join lateral (select id from servers where name = 'srv-' || lpad((1 + g % 300)::text, 4, '0')) s on true
    on conflict do nothing`);
  await q(`insert into server_events (server_id, kind, at)
    select s.id, (array['start','stop','sleep','wake'])[1 + g % 4], now() - (g % 129600) * interval '1 minute'
    from generate_series(1, 30000) g join lateral (select id from servers where name = 'srv-' || lpad((1 + g % 300)::text, 4, '0')) s on true`);
  await q(`insert into notifications (user_id, event, level, title, body, read_at, created_at)
    select u.id, 'server_crashed', 'error', 'Server gecrasht', 'tekst', case when g % 3 = 0 then null else now() end, now() - g * interval '1 minute'
    from generate_series(1, 20000) g join lateral (select id from users where name = 'seed-' || (1 + g % 100)) u on true`);
  // Template zo groot als een echte (paper.yaml ~7 KB YAML, installscript ~3 KB).
  await q(`update templates set source_yaml = repeat('# template-regel met wat tekst erin ', 200), install_script = repeat('echo install-stap; ', 150) where id = ${templateId}`);
  await q("analyze");
}

async function timeIt(fn: () => Promise<unknown>, n = 5): Promise<number> {
  const t: number[] = [];
  await fn(); // warm (plan-cache, verbinding)
  for (let i = 0; i < n; i++) {
    const s = performance.now();
    await fn();
    t.push(performance.now() - s);
  }
  return t.sort((a, b) => a - b)[Math.floor(n / 2)]!;
}

describe.skipIf(!BENCH)("databasemeting", () => {
  it("seed + zware lees-procedures", async () => {
    const admin: TestUser = await h.user({ discordId: OWNER, admin: true, totp: true });
    await seed(h.localNodeId, await h.templateId("testgame"));
    const [srv] = await rows<{ uuid: string; owner: string }>(`select s.uuid::text as uuid, u.discord_id as owner from servers s join users u on u.id = s.owner_id where s.name = 'srv-0150'`);
    const owner = await h.user({ discordId: srv!.owner });
    const [seedUser] = await rows<{ id: number }>(`select id from users where name = 'seed-40'`);
    const uuids = (await rows<{ uuid: string }>(`select uuid::text as uuid from servers where owner_id = ${owner.id} limit 50`)).map((r) => r.uuid);
    const counts = await rows(`select (select count(*) from servers) servers, (select count(*) from activity_log) activity, (select count(*) from server_stats) stats, (select count(*) from player_sessions) sessions, (select count(*) from server_events) events, (select count(*) from notifications) notifications`);
    log("seed:", JSON.stringify(counts[0]));

    await rows("select pg_stat_statements_reset()");
    const procs: Array<[string, () => Promise<unknown>]> = [
      ["servers.list (admin, all)", () => admin.api.servers.list({ all: true })],
      ["servers.list (eigenaar)", () => owner.api.servers.list()],
      ["  waarvan fetchServers(alle)", () => fetchServers(undefined)],
      ["admin.servers.list (pagina 50)", () => admin.api.admin.servers.list({ limit: 50 })],
      ["admin.servers.list (zoek)", () => admin.api.admin.servers.list({ limit: 50, search: "srv-01" })],
      ["admin.activity.search", () => admin.api.admin.activity.search({ limit: 50 })],
      ["admin.activity.search (server)", () => admin.api.admin.activity.search({ limit: 50, serverUuid: srv!.uuid })],
      ["admin.activity.search (gebruiker)", () => admin.api.admin.activity.search({ limit: 50, userId: seedUser!.id })],
      ["admin.activity.search (actie server.power)", () => admin.api.admin.activity.search({ limit: 50, action: "server.power" })],
      ["admin.activity.search (actie zeldzaam)", () => admin.api.admin.activity.search({ limit: 50, action: "auth.emergency_login" })],
      ["admin.dashboard", () => admin.api.admin.dashboard()],
      ["servers.activity", () => owner.api.servers.activity({ uuid: srv!.uuid, limit: 50 })],
      ["servers.statsHistory 1h", () => owner.api.servers.statsHistory({ uuid: srv!.uuid, range: "1h" })],
      ["servers.statsHistory 24h", () => owner.api.servers.statsHistory({ uuid: srv!.uuid, range: "24h" })],
      ["servers.statsHistory 7d", () => owner.api.servers.statsHistory({ uuid: srv!.uuid, range: "7d" })],
      ["servers.statsHistory 30d", () => owner.api.servers.statsHistory({ uuid: srv!.uuid, range: "30d" })],
      ["servers.statsSparklines (eigen servers)", () => owner.api.servers.statsSparklines({ uuids })],
      ["inbox.list", () => owner.api.inbox.list({ limit: 50 })],
      ["inbox.unreadCount", () => owner.api.inbox.unreadCount()],
    ];
    const out: string[] = [];
    for (const [name, fn] of procs) {
      try {
        out.push(`${(await timeIt(fn)).toFixed(1).padStart(8)} ms  ${name}`);
      } catch (e) {
        out.push(`  fout     ${name}: ${(e as Error).message.slice(0, 120)}`);
      }
    }
    log(`\nprocedures (mediaan van 5):\n${out.join("\n")}`);

    const top = await rows<{ query: string; calls: number; mean: number; total: number; rows: number }>(
      `select regexp_replace(query, '\\s+', ' ', 'g') as query, calls, round(mean_exec_time::numeric, 3)::float as mean, round(total_exec_time::numeric, 1)::float as total, rows
       from pg_stat_statements where query not ilike '%pg_stat_statements%' and query not ilike 'explain%' order by mean_exec_time desc limit 15`,
    );
    log(`\npg_stat_statements, hoogste gemiddelde tijd:\n${top.map((r) => `${String(r.mean).padStart(9)} ms gem  ${String(r.calls).padStart(4)}x  ${r.query.slice(0, 260)}`).join("\n")}`);

    // EXPLAIN (ANALYZE) van de queries waar de indexen voor zijn (zelfde vorm als activity-query.ts / admin.ts).
    const sid = (await rows<{ id: number }>(`select id from servers where uuid = '${srv!.uuid}'`))[0]!.id;
    const explain: Array<[string, string]> = [
      ["activity per server (OR serverUuid in metadata)", `select l.id from activity_log l left join users u on u.id = l.user_id left join servers s on s.id = l.server_id where (l.server_id = ${sid} or l.metadata->>'serverUuid' = '${srv!.uuid}') order by l.id desc limit 51`],
      ["activity per server, nieuwe vorm: tak server_id", `select l.id from activity_log l where l.server_id = ${sid} order by l.id desc limit 51`],
      ["activity per server, nieuwe vorm: tak metadata.serverUuid", `select l.id from activity_log l where l.metadata->>'serverUuid' = '${srv!.uuid}' order by l.id desc limit 51`],
      ["activity per server (servers.activity)", `select l.id from activity_log l where l.server_id = ${sid} order by l.id desc limit 51`],
      ["crashes van een server in een week (playerActivity.timeline)", `select at from activity_log where server_id = ${sid} and action = 'server.crashed' and at >= now() - interval '7 days' and at <= now() limit 2000`],
      ["activity per gebruiker", `select l.id from activity_log l where l.user_id = ${seedUser!.id} order by l.id desc limit 51`],
      ["activity per actie (prefix)", `select l.id from activity_log l where (l.action = 'server.power' or l.action like 'server.power.%') order by l.id desc limit 51`],
      ["activity per actie (zeldzaam)", `select l.id from activity_log l where (l.action = 'auth.emergency_login' or l.action like 'auth.emergency_login.%') order by l.id desc limit 51`],
    ];
    log(`\nindexen op activity_log:\n${(await rows<{ indexdef: string }>(`select indexdef from pg_indexes where tablename = 'activity_log' order by 1`)).map((r) => `  ${r.indexdef}`).join("\n")}`);
    for (const [name, q] of explain) {
      const plan = await rows<{ "QUERY PLAN": string }>(`explain (analyze, buffers, costs off, timing on) ${q}`);
      log(`\nEXPLAIN ANALYZE — ${name}:\n${plan.map((r) => `  ${r["QUERY PLAN"]}`).join("\n")}`);
    }
    // Foreign keys zonder index op de verwijzende kolom: elke delete/update van de ouder (server, gebruiker) scant dan
    // de hele kindtabel (ON DELETE CASCADE / SET NULL).
    const fks = await rows<{ tbl: string; col: string; ref: string }>(`
      select c.conrelid::regclass::text as tbl, a.attname as col, c.confrelid::regclass::text as ref
      from pg_constraint c join pg_attribute a on a.attrelid = c.conrelid and a.attnum = c.conkey[1]
      where c.contype = 'f' and array_length(c.conkey, 1) = 1
        and not exists (select 1 from pg_index i where i.indrelid = c.conrelid and i.indkey[0] = c.conkey[1])
      order by 3, 1`);
    log(`\nforeign keys zonder index (${fks.length}):\n${fks.map((f) => `  ${f.tbl}.${f.col} -> ${f.ref}`).join("\n")}`);
    // Server verwijderen (alle cascades en set-nulls), in een transactie die teruggedraaid wordt.
    const del = await timeIt(async () => {
      await getDb().transaction(async (tx) => {
        await tx.execute(sql.raw(`delete from servers where id = ${sid}`));
        tx.rollback();
      }).catch(() => {});
    });
    const delUser = await timeIt(async () => {
      await getDb().transaction(async (tx) => {
        await tx.execute(sql.raw(`delete from servers where owner_id = ${seedUser!.id}`));
        await tx.execute(sql.raw(`delete from subusers where user_id = ${seedUser!.id}`));
        await tx.execute(sql.raw(`delete from users where id = ${seedUser!.id}`));
        tx.rollback();
      }).catch(() => {});
    });
    log(`\ndelete server (rollback): ${del.toFixed(1)} ms; delete gebruiker met servers (rollback): ${delUser.toFixed(1)} ms`);
    expect(out.length).toBe(procs.length);
  }, 600_000);
});
