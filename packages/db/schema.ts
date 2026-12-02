/**
 * Datamodel van het panel (PostgreSQL 16). Eigenaar: orchestrator.
 * Kolomnamen zijn Engels (snake_case); de betekenis staat in docs/ontwerp.md, Datamodel.
 * Velden met suffix `_enc` zijn versleuteld met AES-256-GCM (PANEL_ENCRYPTION_KEY),
 * opgeslagen als tekst "v1:<iv b64>:<ciphertext+tag b64>".
 *
 * Wijzigen: schema aanpassen, dan `pnpm --filter @panel/db generate` voor een nieuwe migratie.
 */
import { sql } from "drizzle-orm";
import {
  bigint,
  boolean,
  check,
  doublePrecision,
  index,
  integer,
  jsonb,
  pgEnum,
  pgSchema,
  pgTable,
  primaryKey,
  real,
  text,
  timestamp,
  uniqueIndex,
  uuid,
  type AnyPgColumn,
} from "drizzle-orm/pg-core";

const ts = (name: string) => timestamp(name, { withTimezone: true, mode: "date" });
const createdAt = () => ts("created_at").notNull().defaultNow();
const pk = () => integer("id").primaryKey().generatedAlwaysAsIdentity();

export const serverType = pgEnum("server_type", ["game", "web"]);
export const serverStatus = pgEnum("server_status", [
  "installing",
  "install_failed",
  "offline",
  "starting",
  "online",
  "stopping",
  "disk_exceeded",
  "sleeping",
  "unknown",
]);
export const diskQuotaMode = pgEnum("disk_quota_mode", ["soft", "xfs"]);
export const sslStatus = pgEnum("ssl_status", ["pending", "dns_wrong", "issuing", "active", "failed"]);
export const dnsStatus = pgEnum("dns_status", ["unchecked", "missing", "wrong_ip", "cloudflare_proxy", "ok"]);
export const backupStatus = pgEnum("backup_status", ["pending", "running", "completed", "failed", "restoring"]);
export const scheduleAction = pgEnum("schedule_action", ["restart", "command", "backup", "exec"]);

// ---------- gebruikers en auth ----------

export const users = pgTable("users", {
  id: pk(),
  /** null voor het noodaccount en voor een admin uit de installatiewizard (alleen gebruikersnaam + wachtwoord) */
  discordId: text("discord_id").unique(),
  name: text("name"),
  avatarUrl: text("avatar_url"),
  totpSecretEnc: text("totp_secret_enc"),
  totpEnabled: boolean("totp_enabled").notNull().default(false),
  blocked: boolean("blocked").notNull().default(false),
  isEmergency: boolean("is_emergency").notNull().default(false),
  /** Argon2id; voor het noodaccount en voor de backup-login (login_username) */
  passwordHash: text("password_hash"),
  /** Backup-login: eigen loginnaam (kleine letters). null = backup-login uit (standaard). Nooit bij het noodaccount. */
  loginUsername: text("login_username").unique(),
  /** Laatste keer dat het backup-wachtwoord gezet is. */
  passwordSetAt: ts("password_set_at"),
  /** Het backup-wachtwoord is door een admin gegenereerd (en nog niet door de gebruiker zelf veranderd). */
  passwordSetByAdmin: boolean("password_set_by_admin").notNull().default(false),
  createdAt: createdAt(),
  lastLoginAt: ts("last_login_at"),
  /** Discord-webhook voor eigen meldingen (versleuteld; bevat het token in de URL) */
  discordWebhookEnc: text("discord_webhook_enc"),
  /** Geverifieerd e-mailadres voor meldingen (null = geen) */
  email: text("email"),
  emailVerifiedAt: ts("email_verified_at"),
  /** Kanalen per gebeurtenis: {server_crashed: {panel, discord, email}, ...}; ontbrekende sleutels = standaard */
  notificationPrefs: jsonb("notification_prefs").$type<Record<string, { panel: boolean; discord: boolean; email: boolean; push?: boolean }>>().notNull().default({}),
  /**
   * Admin uit de installatiewizard (/setup; met het Discord-ID van de eigenaar). Admin-schap = deze vlag óf discord_id in
   * admin_discord_ids (OWNER_DISCORD_ID blijft daar werken); voor het admin-niveau blijft TOTP verplicht.
   */
  isAdmin: boolean("is_admin").notNull().default(false),
  /**
   * Tijdelijk wachtwoord van een admin (Beheer › Gebruikers): de gebruiker moet het eerst zelf wijzigen
   * (auth.changeRequiredPassword); tot dan werken alleen `pending`-procedures.
   */
  passwordChangeRequired: boolean("password_change_required").notNull().default(false),
  /**
   * Eigen DNS: eigen limiet voor het aantal zones van een admin (Beheer › Gebruikers › gebruiker). null = geen eigen
   * instelling (dan de pakketten en de globale instelling `dns_access`), 0 = geen toegang. Admins: altijd, zonder limiet.
   * Zie apps/web/server/dns/quota.ts en docs/dns.md.
   */
  maxDnsZones: integer("max_dns_zones"),
  /**
   * "Niet meer vragen" bij de vraag na het inloggen om de andere inlogmethode te koppelen (Discord of gebruikersnaam +
   * wachtwoord). null = wel vragen. Zie apps/web/server/login-methods.ts.
   */
  loginPromptDismissedAt: ts("login_prompt_dismissed_at"),
}, (t) => [
  // Geen check meer op "Discord of gebruikersnaam" (migratie 0061): een account met alleen passkeys mag ook. Dat er altijd
  // een inlogmethode overblijft, bewaakt de code bij ontkoppelen/uitzetten/verwijderen (server/login-methods.ts).
  uniqueIndex("users_one_emergency").on(t.isEmergency).where(sql`${t.isEmergency}`),
  check("users_login_username_not_emergency", sql`${t.loginUsername} is null or not ${t.isEmergency}`),
]);

/** Admin-schap via Discord-ID (naast users.is_admin voor admins zonder Discord). */
export const adminDiscordIds = pgTable("admin_discord_ids", {
  discordId: text("discord_id").primaryKey(),
  addedBy: integer("added_by").references(() => users.id, { onDelete: "set null" }),
  addedAt: ts("added_at").notNull().defaultNow(),
});

/**
 * Uitnodigingslinks voor accounts die een admin aanmaakt (of opnieuw uitnodigt): eenmalig en tijdsgebonden, alleen
 * de SHA-256 van het token. Met de link kiest de gebruiker zelf een wachtwoord (en zet een admin TOTP aan).
 */
