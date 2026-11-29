#!/usr/bin/env node
// Vat de pg_stat_statements-dumps van de testsuite samen (zie apps/web/server/test/docker-pg.ts):
//   PANEL_PGSS_OUT=/tmp/pgss.jsonl pnpm --filter @panel/web test
//   node scripts/pgss-report.mjs /tmp/pgss.jsonl [aantal]
// Toont de queries met de hoogste totale tijd, de hoogste gemiddelde tijd en de meeste aanroepen (opgeteld over
// alle testdatabases). Migraties, DDL en de dump zelf tellen niet mee.
import { readFileSync } from "node:fs";

const [file, nArg] = process.argv.slice(2);
if (!file) {
  console.error("gebruik: node scripts/pgss-report.mjs <pgss.jsonl> [aantal]");
  process.exit(2);
}
const n = Number(nArg ?? 20);
const agg = new Map();
for (const line of readFileSync(file, "utf8").split("\n")) {
  if (!line.trim()) continue;
  for (const r of JSON.parse(line).rows) {
    const q = r.query.replace(/\s+/g, " ").trim();
    if (/^(create|alter|drop|comment|set|begin|commit|rollback|select coalesce\(json_agg|create extension|truncate|lock|savepoint|release)/i.test(q)) continue;
    if (/drizzle\.__drizzle_migrations|pg_catalog|information_schema|pg_stat_statements|^--|^\/\*/i.test(q)) continue;
    const a = agg.get(q) ?? { q, calls: 0, total: 0, max: 0, rows: 0, blks: 0 };
    a.calls += r.calls;
    a.total += r.total_exec_time;
    a.max = Math.max(a.max, r.max_exec_time);
    a.rows += r.rows;
    a.blks += r.blks;
    agg.set(q, a);
  }
}
const all = [...agg.values()];
const fmt = (a) => `${a.total.toFixed(1).padStart(9)} ms  ${String(a.calls).padStart(7)}x  gem ${(a.total / a.calls).toFixed(3).padStart(8)} ms  max ${a.max.toFixed(1).padStart(7)} ms  rijen/x ${(a.rows / a.calls).toFixed(1).padStart(7)}  ${a.q.slice(0, 220)}`;
const show = (title, list) => {
  console.log(`\n## ${title}`);
  for (const a of list.slice(0, n)) console.log(fmt(a));
};
console.log(`${all.length} verschillende queries, ${all.reduce((s, a) => s + a.calls, 0)} aanroepen, ${all.reduce((s, a) => s + a.total, 0).toFixed(0)} ms totaal`);
show("hoogste totale tijd", [...all].sort((a, b) => b.total - a.total));
show("hoogste gemiddelde tijd (>= 5 aanroepen)", all.filter((a) => a.calls >= 5).sort((a, b) => b.total / b.calls - a.total / a.calls));
show("meeste aanroepen", [...all].sort((a, b) => b.calls - a.calls));
