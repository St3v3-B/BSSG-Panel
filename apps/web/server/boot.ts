/**
 * Opstarttaken van het panel, aangeroepen vanuit instrumentation.ts. Eigenaar: panel-api.
 * Idempotent: veilig om bij elke start (en meerdere keren per proces) te draaien.
 *
 * 1. env valideren (test-login op een echt domein → weigeren te starten)
 * 2. migraties
 * 3. OWNER_DISCORD_ID in admin_discord_ids (als gezet)
 * 4. lokale node upserten (is_local, fqdn = NODE_DOMAIN, token_hash = sha256(NODE_TOKEN), poorten)
 * 4b. lokale MariaDB als database-host `local` (als MARIADB_ROOT_PASSWORD gezet is)
 * 4b2. leesrol mail_reader voor Postfix/Dovecot (als MAIL_DB_PASSWORD gezet is)
 * 4c. NPM_URL/NPM_EMAIL/NPM_PASSWORD (panel-machine achter Nginx Proxy Manager) één keer naar de lokale node
 * 5. standaardinstellingen
 * 6. Ed25519-sleutelpaar voor browser-JWT's
 * 6b. installatiewizard: setup-modus bepalen, setup-code maken en loggen (server/setup/state.ts)
 * 7. templates uit TEMPLATES_DIR
 */
import { runMigrations } from "@panel/db/migrate";
import { eq, sql } from "drizzle-orm";
import { getDb, schema } from "./db";
import { EnvError, getEnv } from "./env";
import { encrypt, sha256 } from "./lib/crypto";
import { ensureSigningKey } from "./lib/jwt";
import { startBot } from "./bot/gateway";
import { startNodeMonitor } from "./node-cache";
import { startTunnels } from "./pma-tunnel";
import { startScheduler } from "./scheduler";
import { ensureSettingDefaults } from "./settings";
import { loadTemplatesFromDir } from "./templates";
import { seedLocalNpm } from "./npm";
import { getDiscordConfig } from "./setup/discord-config";
import { initSetup } from "./setup/state";

const g = globalThis as unknown as { __panelBoot?: Promise<void> };

export async function upsertLocalNode(): Promise<number> {
  const env = getEnv();
  const db = getDb();
  const values = {
    fqdn: env.NODE_DOMAIN,
    tokenHash: sha256(env.NODE_TOKEN),
    daemonPort: env.DAEMON_PORT,
    sftpPort: env.SFTP_PORT,
  };
  return db.transaction(async (tx) => {
    const [local] = await tx.select({ id: schema.nodes.id }).from(schema.nodes).where(eq(schema.nodes.isLocal, true)).for("update");
    if (local) {
      await tx.update(schema.nodes).set(values).where(eq(schema.nodes.id, local.id));
      return local.id;
    }
    const name = env.NODE_DOMAIN.split(".")[0] || "local";
    const [row] = await tx
      .insert(schema.nodes)
      .values({ ...values, name, isLocal: true })
      .onConflictDoUpdate({ target: schema.nodes.isLocal, targetWhere: eq(schema.nodes.isLocal, true), set: values })
      .returning({ id: schema.nodes.id });
    return row!.id;
  });
}

/** Lokale MariaDB als database-host `local` (host = MARIADB_CONTAINER, zoals sites hem zien), als die er nog niet is. */
export async function ensureLocalDatabaseHost(nodeId: number): Promise<void> {
  const env = getEnv();
  if (!env.MARIADB_ROOT_PASSWORD) return;
  const db = getDb();
  await db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(4242001)`);
    const [have] = await tx.select({ id: schema.databaseHosts.id }).from(schema.databaseHosts).where(eq(schema.databaseHosts.name, "local"));
    if (have) return;
    await tx.insert(schema.databaseHosts).values({ name: "local", host: env.MARIADB_CONTAINER, port: 3306, adminUser: "root", adminPasswordEnc: encrypt(env.MARIADB_ROOT_PASSWORD!), nodeId });
  });
}

/** Views waar de leesrol `mail_reader` (Postfix/Dovecot) SELECT op krijgt; verder niets. */
export const MAIL_READER_VIEWS = ["v_domains", "v_mailboxes", "v_aliases", "v_senders", "v_display_names", "v_send_blocked", "v_ip_blocks", "v_import_logins"] as const;
/** Functies waar mail_reader EXECUTE op krijgt (SECURITY DEFINER, zie de migratie): app-wachtwoorden voor Dovecot. */
export const MAIL_READER_FUNCTIONS = ["app_password_auth(text, text, text)"] as const;

/**
 * Leesrol voor de mailstack (alleen als MAIL_DB_PASSWORD gezet is): aanmaken of wachtwoord bijwerken, USAGE op
 * schema `mail`, SELECT op de views en EXECUTE op mail.app_password_auth. Een view leest met de rechten van zijn eigenaar, dus de tabellen
 * zelf blijven voor mail_reader dicht.
 */
export async function ensureMailReader(): Promise<boolean> {
  const pw = getEnv().MAIL_DB_PASSWORD;
  if (!pw) return false;
  await getDb().transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(4242002)`);
    const exists = await tx.execute(sql`select 1 from pg_roles where rolname = 'mail_reader'`);
    if (!exists.length) await tx.execute(sql.raw("create role mail_reader login"));
    // Postgres quote het wachtwoord zelf (%L), daarna pas uitvoeren.
    const [stmt] = (await tx.execute(sql`select format('alter role mail_reader with login nosuperuser nocreatedb nocreaterole noinherit noreplication password %L', ${pw}::text) as q`)) as unknown as Array<{ q: string }>;
    await tx.execute(sql.raw(stmt!.q));
    await tx.execute(sql.raw("grant usage on schema mail to mail_reader"));
    await tx.execute(sql.raw(`grant select on ${MAIL_READER_VIEWS.map((v) => `mail.${v}`).join(", ")} to mail_reader`));
    for (const f of MAIL_READER_FUNCTIONS) await tx.execute(sql.raw(`grant execute on function mail.${f} to mail_reader`));
  });
  return true;
}