export const userInvites = pgTable("user_invites", {
  id: pk(),
  userId: integer("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  tokenHash: text("token_hash").notNull().unique(),
  createdBy: integer("created_by").references(() => users.id, { onDelete: "set null" }),
  expiresAt: ts("expires_at").notNull(),
  usedAt: ts("used_at"),
  revokedAt: ts("revoked_at"),
  /** Adres waar de link heen ging; na het accepteren is dat adres geverifieerd. */
  emailedTo: text("emailed_to"),
  /** TOTP-secret dat de uitgenodigde admin op de uitnodigingspagina instelt (versleuteld), tot het accepteren. */
  totpSecretEnc: text("totp_secret_enc"),
  createdAt: createdAt(),
}, (t) => [index("user_invites_user_idx").on(t.userId)]);

export const sessions = pgTable("sessions", {
  id: uuid("id").primaryKey().defaultRandom(),
  userId: integer("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  /** SHA-256 van het cookie-token */
  tokenHash: text("token_hash").notNull().unique(),
  totpVerified: boolean("totp_verified").notNull().default(false),
  ip: text("ip"),
  userAgent: text("user_agent"),
  createdAt: createdAt(),
  /** Laatste gebruik (bijgewerkt hooguit eens per minuut); voor inactiviteits-timeout en de sessielijst */
  lastSeenAt: ts("last_seen_at").notNull().defaultNow(),
  /** Absolute levensduur */
  expiresAt: ts("expires_at").notNull(),
  /** "Later" bij de vraag om een inlogmethode te koppelen: in deze sessie niet meer vragen (bij een volgende login wel). */
  loginPromptSnoozedAt: ts("login_prompt_snoozed_at"),
}, (t) => [index("sessions_user_idx").on(t.userId)]);

/**
 * Eenmalige OAuth-states voor iets anders dan inloggen (nu alleen `link`: Discord koppelen aan het ingelogde account).
 * Alleen de SHA-256 van de state; gebonden aan de sessie die hem aanvroeg, kort geldig, `used_at` gevuld = verbruikt.
 */
export const oauthStates = pgTable("oauth_states", {
  id: pk(),
  tokenHash: text("token_hash").notNull().unique(),
  purpose: text("purpose", { enum: ["link"] }).notNull(),
  userId: integer("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  sessionId: uuid("session_id").notNull().references(() => sessions.id, { onDelete: "cascade" }),
  expiresAt: ts("expires_at").notNull(),
  usedAt: ts("used_at"),
  createdAt: createdAt(),
}, (t) => [index("oauth_states_user_idx").on(t.userId), check("oauth_states_purpose", sql`${t.purpose} in ('link')`)]);

/** Herstelcodes voor 2FA: alleen SHA-256 van de code; usedAt gevuld = verbruikt. */
export const recoveryCodes = pgTable("recovery_codes", {
  id: pk(),
  userId: integer("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  codeHash: text("code_hash").notNull(),
  usedAt: ts("used_at"),
  createdAt: createdAt(),
}, (t) => [index("recovery_codes_user_idx").on(t.userId)]);

/** Passkeys (WebAuthn-credentials). Nooit voor het noodaccount. */
export const passkeys = pgTable("passkeys", {
  id: pk(),
  userId: integer("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  /** Credential-ID (base64url), wereldwijd uniek */
  credentialId: text("credential_id").notNull().unique(),
  /** COSE-publieke sleutel (base64url) */
  publicKey: text("public_key").notNull(),
  /** signCount; moet bij elke login stijgen (tenzij de authenticator altijd 0 meldt) */
  counter: bigint("counter", { mode: "number" }).notNull().default(0),
  transports: jsonb("transports").$type<string[]>().notNull().default([]),
  /** WebAuthn user handle (base64url, willekeurig per gebruiker; gelijk voor al zijn passkeys) */
  userHandle: text("user_handle").notNull(),
  name: text("name").notNull(),
  aaguid: text("aaguid"),
  /** singleDevice | multiDevice */
  deviceType: text("device_type").notNull().default("singleDevice"),
  backedUp: boolean("backed_up").notNull().default(false),
  createdAt: createdAt(),
  lastUsedAt: ts("last_used_at"),
}, (t) => [index("passkeys_user_idx").on(t.userId)]);

/** Kortlevende, eenmalige WebAuthn-challenges (5 min). */
export const webauthnChallenges = pgTable("webauthn_challenges", {
  /** base64url-challenge zoals in clientDataJSON */
  challenge: text("challenge").primaryKey(),
  /** register | login | verify */
  purpose: text("purpose").notNull(),
  userId: integer("user_id").references(() => users.id, { onDelete: "cascade" }),
  sessionId: uuid("session_id").references(() => sessions.id, { onDelete: "cascade" }),
  expiresAt: ts("expires_at").notNull(),
  createdAt: createdAt(),
}, (t) => [index("webauthn_challenges_expires_idx").on(t.expiresAt)]);

export const apiKeys = pgTable("api_keys", {
  id: pk(),
  userId: integer("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  name: text("name").notNull(),
  prefix: text("prefix").notNull().unique(),
  /** SHA-256 van de volledige sleutel */
  hash: text("hash").notNull(),
  permissions: text("permissions").array().notNull().default(sql`'{}'::text[]`),
  /** Alleen deze servers (servers.id); leeg = alle servers van de gebruiker. */
  serverIds: integer("server_ids").array().notNull().default(sql`'{}'::integer[]`),
  lastUsedAt: ts("last_used_at"),
  expiresAt: ts("expires_at"),
  createdAt: createdAt(),
}, (t) => [index("api_keys_user_idx").on(t.userId)]);

// ---------- infrastructuur ----------

/**
 * Backuplocaties: S3 (endpoint/bucket/sleutels) of, met `kind`, SFTP, FTP(S) of SMB (host/poort/gebruiker/wachtwoord/
 * pad; SMB ook share en domein). Bij niet-S3 zijn de S3-kolommen leeg (sleutels: versleutelde lege string).
 */
export const s3Targets = pgTable("s3_targets", {
  id: pk(),
  name: text("name").notNull(),
  /** s3 | sftp | ftp | smb */
  kind: text("kind").notNull().default("s3"),
  endpoint: text("endpoint").notNull(),
  bucket: text("bucket").notNull(),
  region: text("region").notNull().default("us-east-1"),
  accessKeyEnc: text("access_key_enc").notNull(),
  secretKeyEnc: text("secret_key_enc").notNull(),
  pathStyle: boolean("path_style").notNull().default(true),
  host: text("host"),
  port: integer("port"),
  username: text("username"),
  passwordEnc: text("password_enc"),
  /** Basismap op de server (SMB: binnen de share). */
  path: text("path"),
  share: text("share"),
  domain: text("domain"),
  /** FTP: expliciete TLS (FTPS). */
  ftpTls: boolean("ftp_tls").notNull().default(false),
  /** SFTP: vastgelegde host-sleutel (authorized_keys-formaat), bij de eerste geslaagde test (trust on first use). */
  hostKey: text("host_key"),
  /** S3 Object Lock (WORM): null = uit, anders governance | compliance; nieuwe backups krijgen `object_lock_days` retentie. */
  objectLockMode: text("object_lock_mode"),
  objectLockDays: integer("object_lock_days").notNull().default(0),
  /** Hersteltest van backups op deze locatie: elke N dagen (0 = nooit, null = de globale instelling `backup_verify_interval_days`). */
  verifyIntervalDays: integer("verify_interval_days"),
  /** Laatste hersteltest die op deze locatie gestart is. */
  lastVerifyAt: ts("last_verify_at"),
  /** Laatste hersteltest van een mailbackup op deze locatie (zelfde interval als verify_interval_days). */
  lastMailVerifyAt: ts("last_mail_verify_at"),
  createdAt: createdAt(),
});

export const nodes = pgTable("nodes", {
  id: pk(),
  name: text("name").notNull().unique(),
  fqdn: text("fqdn").notNull().unique(),
  daemonPort: integer("daemon_port").notNull().default(8080),
  sftpPort: integer("sftp_port").notNull().default(2022),
  /** SHA-256 van het node-token */
  tokenHash: text("token_hash").notNull().unique(),
  /** Het token zelf, versleuteld; nodig om remote daemons aan te roepen. Null voor de lokale node (NODE_TOKEN uit env). */
  tokenEnc: text("token_enc"),
  maxRamMb: integer("max_ram_mb").notNull().default(0),
  maxDiskMb: integer("max_disk_mb").notNull().default(0),
  s3TargetId: integer("s3_target_id").references(() => s3Targets.id, { onDelete: "set null" }),
  diskQuotaMode: diskQuotaMode("disk_quota_mode"),
  /** De node uit NODE_DOMAIN; het panel zet fqdn bij elke start. Maximaal één. */
  isLocal: boolean("is_local").notNull().default(false),
  daemonVersion: text("daemon_version"),
  lastSeenAt: ts("last_seen_at"),
  /** Websites en domeinen voor gameservers mogen op deze node (Caddy op 80/443). Uit: de node-domeinnaam draait op public_port. */
  supportsDomains: boolean("supports_domains").notNull().default(true),
  /** Poort waarop https://<fqdn> bereikbaar is (console, uploads). 443 bij supports_domains. */
  publicPort: integer("public_port").notNull().default(443),
  /** Door het join-script gemeld publiek IPv4-adres. */
  publicIp: text("public_ip"),
  /** Voortgang van de join-installatie (waiting, docker, download, dns, daemon, certificate, ready, failed); null = niet via join. */
  joinState: text("join_state"),
  joinMessage: text("join_message"),
  joinUpdatedAt: ts("join_updated_at"),
  /** Opties van de join (allocatiebereik, DNS-modus); null bij nodes die niet via join zijn gemaakt. */
  joinOptions: jsonb("join_options").$type<{ allocationIp: string | null; allocationPorts: string; dnsMode: "cloudflare" | "own_dns" | "manual"; dnsDone: boolean; allocationsCreated: number; /** IPv6 gemeld door join.sh (AAAA in de eigen DNS). */ ipv6?: string | null }>(),
  /**
   * HTTP(S)-relay: null = eigen 80/443. Gezet = al het HTTP(S)-verkeer van deze node (sites, domeinen, node-API) loopt
   * via de node met dit id (die zelf 80/443 heeft); DNS van de domeinen wijst naar die node. Gamepoorten en SFTP niet.
   */
  httpRelayNodeId: integer("http_relay_node_id").references((): AnyPgColumn => nodes.id, { onDelete: "restrict" }),
  /** Gedeeld geheim van de tunnel naar de relay-node (versleuteld); nieuw bij elke relay-keuze. */
  relaySecretEnc: text("relay_secret_enc"),
  /** Laatste melding van de daemon over zijn tunnel (POST /api/remote/relay/status). */
  relayStatus: jsonb("relay_status").$type<{ edgeNodeId: number; connected: boolean; latencyMs: number | null; lastError: string | null; lastErrorAt: string | null; connectedAt: string | null; reconnects: number; httpMode: "direct" | "relay" | null; reportedAt: string }>(),
  /** Onderhoudsmodus (null = normaal): geen nieuwe servers op deze node; tijden als ISO-tekst. */
  maintenance: jsonb("maintenance").$type<{ since: string; message: string | null; plannedStart: string | null; plannedEnd: string | null; by: number | null }>(),
  /**
   * Achter Nginx Proxy Manager (HTTP_MODE=npm): null = niet. De daemon beheert met deze instellingen de proxy hosts in NPM
   * (GET /api/remote/npm). Geheimen staan apart en versleuteld (npm_password_enc, npm_cloudflare_token_enc).
   */
  npmSettings: jsonb("npm_settings").$type<{ url: string; email: string; forwardHost: string | null; forwardPort: number | null; ssl: "http" | "cloudflare"; forceSsl: boolean }>(),
  npmPasswordEnc: text("npm_password_enc"),
  npmCloudflareTokenEnc: text("npm_cloudflare_token_enc"),
  /** Laatste melding van de daemon over NPM (POST /api/remote/npm/status). */
  npmStatus: jsonb("npm_status").$type<{ state: string; error: string | null; version: string | null; proxyHosts: number; managedHosts: number; conflicts: string[]; hosts: { host: string; ssl: string; error: string | null }[]; httpMode: string | null; reportedAt: string; /** NPM_CADDY_ADDR van de node en waar NPM naartoe stuurt (join-controle). */ caddyAddr?: string | null; forward?: string | null }>(),
  /**
   * full (standaard): servers, sites, Caddy, MariaDB. dns: alleen een secundaire nameserver (install.sh/join.sh --dns-only,
   * NODE_ROLE=dns): het panel plaatst er nooit servers, allocations, databases of relay-verkeer op (NODE_DNS_ONLY).
   */
  role: text("role").notNull().default("full"),
  createdAt: createdAt(),
}, (t) => [uniqueIndex("nodes_one_local").on(t.isLocal).where(sql`${t.isLocal}`), check("nodes_role", sql`${t.role} in ('full', 'dns')`)]);

/** Eenmalige join-codes (alleen de SHA-256 staat hier): de node ruilt de code in voor zijn token en configuratie. */
export const nodeJoinCodes = pgTable("node_join_codes", {
  id: pk(),
  nodeId: integer("node_id").notNull().references(() => nodes.id, { onDelete: "cascade" }),
  codeHash: text("code_hash").notNull().unique(),
  expiresAt: ts("expires_at").notNull(),
  usedAt: ts("used_at"),
  createdAt: createdAt(),
});

/**
 * Nameservers van de eigen DNS (zie docs/dns.md): de primaire (PowerDNS op de panelmachine, role primary) en de
 * secundaires op nodes (Knot DNS, role secondary, één rij per node). Gedeeld contract met de primaire (dns-primary):
 * NS-records van alle zones, allow-axfr/also-notify en de TSIG-sleutels komen uit deze tabel (`enabled`).
 * De secundaire haalt zijn configuratie met GET /api/remote/dns en meldt zijn zones met POST /api/remote/dns/status.
 */
export const dnsNameservers = pgTable("dns_nameservers", {
  id: pk(),
  /** NS-hostnaam zonder punt aan het eind, bv. ns2.example.com */
  hostname: text("hostname").notNull().unique(),
  ipv4: text("ipv4"),
  ipv6: text("ipv6"),
  /** primary | secondary */
  role: text("role").notNull(),
  /** De node waarop hij draait (primary: de lokale node). Eén rij per node. */
  nodeId: integer("node_id").references(() => nodes.id, { onDelete: "cascade" }).unique(),
  /** Uit = niet in de NS-set, geen transfers; de rij (en de sleutel) blijft. */
  enabled: boolean("enabled").notNull().default(true),
  /** Volgorde in de NS-set (ns1, ns2, …): oplopend, gelijke waarden op rol en hostnaam. Beheer › Instellingen › DNS-server. */
  position: integer("position").notNull().default(0),
  /** TSIG voor AXFR/IXFR van deze secundaire (hmac-sha256): naam en geheim (base64, versleuteld). Null bij de primaire. */
  tsigKeyName: text("tsig_key_name"),
  tsigAlgorithm: text("tsig_algorithm").notNull().default("hmac-sha256"),
  tsigKeyEnc: text("tsig_key_enc"),
  tsigRotatedAt: ts("tsig_rotated_at"),
  /** Laagste serial over alle zones bij de laatste melding (snel overzicht; per zone in `status`). */
  lastSerial: bigint("last_serial", { mode: "number" }),
  /** unknown | ok | lagging | unreachable | disabled */
  health: text("health").notNull().default("unknown"),
  /** Laatste melding van de secundaire, per zone, plus de afgeleide achterstand. Tijden als ISO-tekst. */
  status: jsonb("status").$type<{
    running: boolean;
    error: string | null;
    zones: { name: string; serial: number | null; primarySerial: number | null; lastTransferAt: string | null; lastRefreshAt: string | null; lagSince: string | null; error: string | null }[];
    errors: string[];
    reportedAt: string;
  }>(),
  /** Laatste controle van poort 53 vanaf het panel. */
  portCheck: jsonb("port_check").$type<{ udp: boolean; tcp: boolean; error: string | null; checkedAt: string }>(),
  createdAt: createdAt(),
  updatedAt: ts("updated_at").notNull().defaultNow(),
}, (t) => [check("dns_nameservers_role", sql`${t.role} in ('primary', 'secondary')`)]);

export const templates = pgTable("templates", {
  id: pk(),
  slug: text("slug").notNull().unique(),
  name: text("name").notNull(),
  description: text("description"),
  type: serverType("type").notNull(),
  image: text("image").notNull(),
  startup: text("startup").notNull(),
  /** {type: "command"|"signal", value} */
  stop: jsonb("stop").$type<{ type: "command" | "signal"; value: string }>().notNull(),
  readyPattern: text("ready_pattern").notNull(),
  httpPort: integer("http_port"),
  variables: jsonb("variables").$type<Array<{ key: string; name: string; description?: string; default: string; user_editable: boolean; pattern?: string }>>().notNull().default([]),
  installImage: text("install_image").notNull(),
  installScript: text("install_script").notNull(),
  configFiles: jsonb("config_files").$type<Array<{ path: string; format: "properties" | "yaml" | "json" | "toml"; set: Record<string, string> }>>().notNull().default([]),
  version: integer("version").notNull(),
  /** Originele YAML zoals geïmporteerd */
  sourceYaml: text("source_yaml").notNull(),
  createdAt: createdAt(),
  updatedAt: ts("updated_at").notNull().defaultNow(),
});

export const servers = pgTable("servers", {
  id: pk(),
  uuid: uuid("uuid").notNull().unique().defaultRandom(),
  name: text("name").notNull(),
  ownerId: integer("owner_id").notNull().references(() => users.id, { onDelete: "restrict" }),
  nodeId: integer("node_id").notNull().references(() => nodes.id, { onDelete: "restrict" }),
  templateId: integer("template_id").notNull().references(() => templates.id, { onDelete: "restrict" }),
  type: serverType("type").notNull(),
  cpuPct: integer("cpu_pct").notNull(),
  ramMb: integer("ram_mb").notNull(),
  swapMb: integer("swap_mb").notNull().default(0),
  diskMb: integer("disk_mb").notNull(),
  sleepEnabled: boolean("sleep_enabled").notNull().default(false),
  sleepIdleMinutes: integer("sleep_idle_minutes").notNull().default(10),
  /** Beleid voor image-updates: null = globale standaard, anders auto | notify | off. */
  imageUpdatePolicy: text("image_update_policy"),
  /** Laatste melding van de daemon: draaiende container gebruikt een oudere image. */
  imageUpdateAvailable: boolean("image_update_available").notNull().default(false),
  imageReinstallRequired: boolean("image_reinstall_required").notNull().default(false),
  imageCheckedAt: ts("image_checked_at"),
  /** Allocation die Geyser (Bedrock, UDP) gebruikt; geldig zolang die allocation nog bij deze server hoort. null = Bedrock uit. */
  bedrockAllocationId: integer("bedrock_allocation_id"),
  suspendedAt: ts("suspended_at"),
  suspendedReason: text("suspended_reason"),
  domainsAllowed: boolean("domains_allowed").notNull().default(false),
  /** Webterminal/SSH-shell toegestaan (admin; globaal: setting terminal_enabled). */
  terminalAllowed: boolean("terminal_allowed").notNull().default(true),
  status: serverStatus("status").notNull().default("installing"),
  installedAt: ts("installed_at"),
  /** Automatisch herstarten na een crash; max N herstarts per 10 minuten */
  autoRestart: boolean("auto_restart").notNull().default(false),
  autoRestartMax: integer("auto_restart_max").notNull().default(3),
  /** Discord-webhook voor meldingen over deze server (versleuteld) */
  discordWebhookEnc: text("discord_webhook_enc"),
  createdAt: createdAt(),
}, (t) => [index("servers_owner_idx").on(t.ownerId), index("servers_node_idx").on(t.nodeId), index("servers_status_idx").on(t.status), index("servers_template_idx").on(t.templateId)]);

export const allocations = pgTable("allocations", {
  id: pk(),
  nodeId: integer("node_id").notNull().references(() => nodes.id, { onDelete: "cascade" }),
  ip: text("ip").notNull(),
  port: integer("port").notNull(),
  /** leeg = vrij */
  serverId: integer("server_id").references(() => servers.id, { onDelete: "set null" }),
  isPrimary: boolean("is_primary").notNull().default(false),
  /** Gepubliceerd als tcp, udp of beide (standaard; zo werkte het vóór deze kolom). Een template met `ports` gaat voor. */
  protocol: text("protocol").$type<"tcp" | "udp" | "both">().notNull().default("both"),
}, (t) => [
  uniqueIndex("allocations_node_ip_port").on(t.nodeId, t.ip, t.port),
  index("allocations_server_idx").on(t.serverId),
  check("allocations_port_range", sql`${t.port} between 1 and 65535`),
  check("allocations_protocol", sql`${t.protocol} in ('tcp', 'udp', 'both')`),
]);

export const serverVariables = pgTable("server_variables", {
  serverId: integer("server_id").notNull().references(() => servers.id, { onDelete: "cascade" }),
  key: text("key").notNull(),
  value: text("value").notNull(),
}, (t) => [primaryKey({ columns: [t.serverId, t.key] })]);

/**
 * Rondleiding bij het eerste gebruik, per gebruiker en per deel (`user` = Panel, `admin` = Beheer). `version` = de
 * hoogste stapversie die de gebruiker gezien heeft (doorlopen of overgeslagen); stappen met een hogere versie
 * verschijnen later alsnog. Geen rij = nooit gezien.
 */
export const userTours = pgTable("user_tours", {
  userId: integer("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  tour: text("tour", { enum: ["user", "admin"] }).notNull(),
  version: integer("version").notNull(),
  status: text("status", { enum: ["completed", "skipped"] }).notNull(),
  updatedAt: ts("updated_at").notNull().defaultNow(),
}, (t) => [
  primaryKey({ columns: [t.userId, t.tour] }),
  check("user_tours_tour", sql`${t.tour} in ('user', 'admin')`),
  check("user_tours_status", sql`${t.status} in ('completed', 'skipped')`),
]);

export const subusers = pgTable("subusers", {
  serverId: integer("server_id").notNull().references(() => servers.id, { onDelete: "cascade" }),
  userId: integer("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  permissions: text("permissions").array().notNull().default(sql`'{}'::text[]`),
  createdAt: createdAt(),
}, (t) => [primaryKey({ columns: [t.serverId, t.userId] }), index("subusers_user_idx").on(t.userId)]);

export const sftpCredentials = pgTable("sftp_credentials", {
  userId: integer("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  serverId: integer("server_id").notNull().references(() => servers.id, { onDelete: "cascade" }),
  /** Argon2id */
  passwordHash: text("password_hash").notNull(),
  createdAt: createdAt(),
}, (t) => [primaryKey({ columns: [t.userId, t.serverId] }), index("sftp_credentials_server_idx").on(t.serverId)]);

// ---------- web ----------

export const dnsProviders = pgTable("dns_providers", {
  id: pk(),
  type: text("type").notNull().default("cloudflare"),
  name: text("name").notNull(),
  apiTokenEnc: text("api_token_enc").notNull(),
  zones: jsonb("zones").$type<Array<{ id: string; name: string }>>().notNull().default([]),
  createdAt: createdAt(),
});

export const domains = pgTable("domains", {
  id: pk(),
  serverId: integer("server_id").notNull().references(() => servers.id, { onDelete: "cascade" }),
  hostname: text("hostname").notNull().unique(),
  protocol: text("protocol").notNull().default("http"),
  targetPort: integer("target_port"),
  redirectTo: text("redirect_to"),
  dnsProviderId: integer("dns_provider_id").references(() => dnsProviders.id, { onDelete: "set null" }),
  wildcard: boolean("wildcard").notNull().default(false),
  sslStatus: sslStatus("ssl_status").notNull().default("pending"),
  dnsStatus: dnsStatus("dns_status").notNull().default("unchecked"),
  /** Laatste volledige DnsCheck (zie contract) */
  lastCheck: jsonb("last_check"),
  lastCheckedAt: ts("last_checked_at"),
  createdAt: createdAt(),
  /**
   * Domeinverificatie: null = eigendom nog niet bewezen (geen route/certificaat/relay/applyDns). Een admin of een
   * geverifieerde bovenliggende naam van dezelfde eigenaar zet hem meteen; bestaande rijen bij de migratie = created_at.
   */
  verifiedAt: ts("verified_at"),
  /** Laatste TXT-controle van `_bssg-verify.*`: { status, actual, checkedAt } */
  verifyCheck: jsonb("verify_check"),
  /** Alleen-lezen route (Caddy: alleen GET/HEAD), bv. de BlueMap-kaart. */
  readOnly: boolean("read_only").notNull().default(false),
  /**
   * Automatische verificatie (apps/web/server/auto-verify.ts): begin van het huidige venster (null = created_at; "Nu
   * controleren" op een verlopen domein zet hem op nu), de volgende geplande controle (null = niet gepland: geverifieerd
   * of verlopen na 14 dagen) en de laatste controle door de taak of de knop.
   */
  autoVerifySince: ts("auto_verify_since"),
  autoVerifyNextAt: ts("auto_verify_next_at"),
  autoVerifyLastAt: ts("auto_verify_last_at"),
}, (t) => [index("domains_server_idx").on(t.serverId), index("domains_auto_verify_idx").on(t.autoVerifyNextAt)]);

// ---------- eigen DNS (PowerDNS, zie docs/dns.md) ----------

/**
 * Zones op de eigen nameservers. De records zelf staan in PowerDNS (database `pdns`, eigen gebruiker); hier alleen wat
 * het panel nodig heeft. Een zone staat pas in PowerDNS als het eigendom bewezen is (`verified_at`): een ongeverifieerde
 * claim mag geen antwoorden geven (anders kan een ander het TXT-bewijs zelf serveren).
 */
export const dnsZones = pgTable("dns_zones", {
  id: pk(),
  /** Kleine letters, zonder punt aan het eind (example.test). */
  name: text("name").notNull().unique(),
  ownerUserId: integer("owner_user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  /** Standaard-TTL voor nieuwe records (seconden; standaard 60 zodat een wijziging vrijwel meteen werkt). */
  defaultTtl: integer("default_ttl").notNull().default(60),
  dnssec: boolean("dnssec").notNull().default(true),
  verifiedAt: ts("verified_at"),
  /** Laatste TXT-controle van `_bssg-verify.*` (zoals domains.verify_check). */
  verifyCheck: jsonb("verify_check"),
  /** Conflicten tussen panelrecords en eigen records van de gebruiker (laatste synchronisatie). */
  conflicts: jsonb("conflicts").$type<Array<{ name: string; type: string; wanted: string[]; found: string[]; source: string }>>().notNull().default([]),
  /** Laatste controle (NS bij de registrar, serials, DS bij de parent): DnsZoneCheck uit het contract. */
  lastCheck: jsonb("last_check"),
  lastCheckedAt: ts("last_checked_at"),
  syncedAt: ts("synced_at"),
  syncError: text("sync_error"),
  createdAt: createdAt(),
  /**
   * Automatische verificatie (apps/web/server/auto-verify.ts): begin van het huidige venster (null = created_at; "Nu
   * controleren" op een verlopen domein zet hem op nu), de volgende geplande controle (null = niet gepland: geverifieerd
   * of verlopen na 14 dagen) en de laatste controle door de taak of de knop.
   */
  autoVerifySince: ts("auto_verify_since"),
  autoVerifyNextAt: ts("auto_verify_next_at"),
  autoVerifyLastAt: ts("auto_verify_last_at"),
}, (t) => [index("dns_zones_owner_idx").on(t.ownerUserId), index("dns_zones_auto_verify_idx").on(t.autoVerifyNextAt)]);

/**
 * Delen van een zone (tabblad Delen): een gebruiker krijgt een rol op een zone van een ander. `role`: manage (records,
 * import, controle), read (bekijken, exporteren) of mail (alleen mailrecords). Leden hebben zelf geen DNS-toegang nodig.
 */
export const dnsZoneMembers = pgTable("dns_zone_members", {
  zoneId: integer("zone_id").notNull().references(() => dnsZones.id, { onDelete: "cascade" }),
  userId: integer("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  role: text("role").notNull(),
  addedBy: integer("added_by").references(() => users.id, { onDelete: "set null" }),
  createdAt: createdAt(),
}, (t) => [
  primaryKey({ columns: [t.zoneId, t.userId] }),
  index("dns_zone_members_user_idx").on(t.userId),
  check("dns_zone_members_role", sql`${t.role} in ('manage', 'read', 'mail')`),
]);

/**
 * Uitnodigingen per e-mail voor een server (subuser, `permissions`) of een DNS-zone (lid, `dns_role`). Eenmalig en
 * tijdsgebonden; alleen de SHA-256 van het token. `email` genormaliseerd (trim, kleine letters). Hooguit één open
 * uitnodiging per resource en adres. Verdwijnt met de server of zone.
 */
export const resourceInvites = pgTable("resource_invites", {
  id: pk(),
  kind: text("kind").notNull(),
  serverId: integer("server_id").references(() => servers.id, { onDelete: "cascade" }),
  dnsZoneId: integer("dns_zone_id").references(() => dnsZones.id, { onDelete: "cascade" }),
  email: text("email").notNull(),
  permissions: text("permissions").array().notNull().default(sql`'{}'::text[]`),
  dnsRole: text("dns_role"),
  tokenHash: text("token_hash").notNull().unique(),
  invitedBy: integer("invited_by").references(() => users.id, { onDelete: "set null" }),
  expiresAt: ts("expires_at").notNull(),
  sentAt: ts("sent_at").notNull().defaultNow(),
  acceptedAt: ts("accepted_at"),
  acceptedBy: integer("accepted_by").references(() => users.id, { onDelete: "set null" }),
  revokedAt: ts("revoked_at"),
  createdAt: createdAt(),
}, (t) => [
  check("resource_invites_kind", sql`(${t.kind} = 'server' and ${t.serverId} is not null and ${t.dnsZoneId} is null) or (${t.kind} = 'dns_zone' and ${t.dnsZoneId} is not null and ${t.serverId} is null and ${t.dnsRole} in ('manage', 'read', 'mail'))`),
  uniqueIndex("resource_invites_open_server").on(t.serverId, t.email).where(sql`${t.acceptedAt} is null and ${t.revokedAt} is null and ${t.serverId} is not null`),
  uniqueIndex("resource_invites_open_zone").on(t.dnsZoneId, t.email).where(sql`${t.acceptedAt} is null and ${t.revokedAt} is null and ${t.dnsZoneId} is not null`),
  index("resource_invites_email_idx").on(t.email),
]);

/**
 * Records die het panel zelf in een zone zet en bijhoudt (sites, gameservers, mail, verificatie, CAA, NS). Per waarde,
 * zodat eigen waarden van de gebruiker in dezelfde RRset (bv. een extra TXT op de apex) blijven staan.
 * `adopted`: de gebruiker had precies deze waarde al; bij weghalen door het panel blijft hij dan staan.
 */
export const dnsManagedRecords = pgTable("dns_managed_records", {
  zoneId: integer("zone_id").notNull().references(() => dnsZones.id, { onDelete: "cascade" }),
  /** Volledige naam met punt (www.example.test.). */
  name: text("name").notNull(),
  type: text("type").notNull(),
  /** Inhoud in PowerDNS-notatie (zoals in de API). */
  content: text("content").notNull(),
  /** site | game | mail | verify | caa | ns */
  source: text("source").notNull(),
  /** Uitleg voor het scherm, bv. de hostnaam van het domein of de mailrecord-id. */
  ref: text("ref"),
  ttl: integer("ttl").notNull().default(60),
  adopted: boolean("adopted").notNull().default(false),
  updatedAt: ts("updated_at").notNull().defaultNow(),
}, (t) => [primaryKey({ columns: [t.zoneId, t.name, t.type, t.content] })]);

/** BlueMap per server: welk domein bij de kaart hoort (de jar staat in server_content). */
export const serverBluemap = pgTable("server_bluemap", {
  serverId: integer("server_id").primaryKey().references(() => servers.id, { onDelete: "cascade" }),
  domainId: integer("domain_id").references(() => domains.id, { onDelete: "set null" }),
  enabledAt: createdAt(),
});

/** Backend-servers achter een proxy (Minecraft-netwerk). Een backend hoort bij hooguit één proxy; positie 0 = standaardserver. */
export const networkMembers = pgTable("network_members", {
  id: pk(),
  proxyServerId: integer("proxy_server_id").notNull().references(() => servers.id, { onDelete: "cascade" }),
  backendServerId: integer("backend_server_id").notNull().unique().references(() => servers.id, { onDelete: "cascade" }),
  name: text("name").notNull(),
  position: integer("position").notNull(),
}, (t) => [uniqueIndex("network_members_proxy_name").on(t.proxyServerId, t.name), index("network_members_proxy_idx").on(t.proxyServerId)]);

/**
 * Velocity forced hosts: spelers die via `hostname` verbinden landen op `backendServerId` (een lid van
 * het netwerk van de proxy). Op server-id, dus hernoemen of verplaatsen (transfer) van een backend verandert niets;
 * verwijderen uit het netwerk haalt de regel weg. Een hostnaam hoort bij hooguit één proxy.
 */
export const networkForcedHosts = pgTable("network_forced_hosts", {
  id: pk(),
  proxyServerId: integer("proxy_server_id").notNull().references(() => servers.id, { onDelete: "cascade" }),
  hostname: text("hostname").notNull().unique(),
  backendServerId: integer("backend_server_id").notNull().references(() => servers.id, { onDelete: "cascade" }),
}, (t) => [index("network_forced_hosts_proxy_idx").on(t.proxyServerId)]);

/** Via het panel geïnstalleerde plugins/mods (Modrinth/Hangar). Eén rij per project per server. */
export const serverContent = pgTable("server_content", {
  id: pk(),
  serverId: integer("server_id").notNull().references(() => servers.id, { onDelete: "cascade" }),
  source: text("source").notNull(),
  projectId: text("project_id").notNull(),
  name: text("name").notNull(),
  versionId: text("version_id").notNull(),
  versionNumber: text("version_number").notNull(),
  filename: text("filename").notNull(),
  kind: text("kind").notNull(),
  installedAt: createdAt(),
}, (t) => [uniqueIndex("server_content_project").on(t.serverId, t.source, t.projectId), index("server_content_server_idx").on(t.serverId)]);

export const databaseHosts = pgTable("database_hosts", {
  id: pk(),
  name: text("name").notNull(),
  host: text("host").notNull(),
  port: integer("port").notNull().default(3306),
  adminUser: text("admin_user").notNull(),
  adminPasswordEnc: text("admin_password_enc").notNull(),
  nodeId: integer("node_id").references(() => nodes.id, { onDelete: "set null" }),
  /** true: beheerd via de daemon van `nodeId` (nooit rechtstreeks verbinden); admin_* zijn dan leeg/ongebruikt. */
  daemonManaged: boolean("daemon_managed").notNull().default(false),
  createdAt: createdAt(),
});

export const databases = pgTable("databases", {
  id: pk(),
  serverId: integer("server_id").notNull().references(() => servers.id, { onDelete: "cascade" }),
  hostId: integer("host_id").notNull().references(() => databaseHosts.id, { onDelete: "restrict" }),
  name: text("name").notNull(),
  username: text("username").notNull(),
  passwordEnc: text("password_enc").notNull(),
  createdAt: createdAt(),
}, (t) => [uniqueIndex("databases_host_name").on(t.hostId, t.name), index("databases_server_idx").on(t.serverId)]);

// ---------- one-click apps ----------

export const appInstalls = pgTable("app_installs", {
  id: pk(),
  serverId: integer("server_id").notNull().references(() => servers.id, { onDelete: "cascade" }),
  userId: integer("user_id").references(() => users.id, { onDelete: "set null" }),
  appId: text("app_id").notNull(),
  status: text("status", { enum: ["running", "succeeded", "failed"] }).notNull().default("running"),
  steps: jsonb("steps").$type<Array<{ key: string; status: "pending" | "running" | "done" | "failed" }>>().notNull().default([]),
  errorCode: text("error_code"),
  error: text("error"),
  /** Versleuteld JSON-resultaat (bevat het eenmalige beheerderswachtwoord tot het is opgehaald). */
  resultEnc: text("result_enc"),
  createdAt: createdAt(),
  finishedAt: ts("finished_at"),
}, (t) => [index("app_installs_server").on(t.serverId)]);

// ---------- git-deploy (websites) ----------

/** Koppeling van een website aan een git-repository (één per server). */
export const deployConfigs = pgTable("deploy_configs", {
  serverId: integer("server_id").primaryKey().references(() => servers.id, { onDelete: "cascade" }),
  repoUrl: text("repo_url").notNull(),
  branch: text("branch").notNull().default("main"),
  authType: text("auth_type", { enum: ["none", "token", "ssh"] }).notNull().default("none"),
  /** HTTPS-token (privérepo). */
  tokenEnc: text("token_enc"),
  tokenUsername: text("token_username"),
  /** Door het panel gegenereerde ed25519-deploy key (OpenSSH-formaat). */
  sshPrivateKeyEnc: text("ssh_private_key_enc"),
  sshPublicKey: text("ssh_public_key"),
  /** Vertrouwde known_hosts-regels voor sshHostFor ("host:poort"), met hun fingerprints. */
  knownHosts: text("known_hosts"),
  sshHostFor: text("ssh_host_for"),
  sshHostKeys: jsonb("ssh_host_keys").$type<Array<{ type: string; fingerprint: string }>>(),
  sshHostTrust: text("ssh_host_trust", { enum: ["builtin", "confirmed"] }),
  targetDir: text("target_dir").notNull(),
  sourceDir: text("source_dir").notNull().default("/"),
  buildCommand: text("build_command"),
  buildImage: text("build_image").notNull().default("site"),
  sharedPaths: text("shared_paths").array().notNull().default(sql`'{}'::text[]`),
  restartAfter: boolean("restart_after").notNull().default(false),
  autoDeploy: boolean("auto_deploy").notNull().default(true),
  /** Er kwam een push binnen tijdens een lopende deploy: daarna nog één keer deployen. */
  redeployPending: boolean("redeploy_pending").notNull().default(false),
  /** Publiek deel van de webhook-URL; het geheim staat apart (versleuteld). */
  webhookId: text("webhook_id").notNull(),
  webhookSecretEnc: text("webhook_secret_enc").notNull(),
  createdAt: createdAt(),
  updatedAt: ts("updated_at").notNull().defaultNow(),
}, (t) => [uniqueIndex("deploy_configs_webhook_id").on(t.webhookId)]);

/** Deploy-geschiedenis. `log` = de laatste regels (geredacteerd door de daemon). */
export const deploys = pgTable("deploys", {
  id: pk(),
  serverId: integer("server_id").notNull().references(() => servers.id, { onDelete: "cascade" }),
  userId: integer("user_id").references(() => users.id, { onDelete: "set null" }),
  status: text("status", { enum: ["running", "succeeded", "failed", "cancelled"] }).notNull().default("running"),
  trigger: text("trigger", { enum: ["manual", "webhook"] }).notNull(),
  branch: text("branch").notNull(),
  commitSha: text("commit_sha"),
  commitAuthor: text("commit_author"),
  commitMessage: text("commit_message"),
  commitDate: ts("commit_date"),
  error: text("error"),
  log: text("log").array().notNull().default(sql`'{}'::text[]`),
  durationMs: integer("duration_ms"),
  startedAt: ts("started_at").notNull().defaultNow(),
  finishedAt: ts("finished_at"),
}, (t) => [
  index("deploys_server_idx").on(t.serverId, t.id),
  // Nooit twee lopende deploys per site (ook niet bij gelijktijdige webhooks).
  uniqueIndex("deploys_one_running").on(t.serverId).where(sql`status = 'running'`),
]);

// ---------- backups en schema's ----------

/**
 * Sleutelring van de panelsleutel voor versleutelde backups (age X25519, docs/backups.md "Key rotation"). De rij
 * zonder `retired_at` is de actieve sleutel (hoogstens één); nieuwe backups gebruiken die. Oude sleutels blijven
 * (privésleutel versleuteld met PANEL_ENCRYPTION_KEY) zolang een bewaarde backup ze nodig heeft
 * (backups.encryption_key_id, mail.backup_items.encryption_key_id). De herstelsleutel staat hier los van (settings).
 */
export const backupKeys = pgTable("backup_keys", {
  id: pk(),
  publicKey: text("public_key").notNull().unique(),
  identityEnc: text("identity_enc").notNull(),
  createdAt: createdAt(),
  /** Moment van vervangen door een nieuwere sleutel; null = actief. */
  retiredAt: ts("retired_at"),
}, () => [uniqueIndex("backup_keys_one_active").on(sql`(true)`).where(sql`retired_at IS NULL`)]);

export const backups = pgTable("backups", {
  id: pk(),
  serverId: integer("server_id").notNull().references(() => servers.id, { onDelete: "cascade" }),
  s3TargetId: integer("s3_target_id").references(() => s3Targets.id, { onDelete: "set null" }),
  name: text("name").notNull(),
  sizeBytes: bigint("size_bytes", { mode: "number" }),
  s3Key: text("s3_key").notNull(),
  sha256: text("sha256"),
  /** MD5 over dezelfde bytes als sha256 (extra controle voor md5sum/S3/NAS); null bij oude backups en restic. */
  md5: text("md5"),
  status: backupStatus("status").notNull().default("pending"),
  includesDatabases: boolean("includes_databases").notNull().default(false),
  error: text("error"),
  createdAt: createdAt(),
  completedAt: ts("completed_at"),
  /** full = tar.zst-object (s3_key), incremental = restic-snapshot in de repository van de server. */
  kind: text("kind").notNull().default("full"),
  /** incremental: restic-snapshot-id (64 hex). */
  snapshotId: text("snapshot_id"),
  /** incremental: nieuw toegevoegd aan de repository (size_bytes = grootte van de snapshot). */
  addedBytes: bigint("added_bytes", { mode: "number" }),
  /** full: null = onversleuteld (tar.zst, oude backups), `age` = age v1 voor de panelsleutel (+ herstelsleutel). */
  encryption: text("encryption"),
  /** Bij `age`: de panelsleutel uit backup_keys waarmee hij versleuteld is (verwijderen kan pas als niets hem meer nodig heeft). */
  encryptionKeyId: integer("encryption_key_id").references(() => backupKeys.id, { onDelete: "restrict" }),
  /** S3 Object Lock: tot dan kan het object niet weg (verwijderen en opruimen wachten). */
  lockedUntil: ts("locked_until"),
  /**
   * Laatste hersteltest: running | ok | failed, met tijdstip, fout en details (VerifyReport van de daemon). Bij een
   * incrementele backup: de controle van de repository (restic check) met een proefherstel uit deze snapshot.
   */
  verifyStatus: text("verify_status"),
  verifiedAt: ts("verified_at"),
  verifyError: text("verify_error"),
  verifyDetails: jsonb("verify_details").$type<Record<string, unknown>>(),
}, (t) => [index("backups_server_idx").on(t.serverId), index("backups_s3_target_idx").on(t.s3TargetId)]);

/**
 * Backup-instellingen per server (rij ontbreekt = standaardwaarden) en de restic-repository
 * (s3:<endpoint>/<bucket>/restic/<uuid>) met een eigen willekeurig wachtwoord. Het doel ligt vast
 * bij de eerste incrementele backup, ook als de node later een ander standaarddoel krijgt.
 */
export const serverBackupSettings = pgTable("server_backup_settings", {
  serverId: integer("server_id").primaryKey().references(() => servers.id, { onDelete: "cascade" }),
  /** full | incremental: soort van handmatige backups en schema's zonder eigen keuze. */
  defaultKind: text("default_kind").notNull().default("full"),
  keepLast: integer("keep_last").notNull().default(10),
  keepDaily: integer("keep_daily").notNull().default(7),
  keepWeekly: integer("keep_weekly").notNull().default(4),
  resticPasswordEnc: text("restic_password_enc"),
  resticS3TargetId: integer("restic_s3_target_id").references(() => s3Targets.id, { onDelete: "set null" }),
  lastPruneAt: ts("last_prune_at"),
  /** Laatste hersteltest van de repository (restic check + proefherstel); het resultaat staat bij de snapshot. */
  lastCheckAt: ts("last_check_at"),
  createdAt: createdAt(),
});

export const schedules = pgTable("schedules", {
  id: pk(),
  serverId: integer("server_id").notNull().references(() => servers.id, { onDelete: "cascade" }),
  name: text("name").notNull(),
  cron: text("cron").notNull(),
  action: scheduleAction("action").notNull(),
  payload: text("payload"),
  active: boolean("active").notNull().default(true),
  lastRunAt: ts("last_run_at"),
  nextRunAt: ts("next_run_at"),
  lastResult: text("last_result"),
  lastOutput: text("last_output"),
  /** Alleen action=restart: RestartCountdownConfig (contract) of null. */
  countdown: jsonb("countdown").$type<{ warnings: number[]; message: string | null; language: "nl" | "en"; onlyWithPlayers: boolean }>(),
  createdAt: createdAt(),
}, (t) => [index("schedules_server_idx").on(t.serverId)]);

/**
 * Lopende herstart met aftellen (één per server). `sent` = aantal verwerkte waarschuwingen (aflopend gesorteerd);
 * elke stap wordt geclaimd met `WHERE sent = <oud>`, de herstart met een DELETE ... RETURNING, zodat twee
 * panelprocessen nooit dubbel sturen. Weg na herstart of annuleren.
 */
export const restartCountdowns = pgTable("restart_countdowns", {
  id: pk(),
  serverId: integer("server_id").notNull().unique().references(() => servers.id, { onDelete: "cascade" }),
  scheduleId: integer("schedule_id").references(() => schedules.id, { onDelete: "set null" }),
  restartAt: ts("restart_at").notNull(),
  warnings: jsonb("warnings").$type<number[]>().notNull(),
  sent: integer("sent").notNull().default(0),
  message: text("message"),
  language: text("language").notNull().default("nl"),
  onlyWithPlayers: boolean("only_with_players").notNull().default(true),
  startedBy: integer("started_by").references(() => users.id, { onDelete: "set null" }),
  createdAt: createdAt(),
});

// ---------- server dupliceren ----------

/**
 * Kopieeropdracht "server dupliceren": achtergrondtaak met stappen (zoals app_installs). Het doel wordt
 * bij een fout of annuleren verwijderd (target_server_id wordt dan null; uuid en naam blijven voor het log).
 * `databases`: welke database naar welke nieuwe is gekopieerd (configbestanden worden niet herschreven).
 */
export const serverClones = pgTable("server_clones", {
  id: pk(),
  sourceServerId: integer("source_server_id").references(() => servers.id, { onDelete: "set null" }),
  targetServerId: integer("target_server_id").references(() => servers.id, { onDelete: "set null" }),
  sourceUuid: uuid("source_uuid").notNull(),
  targetUuid: uuid("target_uuid").notNull(),
  sourceName: text("source_name").notNull(),
  targetName: text("target_name").notNull(),
  userId: integer("user_id").references(() => users.id, { onDelete: "set null" }),
  status: text("status", { enum: ["running", "succeeded", "failed", "canceled"] }).notNull().default("running"),
  steps: jsonb("steps").$type<Array<{ key: string; status: "pending" | "running" | "done" | "failed" | "skipped" }>>().notNull().default([]),
  options: jsonb("options").$type<{ copyDatabases: boolean; domain: string | null; startAfter: boolean; sameNode: boolean; live: boolean }>().notNull(),
  bytesCopied: bigint("bytes_copied", { mode: "number" }).notNull().default(0),
  bytesTotal: bigint("bytes_total", { mode: "number" }),
  databases: jsonb("databases").$type<Array<{ from: string; to: string; username: string }>>().notNull().default([]),
  warnings: jsonb("warnings").$type<string[]>().notNull().default([]),
  cancelRequested: boolean("cancel_requested").notNull().default(false),
  errorCode: text("error_code"),
  error: text("error"),
  createdAt: createdAt(),
  finishedAt: ts("finished_at"),
}, (t) => [index("server_clones_source_idx").on(t.sourceServerId), index("server_clones_target_idx").on(t.targetServerId)]);

// ---------- staging → productie (websites publiceren) ----------

/**
 * Eén publicatie van een staging-kopie naar de oorspronkelijke site. `temp_databases`: veiligheidskopieën van de
 * productiedatabases op dezelfde MariaDB (voor het terugzetten bij een fout; daarna altijd weg).
 */
export const sitePublishes = pgTable("site_publishes", {
  id: pk(),
  stagingServerId: integer("staging_server_id").references(() => servers.id, { onDelete: "set null" }),
  productionServerId: integer("production_server_id").references(() => servers.id, { onDelete: "set null" }),
  stagingUuid: uuid("staging_uuid").notNull(),
  productionUuid: uuid("production_uuid").notNull(),
  stagingName: text("staging_name").notNull(),
  productionName: text("production_name").notNull(),
  userId: integer("user_id").references(() => users.id, { onDelete: "set null" }),
  status: text("status", { enum: ["running", "succeeded", "failed"] }).notNull().default("running"),
  steps: jsonb("steps").$type<Array<{ key: string; status: "pending" | "running" | "done" | "failed" | "skipped" }>>().notNull().default([]),
  options: jsonb("options").$type<{ files: boolean; databases: boolean; exclude: string[]; rewriteUrls: boolean; backup: boolean; sameNode: boolean }>().notNull(),
  backupId: integer("backup_id").references(() => backups.id, { onDelete: "set null" }),
  databases: jsonb("databases").$type<Array<{ from: string; to: string }>>().notNull().default([]),
  tempDatabases: jsonb("temp_databases").$type<Array<{ name: string; username: string; of: string; nodeId: number; imported: boolean }>>().notNull().default([]),
  kept: jsonb("kept").$type<string[]>().notNull().default([]),
  urlRewrite: jsonb("url_rewrite").$type<{ from: string; to: string; replaced: number; skipped: number } | null>(),
  warnings: jsonb("warnings").$type<string[]>().notNull().default([]),
  /** Na een fout: productie is teruggezet (true), of dat lukte niet (false); null = niet nodig. */
  restored: boolean("restored"),
  errorCode: text("error_code"),
  error: text("error"),
  createdAt: createdAt(),
  finishedAt: ts("finished_at"),
}, (t) => [index("site_publishes_staging_idx").on(t.stagingServerId), index("site_publishes_production_idx").on(t.productionServerId)]);

// ---------- verbruiksalarmen ----------

/**
 * Eigen alarminstelling van een server (geen rij = de standaard van de admin, settings `alarm_defaults`).
 * Drempels in procenten van de limiet; null = dat alarm uit. `notify_offline` uit = geen crashmelding
 * voor de eigenaar (de bestaande server_crashed-melding; het admin-kanaal blijft).
 */
export const serverAlarms = pgTable("server_alarms", {
  serverId: integer("server_id").primaryKey().references(() => servers.id, { onDelete: "cascade" }),
  enabled: boolean("enabled").notNull().default(true),
  cpuPct: integer("cpu_pct"),
  ramPct: integer("ram_pct"),
  durationMinutes: integer("duration_minutes").notNull().default(5),
  diskPct: integer("disk_pct"),
  notifyOffline: boolean("notify_offline").notNull().default(true),
  updatedAt: ts("updated_at").notNull().defaultNow(),
});

/** Toestand per server en meetwaarde (cpu, ram, disk): actief sinds, laatste melding (cooldown). */
export const serverAlarmState = pgTable("server_alarm_state", {
  serverId: integer("server_id").notNull().references(() => servers.id, { onDelete: "cascade" }),
  metric: text("metric", { enum: ["cpu", "ram", "disk"] }).notNull(),
  active: boolean("active").notNull().default(false),
  since: ts("since"),
  /** Gemeten waarde (procent van de limiet) bij de laatste evaluatie toen het alarm actief was. */
  value: real("value"),
  threshold: integer("threshold"),
  lastNotifiedAt: ts("last_notified_at"),
  updatedAt: ts("updated_at").notNull().defaultNow(),
}, (t) => [primaryKey({ columns: [t.serverId, t.metric] }), index("server_alarm_state_active_idx").on(t.active)]);

// ---------- meldingen ----------

/** Verificatielinks voor e-mailadressen; alleen de SHA-256 van het token. */
export const emailVerifications = pgTable("email_verifications", {
  id: pk(),
  userId: integer("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  email: text("email").notNull(),
  tokenHash: text("token_hash").notNull().unique(),
  expiresAt: ts("expires_at").notNull(),
  usedAt: ts("used_at"),
  createdAt: createdAt(),
}, (t) => [index("email_verifications_user_idx").on(t.userId)]);

/** Meldingen in het panel (bel in de kopbalk). */
export const notifications = pgTable("notifications", {
  id: bigint("id", { mode: "number" }).primaryKey().generatedAlwaysAsIdentity(),
  userId: integer("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  event: text("event").notNull(),
  level: text("level", { enum: ["info", "success", "warning", "error"] }).notNull(),
  title: text("title").notNull(),
  body: text("body").notNull(),
  serverId: integer("server_id").references(() => servers.id, { onDelete: "set null" }),
  link: text("link"),
  readAt: ts("read_at"),
  createdAt: createdAt(),
}, (t) => [index("notifications_user_idx").on(t.userId, t.createdAt), index("notifications_server_idx").on(t.serverId).where(sql`${t.serverId} is not null`)]);

/**
 * Web Push-abonnementen (PWA) per apparaat. Het eindpunt is een geheime capability-URL van de pushdienst: versleuteld
 * (`endpoint_enc`), met de SHA-256 voor het opzoeken. `p256dh`/`auth` zijn de sleutels van de browser (base64url).
 * Na 404/410 of herhaalde fouten ruimt het panel de rij op (zie apps/web/server/push.ts).
 */
export const pushSubscriptions = pgTable("push_subscriptions", {
  id: integer("id").primaryKey().generatedAlwaysAsIdentity(),
  userId: integer("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  endpointEnc: text("endpoint_enc").notNull(),
  endpointHash: text("endpoint_hash").notNull(),
  /** Host van de pushdienst, voor de weergave. */
  service: text("service").notNull(),
  p256dh: text("p256dh").notNull(),
  auth: text("auth").notNull(),
  name: text("name").notNull(),
  failures: integer("failures").notNull().default(0),
  lastError: text("last_error"),
  lastUsedAt: ts("last_used_at"),
  createdAt: createdAt(),
}, (t) => [uniqueIndex("push_subscriptions_endpoint_idx").on(t.endpointHash), index("push_subscriptions_user_idx").on(t.userId)]);

/** Dagelijkse momentopname van de backupopslag per gebruiker (eigen servers), voor de trend in het verbruiksoverzicht. 90 dagen bewaard. */
export const usageDaily = pgTable("usage_daily", {
  userId: integer("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  day: ts("day").notNull(),
  backupBytes: bigint("backup_bytes", { mode: "number" }).notNull(),
}, (t) => [primaryKey({ columns: [t.userId, t.day] })]);

/**
 * Wachtrij voor uitgaande meldingen (e-mail, Discord) met retries. `target_enc` is het adres of de
 * webhook-URL (versleuteld: een webhook-URL bevat het token). `payload` is het kant-en-klare bericht.
 */
export const notificationOutbox = pgTable("notification_outbox", {
  id: bigint("id", { mode: "number" }).primaryKey().generatedAlwaysAsIdentity(),
  channel: text("channel", { enum: ["email", "discord"] }).notNull(),
  targetEnc: text("target_enc").notNull(),
  /** SHA-256 van het doel, voor de limiet per ontvanger zonder te ontsleutelen */
  targetHash: text("target_hash").notNull(),
  event: text("event").notNull(),
  payload: jsonb("payload").$type<Record<string, unknown>>().notNull(),
  status: text("status", { enum: ["pending", "sending", "sent", "failed", "dropped"] }).notNull().default("pending"),
  attempts: integer("attempts").notNull().default(0),
  nextAttemptAt: ts("next_attempt_at").notNull().defaultNow(),
  lastError: text("last_error"),
  createdAt: createdAt(),
  sentAt: ts("sent_at"),
}, (t) => [index("notification_outbox_due_idx").on(t.status, t.nextAttemptAt), index("notification_outbox_target_idx").on(t.targetHash, t.createdAt)]);

// ---------- statuspagina's ----------

/** Openbare statuspagina op /status/<slug>: één server (`kind = server`) of een netwerk van servers. */
export const statusPages = pgTable("status_pages", {
  id: pk(),
  slug: text("slug").notNull().unique(),
  ownerId: integer("owner_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  kind: text("kind", { enum: ["server", "network"] }).notNull(),
  title: text("title").notNull(),
  description: text("description"),
  enabled: boolean("enabled").notNull().default(true),
  /** Toont het adres (ip:poort of domein); standaard uit */
  showAddress: boolean("show_address").notNull().default(false),
  showPlayers: boolean("show_players").notNull().default(true),
  createdAt: createdAt(),
  updatedAt: ts("updated_at").notNull().defaultNow(),
}, (t) => [index("status_pages_owner_idx").on(t.ownerId)]);

export const statusPageServers = pgTable("status_page_servers", {
  pageId: integer("page_id").notNull().references(() => statusPages.id, { onDelete: "cascade" }),
  serverId: integer("server_id").notNull().references(() => servers.id, { onDelete: "cascade" }),
  position: integer("position").notNull().default(0),
}, (t) => [primaryKey({ columns: [t.pageId, t.serverId] }), index("status_page_servers_server_idx").on(t.serverId)]);

/** Beschikbaarheid per server per uur (één meting per minuut): voor uptime 24 u / 7 d. */
export const serverUptime = pgTable("server_uptime", {
  serverId: integer("server_id").notNull().references(() => servers.id, { onDelete: "cascade" }),
  hour: ts("hour").notNull(),
  upMinutes: integer("up_minutes").notNull().default(0),
  totalMinutes: integer("total_minutes").notNull().default(0),
  /** Laatst gemeten minuut (0-59): voorkomt dubbel tellen door twee panelprocessen */
  lastMinute: integer("last_minute").notNull().default(-1),
}, (t) => [primaryKey({ columns: [t.serverId, t.hour] })]);

// ---------- overig ----------

/** sleutels o.a.: panel_name, logo_url, accent_color, default_limits, jwt_signing_key_enc, admin_webhook_enc, smtp (host/poort/beveiliging/gebruiker/afzender), smtp_password_enc */
export const settings = pgTable("settings", {
  key: text("key").primaryKey(),
  value: jsonb("value").notNull(),
  updatedAt: ts("updated_at").notNull().defaultNow(),
});

/**
 * Panelbackups (disaster recovery, docs/disaster-recovery.md): één versleuteld archief per rij op een backuplocatie
 * (`key`, met `<key>.sha256` en `<key>.md5` ernaast). `key_fingerprint` = de herstelsleutel die nodig is. De herstelsleutel zelf staat
 * nergens; de publieke sleutel staat in settings `panel_dr_key`, het schema in `panel_dr_settings`.
 */
export const panelBackups = pgTable("panel_backups", {
  id: pk(),
  name: text("name").notNull(),
  /** pending | running | completed | failed | cancelled */
  status: text("status").notNull().default("pending"),
  /** manual | schedule */
  trigger: text("trigger").notNull().default("manual"),
  s3TargetId: integer("s3_target_id").references(() => s3Targets.id, { onDelete: "set null" }),
  key: text("key").notNull(),
  sizeBytes: bigint("size_bytes", { mode: "number" }),
  sha256: text("sha256"),
  /** MD5 van het versleutelde archief (ook in `<key>.md5`); null bij oudere panelbackups. */
  md5: text("md5"),
  keyFingerprint: text("key_fingerprint").notNull(),
  /** manifest.json uit het archief (onderdelen met SHA-256, databases, volumes). */
  manifest: jsonb("manifest"),
  error: text("error"),
  createdBy: integer("created_by").references(() => users.id, { onDelete: "set null" }),
  createdAt: createdAt(),
  completedAt: ts("completed_at"),
}, (t) => [index("panel_backups_status_idx").on(t.status)]);

export const activityLog = pgTable("activity_log", {
  id: bigint("id", { mode: "number" }).primaryKey().generatedAlwaysAsIdentity(),
  userId: integer("user_id").references(() => users.id, { onDelete: "set null" }),
  serverId: integer("server_id").references(() => servers.id, { onDelete: "set null" }),
  /**
   * Maildomein waarop de actie betrekking had (activiteitenlog per domein voor eigenaar en volledige beheerders). Bewust
   * zonder foreign key: ook de regel "domein verwijderd" (na het verwijderen geschreven) houdt zijn id; ids worden niet hergebruikt.
   */
  mailDomainId: integer("mail_domain_id"),
  /** DNS-zone (activiteitenlog per zone); zonder foreign key, zoals mail_domain_id. */
  dnsZoneId: integer("dns_zone_id"),
  action: text("action").notNull(),
  metadata: jsonb("metadata").$type<Record<string, unknown>>().notNull().default({}),
  ip: text("ip"),
  at: ts("at").notNull().defaultNow(),
}, (t) => [
  /**
   * (user_id, id) en (server_id, id): de lijsten (activityPage) sorteren op id desc met een limiet; zo levert de index
   * die volgorde zelf (begrensde scan) in plaats van alle regels van een drukke server op te halen en te sorteren.
   * De tijdvensters op server (crashes) gaan via activity_action_idx (action = 'server.crashed').
   */
  index("activity_user_idx").on(t.userId, t.id),
  index("activity_server_idx").on(t.serverId, t.id),
  index("activity_mail_domain_idx").on(t.mailDomainId, t.id).where(sql`${t.mailDomainId} is not null`),
  index("activity_dns_zone_idx").on(t.dnsZoneId, t.id).where(sql`${t.dnsZoneId} is not null`),
  /** text_pattern_ops: ook voor het voorvoegsel-filter `action like 'server.power.%'` (admin.activity.search). */
  index("activity_action_idx").on(t.action.op("text_pattern_ops")),
  /**
   * admin.activity.search op server, tak `metadata->>'serverUuid' = uuid` (regels van verwijderde servers). Met id erbij:
   * dan levert de index de volgorde van `order by id desc limit n` zelf en valt de planner niet terug op een scan van
   * de hele tabel via de primary key.
   */
  index("activity_meta_server_uuid_idx").on(sql`(${t.metadata}->>'serverUuid')`, t.id).where(sql`(${t.metadata}->>'serverUuid') is not null`),
  /** Voor de bewaartermijn (verwijderen op `at`). */
  index("activity_at_idx").on(t.at),
]);

/** Quotum per gebruiker; geen rij = de gebruiker kan zelf geen servers maken. null in de lijsten = alles. */
export const userQuotas = pgTable("user_quotas", {
  userId: integer("user_id").primaryKey().references(() => users.id, { onDelete: "cascade" }),
  maxRamMb: integer("max_ram_mb").notNull(),
  maxDiskMb: integer("max_disk_mb").notNull(),
  maxCpuPct: integer("max_cpu_pct").notNull(),
  maxServers: integer("max_servers").notNull(),
  maxDatabases: integer("max_databases").notNull(),
  templateIds: jsonb("template_ids").$type<number[] | null>(),
  nodeIds: jsonb("node_ids").$type<number[] | null>(),
  maxPortsPerServer: integer("max_ports_per_server"),
  updatedAt: ts("updated_at").notNull().defaultNow(),
});

/**
 * Verbruiksgeschiedenis per server voor de grafieken. Het panel meet elke minuut (resolution 60)
 * en vat samen naar 15 min (900) en 1 uur (3600); elke rij is het gemiddelde over `samples` metingen.
 * Bewaard: 60 → 24 u, 900 → 7 d, 3600 → 30 d (zie apps/web/server/stats-history.ts).
 * Netwerk in bytes/s; null als er geen vorige teller was om mee te vergelijken.
 */
export const serverStats = pgTable("server_stats", {
  serverId: integer("server_id").notNull().references(() => servers.id, { onDelete: "cascade" }),
  resolution: integer("resolution").notNull(),
  bucket: ts("bucket").notNull(),
  samples: integer("samples").notNull(),
  cpuPct: real("cpu_pct").notNull(),
  cpuMaxPct: real("cpu_max_pct").notNull(),
  memoryBytes: bigint("memory_bytes", { mode: "number" }).notNull(),
  memoryMaxBytes: bigint("memory_max_bytes", { mode: "number" }).notNull(),
  diskBytes: bigint("disk_bytes", { mode: "number" }).notNull(),
  rxBytesPerSec: real("rx_bytes_per_sec"),
  txBytesPerSec: real("tx_bytes_per_sec"),
}, (t) => [
  primaryKey({ columns: [t.serverId, t.resolution, t.bucket] }),
  index("server_stats_retention_idx").on(t.resolution, t.bucket),
]);

// ---------- pakketten en facturatie ----------

export const subscriptionStatus = pgEnum("subscription_status", ["pending", "active", "past_due", "suspended", "canceled"]);
export const invoiceStatus = pgEnum("invoice_status", ["open", "paid", "overdue", "void"]);

/**
 * Pakketten (plans): wat een gebruiker krijgt. De servers zitten in onderdelen (`plan_items`); mail, DNS-zones,
 * prijs, zichtbaarheid en volgorde gelden voor het hele pakket. Een pakket zonder onderdelen (alleen mail/DNS) mag.
 */
export const plans = pgTable("plans", {
  id: pk(),
  name: text("name").notNull(),
  description: text("description").notNull().default(""),
  /** Mailhosting die bij het pakket hoort (opgeteld over de lopende abonnementen; 0 = geen). Zie mail.user_quotas. */
  mailDomains: integer("mail_domains").notNull().default(0),
  mailMailboxes: integer("mail_mailboxes").notNull().default(0),
  mailAliases: integer("mail_aliases").notNull().default(0),
  mailStorageMb: integer("mail_storage_mb").notNull().default(0),
  /** Zones op de eigen DNS die bij het pakket horen (opgeteld over de lopende abonnementen; 0 = geen). */
  maxDnsZones: integer("max_dns_zones").notNull().default(0),
  /**
   * Uitgaande limiet (ontvangers) per mailbox van de klant, per uur/dag; null = de standaard (settings `mail.security`),
   * 0 = geen limiet. Volgorde: mailbox > klant (mail.customer_limits) > pakket > standaard; meerdere lopende pakketten:
   * het ruimste (0 wint).
   */
  mailSendLimitHour: integer("mail_send_limit_hour"),
  mailSendLimitDay: integer("mail_send_limit_day"),
  /** Prijs per maand in centen; 0 = gratis. */
  priceCents: integer("price_cents").notNull().default(0),
  currency: text("currency").notNull().default("EUR"),
  visible: boolean("visible").notNull().default(true),
  sortOrder: integer("sort_order").notNull().default(0),
  createdAt: createdAt(),
  updatedAt: ts("updated_at").notNull().defaultNow(),
}, (t) => [check("plans_price_nonneg", sql`${t.priceCents} >= 0`)]);

/** Onderdeel van een pakket: `quantity` servers van één type met vaste limieten (migratie 0061: elk oud pakket = één onderdeel). */
export const planItems = pgTable("plan_items", {
  id: pk(),
  planId: integer("plan_id").notNull().references(() => plans.id, { onDelete: "cascade" }),
  /** Volgorde binnen het pakket. */
  position: integer("position").notNull().default(0),
  type: serverType("type").notNull(),
  /** Optionele naam van het onderdeel ("Lobby", "Webshop"); leeg = het type. */
  label: text("label").notNull().default(""),
  /** Toegestane templates (minstens één, van hetzelfde type). */
  templateIds: jsonb("template_ids").$type<number[]>().notNull(),
  /** null = automatisch kiezen uit alle nodes; anders alleen deze nodes. */
  nodeIds: jsonb("node_ids").$type<number[] | null>(),
  ramMb: integer("ram_mb").notNull(),
  cpuPct: integer("cpu_pct").notNull(),
  diskMb: integer("disk_mb").notNull(),
  maxDatabases: integer("max_databases").notNull().default(0),
  maxBackups: integer("max_backups").notNull().default(0),
  /** Aantal poorten (allocations) per game-server; 0 voor websites. */
  allocations: integer("allocations").notNull().default(1),
  /** Zoveel servers van dit onderdeel per abonnement. */
  quantity: integer("quantity").notNull().default(1),
}, (t) => [index("plan_items_plan_idx").on(t.planId, t.position), check("plan_items_quantity", sql`${t.quantity} between 1 and 20`)]);

/** Abonnement: gebruiker ↔ pakket. De servers staan in `subscription_servers`. `free` = zonder facturen (toegekend of gratis pakket). */
export const subscriptions = pgTable("subscriptions", {
  id: pk(),
  userId: integer("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  planId: integer("plan_id").notNull().references(() => plans.id, { onDelete: "restrict" }),
  status: subscriptionStatus("status").notNull().default("pending"),
  free: boolean("free").notNull().default(false),
  /** Prijs op het moment van afsluiten (centen per maand). */
  priceCents: integer("price_cents").notNull().default(0),
  currency: text("currency").notNull().default("EUR"),
  cancelAtPeriodEnd: boolean("cancel_at_period_end").notNull().default(false),
  /** Dag van de maand waarop de periode begint (1-31; korter in korte maanden). */
  anchorDay: integer("anchor_day"),
  currentPeriodStart: ts("current_period_start"),
  currentPeriodEnd: ts("current_period_end"),
  /** Vervaldatum van de oudste openstaande factuur zodra die achterstallig is. */
  pastDueSince: ts("past_due_since"),
  suspendedAt: ts("suspended_at"),
  canceledAt: ts("canceled_at"),
  grantedBy: integer("granted_by").references(() => users.id, { onDelete: "set null" }),
  createdAt: createdAt(),
}, (t) => [index("subscriptions_user_idx").on(t.userId), index("subscriptions_status_idx").on(t.status)]);

/**
 * Eén server van een abonnement: per onderdeel en per aantal een rij (`slot` = 0..quantity-1).
 * - geleverd: `server_id` gezet;
 * - nog niet geleverd (mislukt, bv. geen capaciteit): `provisioned_at` null, `last_error` gezet; opnieuw proberen kan;
 * - verwijderd: `provisioned_at` gezet maar `server_id` null (eigenaar/admin/facturatie verwijderde de server).
 * Naam, template en variabelen zijn de keuze bij het bestellen (nodig om het opnieuw te proberen).
 */
export const subscriptionServers = pgTable("subscription_servers", {
  id: pk(),
  subscriptionId: integer("subscription_id").notNull().references(() => subscriptions.id, { onDelete: "cascade" }),
  /** null als het onderdeel later uit het pakket verwijderd is. */
  planItemId: integer("plan_item_id").references(() => planItems.id, { onDelete: "set null" }),
  slot: integer("slot").notNull().default(0),
  type: serverType("type").notNull(),
  serverId: integer("server_id").unique().references(() => servers.id, { onDelete: "set null" }),
  templateId: integer("template_id").references(() => templates.id, { onDelete: "set null" }),
  name: text("name").notNull(),
  variables: jsonb("variables").$type<Record<string, string>>().notNull().default({}),
  provisionedAt: ts("provisioned_at"),
  lastError: text("last_error"),
  attempts: integer("attempts").notNull().default(0),
  createdAt: createdAt(),
}, (t) => [index("subscription_servers_sub_idx").on(t.subscriptionId), index("subscription_servers_item_idx").on(t.planItemId)]);

/** Facturen. Nummer `<prefix><jaar>-<volgnummer>` via `invoice_sequences`. */
export const invoices = pgTable("invoices", {
  id: pk(),
  number: text("number").notNull().unique(),
  userId: integer("user_id").notNull().references(() => users.id, { onDelete: "restrict" }),
  subscriptionId: integer("subscription_id").references(() => subscriptions.id, { onDelete: "set null" }),
  description: text("description").notNull(),
  amountCents: integer("amount_cents").notNull(),
  currency: text("currency").notNull(),
  status: invoiceStatus("status").notNull().default("open"),
  periodStart: ts("period_start"),
  periodEnd: ts("period_end"),
  issuedAt: ts("issued_at").notNull().defaultNow(),
  dueAt: ts("due_at").notNull(),
  paidAt: ts("paid_at"),
  /** Klantgegevens op het moment van uitgeven. */
  customerName: text("customer_name"),
  customerDiscordId: text("customer_discord_id"),
  provider: text("provider"),
  providerPaymentId: text("provider_payment_id"),
  checkoutUrl: text("checkout_url"),
  createdAt: createdAt(),
}, (t) => [index("invoices_user_idx").on(t.userId), index("invoices_subscription_idx").on(t.subscriptionId), index("invoices_status_idx").on(t.status, t.dueAt)]);

export const invoiceSequences = pgTable("invoice_sequences", {
  year: integer("year").primaryKey(),
  last: integer("last").notNull(),
});

/** Verwerkte webhook-events van betaalproviders (idempotentie). */
export const billingEvents = pgTable("billing_events", {
  provider: text("provider").notNull(),
  eventId: text("event_id").notNull(),
  invoiceId: integer("invoice_id").references(() => invoices.id, { onDelete: "set null" }),
  receivedAt: ts("received_at").notNull().defaultNow(),
}, (t) => [primaryKey({ columns: [t.provider, t.eventId] })]);

// ---------- onderhoud en import (agent hostops) ----------

/** Evacuatie van een node: servers één (of N) tegelijk verhuizen met admin.servers.transfer. */
export const nodeEvacuations = pgTable("node_evacuations", {
  id: pk(),
  nodeId: integer("node_id").notNull().references(() => nodes.id, { onDelete: "cascade" }),
  /** running | completed | cancelled */
  status: text("status").notNull().default("running"),
  concurrency: integer("concurrency").notNull().default(1),
  createdBy: integer("created_by").references(() => users.id, { onDelete: "set null" }),
  createdAt: createdAt(),
  finishedAt: ts("finished_at"),
}, (t) => [index("node_evacuations_node_idx").on(t.nodeId)]);

export const nodeEvacuationItems = pgTable("node_evacuation_items", {
  id: pk(),
  evacuationId: integer("evacuation_id").notNull().references(() => nodeEvacuations.id, { onDelete: "cascade" }),
  serverId: integer("server_id").references(() => servers.id, { onDelete: "set null" }),
  serverUuid: uuid("server_uuid").notNull(),
  serverName: text("server_name").notNull(),
  /** Gekozen doel; null + auto = nog te kiezen bij het starten. */
  targetNodeId: integer("target_node_id").references(() => nodes.id, { onDelete: "set null" }),
  auto: boolean("auto").notNull().default(true),
  /** queued | running | done | failed | cancelled */
  status: text("status").notNull().default("queued"),
  error: text("error"),
  /** Na de verhuizing: nieuw adres en DNS-records die de eigenaar moet aanpassen. */
  result: jsonb("result").$type<{ newAddress: string | null; dns: Array<{ hostname: string; type: "A" | "SRV"; value: string | null; changed: boolean | null }> }>(),
  position: integer("position").notNull().default(0),
  startedAt: ts("started_at"),
  finishedAt: ts("finished_at"),
}, (t) => [index("node_evacuation_items_evac_idx").on(t.evacuationId)]);

/**
 * Import vanuit Pterodactyl/Pelican. Eén rij per import; de sleutels (`_enc`) worden gewist zodra de import
 * klaar is of ontkoppeld wordt. `snapshot` = wat de bron-API gaf, `mapping` = keuzes van de admin.
 */
export const importSessions = pgTable("import_sessions", {
  id: pk(),
  kind: text("kind").notNull(),
  url: text("url").notNull(),
  apiKeyEnc: text("api_key_enc"),
  clientKeyEnc: text("client_key_enc"),
  /** SFTP-login op de bron-nodes; wachtwoord versleuteld. */
  sftp: jsonb("sftp").$type<{ username: string; passwordEnc: string; host: string | null; port: number | null }>(),
  snapshot: jsonb("snapshot").notNull(),
  mapping: jsonb("mapping").notNull().default({}),
  /** ready | running | done | cancelled */
  state: text("state").notNull().default("ready"),
  createdBy: integer("created_by").references(() => users.id, { onDelete: "set null" }),
  fetchedAt: ts("fetched_at").notNull().defaultNow(),
  createdAt: createdAt(),
});

/** Voortgang per bronserver. */
export const importItems = pgTable("import_items", {
  sessionId: integer("session_id").notNull().references(() => importSessions.id, { onDelete: "cascade" }),
  sourceServerId: integer("source_server_id").notNull(),
  /** pending | creating | copying | done | failed | skipped */
  status: text("status").notNull().default("pending"),
  error: text("error"),
  method: text("method"),
  serverId: integer("server_id").references(() => servers.id, { onDelete: "set null" }),
  newUuid: uuid("new_uuid"),
  bytes: bigint("bytes", { mode: "number" }).notNull().default(0),
  startedAt: ts("started_at"),
  finishedAt: ts("finished_at"),
}, (t) => [primaryKey({ columns: [t.sessionId, t.sourceServerId] })]);

// ---------- speleractiviteit ----------

/**
 * Speelsessies per server (tab Activiteit). Open sessie = `left_at` null. Bron: join/leave uit de console
 * (daemon) of de periodieke ping (vangnet). Uniek op (server, naam, joined_at): een herhaald join-event is een no-op.
 * `end_reason`: leave | server_stop | crash | sleep | unknown. Bewaard 90 dagen (retention).
 */
export const playerSessions = pgTable("player_sessions", {
  id: bigint("id", { mode: "number" }).primaryKey().generatedAlwaysAsIdentity(),
  serverId: integer("server_id").notNull().references(() => servers.id, { onDelete: "cascade" }),
  name: text("name").notNull(),
  playerUuid: uuid("player_uuid"),
  joinedAt: ts("joined_at").notNull(),
  leftAt: ts("left_at"),
  endReason: text("end_reason"),
}, (t) => [
  uniqueIndex("player_sessions_unique").on(t.serverId, t.name, t.joinedAt),
  index("player_sessions_server_idx").on(t.serverId, t.joinedAt),
  index("player_sessions_open_idx").on(t.serverId).where(sql`${t.leftAt} is null`),
  index("player_sessions_left_idx").on(t.leftAt),
]);

/**
 * Statusovergangen voor de tijdlijn (start, stop, sleep, wake), afgeleid uit de statusmeldingen van de daemon.
 * Crashes staan al in het activiteitenlog (`server.crashed`) en worden daar gelezen. Bewaard 90 dagen.
 */
export const serverEvents = pgTable("server_events", {
  id: bigint("id", { mode: "number" }).primaryKey().generatedAlwaysAsIdentity(),
  serverId: integer("server_id").notNull().references(() => servers.id, { onDelete: "cascade" }),
  kind: text("kind").notNull(),
  at: ts("at").notNull().defaultNow(),
}, (t) => [index("server_events_server_idx").on(t.serverId, t.at), index("server_events_at_idx").on(t.at)]);

// ---------- observability (docs/monitoring.md) ----------

/**
 * Monitoringpagina in Beheer: één waarde per meetreeks per minuut (sleutel bv. `trpc.requests`, `node.3.cpu`).
 * Bewaartermijn 14 dagen (retention.ts); geen gebruikers- of serverdata in de sleutels.
 */
export const monitoringSamples = pgTable("monitoring_samples", {
  key: text("key").notNull(),
  at: ts("at").notNull(),
  value: doublePrecision("value").notNull(),
}, (t) => [primaryKey({ columns: [t.key, t.at] }), index("monitoring_samples_at_idx").on(t.at)]);

/**
 * Foutenoverzicht in Beheer: fouten gegroepeerd op `fingerprint` (bron + soort + genormaliseerde oorzaak). Teksten zijn
 * al geschoond (geen e-mailadressen, IP's, tokens, wachtwoorden). `samples`: de laatste 10 voorvallen.
 * `resolved_at` gevuld = opgelost; een nieuw voorval daarna opent de groep opnieuw (en meldt hem opnieuw).
 */
export const errorGroups = pgTable("error_groups", {
  id: pk(),
  fingerprint: text("fingerprint").notNull().unique(),
  /** server_crash | backup | backup_verify | deploy | install | import | update | clone | move | daemon | panel_5xx */
  source: text("source").notNull(),
  /** Korte soort binnen de bron, bv. `oom`, `exit`, `caddy_sync`, `servers.power`. */
  kind: text("kind").notNull(),
  cause: text("cause").notNull(),
  lastMessage: text("last_message").notNull(),
  count: integer("count").notNull().default(1),
  firstSeenAt: ts("first_seen_at").notNull().defaultNow(),
  lastSeenAt: ts("last_seen_at").notNull().defaultNow(),
  resolvedAt: ts("resolved_at"),
  resolvedBy: integer("resolved_by").references(() => users.id, { onDelete: "set null" }),
  serverId: integer("server_id").references(() => servers.id, { onDelete: "set null" }),
  nodeId: integer("node_id").references(() => nodes.id, { onDelete: "set null" }),
  /** Pad binnen het panel naar de details/log. */
  link: text("link"),
  samples: jsonb("samples").$type<{ at: string; message: string; serverId: number | null }[]>().notNull().default(sql`'[]'::jsonb`),
}, (t) => [index("error_groups_last_seen_idx").on(t.lastSeenAt), index("error_groups_server_idx").on(t.serverId)]);

/**
 * Uptime-checks van buitenaf (vanaf het panel en optioneel vanaf een andere node). Het doel ligt vast op een domein
 * (`http`) of allocation (`tcp`/`minecraft`) van de server zelf: nooit een vrije URL of host (SSRF).
 * `auto` = automatisch aangemaakt voor een site met een domein; verwijderen zet hem dan alleen uit.
 */
export const uptimeChecks = pgTable("uptime_checks", {
  id: pk(),
  serverId: integer("server_id").notNull().references(() => servers.id, { onDelete: "cascade" }),
  /** http | tcp | minecraft */
  kind: text("kind").notNull(),
  domainId: integer("domain_id").references(() => domains.id, { onDelete: "cascade" }),
  allocationId: integer("allocation_id").references(() => allocations.id, { onDelete: "cascade" }),
  enabled: boolean("enabled").notNull().default(true),
  auto: boolean("auto").notNull().default(false),
  intervalSeconds: integer("interval_seconds").notNull().default(60),
  /** Melding na zoveel mislukte checks op rij (en weer bij herstel). */
  failThreshold: integer("fail_threshold").notNull().default(3),
  fromNodeId: integer("from_node_id").references(() => nodes.id, { onDelete: "set null" }),
  /** unknown | up | down */
  state: text("state").notNull().default("unknown"),
  consecutiveFailures: integer("consecutive_failures").notNull().default(0),
  /** Er is een "down"-melding verstuurd (de herstelmelding volgt bij de eerste geslaagde check). */
  alerted: boolean("alerted").notNull().default(false),
  lastCheckedAt: ts("last_checked_at"),
  nextCheckAt: ts("next_check_at").notNull().defaultNow(),
  lastLatencyMs: integer("last_latency_ms"),
  lastError: text("last_error"),
  createdAt: createdAt(),
}, (t) => [
  index("uptime_checks_server_idx").on(t.serverId),
  index("uptime_checks_due_idx").on(t.nextCheckAt),
  uniqueIndex("uptime_checks_domain_uq").on(t.domainId, t.kind),
  uniqueIndex("uptime_checks_allocation_uq").on(t.allocationId, t.kind),
]);

/** Elke uitkomst van een uptime-check (7 dagen; per bron: `panel` of een node). */
export const uptimeResults = pgTable("uptime_results", {
  id: bigint("id", { mode: "number" }).primaryKey().generatedAlwaysAsIdentity(),
  checkId: integer("check_id").notNull().references(() => uptimeChecks.id, { onDelete: "cascade" }),
  at: ts("at").notNull().defaultNow(),
  ok: boolean("ok").notNull(),
  latencyMs: integer("latency_ms"),
  error: text("error"),
  /** null = vanaf het panel, anders de node die de check deed. */
  nodeId: integer("node_id").references(() => nodes.id, { onDelete: "set null" }),
}, (t) => [index("uptime_results_check_idx").on(t.checkId, t.at), index("uptime_results_at_idx").on(t.at)]);

/** Uptime per check per dag (UTC), voor de 30/90-dagenbalk; 90 dagen bewaard. */
export const uptimeDaily = pgTable("uptime_daily", {
  checkId: integer("check_id").notNull().references(() => uptimeChecks.id, { onDelete: "cascade" }),
  day: text("day").notNull(),
  okCount: integer("ok_count").notNull().default(0),
  total: integer("total").notNull().default(0),
  latencySumMs: bigint("latency_sum_ms", { mode: "number" }).notNull().default(0),
}, (t) => [primaryKey({ columns: [t.checkId, t.day] })]);

// ---------- mail (schema `mail`) ----------
// Het panel schrijft; Postfix/Dovecot lezen alleen de views met de rol `mail_reader` (boot.ts).
// Adressen en domeinen staan altijd in kleine letters.

export const mail = pgSchema("mail");

export const mailDomains = mail.table("domains", {
  id: pk(),
  domain: text("domain").notNull().unique(),
  description: text("description"),
  /** 0 = onbeperkt */
  maxMailboxes: integer("max_mailboxes").notNull().default(0),
  /** 0 = onbeperkt; bovengrens voor de som van mailboxes.quota_mb */
  maxQuotaMb: integer("max_quota_mb").notNull().default(0),
  /** pending | ok | error */
  dnsStatus: text("dns_status").notNull().default("pending"),
  dnsCheckedAt: ts("dns_checked_at"),
  /** Laatste DNS-controle per record-id (voor dnsRecords zonder live lookup). */
  dnsLastCheck: jsonb("dns_last_check").$type<Record<string, { status: string; actual: string[]; value?: string }>>(),
  active: boolean("active").notNull().default(true),
  ownerUserId: integer("owner_user_id").references(() => users.id, { onDelete: "set null" }),
  /**
   * Eigendom bewezen (TXT `_bssg-verify.<domein>` = `bssg-verify=<verify_token>`), of door een admin gemaakt/gemarkeerd.
   * null = ongeverifieerd: het domein staat dan in geen enkele view, dus Postfix/Dovecot kennen het niet.
   */
  verifiedAt: ts("verified_at"),
  verifyToken: text("verify_token"),
  /**
   * MTA-STS (RFC 8461): none = geen policy; testing/enforce = het panel serveert
   * `https://mta-sts.<domein>/.well-known/mta-sts.txt` (mx = MAIL_HOSTNAME). Het `id` in `_mta-sts.<domein>` is een hash
   * van de policy-tekst, dus verandert vanzelf bij elke wijziging.
   */
  mtaStsMode: text("mta_sts_mode").notNull().default("testing"),
  createdAt: createdAt(),
  /**
   * Automatische verificatie (apps/web/server/auto-verify.ts): begin van het huidige venster (null = created_at; "Nu
   * controleren" op een verlopen domein zet hem op nu), de volgende geplande controle (null = niet gepland: geverifieerd
   * of verlopen na 14 dagen) en de laatste controle door de taak of de knop.
   */
  autoVerifySince: ts("auto_verify_since"),
  autoVerifyNextAt: ts("auto_verify_next_at"),
  autoVerifyLastAt: ts("auto_verify_last_at"),
  /**
   * Laatste keer dat het panel de mailrecords automatisch zette (apps/web/server/mail/dns-auto.ts): waar (eigen DNS,
   * Cloudflare), botsingen met eigen records, fout. null = nog nooit.
   */
  dnsAuto: jsonb("dns_auto").$type<MailDnsAutoState>(),
}, (t) => [index("mail_domains_owner_idx").on(t.ownerUserId), index("mail_domains_auto_verify_idx").on(t.autoVerifyNextAt)]);

/** Zie mail_domains.dns_auto (en de setting `mail.dns_host_state` voor de mailserver zelf). */
export interface MailDnsAutoState {
  syncedAt: string;
  error: string | null;
  /** Botsingen in Cloudflare (die op de eigen DNS staan in dns_zones.conflicts). */
  cloudflareConflicts: Array<{ name: string; type: string; wanted: string[]; found: string[] }>;
}

/**
 * Mailrecords die het panel in een Cloudflare-zone zette (of overnam omdat ze al precies goed stonden: `adopted`), zodat
 * het ze bij het verwijderen van een maildomein of het uitzetten van mail weer weghaalt, en alleen die. `domain` = het
 * maildomein, null = de mailserver zelf (A/AAAA/SPF van MAIL_HOSTNAME, DMARC-autorisaties).
 */
export const mailCloudflareRecords = pgTable("mail_cloudflare_records", {
  id: pk(),
  providerId: integer("provider_id").notNull().references(() => dnsProviders.id, { onDelete: "cascade" }),
  zoneId: text("zone_id").notNull(),
  zoneName: text("zone_name").notNull(),
  recordId: text("record_id").notNull(),
  domain: text("domain"),
  /** Record-id uit de mailset (mx, spf, dkim, host_spf, dmarc_auth, …). */
  ref: text("ref").notNull(),
  type: text("type").notNull(),
  name: text("name").notNull(),
  /** Genormaliseerde waarde (MX/SRV met prioriteit vooraan). */
  content: text("content").notNull(),
  /** Stond er al precies zo: bij weghalen alleen vergeten, niet verwijderen. */
  adopted: boolean("adopted").notNull().default(false),
  createdAt: createdAt(),
}, (t) => [uniqueIndex("mail_cloudflare_records_record_uq").on(t.providerId, t.recordId), index("mail_cloudflare_records_domain_idx").on(t.domain)]);

/**
 * Domeinbeheerders: een gebruiker die een maildomein van een ander mag beheren met deze rechten (zie
 * packages/api/mail-admins-schemas.ts: mailboxes, aliases, shared, security, backups, imports, dns, reports, quarantine,
 * admins). Nooit de eigenaar zelf; verwijderen/overdragen van het domein blijft bij eigenaar en admin.
 */
export const mailDomainAdmins = mail.table("domain_admins", {
  domainId: integer("domain_id").notNull().references(() => mailDomains.id, { onDelete: "cascade" }),
  userId: integer("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  permissions: text("permissions").array().notNull().default(sql`'{}'::text[]`),
  createdBy: integer("created_by").references(() => users.id, { onDelete: "set null" }),
  createdAt: createdAt(),
}, (t) => [primaryKey({ columns: [t.domainId, t.userId] }), index("mail_domain_admins_user_idx").on(t.userId)]);

/**
 * Laatst gezien: heeft deze eigenaar (van domeinen met beheerders) mail? De scheduler vergelijkt het met nu en meldt een
 * overgang aan de domeinbeheerders (`mail_access` paused/resumed, server/mail/access-notify.ts). Een nieuwe rij is
 * alleen het uitgangspunt (geen melding).
 */
export const mailOwnerAccess = mail.table("owner_access", {
  userId: integer("user_id").primaryKey().references(() => users.id, { onDelete: "cascade" }),
  hasMail: boolean("has_mail").notNull(),
  changedAt: ts("changed_at").notNull().defaultNow(),
});

/**
 * Mailhosting per klant (override): staat er een rij, dan geldt die (ook `enabled = false`); anders de som van de
 * mail-limieten van de lopende pakketten van de gebruiker; anders geen mail. Opslag = som van mailboxes.quota_mb.
 */
export const mailUserQuotas = mail.table("user_quotas", {
  userId: integer("user_id").primaryKey().references(() => users.id, { onDelete: "cascade" }),
  enabled: boolean("enabled").notNull().default(true),
  maxDomains: integer("max_domains").notNull().default(0),
  maxMailboxes: integer("max_mailboxes").notNull().default(0),
  maxAliases: integer("max_aliases").notNull().default(0),
  maxStorageMb: integer("max_storage_mb").notNull().default(0),
  createdAt: createdAt(),
  updatedAt: ts("updated_at").notNull().defaultNow(),
});

/**
 * Uitgaande limiet per mailbox voor alle mailboxen in de domeinen van een klant (null = de standaard uit settings
 * `mail.security`); een eigen limiet van de mailbox gaat voor. Los van user_quotas: daar betekent een rij "eigen
 * instelling in plaats van de pakketten".
 */
export const mailCustomerLimits = mail.table("customer_limits", {
  userId: integer("user_id").primaryKey().references(() => users.id, { onDelete: "cascade" }),
  sendLimitHour: integer("send_limit_hour"),
  sendLimitDay: integer("send_limit_day"),
  updatedAt: ts("updated_at").notNull().defaultNow(),
});

export const mailMailboxes = mail.table("mailboxes", {
  id: pk(),
  domainId: integer("domain_id").notNull().references(() => mailDomains.id, { onDelete: "cascade" }),
  localPart: text("local_part").notNull(),
  /** local_part@domain */
  address: text("address").notNull().unique(),
  name: text("name").notNull().default(""),
  /** Dovecot-formaat: {ARGON2ID}$argon2id$v=19$m=65536,t=3,p=1$… */
  passwordHash: text("password_hash").notNull(),
  quotaMb: integer("quota_mb").notNull().default(1024),
  lastLogin: ts("last_login"),
  active: boolean("active").notNull().default(true),
  /**
   * Gedeelde mailbox: niemand logt er zelf op in (willekeurig wachtwoord); de leden (mail.mailbox_members) zien hem in
   * hun eigen IMAP-account onder `Shared/<adres>/` (Dovecot ACL + shared namespace).
   */
  shared: boolean("shared").notNull().default(false),
  createdAt: createdAt(),
  /** Uitgaande limiet (ontvangers) per uur/dag; null = die van de klant (user_quotas) of de standaard (settings `mail.security`); 0 = geen limiet. */
  sendLimitHour: integer("send_limit_hour"),
  sendLimitDay: integer("send_limit_day"),
  /** Versturen geblokkeerd (automatisch na een veelvoud van de limiet, of door een admin): Postfix weigert submission (view v_send_blocked). */
  sendBlockedAt: ts("send_blocked_at"),
  sendBlockedReason: text("send_blocked_reason"),
  /** Het hoofdwachtwoord geldt alleen voor de webmail; mailprogramma's (IMAP/SMTP) alleen met een app-wachtwoord. */
  webmailOnly: boolean("webmail_only").notNull().default(false),
  /** TOTP voor de webmail (versleuteld); `totp_enabled_at` null = (nog) niet aan. */
  totpSecretEnc: text("totp_secret_enc"),
  totpEnabledAt: ts("totp_enabled_at"),
}, (t) => [uniqueIndex("mail_mailboxes_domain_local_unique").on(t.domainId, t.localPart)]);

/** Leden van een gedeelde mailbox: rechten read (lezen, eigen gelezen-vlaggen) of write (ook verplaatsen/verwijderen/opslaan). */
export const mailMailboxMembers = mail.table("mailbox_members", {
  id: pk(),
  mailboxId: integer("mailbox_id").notNull().references(() => mailMailboxes.id, { onDelete: "cascade" }),
  memberId: integer("member_id").notNull().references(() => mailMailboxes.id, { onDelete: "cascade" }),
  /** read | write */
  rights: text("rights").notNull().default("write"),
  /** Mag versturen als het adres van de gedeelde mailbox (mail.v_senders). */
  sendAs: boolean("send_as").notNull().default(true),
  createdAt: createdAt(),
}, (t) => [uniqueIndex("mail_mailbox_members_unique").on(t.mailboxId, t.memberId), index("mail_mailbox_members_member_idx").on(t.memberId)]);

/**
 * Distributielijsten: één adres naar alle leden (via mail.v_aliases). `members_only`: alleen leden (envelope-afzender of
 * From) mogen naar de lijst sturen; Rspamd controleert dat met de map lists.map van de daemon.
 */
export const mailLists = mail.table("lists", {
  id: pk(),
  domainId: integer("domain_id").notNull().references(() => mailDomains.id, { onDelete: "cascade" }),
  address: text("address").notNull().unique(),
  name: text("name").notNull().default(""),
  membersOnly: boolean("members_only").notNull().default(false),
  active: boolean("active").notNull().default(true),
  createdAt: createdAt(),
}, (t) => [index("mail_lists_domain_idx").on(t.domainId)]);

export const mailListMembers = mail.table("list_members", {
  id: pk(),
  listId: integer("list_id").notNull().references(() => mailLists.id, { onDelete: "cascade" }),
  address: text("address").notNull(),
  createdAt: createdAt(),
}, (t) => [uniqueIndex("mail_list_members_unique").on(t.listId, t.address)]);
/**
 * App-wachtwoorden per mailbox (voor mailprogramma's). `password_hash` in Dovecot-formaat (Argon2id, zoals
 * mailboxes.password_hash); `lookup` = eerste 16 hex-tekens van sha256(wachtwoord), zodat Dovecot (functie
 * mail.app_password_auth) zonder alle hashes te proberen de juiste rij vindt. Intrekken = verwijderen.
 */
export const mailAppPasswords = mail.table("app_passwords", {
  id: pk(),
  mailboxId: integer("mailbox_id").notNull().references(() => mailMailboxes.id, { onDelete: "cascade" }),
  name: text("name").notNull(),
  passwordHash: text("password_hash").notNull(),
  lookup: text("lookup").notNull(),
  createdAt: createdAt(),
  lastUsedAt: ts("last_used_at"),
  lastUsedIp: text("last_used_ip"),
}, (t) => [uniqueIndex("mail_app_passwords_lookup_unique").on(t.mailboxId, t.lookup)]);

export const mailAliases = mail.table("aliases", {
  id: pk(),
  domainId: integer("domain_id").notNull().references(() => mailDomains.id, { onDelete: "cascade" }),
  /** local@domein, of @domein voor de catch-all */
  address: text("address").notNull().unique(),
  /** Komma-gescheiden doeladressen */
  goto: text("goto").notNull(),
  active: boolean("active").notNull().default(true),
  createdAt: createdAt(),
}, (t) => [index("mail_aliases_domain_idx").on(t.domainId)]);

export const mailDkimKeys = mail.table("dkim_keys", {
  id: pk(),
  domainId: integer("domain_id").notNull().references(() => mailDomains.id, { onDelete: "cascade" }),
  selector: text("selector").notNull(),
  privateKeyEnc: text("private_key_enc").notNull(),
  /** Base64 DER (SubjectPublicKeyInfo), voor het p=-veld */
  publicKey: text("public_key").notNull(),
  active: boolean("active").notNull().default(false),
  createdAt: createdAt(),
  rotatedAt: ts("rotated_at"),
}, (t) => [index("mail_dkim_domain_idx").on(t.domainId)]);

/** Actieve, geverifieerde domeinen (een ongeverifieerd klantdomein bestaat voor Postfix/Dovecot niet). */
export const mailVDomains = mail.view("v_domains", { domain: text("domain").notNull() }).as(sql`select domain from mail.domains where active and verified_at is not null`);

/** Actieve mailboxen van actieve domeinen; maildir relatief t.o.v. /var/vmail. */
export const mailVMailboxes = mail
  .view("v_mailboxes", {
    address: text("address").notNull(),
    domain: text("domain").notNull(),
    localPart: text("local_part").notNull(),
    passwordHash: text("password_hash").notNull(),
    quotaMb: integer("quota_mb").notNull(),
    maildir: text("maildir").notNull(),
    /** Hoofdwachtwoord alleen voor de webmail (Dovecot: alleen nog app-wachtwoorden en de master-login). */
    webmailOnly: boolean("webmail_only").notNull(),
  })
  .as(sql`select m.address, d.domain, m.local_part, m.password_hash, m.quota_mb, d.domain || '/' || m.local_part || '/' as maildir, m.webmail_only from mail.mailboxes m join mail.domains d on d.id = m.domain_id where m.active and d.active and d.verified_at is not null`);

/** Mailboxen die niet mogen versturen (Postfix check_sasl_access op submission → 550). */
export const mailVSendBlocked = mail
  .view("v_send_blocked", { address: text("address").notNull() })
  .as(sql`select m.address from mail.mailboxes m where m.send_blocked_at is not null`);

/** IP's met een lopende blokkade (Dovecot deny-passdb, Postfix check_client_access op submission). */
export const mailVIpBlocks = mail
  .view("v_ip_blocks", { ip: text("ip").notNull() })
  .as(sql`select distinct b.ip from mail.ip_blocks b where b.lifted_at is null and b.expires_at > now()`);

/**
 * Weergavenaam per actieve mailbox (mail.mailboxes.name, alleen als die gezet is). Postfix voegt hem bij ingelogde
 * submission toe (check_sasl_access), Rspamd zet hem in From als de client geen eigen naam meegaf (vóór DKIM).
 */
export const mailVDisplayNames = mail
  .view("v_display_names", { address: text("address").notNull(), name: text("name").notNull() })
  .as(sql`select m.address, btrim(m.name) as name from mail.mailboxes m join mail.domains d on d.id = m.domain_id where m.active and d.active and d.verified_at is not null and btrim(coalesce(m.name, '')) <> ''`);

/** Actieve aliassen van actieve domeinen (goto komma-gescheiden). */
export const mailVAliases = mail
  .view("v_aliases", { address: text("address").notNull(), goto: text("goto").notNull() })
  .as(
    sql`select a.address, a.goto from mail.aliases a join mail.domains d on d.id = a.domain_id where a.active and d.active and d.verified_at is not null union all select l.address, string_agg(lm.address, ',' order by lm.address) as goto from mail.lists l join mail.domains d on d.id = l.domain_id join mail.list_members lm on lm.list_id = l.id where l.active and d.active and d.verified_at is not null group by l.address`,
  );

/**
 * smtpd_sender_login_maps: elke mailbox mag als zichzelf versturen; een aliasadres mag versturen door elke actieve
 * mailbox in goto. Catch-all-aliassen (`@domein`) tellen niet mee (anders mag zo'n mailbox als elk adres versturen).
 */
export const mailVSenders = mail
  .view("v_senders", { sender: text("sender").notNull(), login: text("login").notNull() })
  .as(
    sql`select m.address as sender, m.address as login from mail.mailboxes m join mail.domains d on d.id = m.domain_id where m.active and d.active and d.verified_at is not null union select a.address as sender, mb.address as login from mail.aliases a join mail.domains d on d.id = a.domain_id cross join lateral unnest(string_to_array(a.goto, ',')) as g(target) join mail.mailboxes mb on mb.address = lower(trim(g.target)) and mb.active join mail.domains md on md.id = mb.domain_id and md.active and md.verified_at is not null where a.active and d.active and d.verified_at is not null and a.address not like '@%' union select s.address as sender, mb.address as login from mail.mailbox_members mm join mail.mailboxes s on s.id = mm.mailbox_id and s.active join mail.domains sd on sd.id = s.domain_id and sd.active and sd.verified_at is not null join mail.mailboxes mb on mb.id = mm.member_id and mb.active join mail.domains md on md.id = mb.domain_id and md.active and md.verified_at is not null where mm.send_as`,
  );

/**
 * Tijdelijke logins voor een lopende mailimport (Dovecot-passdb, deploy/mail/dovecot/import-passdb.conf.ext): de
 * importcontainer logt in als het mailboxadres met een willekeurig token (`{SHA256.HEX}` van het token), alleen zolang
 * de import loopt en het token niet verlopen is.
 */
export const mailVImportLogins = mail
  .view("v_import_logins", { address: text("address").notNull(), password: text("password").notNull() })
  .as(
    sql`select m.address, '{SHA256.HEX}' || i.dest_token_hash as password from mail.imports i join mail.mailboxes m on m.id = i.mailbox_id and m.active join mail.domains d on d.id = m.domain_id and d.active and d.verified_at is not null where i.status = 'running' and i.dest_token_hash is not null and i.dest_token_expires_at > now()`,
  );

// ---------- beveiliging (schema `mail`) ----------

/**
 * Blokkades per IP (brute force op IMAP/ManageSieve/SMTP-submission/webmail, of met de hand). Actief = niet opgeheven
 * en `expires_at` in de toekomst. `level` = hoeveelste blokkade binnen 30 dagen (de duur loopt op).
 */
export const mailIpBlocks = mail.table("ip_blocks", {
  id: pk(),
  ip: text("ip").notNull(),
  /** bruteforce | manual */
  reason: text("reason").notNull(),
  level: integer("level").notNull().default(1),
  failures: integer("failures").notNull().default(0),
  services: text("services").array().notNull().default(sql`'{}'::text[]`),
  /** Laatst geprobeerde gebruikersnamen (max. 10). */
  usernames: text("usernames").array().notNull().default(sql`'{}'::text[]`),
  note: text("note"),
  createdAt: createdAt(),
  expiresAt: ts("expires_at").notNull(),
  liftedAt: ts("lifted_at"),
  liftedBy: integer("lifted_by").references(() => users.id, { onDelete: "set null" }),
  createdBy: integer("created_by").references(() => users.id, { onDelete: "set null" }),
}, (t) => [index("mail_ip_blocks_ip_idx").on(t.ip, t.createdAt), index("mail_ip_blocks_expires_idx").on(t.expiresAt)]);

/** Mislukte logins per IP (uit de logs van Dovecot/Postfix via de daemon, en van de webmail). 2 dagen bewaard. */
export const mailAuthFailures = mail.table("auth_failures", {
  id: bigint("id", { mode: "number" }).primaryKey().generatedAlwaysAsIdentity(),
  ip: text("ip").notNull(),
  at: ts("at").notNull(),
  /** imap | pop3 | sieve | submission | submissions | webmail */
  service: text("service").notNull(),
  username: text("username"),
  attempts: integer("attempts").notNull().default(1),
}, (t) => [index("mail_auth_failures_ip_at_idx").on(t.ip, t.at), index("mail_auth_failures_at_idx").on(t.at)]);

/** Overschrijdingen van de uitgaande limiet (PANEL_RATELIMIT-regels van Rspamd via de daemon). 30 dagen bewaard. */
export const mailSendLimitHits = mail.table("send_limit_hits", {
  id: bigint("id", { mode: "number" }).primaryKey().generatedAlwaysAsIdentity(),
  mailboxId: integer("mailbox_id").references(() => mailMailboxes.id, { onDelete: "cascade" }),
  address: text("address").notNull(),
  at: ts("at").notNull(),
  /** hour | day */
  window: text("window").notNull(),
  /** Al verstuurd in het venster (zonder dit bericht). */
  sent: integer("sent").notNull(),
  limit: integer("limit").notNull(),
  /** Geweigerde ontvangers in het venster, dit bericht inbegrepen. */
  refused: integer("refused").notNull(),
  queueId: text("queue_id"),
}, (t) => [index("mail_send_limit_hits_at_idx").on(t.at), index("mail_send_limit_hits_mailbox_idx").on(t.mailboxId, t.at)]);

// ---------- DMARC-rapporten (schema `mail`) ----------

/**
 * Ontvangen DMARC-aggregaterapporten (RFC 7489 `rua`, adres dmarc-reports@MAIL_HOSTNAME). Alleen voor bekende
 * maildomeinen; uniek per rapporteur (`org_name`) + `report_id` (dedup). Bewaartermijn 180 dagen (op `end_at`).
 * De tellers zijn de som over de records (pass = DKIM- of SPF-alignment geslaagd).
 */
export const mailDmarcReports = mail.table("dmarc_reports", {
  id: pk(),
  domainId: integer("domain_id").notNull().references(() => mailDomains.id, { onDelete: "cascade" }),
  /** policy_published/domain */
  domain: text("domain").notNull(),
  orgName: text("org_name").notNull(),
  orgEmail: text("org_email"),
  reportId: text("report_id").notNull(),
  beginAt: ts("begin_at").notNull(),
  endAt: ts("end_at").notNull(),
  /** Gepubliceerd beleid zoals de rapporteur het zag: p, sp, adkim, aspf, pct */
  policyP: text("policy_p").notNull(),
  policySp: text("policy_sp"),
  policyAdkim: text("policy_adkim"),
  policyAspf: text("policy_aspf"),
  policyPct: integer("policy_pct"),
  errors: jsonb("errors").$type<string[]>().notNull().default([]),
  messages: bigint("messages", { mode: "number" }).notNull().default(0),
  passed: bigint("passed", { mode: "number" }).notNull().default(0),
  dkimAligned: bigint("dkim_aligned", { mode: "number" }).notNull().default(0),
  spfAligned: bigint("spf_aligned", { mode: "number" }).notNull().default(0),
  receivedAt: ts("received_at").notNull().defaultNow(),
}, (t) => [uniqueIndex("mail_dmarc_reports_org_report_unique").on(t.orgName, t.reportId), index("mail_dmarc_reports_domain_begin_idx").on(t.domainId, t.beginAt), index("mail_dmarc_reports_end_idx").on(t.endAt)]);

/** Eén `<record>` van een DMARC-rapport (bron-IP met aantal en uitkomst). */
export const mailDmarcRecords = mail.table("dmarc_records", {
  id: pk(),
  dmarcReportId: integer("dmarc_report_id").notNull().references(() => mailDmarcReports.id, { onDelete: "cascade" }),
  sourceIp: text("source_ip").notNull(),
  count: bigint("count", { mode: "number" }).notNull(),
  /** none | quarantine | reject */
  disposition: text("disposition").notNull(),
  dkimAligned: boolean("dkim_aligned").notNull(),
  spfAligned: boolean("spf_aligned").notNull(),
  headerFrom: text("header_from").notNull(),
  envelopeFrom: text("envelope_from"),
  dkimDomain: text("dkim_domain"),
  dkimSelector: text("dkim_selector"),
  dkimResult: text("dkim_result"),
  spfDomain: text("spf_domain"),
  spfResult: text("spf_result"),
  reasons: jsonb("reasons").$type<string[]>().notNull().default([]),
}, (t) => [index("mail_dmarc_records_report_idx").on(t.dmarcReportId)]);
// ---------- TLS-RPT-rapporten (schema `mail`) ----------

/** Samenvatting van één policy uit een TLS-RPT-rapport (RFC 8460 §4.4), met hoogstens 50 foutregels. */
export type MailTlsPolicySummary = {
  type: string;
  domain: string;
  mx: string[];
  success: number;
  failure: number;
  failures: Array<{ resultType: string; sendingMtaIp: string | null; receivingMxHostname: string | null; count: number; reason: string | null }>;
};

/**
 * Ontvangen SMTP-TLS-rapporten (RFC 8460, `rua=mailto:tls-reports@MAIL_HOSTNAME`), zoals de DMARC-rapporten: alleen voor
 * bekende, geverifieerde domeinen, uniek per rapporteur + report-id, 180 dagen bewaard (op `end_at`).
 */
export const mailTlsReports = mail.table("tls_reports", {
  id: pk(),
  domainId: integer("domain_id").notNull().references(() => mailDomains.id, { onDelete: "cascade" }),
  domain: text("domain").notNull(),
  orgName: text("org_name").notNull(),
  contactInfo: text("contact_info"),
  reportId: text("report_id").notNull(),
  beginAt: ts("begin_at").notNull(),
  endAt: ts("end_at").notNull(),
  successCount: bigint("success_count", { mode: "number" }).notNull().default(0),
  failureCount: bigint("failure_count", { mode: "number" }).notNull().default(0),
  policies: jsonb("policies").$type<MailTlsPolicySummary[]>().notNull().default([]),
  receivedAt: ts("received_at").notNull().defaultNow(),
}, (t) => [uniqueIndex("mail_tls_reports_org_report_unique").on(t.orgName, t.reportId), index("mail_tls_reports_domain_begin_idx").on(t.domainId, t.beginAt), index("mail_tls_reports_end_idx").on(t.endAt)]);

// ---------- mail importeren (schema `mail`) ----------

/**
 * Import van een oude provider (IMAP) naar een mailbox: imapsync in een tijdelijke container van de daemon. Opnieuw
 * uitvoeren is veilig (imapsync slaat berichten over die er al zijn). Het wachtwoord van de bron staat versleuteld in
 * `password_enc` tot de import klaar is (geslaagd, mislukt of geannuleerd) en wordt dan gewist. `dest_token_hash`:
 * SHA-256 (hex) van het tijdelijke token waarmee de container op de eigen Dovecot inlogt (mail.v_import_logins).
 */
export const mailImports = mail.table("imports", {
  id: pk(),
  mailboxId: integer("mailbox_id").notNull().references(() => mailMailboxes.id, { onDelete: "cascade" }),
  host: text("host").notNull(),
  port: integer("port").notNull().default(993),
  /** ssl (IMAPS) | starttls */
  security: text("security").notNull().default("ssl"),
  username: text("username").notNull(),
  passwordEnc: text("password_enc"),
  /** pending | running | completed | failed | cancelled */
  status: text("status").notNull().default("pending"),
  messagesTotal: integer("messages_total"),
  messagesTransferred: integer("messages_transferred").notNull().default(0),
  messagesSkipped: integer("messages_skipped").notNull().default(0),
  bytesTransferred: bigint("bytes_transferred", { mode: "number" }).notNull().default(0),
  foldersTotal: integer("folders_total"),
  foldersDone: integer("folders_done").notNull().default(0),
  /** Laatste regels van de imapsync-log (zonder wachtwoorden), max. 64 KB. */
  log: text("log").notNull().default(""),
  error: text("error"),
  runs: integer("runs").notNull().default(0),
  destTokenHash: text("dest_token_hash"),
  destTokenExpiresAt: ts("dest_token_expires_at"),
  createdBy: integer("created_by").references(() => users.id, { onDelete: "set null" }),
  createdAt: createdAt(),
  startedAt: ts("started_at"),
  finishedAt: ts("finished_at"),
}, (t) => [index("mail_imports_mailbox_idx").on(t.mailboxId), uniqueIndex("mail_imports_one_running").on(t.mailboxId).where(sql`status in ('pending', 'running')`)]);

// ---------- mailboxen in de backups (schema `mail`) ----------

/**
 * Backupschema voor mailboxen: alle mailboxen van één maildomein (`domain_id`) of van alle domeinen van één klant
 * (`owner_user_id`), naar een backuplocatie (s3_targets: S3/SFTP/FTP/SMB) volgens `cron` (Europe/Amsterdam). Per run één
 * object per mailbox (tar.zst met SHA-256); `keep` = aantal voltooide backups dat bewaard blijft.
 */
export const mailBackupPolicies = mail.table("backup_policies", {
  id: pk(),
  name: text("name").notNull(),
  domainId: integer("domain_id").references(() => mailDomains.id, { onDelete: "cascade" }),
  ownerUserId: integer("owner_user_id").references(() => users.id, { onDelete: "cascade" }),
  s3TargetId: integer("s3_target_id").references(() => s3Targets.id, { onDelete: "set null" }),
  cron: text("cron").notNull(),
  keep: integer("keep").notNull().default(7),
  active: boolean("active").notNull().default(true),
  lastRunAt: ts("last_run_at"),
  nextRunAt: ts("next_run_at"),
  lastResult: text("last_result"),
  createdAt: createdAt(),
}, (t) => [check("mail_backup_policies_scope", sql`(domain_id is null) <> (owner_user_id is null)`)]);

/** Eén backuprun (handmatig of via een schema). `domain`/`owner_user_id` blijven staan als label na het verwijderen van het domein. */
export const mailBackups = mail.table("backups", {
  id: pk(),
  policyId: integer("policy_id").references(() => mailBackupPolicies.id, { onDelete: "set null" }),
  domainId: integer("domain_id").references(() => mailDomains.id, { onDelete: "set null" }),
  /** Domein (bij een domeinbackup), anders null. */
  domain: text("domain"),
  ownerUserId: integer("owner_user_id").references(() => users.id, { onDelete: "set null" }),
  s3TargetId: integer("s3_target_id").references(() => s3Targets.id, { onDelete: "set null" }),
  name: text("name").notNull(),
  /** pending | running | completed | partial | failed */
  status: text("status").notNull().default("pending"),
  sizeBytes: bigint("size_bytes", { mode: "number" }),
  error: text("error"),
  createdBy: integer("created_by").references(() => users.id, { onDelete: "set null" }),
  createdAt: createdAt(),
  completedAt: ts("completed_at"),
}, (t) => [index("mail_backups_domain_idx").on(t.domainId), index("mail_backups_owner_idx").on(t.ownerUserId), index("mail_backups_policy_idx").on(t.policyId)]);

/** Eén mailbox in een backup: object `key` met SHA-256 en grootte; herstelstatus van de laatste herstelactie. */
export const mailBackupItems = mail.table("backup_items", {
  id: pk(),
  backupId: integer("backup_id").notNull().references(() => mailBackups.id, { onDelete: "cascade" }),
  mailboxId: integer("mailbox_id").references(() => mailMailboxes.id, { onDelete: "set null" }),
  address: text("address").notNull(),
  key: text("key").notNull(),
  sha256: text("sha256"),
  /** MD5 over dezelfde bytes als sha256; null bij oude backups. */
  md5: text("md5"),
  sizeBytes: bigint("size_bytes", { mode: "number" }),
  /** pending | completed | failed */
  status: text("status").notNull().default("pending"),
  error: text("error"),
  /** null = onversleuteld, `age` = versleuteld (zoals backups.encryption). */
  encryption: text("encryption"),
  /** Bij `age`: de panelsleutel uit backup_keys (zoals backups.encryption_key_id). */
  encryptionKeyId: integer("encryption_key_id").references(() => backupKeys.id, { onDelete: "restrict" }),
  /** S3 Object Lock: tot dan kan het object niet weg. */
  lockedUntil: ts("locked_until"),
  /** null | running | completed | failed */
  restoreStatus: text("restore_status"),
  restoreFolder: text("restore_folder"),
  restoreError: text("restore_error"),
  restoredAt: ts("restored_at"),
  /** Laatste hersteltest (running | ok | failed) met tijdstip, fout en details (MailVerifyResult van de daemon). */
  verifyStatus: text("verify_status"),
  verifiedAt: ts("verified_at"),
  verifyError: text("verify_error"),
  verifyDetails: jsonb("verify_details").$type<Record<string, unknown>>(),
}, (t) => [index("mail_backup_items_backup_idx").on(t.backupId), index("mail_backup_items_address_idx").on(t.address)]);

// ---------- quarantaine, message trace en statistieken (schema `mail`) ----------
// Bron: de daemon (hold-queue van Postfix en de logs van Postfix/Rspamd); het panel spiegelt en bewaart (bewaartermijn
// in settings `mail.quarantine`, standaard 14 dagen). Domeinen in kleine letters.

/** Spiegel van de hold-queue (quarantaine). Eén rij per bericht; `queue_id` is uniek zolang het bericht vastgehouden wordt. */
export const mailQuarantine = mail.table("quarantine", {
  id: pk(),
  queueId: text("queue_id").notNull(),
  receivedAt: ts("received_at").notNull(),
  sender: text("sender").notNull().default(""),
  fromHeader: text("from_header"),
  recipients: text("recipients").array().notNull().default(sql`'{}'::text[]`),
  /** Domeinen van de ontvangers (voor de klantweergave). */
  rcptDomains: text("rcpt_domains").array().notNull().default(sql`'{}'::text[]`),
  subject: text("subject"),
  messageId: text("message_id"),
  size: bigint("size", { mode: "number" }).notNull().default(0),
  /** spam | virus | other */
  reason: text("reason").notNull().default("other"),
  score: real("score"),
  symbols: jsonb("symbols").$type<string[]>().notNull().default([]),
  virus: text("virus"),
  /** held | released | deleted | expired */
  status: text("status").notNull().default("held"),
  closedAt: ts("closed_at"),
  closedBy: integer("closed_by").references(() => users.id, { onDelete: "set null" }),
  createdAt: createdAt(),
}, (t) => [
  uniqueIndex("mail_quarantine_held_queue_unique").on(t.queueId).where(sql`status = 'held'`),
  index("mail_quarantine_received_idx").on(t.receivedAt),
  index("mail_quarantine_rcpt_domains_idx").using("gin", t.rcptDomains),
]);

/** Toegestane afzenders per domein (naar Rspamd als map; spam van hen gaat niet in quarantaine, virussen wel). */
export const mailQuarantineAllow = mail.table("quarantine_allow", {
  id: pk(),
  domainId: integer("domain_id").notNull().references(() => mailDomains.id, { onDelete: "cascade" }),
  /** Adres of `@domein`. */
  sender: text("sender").notNull(),
  createdBy: integer("created_by").references(() => users.id, { onDelete: "set null" }),
  createdAt: createdAt(),
}, (t) => [uniqueIndex("mail_quarantine_allow_unique").on(t.domainId, t.sender)]);

/** Message trace: één rij per bericht (per queue-id; een geweigerd bericht zonder queue-id krijgt ook een rij). */
export const mailTraceMessages = mail.table("trace_messages", {
  id: pk(),
  queueId: text("queue_id"),
  messageId: text("message_id"),
  sender: text("sender").notNull().default(""),
  senderDomain: text("sender_domain"),
  recipients: text("recipients").array().notNull().default(sql`'{}'::text[]`),
  rcptDomains: text("rcpt_domains").array().notNull().default(sql`'{}'::text[]`),
  subject: text("subject"),
  size: bigint("size", { mode: "number" }),
  /** in | out */
  direction: text("direction").notNull().default("in"),
  /** Zie MailTraceStatus in packages/api/mail-quarantine-schemas.ts. */
  status: text("status").notNull().default("queued"),
  spamAction: text("spam_action"),
  spamScore: real("spam_score"),
  symbols: jsonb("symbols").$type<string[]>().notNull().default([]),
  client: text("client"),
  /** Categorie waarin het bericht in mail.trace_stats geteld is (één keer). */
  counted: text("counted"),
  /** `removed` gezien: een volgend bericht met dezelfde (korte) queue-id is een nieuw bericht. */
  closed: boolean("closed").notNull().default(false),
  firstSeen: ts("first_seen").notNull(),
  lastSeen: ts("last_seen").notNull(),
}, (t) => [
  index("mail_trace_queue_idx").on(t.queueId),
  index("mail_trace_first_seen_idx").on(t.firstSeen),
  index("mail_trace_message_id_idx").on(t.messageId),
  index("mail_trace_rcpt_domains_idx").using("gin", t.rcptDomains),
  index("mail_trace_sender_domain_idx").on(t.senderDomain),
]);

/** Stappen van een bericht (route). */
export const mailTraceEvents = mail.table("trace_events", {
  id: bigint("id", { mode: "number" }).primaryKey().generatedAlwaysAsIdentity(),
  messageId: integer("message_id").notNull().references(() => mailTraceMessages.id, { onDelete: "cascade" }),
  at: ts("at").notNull(),
  kind: text("kind").notNull(),
  queueId: text("queue_id"),
  recipient: text("recipient"),
  relay: text("relay"),
  dsn: text("dsn"),
  detail: text("detail"),
}, (t) => [index("mail_trace_events_message_idx").on(t.messageId, t.at)]);

/** Tellers per uur, domein ('' = alles) en categorie (delivered/spam/quarantined/rejected/bounced); 400 dagen bewaard. */
export const mailTraceStats = mail.table("trace_stats", {
  bucket: ts("bucket").notNull(),
  domain: text("domain").notNull(),
  category: text("category").notNull(),
  count: integer("count").notNull().default(0),
}, (t) => [primaryKey({ columns: [t.bucket, t.domain, t.category] })]);

// ---------- webmail (schema `mail`) ----------

/** Webmail-sessies (cookie `webmail_session`, alleen de SHA-256). Idle 14 dagen, max. 30. */
export const mailWebmailSessions = mail.table("webmail_sessions", {
  id: uuid("id").primaryKey().defaultRandom(),
  mailboxId: integer("mailbox_id").notNull().references(() => mailMailboxes.id, { onDelete: "cascade" }),
  /** SHA-256 van het cookie-token */
  tokenHash: text("token_hash").notNull().unique(),
  createdAt: createdAt(),
  lastSeenAt: ts("last_seen_at").notNull().defaultNow(),
  expiresAt: ts("expires_at").notNull(),
  ip: text("ip"),
  userAgent: text("user_agent"),
}, (t) => [index("mail_webmail_sessions_mailbox_idx").on(t.mailboxId), index("mail_webmail_sessions_expires_idx").on(t.expiresAt)]);

/** Webmail-voorkeuren per mailbox. */
export const mailWebmailSettings = mail.table("webmail_settings", {
  mailboxId: integer("mailbox_id").primaryKey().references(() => mailMailboxes.id, { onDelete: "cascade" }),
  /** Handtekening (HTML) per identiteitsadres. */
  signatures: jsonb("signatures").$type<Record<string, string>>().notNull().default({}),
  /** system | light | dark */
  theme: text("theme").notNull().default("system"),
  /** comfortable | compact */
  density: text("density").notNull().default("comfortable"),
  /** nl | en; null = browsertaal */
  locale: text("locale"),
  conversationView: boolean("conversation_view").notNull().default(true),
  defaultIdentity: text("default_identity"),
  /** Adressen of domeinen waarvan externe afbeeldingen altijd geladen worden. */
  externalImagesAllowlist: jsonb("external_images_allowlist").$type<string[]>().notNull().default([]),
  updatedAt: ts("updated_at").notNull().defaultNow(),
});
