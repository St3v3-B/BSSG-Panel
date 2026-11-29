/**
 * Database `pdns` voor PowerDNS (gpgsql) op de Postgres van het panel: eigen gebruiker `pdns` (wachtwoord
 * PDNS_DB_PASSWORD, geen superuser), eigen database, en het schema van PowerDNS als het er nog niet staat.
 * Het panel verbindt als zijn eigen databasegebruiker (de superuser `panel` uit de compose-stack). Idempotent.
 */
import { createDb } from "@panel/db";
import { sql } from "drizzle-orm";
import { PDNS_PGSQL_SCHEMA } from "./pdns-schema";

type Client = { unsafe: (q: string) => Promise<unknown[]>; end: () => Promise<void> };
const clientOf = (db: ReturnType<typeof createDb>) => (db as unknown as { $client: Client }).$client;

/** URL met een andere database en (optioneel) gebruiker/wachtwoord. */
export function withDatabase(url: string, database: string, user?: { name: string; password: string }): string {
  const u = new URL(url);
  u.pathname = `/${database}`;
  if (user) {
    u.username = encodeURIComponent(user.name);
    u.password = encodeURIComponent(user.password);
  }
  return u.toString();
}

export async function ensurePdnsDatabase(adminUrl: string, password: string): Promise<{ created: boolean; schemaLoaded: boolean }> {
  if (!/^[A-Za-z0-9]{16,}$/.test(password)) throw new Error("PDNS_DB_PASSWORD must be at least 16 characters [A-Za-z0-9]");
  const admin = createDb(adminUrl);
  let created = false;
  try {
    await admin.transaction(async (tx) => {
      await tx.execute(sql`select pg_advisory_xact_lock(4242053)`);
      const role = await tx.execute(sql`select 1 from pg_roles where rolname = 'pdns'`);
      if (!role.length) await tx.execute(sql.raw("create role pdns login"));
      const [stmt] = (await tx.execute(sql`select format('alter role pdns with login nosuperuser nocreatedb nocreaterole noinherit noreplication password %L', ${password}::text) as q`)) as unknown as Array<{ q: string }>;
      await tx.execute(sql.raw(stmt!.q));
    });
    const dbs = await admin.execute(sql`select 1 from pg_database where datname = 'pdns'`);
    if (!dbs.length) {
      // CREATE DATABASE kan niet in een transactie.
      await clientOf(admin).unsafe("create database pdns owner pdns");
      created = true;
    }
    await clientOf(admin).unsafe("revoke all on database pdns from public");
  } finally {
    await clientOf(admin).end();
  }
  // Schema als de gebruiker pdns (dan is hij eigenaar van de tabellen).
  const own = createDb(withDatabase(adminUrl, "pdns", { name: "pdns", password }));
  let schemaLoaded = false;
  try {
    const t = await own.execute(sql`select 1 from information_schema.tables where table_schema = 'public' and table_name = 'domains'`);
    if (!t.length) {
      await clientOf(own).unsafe(PDNS_PGSQL_SCHEMA);
      schemaLoaded = true;
    }
  } finally {
    await clientOf(own).end();
  }
  // Na een terugzetting (panel-restore.sh, pg_dump --no-owner) zijn de tabellen van de superuser: pdns rechten geven.
  const fix = createDb(withDatabase(adminUrl, "pdns"));
  try {
    await clientOf(fix).unsafe("grant usage, create on schema public to pdns; grant all on all tables in schema public to pdns; grant all on all sequences in schema public to pdns");
  } finally {
    await clientOf(fix).end();
  }
  return { created, schemaLoaded };
}