/** Verse installatie: de wizard is nog nooit voltooid en er zijn geen servers. */
async function isFreshInstall(): Promise<boolean> {
  const db = getDb();
  const [done] = await db.select().from(schema.settings).where(eq(schema.settings.key, "setup_completed"));
  if (done?.value === true) return false;
  const [srv] = await db.select({ id: schema.servers.id }).from(schema.servers).limit(1);
  return !srv;
}

async function runBoot(): Promise<void> {
  const env = getEnv();
  await runMigrations(env.DATABASE_URL);
  const db = getDb();
  if (env.OWNER_DISCORD_ID) await db.insert(schema.adminDiscordIds).values({ discordId: env.OWNER_DISCORD_ID }).onConflictDoNothing();
  const localNodeId = await upsertLocalNode();
  await ensureLocalDatabaseHost(localNodeId);
  await ensureMailReader().catch((e) => console.warn(`[boot] mail_reader role not set up: ${e instanceof Error ? e.message : e}`));
  // Eigen DNS (docs/dns.md): database pdns, de primaire in dns_nameservers en de catalog zone, als het aan staat.
  await import("./dns/router").then((m) => m.bootDns()).catch((e) => console.warn(`[boot] own DNS not set up: ${e instanceof Error ? e.message : e}`));
  if (await seedLocalNpm(localNodeId).catch((e) => (console.warn(`[boot] NPM settings from panel.env not applied: ${e instanceof Error ? e.message : e}`), false))) {
    console.info("[boot] Nginx Proxy Manager settings from panel.env applied to the local node");
  }
  await ensureSettingDefaults();
  await ensureSigningKey();
  // Checklist na installatie (Systeemstatus): banner alleen na een verse installatie (vóór initSetup, dat de vlag zet).
  await import("./system-status")
    .then((m) => m.initChecklist(isFreshInstall))
    .catch((e) => console.warn(`[boot] system checklist: ${e instanceof Error ? e.message : e}`));
  // Installatiewizard: bestaande installatie → voltooid; anders een nieuwe setup-code in de log.
  await initSetup();
  const t = await loadTemplatesFromDir(env.TEMPLATES_DIR);
  for (const e of t.errors) console.warn(`[boot] template overgeslagen: ${e}`);
  if (t.inserted.length || t.updated.length) console.info(`[boot] templates nieuw: ${t.inserted.join(", ") || "-"}; bijgewerkt: ${t.updated.join(", ") || "-"}`);
  // Tests starten de tikker zelf (tick()); in het echte proces draait hij op de achtergrond.
  if (!process.env.VITEST) {
    startScheduler();
    startNodeMonitor();
    // Evacuaties die liepen toen het panel stopte: afsluiten wat onderbroken is, de rest hervatten.
    void import("./routers/maintenance").then((m) => m.resumeEvacuations()).catch((e) => console.error("[boot] evacuations:", e));
    void import("./importer/router").then((m) => m.resumeImports()).catch((e) => console.error("[boot] import:", e));
    // Bot-token uit de instellingen (wizard) of panel.env; zonder token of bij een fout blijft het panel gewoon draaien.
    void getDiscordConfig().then((c) => startBot(c.botToken ?? undefined)).catch((e) => console.error("[boot] bot:", e));
    // phpMyAdmin: tunnels naar de MariaDB van remote nodes, zodat bestaande sessies na een herstart blijven werken.
    if (env.PMA_SHARED_SECRET) void startTunnels().catch((e) => console.error("[boot] pma tunnels:", e));
  }
  if (env.PANEL_INSECURE_TEST_LOGIN) console.warn("[boot] PANEL_INSECURE_TEST_LOGIN is enabled (tests only)");
}

export async function boot(): Promise<void> {
  try {
    await ensureBooted();
  } catch (e) {
    // Onder Next: niet half opstarten met een foute configuratie.
    if (process.env.NEXT_RUNTIME === "nodejs" && e instanceof EnvError) {
      console.error(`[boot] ${e.message}`);
      process.exit(1);
    }
    throw e;
  }
}

/** Draait boot één keer per proces; latere aanroepen wachten op dezelfde belofte. */
export function ensureBooted(): Promise<void> {
  g.__panelBoot ??= runBoot().catch((e) => {
    g.__panelBoot = undefined; // volgende aanroep probeert opnieuw
    throw e;
  });
  return g.__panelBoot;
}

/** Alleen voor tests. */
export function resetBoot(): void {
  g.__panelBoot = undefined;
}
