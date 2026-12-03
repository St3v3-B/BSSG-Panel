/**
 * Gedeelde zod-schema's voor het tRPC-contract.
 * Eigenaar: orchestrator. Agents wijzigen dit bestand niet; vraag een wijziging aan.
 */
import { z } from "zod";
import { DnsZoneCheck } from "./dns-schemas";
import { DomainActivation } from "./activation-schemas";
import { MailBackupVerification } from "./backup-verify-schemas";
import { NodeMaintenance } from "./hostops-schemas";
import { PublicUptimeCheck } from "./observability-schemas";

// ---------- basis ----------

export const Uuid = z.string().uuid();
export const Id = z.number().int().positive();
/** Discord-ID's zijn snowflakes; altijd als string (te groot voor JS-number). */
export const DiscordId = z.string().regex(/^\d{15,21}$/, "invalid Discord ID");
export const Hostname = z
  .string()
  .min(3)
  .max(253)
  .regex(/^(\*\.)?([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/, "invalid host name");

export const Ok = z.object({ ok: z.literal(true) });
export type Ok = z.infer<typeof Ok>;

/** Resultaat van auth.verifyTotp: bij een herstelcode het aantal overgebleven codes (anders null). */
export const VerifyTotpResult = z.object({ ok: z.literal(true), recoveryCodesLeft: z.number().int().nullable() });
export const RecoveryCodes = z.object({ recoveryCodes: z.array(z.string()) });
export const RecoveryStatus = z.object({ remaining: z.number().int(), total: z.number().int() });
export const SessionInfo = z.object({
  id: z.string(),
  userAgent: z.string().nullable(),
  ip: z.string().nullable(),
  createdAt: z.date(),
  lastSeenAt: z.date(),
  current: z.boolean(),
});
export type SessionInfo = z.infer<typeof SessionInfo>;

export const PageInput = z.object({
  cursor: z.string().nullish(),
  limit: z.number().int().min(1).max(100).default(50),
});
export const page = <T extends z.ZodType>(item: T) =>
  z.object({ items: z.array(item), nextCursor: z.string().nullable() });

export const ServerRef = z.object({ uuid: Uuid });

// ---------- rechten ----------

/** Rechten van subusers. De eigenaar en admins hebben ze allemaal. */
export const Permission = z.enum([
  "console.read",
  "console.write",
  "files.read",
  "files.write",
  "backup.create",
  "backup.restore",
  "database.manage",
  "domain.manage",
  "schedule.manage",
  "power",
  "players.read",
  "players.manage",
  /** Webterminal/SSH-shell in een tools-container met de bestanden van de server (geeft feitelijk ook bestandstoegang). */
  "terminal",
  /** Git-deploy (websites): geschiedenis en instellingen bekijken. */
  "deploy.read",
  /** Git-deploy: repository koppelen, instellen en deployen/annuleren. */
  "deploy.manage",
]);
export type Permission = z.infer<typeof Permission>;
export const ALL_PERMISSIONS = Permission.options;

// ---------- gebruikers ----------

export const UserPublic = z.object({
  id: Id,
  discordId: DiscordId,
  name: z.string().nullable(), // null zolang de gebruiker nog nooit heeft ingelogd
  avatarUrl: z.string().url().nullable(),
});
export type UserPublic = z.infer<typeof UserPublic>;

export const Me = z.object({
  user: UserPublic,
  isAdmin: z.boolean(),
  isOwner: z.boolean(), // OWNER_DISCORD_ID
  isEmergency: z.boolean(),
  totpEnabled: z.boolean(),
  /** false = sessie wacht nog op de TOTP-code; alleen `pending`-procedures werken dan. */
  totpVerified: z.boolean(),
  /**
   * Tijdelijk wachtwoord van een admin: eerst `auth.changeRequiredPassword`, tot dan alleen `pending`-procedures
   * (user/admin → FORBIDDEN `PASSWORD_CHANGE_REQUIRED`). Ontbreekt = false.
   */
  passwordChangeRequired: z.boolean().optional(),
});
export type Me = z.infer<typeof Me>;

export const Branding = z.object({
  panelName: z.string(),
  logoUrl: z.string().nullable(),
  accentColor: z.string().regex(/^#[0-9a-fA-F]{6}$/),
});
export type Branding = z.infer<typeof Branding>;

/** Productnaam (de software; de panelnaam van de installatie staat in Branding.panelName). */
export const PRODUCT_NAME = "Harbor Panel";
/**
 * Branding plus de versie die draait en het label erbij (auth.branding). version: MAJOR.MINOR.PATCH uit VERSION.md
 * (null = onbekend, bv. een ontwikkelcheckout); stage: label uit STAGE in de repo, bv. "beta" (null = geen label).
 */
export const PanelBranding = Branding.extend({ version: z.string().nullable(), stage: z.string().nullable() });
export type PanelBranding = z.infer<typeof PanelBranding>;
/** "Harbor Panel 0.9.0 beta" (zonder versie: "Harbor Panel beta"; zonder label: "Harbor Panel 0.9.0"). */
export const productVersionLabel = (version: string | null | undefined, stage: string | null | undefined): string =>
  [PRODUCT_NAME, version, stage].filter((x): x is string => !!x).join(" ");

export const AdminUser = UserPublic.extend({
  blocked: z.boolean(),
  isAdmin: z.boolean(),
  totpEnabled: z.boolean(),
  createdAt: z.date(),
  lastLoginAt: z.date().nullable(),
  serverCount: z.number().int(),
  /** Backup-login met gebruikersnaam + wachtwoord staat aan (zie PasswordLoginStatus). */
  passwordLogin: z.boolean(),
  /** Eigen loginnaam (ook gereserveerd zolang een uitnodiging openstaat); null = geen. */
  loginUsername: z.string().nullable().default(null),
  /** Er is een echt Discord-ID gekoppeld (anders is `discordId` een plaatshouder). */
  hasDiscord: z.boolean().default(true),
  passkeyCount: z.number().int().default(0),
  /** Eigenaar van het panel (niet te blokkeren, admin-recht niet af te nemen). */
  isOwner: z.boolean().default(false),
  /** Geverifieerd e-mailadres (meldingen). */
  email: z.string().nullable().default(null),
  /** Een uitnodiging staat open (niet gebruikt, niet ingetrokken, niet verlopen): verloopt dan. */
  inviteExpiresAt: z.date().nullable().default(null),
  /** Tijdelijk wachtwoord: de gebruiker moet het bij de volgende login wijzigen. */
  passwordChangeRequired: z.boolean().default(false),
  /** Eigen DNS: mag zones hebben, limiet (null = onbeperkt) en aantal eigen zones. null = niet bekend (oudere implementatie). */
  dns: z.object({ allowed: z.boolean(), limit: z.number().int().nullable(), zones: z.number().int() }).nullable().default(null),
});
export type AdminUser = z.infer<typeof AdminUser>;

// ---------- backup-login (gebruikersnaam + wachtwoord) ----------

/** Eigen loginnaam, los van de Discord-naam; uniek, kleine letters. */
export const LoginUsername = z.string().trim().toLowerCase().regex(/^[a-z0-9][a-z0-9._-]{2,31}$/, "3-32 tekens: a-z, 0-9, . _ -");
export const LOGIN_PASSWORD_MIN = 12;
export const LoginPassword = z.string().min(LOGIN_PASSWORD_MIN).max(200);

/** Standaard uit. `enabled` ⇔ er is een loginnaam én een wachtwoord. */
export const PasswordLoginStatus = z.object({
  enabled: z.boolean(),
  username: z.string().nullable(),
  /** Laatste keer dat het wachtwoord gezet is (door de gebruiker of een admin). */
  updatedAt: z.date().nullable(),
  /** true als een admin het wachtwoord zette en de gebruiker het sindsdien niet zelf veranderde. */
  setByAdmin: z.boolean(),
});
export type PasswordLoginStatus = z.infer<typeof PasswordLoginStatus>;

// ---------- inlogmethoden koppelen ----------

/** Vraag na het inloggen: Discord koppelen, of een gebruikersnaam + wachtwoord aanmaken als reserve. */
export const LoginPrompt = z.enum(["link_discord", "create_password"]);
export type LoginPrompt = z.infer<typeof LoginPrompt>;
/**
 * Waarom Discord ontkoppelen niet kan: `LAST_LOGIN_METHOD` (geen wachtwoord en geen passkey), `OWNER_DISCORD` (het
 * Discord-ID van de eigenaar), `DISCORD_GRANTS_ADMIN` (admin-schap hangt aan dit Discord-ID via admin_discord_ids).
 */
export const DiscordUnlinkBlock = z.enum(["LAST_LOGIN_METHOD", "OWNER_DISCORD", "DISCORD_GRANTS_ADMIN"]);
export type DiscordUnlinkBlock = z.infer<typeof DiscordUnlinkBlock>;
/** Overzicht van de eigen inlogmethoden (Account › Inloggen). */
export const LoginMethods = z.object({
  discord: z.object({
    /** Discord-login is ingesteld op dit panel (anders kan er niet gekoppeld of mee ingelogd worden). */
    available: z.boolean(),
    linked: z.boolean(),
    /** Het echte gekoppelde Discord-ID (nooit een plaatshouder); null = niet gekoppeld. */
    discordId: DiscordId.nullable(),
    /** null = ontkoppelen kan. */
    unlinkBlockedBy: DiscordUnlinkBlock.nullable(),
  }),
  password: z.object({ enabled: z.boolean(), username: z.string().nullable() }),
  passkeys: z.number().int(),
  /** Wat de vraag na het inloggen nu voorstelt; null = niets (beide al aan, "niet meer vragen", "later" in deze sessie, …). */
  prompt: LoginPrompt.nullable(),
});
export type LoginMethods = z.infer<typeof LoginMethods>;

// ---------- passkeys (WebAuthn) ----------

export const PasskeyName = z.string().trim().min(1).max(64);
export const Passkey = z.object({
  id: Id,
  name: z.string(),
  createdAt: z.date(),
  lastUsedAt: z.date().nullable(),
  /** usb, nfc, ble, internal, hybrid, … zoals de browser meldt. */
  transports: z.array(z.string()),
  /** Gesynchroniseerde passkey (bv. iCloud/Google), uit de backup-flags. */
  backedUp: z.boolean(),
});
export type Passkey = z.infer<typeof Passkey>;
/** PublicKeyCredential{Creation,Request}OptionsJSON voor @simplewebauthn/browser (vorm niet verder vastgelegd). */
export const PasskeyOptions = z.looseObject({ challenge: z.string() });
export type PasskeyOptions = z.infer<typeof PasskeyOptions>;
/** RegistrationResponseJSON / AuthenticationResponseJSON van @simplewebauthn/browser. */
export const PasskeyResponse = z.looseObject({
  id: z.string().min(1).max(1400),
  rawId: z.string().min(1).max(1400),
  type: z.literal("public-key"),
  response: z.looseObject({ clientDataJSON: z.string().max(10_000) }),
});
export type PasskeyResponse = z.infer<typeof PasskeyResponse>;

// ---------- servers ----------

export const ServerType = z.enum(["game", "web"]);
export type ServerType = z.infer<typeof ServerType>;

/**
 * Status zoals het panel hem toont.
 * - installing / install_failed: install-script draait of faalde
 * - offline: container bestaat maar draait niet
 * - starting: container draait, ready-patroon nog niet gezien
 * - online: ready-patroon gezien
 * - stopping: stop-commando verstuurd
 * - disk_exceeded: gestopt wegens disk-limiet; starten geweigerd
 * - unknown: daemon onbereikbaar
 */
export const ServerStatus = z.enum([
  "installing",
  "install_failed",
  "offline",
  "starting",
  "online",
  "stopping",
  "disk_exceeded",
  /** Gestopt door slaapstand; de daemon luistert op de poort en start bij een verbindingspoging. */
  "sleeping",
  "unknown",
]);
export type ServerStatus = z.infer<typeof ServerStatus>;

export const PowerAction = z.enum(["start", "stop", "restart", "kill"]);
export type PowerAction = z.infer<typeof PowerAction>;

export const Limits = z.object({
  /** 100 = één core; 0 = onbeperkt */
  cpuPct: z.number().int().min(0).max(6400),
  ramMb: z.number().int().min(64),
  /** -1 = onbeperkt, 0 = geen swap */
  swapMb: z.number().int().min(-1),
  diskMb: z.number().int().min(0),
});
export type Limits = z.infer<typeof Limits>;

/** Standaardlimieten per servertype (Beheer › Instellingen); zie `default-limits.ts` voor de rangorde. */
export const DefaultLimitsByType = z.object({ game: Limits, web: Limits });
export type DefaultLimitsByType = z.infer<typeof DefaultLimitsByType>;

export const Allocation = z.object({
  id: Id,
  nodeId: Id,
  ip: z.ipv4(),
  port: z.number().int().min(1).max(65535),
  serverUuid: Uuid.nullable(),
  primary: z.boolean(),
  /** `bedrock` = de UDP-poort van Geyser (zie servers.bedrock); anders gewoon een game-poort. */
  role: z.enum(["game", "bedrock"]).default("game"),
  /** Gepubliceerd protocol: tcp, udp of beide. Bij een server: zoals de template de poort beschrijft. */
  protocol: z.enum(["tcp", "udp", "both"]).default("both"),
  /** Rol uit de template-poorten (bv. "Steam query"); null = geen. */
  label: z.string().nullable().default(null),
});
export type Allocation = z.infer<typeof Allocation>;

export const Stats = z.object({
  cpuPct: z.number(), // 100 = één core vol
  memoryBytes: z.number(),
  memoryLimitBytes: z.number(),
  networkRxBytes: z.number(),
  networkTxBytes: z.number(),
  diskBytes: z.number(),
  diskLimitBytes: z.number(),
  uptimeMs: z.number(),
});
export type Stats = z.infer<typeof Stats>;

/** Periode voor `servers.statsHistory`. */
export const StatsRange = z.enum(["1h", "24h", "7d", "30d"]);
export type StatsRange = z.infer<typeof StatsRange>;

/**
 * Eén stap in de verbruiksgeschiedenis. Alle meetwaarden null = geen meting (server uit of node
 * onbereikbaar): de grafiek toont dan een gat. Gemiddelden over de stap, plus de piek van CPU/RAM.
 */
export const StatsPoint = z.object({
  t: z.date(), // begin van de stap
  cpuPct: z.number().nullable(), // 100 = één core vol
  cpuMaxPct: z.number().nullable(),
  memoryBytes: z.number().nullable(),
  memoryMaxBytes: z.number().nullable(),
  diskBytes: z.number().nullable(),
  rxBytesPerSec: z.number().nullable(),
  txBytesPerSec: z.number().nullable(),
});
export type StatsPoint = z.infer<typeof StatsPoint>;

export const StatsHistory = z.object({
  range: StatsRange,
  stepSeconds: z.number().int().positive(),
  from: z.date(),
  to: z.date(),
  /** Huidige limieten (0 = onbeperkt), voor een limietlijn in de grafiek. */
  cpuLimitPct: z.number(),
  memoryLimitBytes: z.number(),
  diskLimitBytes: z.number(),
  /** Op volgorde, elke stap precies één keer (dus ook de gaten). */
  points: z.array(StatsPoint),
});
export type StatsHistory = z.infer<typeof StatsHistory>;

/** Compacte reeks voor de serverkaarten: de laatste 60 minuten per minuut, null = geen meting. */
export const StatsSparkline = z.object({
  cpuPct: z.array(z.number().nullable()),
  memoryBytes: z.array(z.number().nullable()),
});
export type StatsSparkline = z.infer<typeof StatsSparkline>;

/** Beleid voor image-updates (zie docs bij `servers.updateImagePolicy`). */
export const ImagePolicy = z.enum(["auto", "notify", "off"]);
export type ImagePolicy = z.infer<typeof ImagePolicy>;

export const ImageUpdateInfo = z.object({
  /** Keuze van de eigenaar; null = het globale standaardbeleid. */
  policy: ImagePolicy.nullable(),
  /** Het beleid dat geldt (eigen keuze of globale standaard). */
  effectivePolicy: ImagePolicy,
  /** De draaiende container gebruikt een oudere image dan de lokaal opgehaalde. */
  available: z.boolean(),
  /** De nieuwe image heeft een andere PHP-minor (of vergelijkbaar): eerst herinstalleren, dus alleen melden. */
  reinstallRequired: z.boolean(),
  checkedAt: z.date().nullable(),
});
export type ImageUpdateInfo = z.infer<typeof ImageUpdateInfo>;

export const ServerSummary = z.object({
  uuid: Uuid,
  shortId: z.string().length(8), // eerste 8 tekens van de uuid
  name: z.string(),
  type: ServerType,
  status: ServerStatus,
  templateName: z.string(),
  /** Slug van de template (bv. "paper"); voor logica in de UI, `templateName` is alleen weergave. */
  templateSlug: z.string(),
  nodeName: z.string(),
  primaryAddress: z.string().nullable(), // "ip:poort" (game) of eerste domein (web)
  limits: Limits,
  isOwner: z.boolean(),
  owner: UserPublic,
  /** Opgeschort door een admin: gestopt, en de eigenaar/subusers mogen niet starten of schrijven. */
  suspended: z.object({ reason: z.string().nullable(), at: z.date() }).nullable().default(null),
  imageUpdate: ImageUpdateInfo.default({ policy: null, effectivePolicy: "notify", available: false, reinstallRequired: false, checkedAt: null }),
  /** Wanneer de node de status voor het laatst bevestigde (achtergrondmonitor). null = onbekend/nooit. */
  lastSeenAt: z.date().nullable().optional(),
  /** De node van deze server is in onderhoud (banner voor de eigenaar); null = niet. */
  maintenance: NodeMaintenance.nullable().optional(),
  /** HTTP-domeinen van deze server die nog niet actief zijn (wachten op DNS of verlopen); indicator op "Mijn servers". */
  pendingDomains: z.array(z.string()).optional(),
  /** Hoort bij een pakket (abonnement); null = niet. */
  plan: z.object({ subscriptionId: Id, name: z.string() }).nullable().optional(),
  /** Poorten die bij de laatste bereikbaarheidstest (gecachet, paar minuten) van buitenaf dicht waren, bv. "25565/TCP". */
  closedPorts: z.array(z.string()).optional(),
});
export type ServerSummary = z.infer<typeof ServerSummary>;

export const ServerVariable = z.object({
  key: z.string(),
  name: z.string(),
  description: z.string().nullable(),
  value: z.string(),
  default: z.string(),
  userEditable: z.boolean(),
  pattern: z.string().nullable(), // regex waaraan de waarde moet voldoen
});
export type ServerVariable = z.infer<typeof ServerVariable>;

/** Netwerknaam van een backend achter een proxy: kort, voor `[servers]` in velocity.toml. */
export const NetworkName = z.string().regex(/^[a-z0-9-]{1,32}$/);

/** Een backend-server achter een proxy. De standaardserver (eerste in `try`) staat vooraan, `isDefault` is daar true. */
export const NetworkMember = z.object({
  serverUuid: Uuid,
  serverName: z.string(),
  name: NetworkName,
  isDefault: z.boolean(),
  /** "ip:poort" zoals in velocity.toml (0.0.0.0 vervangen door het publieke IP van de node). */
  address: z.string().nullable(),
});
export type NetworkMember = z.infer<typeof NetworkMember>;

/** Hostnaam voor een Velocity forced host: kleine letters, geen wildcard, minstens één punt. */
export const ForcedHostname = z
  .string()
  .min(3)
  .max(253)
  .regex(/^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/, "invalid host name");

/** Forced host: spelers die via `hostname` verbinden komen op backend `serverUuid` (een lid van het netwerk). */
export const ForcedHost = z.object({ hostname: ForcedHostname, serverUuid: Uuid });
export type ForcedHost = z.infer<typeof ForcedHost>;

/**
 * Minecraft-netwerk van een server. `proxy`: Velocity-server met `members` (op volgorde van `try`) en
 * `connectAddress` (domein of allocation voor spelers). `backend`: lid van de proxy in `proxy`.
 * `none`: geen van beide (ook voor servers die geen proxy of backend kunnen zijn).
 * Alleen bij `proxy`: `forcedHosts` (`[forced-hosts]` in velocity.toml) en `forcedHostSuggestions`
 * (minecraft-domeinen van de proxy en zijn leden; `serverUuid` = de server waar het domein aan hangt).
 */
export const ServerNetwork = z.object({
  role: z.enum(["none", "proxy", "backend"]),
  members: z.array(NetworkMember),
  proxy: z.object({ uuid: Uuid, name: z.string() }).nullable(),
  connectAddress: z.string().nullable(),
  forcedHosts: z.array(ForcedHost).default([]),
  forcedHostSuggestions: z.array(z.object({ hostname: z.string(), serverUuid: Uuid })).default([]),
});
export type ServerNetwork = z.infer<typeof ServerNetwork>;

/** Een server die als backend gekozen kan worden; `takenBy` = naam van een andere proxy waar hij al achter hangt. */
export const NetworkCandidate = z.object({
  uuid: Uuid,
  name: z.string(),
  templateName: z.string(),
  address: z.string().nullable(),
  ownerName: z.string().nullable(),
  suggestedName: NetworkName,
  takenBy: z.string().nullable(),
});
export type NetworkCandidate = z.infer<typeof NetworkCandidate>;

/** Uitkomst per betrokken server (proxy en backends) van `updateNetwork`. `reloaded`: proxy kreeg `velocity reload` i.p.v. een herstart. */
export const NetworkUpdateResult = z.object({
  servers: z.array(z.object({ uuid: Uuid, name: z.string(), role: z.enum(["proxy", "backend", "removed"]), restarted: z.boolean(), reloaded: z.boolean(), error: z.string().nullable() })),
});
export type NetworkUpdateResult = z.infer<typeof NetworkUpdateResult>;

/**
 * Bedrock-toegang (Geyser + Floodgate) voor Java-servers. `mode`: `standalone` (Paper/Folia), `proxy`
 * (Velocity: Geyser + Floodgate op de proxy, Floodgate op de backends) of `backend` (hangt achter een
 * proxy: Bedrock loopt via de proxy, hier niets te schakelen). `supported` = false voor andere templates
 * en voor backends. `address`/`port` = wat Bedrock-spelers invullen (UDP).
 */
export const BedrockStatus = z.object({
  supported: z.boolean(),
  mode: z.enum(["standalone", "proxy", "backend"]),
  enabled: z.boolean(),
  address: z.string().nullable(),
  port: z.number().int().nullable(),
  allocationId: Id.nullable(),
  /** Vrije allocations op de node (zelfde IP als de primaire poort) die als Bedrock-poort kunnen. */
  freeAllocations: z.array(z.object({ id: Id, ip: z.ipv4(), port: z.number().int() })),
});
export type BedrockStatus = z.infer<typeof BedrockStatus>;

export const ServerDetail = ServerSummary.extend({
  /** Rechten van de ingelogde gebruiker op deze server. */
  permissions: z.array(Permission),
  allocations: z.array(Allocation),
  variables: z.array(ServerVariable),
  node: z.object({ id: Id, name: z.string(), fqdn: z.string(), supportsDomains: z.boolean() }),
  sftp: z.object({ host: z.string(), port: z.number().int(), username: z.string() }),
  /** Slaapstand (alleen templates met sleep_capable). */
  /** Door een admin aangezet: deze game-server mag domeinen koppelen (web: altijd). */
  domainsAllowed: z.boolean().default(false),
  sleep: z.object({ supported: z.boolean(), enabled: z.boolean(), idleMinutes: z.number().int() }).default({ supported: false, enabled: false, idleMinutes: 10 }),
  /** Minecraft-netwerk (proxy of backend); `role: "none"` voor alle andere servers. */
  network: ServerNetwork.default({ role: "none", members: [], proxy: null, connectAddress: null, forcedHosts: [], forcedHostSuggestions: [] }),
  /**
   * Webterminal/SSH-shell. `enabled` = globaal aan (`Settings.terminalEnabled`) én voor deze server toegestaan
   * (`serverAllowed`, admin) én niet opgeschort; het recht `terminal` staat los daarvan in `permissions`.
   */
  terminal: z.object({ enabled: z.boolean(), serverAllowed: z.boolean(), globalEnabled: z.boolean() }).default({ enabled: false, serverAllowed: true, globalEnabled: true }),
  installedAt: z.date().nullable(),
  createdAt: z.date(),
});
export type ServerDetail = z.infer<typeof ServerDetail>;

/**
 * Bereikbaarheid van poorten van buitenaf (servers.checkPorts, admin.nodes.checkSftpPort). `open` = verbinding/antwoord,
 * `closed` = TCP geweigerd of geen antwoord (UDP: alleen bij Bedrock-ping of ICMP unreachable), `unknown` = niet vast te
 * stellen (UDP zonder antwoord, fout, of geen meting mogelijk).
 */
export const PortCheckEntry = z.object({
  port: z.number().int().min(1).max(65535),
  protocol: z.enum(["tcp", "udp"]),
  /** `sftp` alleen bij de node-test. */
  role: z.enum(["game", "bedrock", "sftp"]),
  /** Rol uit de template (bv. "Steam query"); null = geen. */
  label: z.string().nullable(),
  state: z.enum(["open", "closed", "unknown"]),
  /** refused = actief geweigerd, timeout = geen antwoord (typisch: geen port-forward of firewall), error = meting mislukt. */
  reason: z.enum(["refused", "timeout", "no_reply", "error"]).nullable(),
  /** Het geteste publieke adres. */
  host: z.string().nullable(),
  /** Waar de port-forward heen moet: het LAN-IP van de node (of het IP van de allocation); null = onbekend. */
  forwardTo: z.string().nullable(),
  latencyMs: z.number().int().nullable(),
});
export type PortCheckEntry = z.infer<typeof PortCheckEntry>;

export const PortCheckResult = z.object({
  /** Vanaf waar gemeten: het panel, of een andere node (panel en node delen host of publiek IP); null = geen meting. */
  vantage: z.object({ kind: z.enum(["panel", "node"]), nodeName: z.string().nullable() }).nullable(),
  /** Waarom er (deels) niet gemeten is; null = gemeten. */
  unavailable: z.enum(["NO_EXTERNAL_VANTAGE", "SERVER_OFFLINE", "NO_PORTS", "NODE_IP_UNKNOWN"]).nullable(),
  /** LAN-IP van de node zoals de daemon het meldt; null = onbekend (oude daemon of onbereikbaar). */
  lanIp: z.string().nullable(),
  /** `lanIp` is een privé-adres: de node staat achter NAT (port-forward nodig) in plaats van een firewall. */
  behindNat: z.boolean(),
  ports: z.array(PortCheckEntry),
  checkedAt: z.date(),
});
export type PortCheckResult = z.infer<typeof PortCheckResult>;

/** Bekende oorzaak van een crash (probleemhulp); de UI vertaalt de code naar uitleg en stappen. */
export const ProblemCode = z.enum([
  "memory_limit", "out_of_memory", "eula", "disk_full", "java_version", "port_in_use", "missing_jar", "missing_dependency",
  "mod_conflict", "plugin_error", "world_damaged", "node_module", "database", "config_error", "permission", "hang",
]);
export type ProblemCode = z.infer<typeof ProblemCode>;
export const ServerProblem = z.object({
  code: ProblemCode,
  /** Korte naam uit de log (plugin, bestand), of null. Onvertrouwde tekst. */
  detail: z.string().nullable(),
});
export type ServerProblem = z.infer<typeof ServerProblem>;
export const ServerProblems = z.object({
  /** Laatste crash in de afgelopen 24 uur. */
  crashedAt: z.date().nullable(),
  exitCode: z.number().int().nullable(),
  problems: z.array(ServerProblem),
});
export type ServerProblems = z.infer<typeof ServerProblems>;

export const ConsoleToken = z.object({
  token: z.string(),
  /** wss://$NODE_DOMAIN/api/servers/{uuid}/ws */
  socketUrl: z.string(),
  expiresAt: z.date(),
});
export type ConsoleToken = z.infer<typeof ConsoleToken>;

/** Eenmalige JWT (10 min, `purpose: "terminal"`) voor wss://<node fqdn>/api/servers/{uuid}/terminal. */
export const TerminalToken = z.object({
  token: z.string(),
  /** wss://<node fqdn>/api/servers/{uuid}/terminal */
  socketUrl: z.string(),
  expiresAt: z.date(),
});
export type TerminalToken = z.infer<typeof TerminalToken>;

export const ActivityEntry = z.object({
  id: Id,
  action: z.string(), // bv. "server.power.start", "auth.login", "admin.server.create"
  user: UserPublic.nullable(),
  serverUuid: Uuid.nullable(),
  serverName: z.string().nullable(),
  metadata: z.record(z.string(), z.unknown()),
  ip: z.string().nullable(),
  at: z.date(),
});
export type ActivityEntry = z.infer<typeof ActivityEntry>;

// ---------- bestanden ----------

export const FilePath = z.string().min(1).max(4096); // relatief aan /home/container, begint met "/"
export const FileEntry = z.object({
  name: z.string(),
  path: z.string(),
  isDirectory: z.boolean(),
  isSymlink: z.boolean(),
  size: z.number(),
  mode: z.string(), // bv. "-rw-r--r--"
  mimeType: z.string(),
  modifiedAt: z.date(),
});
export type FileEntry = z.infer<typeof FileEntry>;

export const SignedUrl = z.object({ url: z.string(), expiresAt: z.date() });

/** Octale modus voor files.chmod: "644", "0755"; een vierde cijfer (setuid/setgid/sticky) alleen met allowSpecial. */
export const FileMode = z.string().regex(/^[0-7]{3,4}$/);
export const ArchiveFormat = z.enum(["zip", "tar.gz"]);
export type ArchiveFormat = z.infer<typeof ArchiveFormat>;
export const FileSearchHit = z.object({
  entry: FileEntry,
  /** Alleen bij zoeken op inhoud: gevonden regels (max 5 per bestand). */
  matches: z.array(z.object({ line: z.number().int(), text: z.string() })),
});
export type FileSearchHit = z.infer<typeof FileSearchHit>;
export const FileSearchResult = z.object({
  results: z.array(FileSearchHit),
  /** Meer resultaten dan de limiet. */
  truncated: z.boolean(),
  /** De daemon stopte na zijn tijdslimiet (10 s); onvolledig. */
  timedOut: z.boolean(),
});
export type FileSearchResult = z.infer<typeof FileSearchResult>;

// ---------- domeinen ----------

export const SslStatus = z.enum(["pending", "dns_wrong", "issuing", "active", "failed"]);
export type SslStatus = z.infer<typeof SslStatus>;
export const DnsStatus = z.enum(["unchecked", "missing", "wrong_ip", "cloudflare_proxy", "ok"]);
export type DnsStatus = z.infer<typeof DnsStatus>;

// ---------- domeinverificatie (eigendom bewijzen) ----------

/**
 * Eigendomsbewijs van een domein van een niet-admin: TXT-record `name` (`_bssg-verify.<apex>`; ook
 * `_bssg-verify.<hostnaam>` of elk tussenliggend niveau telt) met precies `value` (`bssg-verify=<token>`).
 * Het token hoort bij de eigenaar van de server (één record dekt al zijn hostnamen onder dat domein).
 * status: laatste controle (`unchecked` = nog niet gecontroleerd); actual: gevonden `bssg-verify=`-waarden.
 */
export const DomainVerification = z.object({
  name: z.string(),
  value: z.string(),
  status: z.enum(["ok", "missing", "wrong", "unchecked"]),
  actual: z.array(z.string()),
  checkedAt: z.date().nullable(),
});
export type DomainVerification = z.infer<typeof DomainVerification>;

export const Domain = z.object({
  id: Id,
  serverUuid: Uuid,
  hostname: Hostname,
  /**
   * http: via Caddy (HTTPS) naar targetPort in de container (web: null = http_port van de template;
   * game: verplicht, bv. 8123 voor een live-map-plugin).
   * minecraft: geen proxy; DNS-records A + SRV `_minecraft._tcp.<host>` naar de primaire allocation.
   */
  protocol: z.enum(["http", "minecraft"]).default("http"),
  targetPort: z.number().int().nullable(),
  redirectTo: Hostname.nullable(),
  wildcard: z.boolean(),
  dnsProviderId: Id.nullable(),
  sslStatus: SslStatus,
  dnsStatus: DnsStatus,
  lastCheckedAt: z.date().nullable(),
  /**
   * Domeinverificatie. null = nog niet bewezen: geen Caddy-route, geen certificaat, geen relay en geen
   * `applyDns` tot `domains.verify` slaagt. Ontbreekt het veld (oude mock/clients), dan geldt het als geverifieerd.
   */
  verifiedAt: z.date().nullable().optional(),
  /** Alleen bij een ongeverifieerd domein: welk TXT-record nodig is en de laatste controle; anders null. */
  verification: DomainVerification.nullable().optional(),
  /** Alleen-lezen route: Caddy laat alleen GET en HEAD door (405 voor de rest). Gezet voor de BlueMap-kaart. */
  readOnly: z.boolean().default(false),
  /** Automatische verificatie (zie ./activation-schemas.ts). Ontbreekt bij oude clients/mock: afleiden uit verifiedAt. */
  activation: DomainActivation.optional(),
});
export type Domain = z.infer<typeof Domain>;

export const DnsRecordCheck = z.object({
  type: z.enum(["A", "AAAA", "CNAME", "TXT", "SRV"]), // SRV: expected = "0 5 <poort> <doel>"
  name: z.string(), // "@" of "www"
  expected: z.string().nullable(), // null bij AAAA: hoort er niet te zijn
  actual: z.array(z.string()),
  status: z.enum(["missing", "wrong_ip", "cloudflare_proxy", "unexpected", "ok"]),
});
export const DnsCheck = z.object({
  domainId: Id,
  records: z.array(DnsRecordCheck),
  nameservers: z.array(z.string()),
  /** herkende provider, sleutel voor de uitleg in de UI (cloudflare, transip, hostinger, strato, versio, other) */
  provider: z.string(),
  warnings: z.array(z.enum(["cloudflare_proxy", "stale_aaaa", "cname_at_apex"])),
  checkedAt: z.date(),
  /**
   * Het domein valt in een zone op de eigen DNS-server (docs/dns.md): delegatie bij de registrar, serial op alle
   * nameservers en DNSSEC. Ontbreekt of null = geen eigen DNS.
   */
  ownDns: DnsZoneCheck.nullable().optional(),
});
export type DnsCheck = z.infer<typeof DnsCheck>;

// ---------- databases ----------

export const Database = z.object({
  id: Id,
  serverUuid: Uuid,
  hostId: Id,
  hostName: z.string(),
  host: z.string(),
  port: z.number().int(),
  name: z.string(),
  username: z.string(),
  password: z.string(), // ontsleuteld; alleen met database.manage
  adminerUrl: z.string().nullable(),
});
export type Database = z.infer<typeof Database>;

/** Zichtbaarheid en doel van de phpMyAdmin-koppeling (zijbalk en databasescherm). */
export const PhpMyAdminInfo = z.object({
  /** Gebruiker heeft databases op een node met daemon-beheerde MariaDB (elke node), of is volledige admin. */
  visible: z.boolean(),
  /**
   * Gebruiker heeft ook databases op een externe database-host (niet door een daemon beheerd); die staan niet in
   * phpMyAdmin. Databases op remote nodes staan er wel in (één server per node), dus dit is normaal false.
   */
  hasRemoteDatabases: z.boolean(),
  /** Database-hosts (id's, zie `Database.hostId`) waarvan de databases in phpMyAdmin staan. */
  hostIds: z.array(z.number().int()).default([]),
});
export type PhpMyAdminInfo = z.infer<typeof PhpMyAdminInfo>;

// ---------- one-click apps ----------

export const AppId = z.string().regex(/^[a-z0-9-]{2,32}$/);
export const AppSummary = z.object({
  id: AppId,
  name: z.string(),
  description: z.string(),
  homepage: z.string(),
  requiresDatabase: z.boolean(),
  /** Kan de installatie een beheerder aanmaken (gebruikersnaam + e-mail, gegenereerd wachtwoord)? */
  supportsAdmin: z.boolean(),
  downloadMb: z.number(),
  /** false als de template van deze site het niet aankan (bv. geen PHP). */
  compatible: z.boolean(),
  incompatibleReason: z.string().nullable(),
});
export type AppSummary = z.infer<typeof AppSummary>;

export const AppPreflight = z.object({
  /** public/ bestaat niet of bevat alleen de standaardpagina. */
  publicEmpty: z.boolean(),
  entries: z.number().int(),
});
export type AppPreflight = z.infer<typeof AppPreflight>;

export const AppStepStatus = z.enum(["pending", "running", "done", "failed"]);
export const AppStep = z.object({ key: z.string(), status: AppStepStatus });
export type AppStep = z.infer<typeof AppStep>;

export const AppJobResult = z.object({
  version: z.string(),
  siteUrl: z.string().nullable(),
  adminUrl: z.string().nullable(),
  adminUsername: z.string().nullable(),
  /** Alleen bij de eerste keer dat de afgeronde job wordt opgehaald; daarna null. */
  adminPassword: z.string().nullable(),
  databaseName: z.string().nullable(),
  /** Sleutels voor vervolgstappen in de UI (bv. "finish_in_browser"). */
  notes: z.array(z.string()),
});
export type AppJobResult = z.infer<typeof AppJobResult>;

export const AppJob = z.object({
  id: Id,
  serverUuid: Uuid,
  appId: AppId,
  appName: z.string(),
  status: z.enum(["running", "succeeded", "failed"]),
  steps: z.array(AppStep),
  /** Foutcode (bv. CHECKSUM_MISMATCH, PUBLIC_NOT_EMPTY, DOWNLOAD_FAILED) met uitleg. */
  errorCode: z.string().nullable(),
  error: z.string().nullable(),
  result: AppJobResult.nullable(),
  startedAt: z.date(),
  finishedAt: z.date().nullable(),
});
export type AppJob = z.infer<typeof AppJob>;

// ---------- backups ----------

export const BackupStatus = z.enum(["pending", "running", "completed", "failed", "restoring"]);
export const Backup = z.object({
  id: Id,
  serverUuid: Uuid,
  name: z.string(),
  sizeBytes: z.number().nullable(),
  sha256: z.string().nullable(),
  /**
   * MD5 over dezelfde bytes als sha256 (extra controle voor md5sum, de S3-ETag en NAS-software; SHA-256 is de primaire
   * controle). null bij oude backups en bij incrementele.
   */
  md5: z.string().nullable().default(null),
  status: BackupStatus,
  includesDatabases: z.boolean(),
  error: z.string().nullable(), // reden bij status failed
  createdAt: z.date(),
  completedAt: z.date().nullable(),
  /** full = tar.zst (downloadbaar), incremental = restic-snapshot (bladeren en losse bestanden terugzetten). */
  kind: z.enum(["full", "incremental"]),
  /** incremental: restic-snapshot-id. */
  snapshotId: z.string().nullable(),
  /** incremental: nieuw in de repository (sizeBytes = grootte van de snapshot). */
  addedBytes: z.number().nullable(),
  /** full: versleuteld met age (panelsleutel + herstelsleutel); oude backups zijn onversleuteld. Incrementeel (restic) is altijd versleuteld. */
  encrypted: z.boolean().default(false),
  /** S3 Object Lock: tot dan kan de backup niet verwijderd worden (ook niet door het opruimen). */
  lockedUntil: z.date().nullable().default(null),
  /** Laatste hersteltest (null = nog nooit getest). */
  verification: z.lazy(() => BackupVerification).nullable().default(null),
});
export type Backup = z.infer<typeof Backup>;

/**
 * Resultaat van een hersteltest. Volledig: gedownload, SHA-256 (+ MD5), ontsleuteld, volledig uitgepakt, dumps
 * gecontroleerd/geladen. Incrementeel (`kind: restic`): restic check van de repository (een deel van de data gelezen)
 * en een proefherstel van een klein bestand uit deze snapshot.
 */
export const BackupVerification = z.object({
  status: z.enum(["running", "ok", "failed"]),
  /** Gestart (running) of klaar. */
  at: z.date(),
  error: z.string().nullable(),
  files: z.number().int().nullable(),
  bytes: z.number().nullable(),
  databases: z.array(z.object({ name: z.string(), ok: z.boolean(), loaded: z.boolean(), tables: z.number().int().nullable(), error: z.string().nullable() })),
  durationMs: z.number().int().nullable(),
  kind: z.enum(["full", "restic"]).default("full"),
  /** De MD5 is naast de SHA-256 gecontroleerd (false = oude backup zonder MD5; null = onbekend/restic). */
  md5Checked: z.boolean().nullable().default(null),
  /** restic: percentage van de data dat gelezen en gecontroleerd is. */
  readDataPercent: z.number().int().nullable().default(null),
  /** restic: teruggezet proefbestand (relatief aan de serverroot); null = geen geschikt bestand. */
  sampleFile: z.string().nullable().default(null),
});
export type BackupVerification = z.infer<typeof BackupVerification>;


/** Eén panelsleutel in de sleutelring (zonder privésleutel). */
export const BackupKeyInfo = z.object({
  id: z.number().int(),
  /** `age1…` */
  publicKey: z.string(),
  /** Eerste 16 hex-tekens van SHA-256 over de publieke sleutel. */
  fingerprint: z.string(),
  createdAt: z.date(),
  /** Vervangen door een nieuwere sleutel op; null = actief. */
  retiredAt: z.date().nullable(),
  /** Nieuwe backups gebruiken deze sleutel (precies één). */
  active: z.boolean(),
  /** Bewaarde volledige serverbackups die deze sleutel nodig hebben. */
  backups: z.number().int(),
  /** Bewaarde mailbackups (per mailbox) die deze sleutel nodig hebben. */
  mailBackups: z.number().int(),
});
export type BackupKeyInfo = z.infer<typeof BackupKeyInfo>;

/** Versleuteling en hersteltests van backups (admin). */
export const BackupSecurity = z.object({
  /** Nieuwe volledige backups en mailbackups versleutelen (standaard aan). */
  encryptionEnabled: z.boolean(),
  /** Publieke panelsleutel (`age1…`); null = nog niet aangemaakt (gebeurt bij de eerste versleutelde backup). */
  publicKey: z.string().nullable(),
  /** Sleutelring van de panelsleutel (nieuwste eerst): de actieve en de oude die bewaarde backups nog nodig hebben. */
  keys: z.array(BackupKeyInfo).default([]),
  /** Herstelsleutel: alleen de publieke helft en wanneer hij gemaakt is; de privésleutel heeft het panel niet. */
  recoveryKey: z.object({ publicKey: z.string(), createdAt: z.date() }).nullable(),
  /** Globale hersteltest: elke N dagen per locatie (0 = uit); per locatie te overschrijven. */
  verifyIntervalDays: z.number().int().min(0).max(365),
  /** Dumps in de hersteltest in een tijdelijke MariaDB laden (anders alleen controleren). */
  verifyLoadDatabases: z.boolean(),
  /** Incrementele backups: zoveel procent van de data leest `restic check` per hersteltest (0 = alleen de structuur). */
  resticCheckPercent: z.number().int().min(0).max(100).default(5),
  /** Laatste hersteltesten (nieuwste eerst, max. 10). */
  recentVerifications: z.array(z.object({ backupId: z.number().int(), serverUuid: z.string(), serverName: z.string(), backupName: z.string(), locationName: z.string().nullable(), verification: BackupVerification })),
  /** Laatste hersteltesten van mailbackups (nieuwste eerst, max. 10). */
  recentMailVerifications: z
    .array(z.object({ itemId: z.number().int(), backupId: z.number().int(), address: z.string(), backupName: z.string(), locationName: z.string().nullable(), verification: MailBackupVerification }))
    .default([]),
});
export type BackupSecurity = z.infer<typeof BackupSecurity>;
export const BackupSecurityUpdate = z.object({
  encryptionEnabled: z.boolean().optional(),
  verifyIntervalDays: z.number().int().min(0).max(365).optional(),
  verifyLoadDatabases: z.boolean().optional(),
  resticCheckPercent: z.number().int().min(0).max(100).optional(),
});
/** Eenmalig getoond: de privésleutel (`AGE-SECRET-KEY-1…`) en een bestand om offline te bewaren (`age -d -i`). */
export const RecoveryKeyCreated = z.object({ secretKey: z.string(), publicKey: z.string(), createdAt: z.date(), identityFile: z.string() });
export type RecoveryKeyCreated = z.infer<typeof RecoveryKeyCreated>;
export const ObjectLockMode = z.enum(["governance", "compliance"]);
export type ObjectLockMode = z.infer<typeof ObjectLockMode>;

// ---------- incrementele backups (restic) ----------

export const BackupKind = z.enum(["full", "incremental"]);
export type BackupKind = z.infer<typeof BackupKind>;
/** Retentie van incrementele backups (restic forget); 0 = regel niet gebruiken, samen minstens 1. */
export const BackupRetention = z.object({
  keepLast: z.number().int().min(0).max(1000),
  keepDaily: z.number().int().min(0).max(1000),
  keepWeekly: z.number().int().min(0).max(1000),
});
export type BackupRetention = z.infer<typeof BackupRetention>;
export const BackupSettings = z.object({
  /** Soort van backups (handmatig en schema's) als er niets gekozen is. */
  defaultKind: BackupKind,
  retention: BackupRetention,
  /** Laatste restic prune (hooguit eens per dag, na een backup). */
  lastPruneAt: z.date().nullable(),
  /** De restic-repository bestaat (er is een incrementele backup gemaakt). */
  repositoryCreated: z.boolean(),
});
export type BackupSettings = z.infer<typeof BackupSettings>;
export const SnapshotEntry = z.object({
  name: z.string(),
  /** Relatief aan de serverroot, zonder / vooraan. */
  path: z.string(),
  type: z.enum(["file", "dir", "symlink", "other"]),
  sizeBytes: z.number(),
  modifiedAt: z.date().nullable(),
});
export type SnapshotEntry = z.infer<typeof SnapshotEntry>;
export const SnapshotListing = z.object({ path: z.string(), entries: z.array(SnapshotEntry), truncated: z.boolean() });
export type SnapshotListing = z.infer<typeof SnapshotListing>;
/** Pad binnen een snapshot (relatief aan de serverroot); `..` en stuurtekens kunnen niet. */
export const SnapshotPath = z.string().max(4096).refine((p) => !/[\u0000-\u001f\\]/.test(p) && !p.split("/").includes(".."), "INVALID_PATH");

// ---------- git-deploy (websites) ----------

export const DeployAuthType = z.enum(["none", "token", "ssh"]);
export type DeployAuthType = z.infer<typeof DeployAuthType>;
/** Image voor het build-commando: `site` = de image van de website zelf, anders een vaste keuze. */
export const DeployBuildImage = z.enum(["site", "node:24-alpine", "node:22-alpine", "composer:2"]);
export type DeployBuildImage = z.infer<typeof DeployBuildImage>;
export const DeployStatus = z.enum(["running", "succeeded", "failed", "cancelled"]);
export type DeployStatus = z.infer<typeof DeployStatus>;
export const DeployTrigger = z.enum(["manual", "webhook"]);
export const DeployPhase = z.enum(["fetching", "building", "publishing"]);
/** Pad binnen de site of de repo, begint met "/". */
export const DeployPath = z.string().trim().min(1).max(500).regex(/^\/[^\0\n\r]*$/, "path must start with /");

export const DeployConfigInput = z.object({
  /** https://host/pad (publiek of met token) of SSH (git@host:pad, ssh://git@host[:poort]/pad). */
  repoUrl: z.string().trim().min(1).max(500),
  branch: z.string().trim().min(1).max(200).default("main"),
  authType: DeployAuthType,
  /** Alleen bij `token`: weggelaten = ongewijzigd, null = verwijderen. Nooit terug te lezen. */
  token: z.string().trim().min(1).max(1000).nullable().optional(),
  /** Gebruikersnaam voor HTTPS (standaard x-access-token; Bitbucket: je gebruikersnaam). */
  tokenUsername: z.string().trim().max(100).nullable().default(null),
  /** Map binnen de site die vervangen wordt (standaard de webroot van de template). */
  targetDir: DeployPath.optional(),
  /** Map binnen de repo (na de build) die gepubliceerd wordt, bv. /dist; "/" = de hele repo. */
  sourceDir: DeployPath.default("/"),
  buildCommand: z.string().trim().max(2000).nullable().default(null),
  buildImage: DeployBuildImage.default("site"),
  /** Paden relatief aan targetDir die bewaard blijven (bv. /.env, /uploads). */
  sharedPaths: z.array(DeployPath).max(50).default([]),
  /** Draaiende site na het omwisselen herstarten (Node.js). */
  restartAfter: z.boolean().default(false),
  /** Webhook triggert automatisch een deploy bij een push op de branch. */
  autoDeploy: z.boolean().default(true),
});
export type DeployConfigInput = z.input<typeof DeployConfigInput>;

export const DeployHostKey = z.object({ type: z.string(), fingerprint: z.string() });
export type DeployHostKey = z.infer<typeof DeployHostKey>;

export const DeployConfig = z.object({
  /** false = nog geen repository gekoppeld (de rest zijn dan standaardwaarden). */
  configured: z.boolean(),
  /** Mag deze gebruiker instellen en deployen (deploy.manage). */
  canManage: z.boolean(),
  repoUrl: z.string().nullable(),
  branch: z.string(),
  authType: DeployAuthType,
  tokenSet: z.boolean(),
  tokenUsername: z.string().nullable(),
  targetDir: z.string(),
  defaultTargetDir: z.string(),
  sourceDir: z.string(),
  buildCommand: z.string().nullable(),
  buildImage: DeployBuildImage,
  sharedPaths: z.array(z.string()),
  restartAfter: z.boolean(),
  autoDeploy: z.boolean(),
  /** Publieke deploy key (ssh-ed25519 …) om bij GitHub/GitLab toe te voegen; null = nog niet gemaakt. */
  sshPublicKey: z.string().nullable(),
  /** Vertrouwde hostsleutels van de SSH-host; null = (nog) niet vertrouwd of geen SSH. */
  sshHost: z.object({ host: z.string(), port: z.number().int(), trust: z.enum(["builtin", "confirmed"]), keys: z.array(DeployHostKey) }).nullable(),
  /** https://<panel>/api/deploy/webhook/<id>; alleen met deploy.manage. */
  webhookUrl: z.string().nullable(),
  /** Webhook-geheim (GitHub "Secret", GitLab "Secret token"); alleen met deploy.manage. */
  webhookSecret: z.string().nullable(),
});
export type DeployConfig = z.infer<typeof DeployConfig>;

export const DeployHostKeyScan = z.object({
  host: z.string(),
  port: z.number().int(),
  keys: z.array(DeployHostKey),
  /** github.com/gitlab.com/bitbucket.org met de gepubliceerde sleutels: wordt vanzelf vertrouwd. */
  builtin: z.boolean(),
});
export type DeployHostKeyScan = z.infer<typeof DeployHostKeyScan>;

export const Deploy = z.object({
  id: Id,
  serverUuid: Uuid,
  status: DeployStatus,
  trigger: DeployTrigger,
  branch: z.string(),
  commitSha: z.string().nullable(),
  commitAuthor: z.string().nullable(),
  commitMessage: z.string().nullable(),
  commitDate: z.date().nullable(),
  /** Naam van wie hem startte (null bij een webhook of een verwijderd account). */
  triggeredBy: z.string().nullable(),
  error: z.string().nullable(),
  startedAt: z.date(),
  finishedAt: z.date().nullable(),
  durationMs: z.number().int().nullable(),
});
export type Deploy = z.infer<typeof Deploy>;

export const DeployDetail = Deploy.extend({
  /** Laatste regels van de log; tijdens de deploy live van de daemon. */
  log: z.array(z.string()),
  /** Alleen tijdens de deploy. */
  phase: DeployPhase.nullable(),
  cancellable: z.boolean(),
});
export type DeployDetail = z.infer<typeof DeployDetail>;

/** Live voortgang van een lopende backup of herstel (BackupProgress van de daemon). */
export const BackupPhase = z.enum(["preparing", "dumping", "archiving", "stopping", "downloading", "applying", "finishing", "done", "failed", "cancelled"]);
export type BackupPhase = z.infer<typeof BackupPhase>;
export const BackupProgress = z.object({
  backupId: Id,
  operation: z.enum(["backup", "restore"]),
  phase: BackupPhase,
  /** Verwerkt in deze fase (brondata bij een backup, gedownload bij een herstel). */
  bytes: z.number(),
  /** 0 = onbekend */
  totalBytes: z.number(),
  percent: z.number().min(0).max(100),
  /** Geschatte resterende seconden; null = onbekend. */
  etaSeconds: z.number().nullable(),
  startedAt: z.date(),
  cancellable: z.boolean(),
});
export type BackupProgress = z.infer<typeof BackupProgress>;

// ---------- schema's ----------

export const ScheduleAction = z.enum(["restart", "command", "backup", "exec"]);

/**
 * Herstart met aftelberichten (Minecraft: Paper/Folia/Fabric/generiek Java en Velocity). `warnings` zijn seconden
 * vóór de herstart (bv. 600, 300, 60, 10). `message` = eigen tekst met `{time}` (null = standaardtekst in `language`).
 * `onlyWithPlayers`: is er bij de start niemand online, dan meteen herstarten zonder berichten (en berichten
 * overslaan zolang niemand online is). Java: `tellraw @a`; Velocity: `tellraw @a` op de draaiende backends van het netwerk.
 */
export const CountdownLanguage = z.enum(["nl", "en"]);
export const RestartCountdownConfig = z.object({
  warnings: z
    .array(z.number().int().min(1).max(3600))
    .min(1)
    .max(10)
    .refine((w) => new Set(w).size === w.length, { message: "DUPLICATE_WARNINGS" }),
  message: z
    .string()
    .trim()
    .min(1)
    .max(200)
    .refine((m) => !/[\u0000-\u001f\u007f]/.test(m), { message: "MESSAGE_CONTROL_CHARS" })
    .nullable()
    .default(null),
  language: CountdownLanguage.default("nl"),
  onlyWithPlayers: z.boolean().default(true),
});
export type RestartCountdownConfig = z.infer<typeof RestartCountdownConfig>;
export const DEFAULT_COUNTDOWN_WARNINGS = [600, 300, 60, 10] as const;

/** Lopende aftelling op een server; null = er loopt niets. */
export const RestartCountdownStatus = z.object({
  restartAt: z.date(),
  /** Seconden vóór de herstart, aflopend. */
  warnings: z.array(z.number().int()),
  /** Volgende waarschuwing (null = alleen de herstart nog). */
  nextWarningAt: z.date().nullable(),
  /** Gestart door een schema (id) of met de hand (null). */
  scheduleId: Id.nullable(),
  startedAt: z.date(),
});
export type RestartCountdownStatus = z.infer<typeof RestartCountdownStatus>;

export const Schedule = z.object({
  id: Id,
  serverUuid: Uuid,
  name: z.string(),
  cron: z.string(), // 5 velden, tijdzone Europe/Amsterdam
  action: ScheduleAction,
  payload: z.string().nullable(), // commando bij action=command of exec
  active: z.boolean(),
  lastRunAt: z.date().nullable(),
  nextRunAt: z.date().nullable(),
  lastResult: z.string().nullable(),
  /** Laatste 4 KiB uitvoer van de laatste run (alleen action=exec). */
  lastOutput: z.string().nullable(),
  /**
   * Alleen bij action=restart: aftelberichten. De aftelling begint zo dat de herstart op het cron-tijdstip valt
   * (de eerste waarschuwing gaat `max(warnings)` seconden eerder). null = direct herstarten.
   */
  countdown: RestartCountdownConfig.nullable().default(null),
});
export type Schedule = z.infer<typeof Schedule>;

export const ScheduleInput = z.object({
  name: z.string().min(1).max(100),
  cron: z.string().min(9).max(100),
  action: ScheduleAction,
  payload: z.string().max(1000).nullable(),
  active: z.boolean(),
  /** Alleen bij action=restart (anders BAD_REQUEST `COUNTDOWN_RESTART_ONLY`); Minecraft-templates (`COUNTDOWN_NOT_SUPPORTED`). */
  countdown: RestartCountdownConfig.nullable().default(null),
});

// ---------- website-instellingen (PHP) ----------

export const PhpExtension = z.enum(["gd", "intl", "exif", "mysqli"]);
export const PhpSettings = z.object({
  /** memory_limit in MB; maximaal het RAM-limiet van de site. */
  memoryLimitMb: z.number().int().min(32).max(32768),
  /** upload_max_filesize = post_max_size = nginx client_max_body_size, in MB. */
  uploadMaxMb: z.number().int().min(1).max(4096),
  maxExecutionTime: z.number().int().min(1).max(300),
  maxInputVars: z.number().int().min(100).max(100000),
  displayErrors: z.boolean(),
  /** IANA-naam, bv. Europe/Amsterdam. */
  timezone: z.string().min(1).max(64),
  opcache: z.boolean(),
  /** Door de template gebouwde extensies die uit staan. */
  disabledExtensions: z.array(PhpExtension),
});
export type PhpSettings = z.infer<typeof PhpSettings>;

export const PhpSettingsInfo = z.object({
  /** Effectieve waarden: de beheerde ini, anders de standaardwaarden van de template. */
  settings: PhpSettings,
  defaults: PhpSettings,
  /** Het beheerde bestand (php/00-panel.ini) bestaat. */
  managed: z.boolean(),
  /** RAM-limiet van de site (MB): bovengrens voor memory_limit. */
  ramLimitMb: z.number().int(),
  extensions: z.array(PhpExtension),
});
export type PhpSettingsInfo = z.infer<typeof PhpSettingsInfo>;

// ---------- subusers ----------

export const Subuser = z.object({
  user: UserPublic,
  permissions: z.array(Permission),
  createdAt: z.date(),
});
export type Subuser = z.infer<typeof Subuser>;

// ---------- account ----------

export const ApiKey = z.object({
  id: Id,
  name: z.string(),
  prefix: z.string(), // eerste 8 tekens, om de sleutel te herkennen
  permissions: z.array(Permission),
  /** Alleen deze servers; leeg = alle servers waar de gebruiker bij kan. */
  serverUuids: z.array(Uuid).default([]),
  lastUsedAt: z.date().nullable(),
  expiresAt: z.date().nullable(),
  createdAt: z.date(),
});
export type ApiKey = z.infer<typeof ApiKey>;

// ---------- admin ----------

export const DiskQuotaMode = z.enum(["soft", "xfs"]);
export const Node = z.object({
  id: Id,
  name: z.string(),
  fqdn: z.string(),
  daemonPort: z.number().int(),
  sftpPort: z.number().int(),
  maxRamMb: z.number().int(),
  maxDiskMb: z.number().int(),
  s3TargetId: Id.nullable(),
  diskQuotaMode: DiskQuotaMode.nullable(), // null = nog nooit verbonden
  isLocal: z.boolean(), // de node uit NODE_DOMAIN
  /** Websites en domeinen voor gameservers toegestaan op deze node. */
  supportsDomains: z.boolean(),
  /** Poort van https://<fqdn> (console/uploads); 443 als supportsDomains. */
  publicPort: z.number().int(),
  publicIp: z.string().nullable(),
  joinState: z.lazy(() => NodeJoinState).nullable(),
  /** HTTP(S)-relay: null = eigen 80/443; anders loopt alle HTTP(S) (sites, domeinen, node-API) via deze node. */
  httpRelayNodeId: Id.nullable(),
  /** Onderhoudsmodus: geen nieuwe servers op deze node; null = normaal. */
  maintenance: NodeMaintenance.nullable().optional(),
  /** HTTP(S)-ingang: direct (Caddy op 80/443), relay (via httpRelayNodeId) of npm (achter Nginx Proxy Manager). */
  httpMode: z.lazy(() => HttpMode),
  /** full = gewone node; dns = alleen DNS (nooit een host voor servers, sites, databases of relay). */
  role: z.lazy(() => NodeRole),
});
export type Node = z.infer<typeof Node>;

/** full: servers en sites; dns: alleen een secundaire nameserver (install.sh/join.sh --dns-only). */
export const NodeRole = z.enum(["full", "dns"]);
export type NodeRole = z.infer<typeof NodeRole>;

export const HttpMode = z.enum(["direct", "relay", "npm"]);
export type HttpMode = z.infer<typeof HttpMode>;

// ---------- Nginx Proxy Manager (HTTP_MODE=npm) ----------

/** SSL via NPM: Let's Encrypt HTTP-01 (standaard) of DNS-01 via Cloudflare (ook nodig voor wildcards). */
export const NpmSslMode = z.enum(["http", "cloudflare"]);
export type NpmSslMode = z.infer<typeof NpmSslMode>;

/** Toestand van de koppeling zoals de daemon hem meldt. */
export const NpmState = z.enum(["unconfigured", "ok", "login_failed", "unreachable", "error"]);
export type NpmState = z.infer<typeof NpmState>;

/** NPM-instellingen van een node. Wachtwoord en Cloudflare-token: weglaten = bewaarde waarde houden. */
export const NodeNpmInput = z.object({
  /** Adminpoort van NPM zoals de node hem bereikt, bv. http://127.0.0.1:81 (zonder pad). */
  url: z.string().max(200).regex(/^https?:\/\/[A-Za-z0-9.-]+(:[0-9]{1,5})?\/?$/, "http(s)://host:port"),
  /** E-mailadres van een NPM-account met de rol admin (zonder 2FA). */
  email: z.string().email().max(200),
  password: z.string().min(1).max(200).optional(),
  /** Waar NPM onze Caddy bereikt; null = NPM_CADDY_ADDR van de node (standaard 172.17.0.1:8081). */
  forwardHost: z.string().max(253).regex(/^[A-Za-z0-9.-]+$/).nullable().default(null),
  forwardPort: z.number().int().min(1).max(65535).nullable().default(null),
  ssl: NpmSslMode.default("http"),
  /** Cloudflare-API-token (Zone:DNS:Edit) voor DNS-01; "" = wissen. */
  cloudflareToken: z.string().max(200).optional(),
  /** HTTP → HTTPS afdwingen zodra er een certificaat is. */
  forceSsl: z.boolean().default(true),
});
export type NodeNpmInput = z.infer<typeof NodeNpmInput>;

export const NpmHostStatus = z.object({ host: z.string(), ssl: SslStatus, error: z.string().nullable() });

export const NodeNpmStatus = z.object({
  /** Instellingen zonder geheimen; null = node niet achter NPM. */
  settings: z
    .object({
      url: z.string(),
      email: z.string(),
      forwardHost: z.string().nullable(),
      forwardPort: z.number().int().nullable(),
      ssl: NpmSslMode,
      forceSsl: z.boolean(),
      hasPassword: z.boolean(),
      hasCloudflareToken: z.boolean(),
    })
    .nullable(),
  /** Laatste melding van de daemon; null = nog niets gemeld. */
  report: z
    .object({
      state: NpmState,
      error: z.string().nullable(),
      version: z.string().nullable(),
      proxyHosts: z.number().int(),
      managedHosts: z.number().int(),
      /** Domeinen die in NPM al bij een host van de gebruiker horen (niet overschreven). */
      conflicts: z.array(z.string()),
      hosts: z.array(NpmHostStatus),
      /** HTTP_MODE van de node: alles behalve "npm" = omzetten op de node nodig (modeCommand). */
      httpMode: z.string().nullable(),
      reportedAt: z.date(),
    })
    .nullable(),
  /** Op de node (als root) uitvoeren om Caddy achter NPM te zetten (of terug naar direct). */
  modeCommand: z.string().nullable(),
});
export type NodeNpmStatus = z.infer<typeof NodeNpmStatus>;

// ---------- secundaire nameservers op nodes (docs/dns.md) ----------

/** unknown: nog geen melding; lagging: een zone heeft een oudere serial dan de primaire; disabled: uit. */
/** waiting_primary: de secundaire krijgt geen configuratie omdat de primaire DNS-server uit staat of geen IP-adres heeft. */
export const DnsHealth = z.enum(["unknown", "ok", "lagging", "unreachable", "disabled", "waiting_primary"]);
export type DnsHealth = z.infer<typeof DnsHealth>;

/** Eén zone op een secundaire, vergeleken met de primaire. */
export const DnsZoneSync = z.object({
  name: z.string(),
  serial: z.number().int().nullable(),
  /** null = serial van de primaire onbekend. */
  primarySerial: z.number().int().nullable(),
  inSync: z.boolean(),
  lastTransferAt: z.date().nullable(),
  lastRefreshAt: z.date().nullable(),
  /** Sinds wanneer de zone achterloopt (null = in sync). */
  lagSince: z.date().nullable(),
  error: z.string().nullable(),
});

/** Regel in het overzicht van alle nameservers. */
export const DnsNameserverSummary = z.object({
  id: Id,
  hostname: z.string(),
  role: z.enum(["primary", "secondary"]),
  nodeId: Id.nullable(),
  nodeName: z.string().nullable(),
  ipv4: z.string().nullable(),
  ipv6: z.string().nullable(),
  enabled: z.boolean(),
  health: DnsHealth,
  reportedAt: z.date().nullable(),
  zones: z.number().int(),
  /** Zones met een oudere serial dan de primaire. */
  behind: z.number().int(),
});

/** Een glue-record (A/AAAA voor een NS-hostnaam). auto: het panel zet hem zelf (het NS-domein staat op de eigen DNS). */
export const DnsGlueRecord = z.object({ hostname: z.string(), type: z.enum(["A", "AAAA"]), value: z.string(), auto: z.boolean() });

export const DnsWarning = z.object({
  kind: z.enum(["single_nameserver", "same_machine", "same_network", "no_ip", "port_closed", "lagging", "unreachable", "listener_failed", "primary_off", "primary_no_ip"]),
  message: z.string(),
});

/** Controle van poort 53 vanaf het panel (SOA-vraag voor de catalog zone, UDP en TCP). */
export const DnsPortCheck = z.object({ udp: z.boolean(), tcp: z.boolean(), error: z.string().nullable(), checkedAt: z.date() });
export type DnsPortCheck = z.infer<typeof DnsPortCheck>;

export const NodeDnsStatus = z.object({
  /** false op de lokale node: daar draait de primaire. */
  available: z.boolean(),
  enabled: z.boolean(),
  hostname: z.string().nullable(),
  /** Voorstel als er nog geen hostnaam is (ns<n>.<NS-domein>). */
  suggestedHostname: z.string(),
  ipv4: z.string().nullable(),
  ipv6: z.string().nullable(),
  /** IP's die de node zelf meldt (join/hello), als voorstel. */
  nodeIpv4: z.string().nullable(),
  tsig: z.object({ name: z.string(), algorithm: z.string(), rotatedAt: z.date().nullable() }).nullable(),
  health: DnsHealth,
  report: z.object({ running: z.boolean(), error: z.string().nullable(), errors: z.array(z.string()), reportedAt: z.date() }).nullable(),
  zones: z.array(DnsZoneSync),
  portCheck: DnsPortCheck.nullable(),
  nsDomain: z.string(),
  catalog: z.string(),
  /** Minuten achterstand voordat er een melding gaat. */
  lagMinutes: z.number().int(),
  nameservers: z.array(DnsNameserverSummary),
  glue: z.array(DnsGlueRecord),
  warnings: z.array(DnsWarning),
});
export type NodeDnsStatus = z.infer<typeof NodeDnsStatus>;

export const NodeDnsInput = z.object({
  enabled: z.boolean(),
  hostname: Hostname,
  ipv4: z.ipv4().nullable(),
  ipv6: z.ipv6().nullable(),
});
export type NodeDnsInput = z.infer<typeof NodeDnsInput>;

/** Poorten automatisch openen in de thuisrouter van een node (UPnP). */
export const UpnpSettings = z.object({ enabled: z.boolean(), games: z.boolean(), sftp: z.boolean(), web: z.boolean(), mail: z.boolean() });
export type UpnpSettings = z.infer<typeof UpnpSettings>;
export const NodeUpnpStatus = z.object({
  /** false: de daemon op deze node is te oud (eerst bijwerken). */
  supported: z.boolean(),
  settings: UpnpSettings,
  state: z.enum(["off", "working", "ok", "no_gateway", "public_ip", "error"]),
  error: z.string().nullable(),
  lanIp: z.string().nullable(),
  gateway: z.string().nullable(),
  externalIp: z.string().nullable(),
  doubleNat: z.boolean(),
  leftover: z.number().int(),
  checkedAt: z.date().nullable(),
  ports: z.array(z.object({ port: z.number().int(), proto: z.enum(["tcp", "udp"]), kind: z.enum(["game", "sftp", "web", "mail"]), serverName: z.string().nullable(), state: z.enum(["open", "conflict", "error", "pending"]), error: z.string().nullable() })),
});
export type NodeUpnpStatus = z.infer<typeof NodeUpnpStatus>;

/** "Test verbinding": login bij NPM vanaf de node. */
export const NpmTestResult = z.object({
  state: NpmState,
  error: z.string().nullable(),
  version: z.string().nullable(),
  proxyHosts: z.number().int(),
  managedHosts: z.number().int(),
});
export type NpmTestResult = z.infer<typeof NpmTestResult>;

/** Tunnel van een node via zijn relay-node, zoals de node hem zelf meldt. */
export const NodeRelayTunnel = z.object({
  connected: z.boolean(),
  latencyMs: z.number().nullable(),
  lastError: z.string().nullable(),
  lastErrorAt: z.date().nullable(),
  connectedAt: z.date().nullable(),
  reconnects: z.number().int(),
  /** HTTP_MODE van de node: "direct" = Caddy draait nog op 80/443 (omzetten op de node nodig). */
  httpMode: z.enum(["direct", "relay"]).nullable(),
  reportedAt: z.date(),
});

/** Een DNS-record dat naar de HTTP(S)-ingang van een node moet wijzen. */
export const RelayDnsRecord = z.object({
  name: z.string(),
  type: z.literal("A"),
  /** Het IP waar het record naar moet wijzen; null = onbekend. */
  value: z.string().nullable(),
  /** Kan het panel dit record via een gekoppelde DNS-provider zetten? */
  managed: z.boolean(),
  /** Bij setHttpRelay: gezet via de provider; null = niet geprobeerd. */
  applied: z.boolean().nullable(),
  error: z.string().nullable(),
  /** Wijst het record (via 1.1.1.1/8.8.8.8) al naar value? null = niet gecontroleerd (wildcards, setHttpRelay). */
  ok: z.boolean().nullable(),
});
export type RelayDnsRecord = z.infer<typeof RelayDnsRecord>;

export const NodeRelayStatus = z.object({
  relayNodeId: Id.nullable(),
  /** Het IP waar de HTTP(S)-records van deze node naar moeten wijzen (eigen IP of dat van de relay-node). */
  httpIp: z.string().nullable(),
  /** Gemeld door deze node; null = nog niets gemeld. */
  tunnel: NodeRelayTunnel.nullable(),
  /** Live gezien vanaf de relay-node; null = relay-node niet bereikbaar of geen relay. */
  edge: z.object({ connected: z.boolean(), latencyMs: z.number().nullable(), lastError: z.string().nullable(), hosts: z.array(z.string()) }).nullable(),
  /** Records die naar httpIp moeten wijzen: het node-domein en de webdomeinen op deze node. */
  dns: z.array(RelayDnsRecord),
  /** Nodes die als relay kunnen dienen: eigen 80/443, zelf geen relay, niet deze node. */
  candidates: z.array(z.object({ id: Id, name: z.string(), fqdn: z.string() })),
  /** Nodes die via deze node lopen. */
  clients: z.array(z.object({ id: Id, name: z.string(), fqdn: z.string() })),
  /** Op de node (als root) uitvoeren om zijn Caddy in de juiste modus te zetten (relay: zonder 80/443); null voor de lokale node. */
  modeCommand: z.string().nullable(),
});
export type NodeRelayStatus = z.infer<typeof NodeRelayStatus>;

export const NodeJoinState = z.enum(["waiting", "docker", "download", "dns", "daemon", "certificate", "ready", "failed"]);
export type NodeJoinState = z.infer<typeof NodeJoinState>;

/** Een node toevoegen met het join-commando. Zonder fqdn: <naam>.<basisdomein van PANEL_DOMAIN>. */
export const NodeJoinInput = z.object({
  name: z.string().min(1).max(100),
  fqdn: z.string().max(253).optional(),
  /** Uit: geen websites/domeinen; de node-domeinnaam draait op publicPort met een DNS-01-certificaat (via het panel + Cloudflare). */
  supportsDomains: z.boolean().default(true),
  /** Standaard 443 (supportsDomains) of 8443. */
  publicPort: z.number().int().min(1).max(65535).optional(),
  daemonPort: z.number().int().default(8080),
  sftpPort: z.number().int().default(2022),
  maxRamMb: z.number().int().min(0).default(0),
  maxDiskMb: z.number().int().min(0).default(0),
  s3TargetId: Id.nullable().default(null),
  /** Standaard allocatiebereik op het publieke IP van de node, bijv. "25565-25600"; leeg = geen. */
  allocationPorts: z.string().max(100).default("25565-25600"),
  /** HTTP(S) via deze node (die zelf 80/443 heeft): de nieuwe node heeft geen 80/443 nodig. Vereist supportsDomains. */
  httpRelayNodeId: Id.nullable().default(null),
  /**
   * dns = een machine die alleen DNS-server is (join.sh --dns-only): geen domeinen (public_port standaard 8443), geen
   * allocaties, geen relay; hij wordt meteen als secundaire nameserver aangemeld.
   */
  role: z.lazy(() => NodeRole).default("full"),
});

export const NodeJoinStatus = z.object({
  state: NodeJoinState.nullable(),
  message: z.string().nullable(),
  ip: z.string().nullable(),
  dns: z.object({
    /** cloudflare / own_dns: het panel zet het A-record zelf (Cloudflare of de eigen DNS, TTL 300). */
    mode: z.enum(["cloudflare", "own_dns", "manual"]),
    /** Het record dat moet bestaan; value is null zolang het IP nog niet bekend is. */
    record: z.object({ type: z.literal("A"), name: z.string(), value: z.string().nullable() }),
    resolvedIp: z.string().nullable(),
    ok: z.boolean(),
  }),
  daemonConnected: z.boolean(),
  certificateOk: z.boolean(),
  allocationsCreated: z.number().int(),
  codeExpiresAt: z.date().nullable(),
  codeUsed: z.boolean(),
});
export type NodeJoinStatus = z.infer<typeof NodeJoinStatus>;

/**
 * Controles van het node-domein vanaf het panel (join-wizard, node-pagina, join.sh via /api/join/checks).
 * code + params zijn voor de vertaling; detail is dezelfde uitleg in het Engels (join.sh, logs).
 */
export const NodeCheck = z.object({
  id: z.enum(["dns", "dns6", "http", "https", "npm"]),
  status: z.enum(["ok", "warn", "fail", "skip"]),
  code: z.string(),
  params: z.record(z.string(), z.string()),
  detail: z.string(),
});
export type NodeCheck = z.infer<typeof NodeCheck>;

export const NodeReachability = z.object({
  fqdn: z.string(),
  httpMode: z.enum(["direct", "relay", "npm"]),
  /** Waar het node-domein naar moet wijzen (eigen IP of dat van de relay-node); null = nog onbekend. */
  expectedIp: z.string().nullable(),
  ok: z.boolean(),
  checks: z.array(NodeCheck),
  checkedAt: z.date(),
});
export type NodeReachability = z.infer<typeof NodeReachability>;

/** Wie het A-record van een (nieuw) node-domein zet: de eigen DNS (zone), Cloudflare, of de beheerder zelf. */
export const NodeDnsPreview = z.object({
  fqdn: z.string(),
  via: z.enum(["own_dns", "cloudflare", "manual"]),
  zone: z.string().nullable(),
});
export type NodeDnsPreview = z.infer<typeof NodeDnsPreview>;

export const NodeInput = z.object({
  name: z.string().min(1).max(100),
  fqdn: z.string().min(1).max(253),
  daemonPort: z.number().int().default(8080),
  sftpPort: z.number().int().default(2022),
  maxRamMb: z.number().int().min(0),
  maxDiskMb: z.number().int().min(0),
  s3TargetId: Id.nullable().default(null),
  /** Alleen te zetten van aan naar uit als er geen websites/domeinen op de node staan (NODE_HAS_DOMAINS). */
  supportsDomains: z.boolean().default(true),
  publicPort: z.number().int().min(1).max(65535).default(443),
  /** Leeg = ongewijzigd (create: full). full → dns alleen zonder servers en allocaties (NODE_HAS_SERVERS). */
  role: z.lazy(() => NodeRole).optional(),
});

export const NodeHealth = z.object({
  nodeId: Id,
  online: z.boolean(),
  /** dns: telt mee voor online/offline, niet voor de capaciteit (RAM, schijf, servers). */
  role: z.lazy(() => NodeRole).optional(),
  version: z.string().nullable(),
  diskQuotaMode: DiskQuotaMode.nullable(),
  cpuCount: z.number().int().nullable(),
  memoryTotalBytes: z.number().nullable(),
  memoryUsedBytes: z.number().nullable(),
  diskTotalBytes: z.number().nullable(),
  diskFreeBytes: z.number().nullable(),
  serverCount: z.number().int(),
  error: z.string().nullable(),
  /** Laatste keer dat de node antwoordde (uit de monitor-cache); null = nog nooit. */
  lastSeenAt: z.date().nullable().optional(),
  /** Git-commit waaruit de daemon gebouwd is (uit /api/system of de versie `0.1.0-<sha>`); null = onbekend. */
  commit: z.string().nullable().optional(),
  /** De daemon is uit een andere commit gebouwd dan het draaiende panel: bijwerken (remote: Update daemon). */
  outdated: z.boolean().optional(),
});
export type NodeHealth = z.infer<typeof NodeHealth>;

export const TemplateVariable = z.object({
  key: z.string().regex(/^[A-Z][A-Z0-9_]*$/),
  name: z.string(),
  description: z.string().nullable(),
  default: z.string(),
  userEditable: z.boolean(),
  pattern: z.string().nullable(),
});

export const TemplateSummary = z.object({
  id: Id,
  slug: z.string(),
  name: z.string(),
  type: ServerType,
  version: z.number().int(),
  description: z.string().nullable(),
  serverCount: z.number().int(),
});
export type TemplateSummary = z.infer<typeof TemplateSummary>;
/** Een poort uit `ports` van de template (zie templates/SCHEMA.md). */
export const TemplatePortInfo = z.object({ env: z.string(), name: z.string().nullable(), protocol: z.enum(["tcp", "udp", "both"]), offset: z.number().int().nullable(), exact: z.boolean(), required: z.boolean() });
export type TemplatePortInfo = z.infer<typeof TemplatePortInfo>;
/** Aanbevolen limieten uit de template. */
export const TemplateRecommended = z.object({ ramMb: z.number().int().nullable(), diskMb: z.number().int().nullable() });
export const TemplateDetail = TemplateSummary.extend({
  yaml: z.string(), // bron, zie templates/SCHEMA.md
  variables: z.array(TemplateVariable),
  /** `ports` uit de template (leeg = elke allocation tcp + udp); zie templates/SCHEMA.md. */
  ports: z.array(TemplatePortInfo).default([]),
  /** Aanbevolen limieten uit de template. */
  recommended: TemplateRecommended.nullable().default(null),
});
export type TemplateDetail = z.infer<typeof TemplateDetail>;

export const DatabaseHost = z.object({
  id: Id,
  name: z.string(),
  host: z.string(),
  port: z.number().int(),
  adminUser: z.string(),
  nodeId: Id.nullable(),
  /** Beheerd via de daemon van de node (de node meldt zijn eigen MariaDB aan). */
  daemonManaged: z.boolean(),
  databaseCount: z.number().int(),
});
export const DatabaseHostInput = z.object({
  name: z.string().min(1),
  host: z.string().min(1),
  port: z.number().int().default(3306),
  adminUser: z.string().min(1),
  adminPassword: z.string().min(1), // bij update: weglaten = ongewijzigd
  nodeId: Id.nullable(),
});

/** Soort backuplocatie: S3-compatibel, SFTP, FTP(S) of SMB (Windows-share, NAS). */
export const BackupLocationKind = z.enum(["s3", "sftp", "ftp", "smb"]);
export type BackupLocationKind = z.infer<typeof BackupLocationKind>;

/** Backuplocatie (historische naam S3Target). Bij niet-S3 zijn endpoint, bucket en accessKeyPreview leeg. */
export const S3Target = z.object({
  id: Id,
  name: z.string(),
  kind: BackupLocationKind,
  endpoint: z.string(),
  bucket: z.string(),
  region: z.string(),
  pathStyle: z.boolean(),
  accessKeyPreview: z.string(), // alleen de eerste 4 tekens
  host: z.string().nullable(),
  port: z.number().int().nullable(),
  username: z.string().nullable(),
  path: z.string().nullable(),
  share: z.string().nullable(),
  domain: z.string().nullable(),
  ftpTls: z.boolean(),
  /** SFTP: vingerafdruk (SHA256:…) van de vastgelegde host-sleutel; null = nog niet getest. */
  hostKeyFingerprint: z.string().nullable(),
  /** Incrementele (restic) backups: S3, SFTP (met vastgelegde host-sleutel), FTP en SMB (via rclone op de node). Niet op een vergrendelde bucket. */
  supportsIncremental: z.boolean(),
  /** S3 Object Lock (WORM): null = uit; anders krijgt elke nieuwe backup `objectLockDays` dagen retentie. */
  objectLockMode: ObjectLockMode.nullable().default(null),
  objectLockDays: z.number().int().default(0),
  /** Hersteltest: elke N dagen (0 = nooit), null = de globale instelling. */
  verifyIntervalDays: z.number().int().nullable().default(null),
  lastVerifyAt: z.date().nullable().default(null),
});
const RemoteHost = z.string().trim().min(1).max(253).regex(/^[A-Za-z0-9.:\[\]-]+$/, "host name or IP address");
const RemotePath = z.string().trim().max(500).regex(/^[^\0\\]*$/).refine((p) => !p.split("/").includes(".."), "no .. in the path");
/** Velden van een backuplocatie (zonder de controle per soort, zodat update er een partial van kan maken). */
export const S3TargetFields = z.object({
  kind: BackupLocationKind.default("s3"),
  name: z.string().min(1),
  // S3
  endpoint: z.string().url().optional(),
  bucket: z.string().min(1).optional(),
  region: z.string().default("us-east-1"),
  pathStyle: z.boolean().default(true),
  accessKey: z.string().min(1).optional(),
  secretKey: z.string().min(1).optional(),
  // SFTP, FTP, SMB
  host: RemoteHost.optional(),
  port: z.number().int().min(1).max(65535).nullable().optional(),
  username: z.string().trim().min(1).max(200).optional(),
  password: z.string().min(1).max(500).optional(),
  path: RemotePath.nullable().optional(),
  share: z.string().trim().min(1).max(200).regex(/^[^\\/]+$/, "share name without slashes").optional(),
  domain: z.string().trim().max(200).nullable().optional(),
  ftpTls: z.boolean().default(false),
  // Alleen S3: object lock (de bucket moet met object lock aangemaakt zijn; de test controleert dat).
  objectLockMode: ObjectLockMode.nullable().optional(),
  objectLockDays: z.number().int().min(1).max(36_500).optional(),
  // Hersteltest per locatie (null = globaal, 0 = nooit).
  verifyIntervalDays: z.number().int().min(0).max(365).nullable().optional(),
});
/** De verplichte velden per soort (ook voor de server bij update, op de samengevoegde waarden). */
export function backupLocationMissing(v: { kind?: BackupLocationKind; endpoint?: string | null; bucket?: string | null; accessKey?: string | null; secretKey?: string | null; host?: string | null; username?: string | null; password?: string | null; share?: string | null; objectLockMode?: ObjectLockMode | null; objectLockDays?: number | null }): string[] {
  const need: string[] = [];
  const kind = v.kind ?? "s3";
  if (v.objectLockMode && kind !== "s3") need.push("objectLockMode");
  if (v.objectLockMode && !(v.objectLockDays && v.objectLockDays >= 1)) need.push("objectLockDays");
  if (kind === "s3") {
    for (const k of ["endpoint", "bucket", "accessKey", "secretKey"] as const) if (!v[k]) need.push(k);
  } else {
    for (const k of ["host", "username", "password"] as const) if (!v[k]) need.push(k);
    if (kind === "smb" && !v.share) need.push("share");
  }
  return need;
}
export const S3TargetInput = S3TargetFields.superRefine((v, ctx) => {
  for (const k of backupLocationMissing(v)) ctx.addIssue({ code: "custom", path: [k], message: `required for ${v.kind}` });
});

export const DnsProvider = z.object({
  id: Id,
  type: z.literal("cloudflare"),
  name: z.string(),
  zones: z.array(z.object({ id: z.string(), name: z.string() })),
});

const ClockTime = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/);

/** Globale instellingen voor image-updates; het venster is in Europe/Amsterdam en mag over middernacht lopen. */
export const ImageUpdateSettings = z.object({
  defaultPolicy: ImagePolicy,
  windowStart: ClockTime,
  windowEnd: ClockTime,
});
export type ImageUpdateSettings = z.infer<typeof ImageUpdateSettings>;
/** Alleen echte Discord-webhooks (https://discord.com|discordapp.com/api[/vN]/webhooks/<id>/<token>). */
export const DISCORD_WEBHOOK_RE = /^https:\/\/(?:discord|discordapp)\.com\/api(?:\/v\d+)?\/webhooks\/\d{5,25}\/[A-Za-z0-9_-]{20,200}$/;
export const WebhookUrl = z.string().trim().max(300).regex(DISCORD_WEBHOOK_RE, "INVALID_WEBHOOK_URL");

/** Nooit de volledige URL teruggeven (het token zit erin): alleen of hij gezet is en een hint. */
export const WebhookStatus = z.object({ set: z.boolean(), hint: z.string().nullable() });
export type WebhookStatus = z.infer<typeof WebhookStatus>;

export const ServerNotifications = z.object({
  webhook: WebhookStatus,
  autoRestart: z.boolean(),
  /** Max herstarts per 10 minuten (1-20). */
  autoRestartMax: z.number().int().min(1).max(20),
});
export type ServerNotifications = z.infer<typeof ServerNotifications>;

/** MOTD van slapende Minecraft-servers (promoregel met `&`-kleurcodes, icoon-opties). */
export const SleepMotdSettings = z.object({
  promo: z.string().max(120),
  showLogoIcon: z.boolean(),
  seedLogoIcon: z.boolean(),
});
export type SleepMotdSettings = z.infer<typeof SleepMotdSettings>;

export const Settings = Branding.extend({
  /** Verouderd: alias voor `defaultLimitsByType.game` (lezen en schrijven), voor oudere API-clients. */
  defaultLimits: Limits,
  /** Standaardlimieten van nieuwe gameservers en websites. */
  defaultLimitsByType: DefaultLimitsByType,
  imageUpdates: ImageUpdateSettings,
  sleepMotd: SleepMotdSettings,
  /** Activiteitenlog zoveel dagen bewaren; 0 = altijd. Oudere regels ruimt een periodieke taak op. */
  activityRetentionDays: z.number().int().min(0).max(3650),
  /** Webterminal en SSH-shell voor alle servers (per server uit te zetten met admin.servers.setTerminalAllowed). */
  terminalEnabled: z.boolean(),
});
export type Settings = z.infer<typeof Settings>;
/**
 * Invoer van admin.settings.update: alles optioneel; per type mag één set ontbreken. Komen `defaultLimits`
 * (oud) en `defaultLimitsByType.game` allebei mee, dan wint de nieuwe.
 */
export const SettingsUpdate = Settings.partial().extend({
  defaultLimitsByType: z.object({ game: Limits.optional(), web: Limits.optional() }).optional(),
});
export type SettingsUpdate = z.infer<typeof SettingsUpdate>;

/** Admin-overzicht van de image-status per server. */
export const AdminImageRow = z.object({
  uuid: Uuid,
  name: z.string(),
  type: ServerType,
  status: ServerStatus,
  templateName: z.string(),
  nodeName: z.string(),
  /** Image uit de template waarmee de server (opnieuw) wordt aangemaakt. */
  image: z.string(),
  imageUpdate: ImageUpdateInfo,
});
export type AdminImageRow = z.infer<typeof AdminImageRow>;

// ---------- panel updates (Admin > Settings > Updates) ----------

export const UpgradeState = z.enum(["idle", "running", "success", "failed", "rolled_back"]);
export type UpgradeState = z.infer<typeof UpgradeState>;
/** CI-status van een commit op GitHub: `none` = geen check-runs, `unknown` = GitHub niet bereikbaar. */
export const CiStatus = z.enum(["success", "failure", "pending", "none", "unknown"]);
export type CiStatus = z.infer<typeof CiStatus>;

export const PanelCommit = z.object({ sha: z.string(), date: z.string().nullable(), message: z.string() });
export type PanelCommit = z.infer<typeof PanelCommit>;
export const AvailableUpdate = PanelCommit.extend({ author: z.string().nullable(), ci: CiStatus });
export type AvailableUpdate = z.infer<typeof AvailableUpdate>;

/** Versienummer van het panel: `0.1.<aantal commits op main>` (git rev-list --count); elke commit op main is een versie. */
export const PANEL_VERSION_PREFIX = "0.1";
export const panelVersionLabel = (n: number | null | undefined): string | null => (typeof n === "number" && n >= 0 ? `${PANEL_VERSION_PREFIX}.${n}` : null);

/** Laatste (of lopende) run van deploy/upgrade.sh, uit /var/lib/panel/upgrade/status.json. */
export const UpgradeRun = z.object({
  state: UpgradeState,
  from: z.string(),
  to: z.string(),
  step: z.string(),
  started: z.string().nullable(),
  finished: z.string().nullable(),
  error: z.string().nullable(),
});
export type UpgradeRun = z.infer<typeof UpgradeRun>;

export const UpdatesStatus = z.object({
  /** Instelling `updates_enabled`: uit = de knop en `start` zijn geblokkeerd. */
  enabled: z.boolean(),
  /** De versie die nu draait (bij het bouwen van de image ingebakken). */
  current: PanelCommit,
  daemonVersion: z.string().nullable(),
  daemonCommit: z.string().nullable(),
  /** Commits op origin/main die nog niet in de checkout zitten (nieuwste eerst, max 50). */
  available: z.array(AvailableUpdate),
  upgrade: UpgradeRun.nullable(),
  logTail: z.string(),
  /** De lokale daemon is bereikbaar en heeft een checkout om vanuit te upgraden. */
  canUpgrade: z.boolean(),
  /** Reden als er niets te tonen of te doen is (daemon onbereikbaar, git fetch mislukt, ...). */
  error: z.string().nullable(),
  githubRepo: z.string().nullable(),
  /** Versie die nu draait, bv. "0.1.504"; null = onbekend (ontwikkelbuild). */
  currentVersion: z.string().nullable(),
  /** Nieuwste versie op origin/main; null = onbekend. Gelijk aan currentVersion als er niets nieuws is. */
  latestVersion: z.string().nullable(),
  /** Exact aantal versies (commits) achter; 0 = up-to-date; null = onbekend. */
  behind: z.number().int().nullable(),
  /** true = up-to-date, false = update beschikbaar, null = onbekend (niet gecontroleerd of fout). */
  upToDate: z.boolean().nullable(),
  /** Laatste geslaagde controle (git fetch van origin); null = nog nooit. */
  checkedAt: z.date().nullable(),
});
export type UpdatesStatus = z.infer<typeof UpdatesStatus>;

/** Lichte samenvatting voor de zijbalk en het dashboard: is er een panel-update, welke nodes lopen achter. */
export const UpdatesSummary = z.object({
  /** Commit van het draaiende panel; null = onbekend (ontwikkelbuild). */
  panelCommit: z.string().nullable(),
  /** Commits op origin/main die nog niet geïnstalleerd zijn; null = onbekend (geen checkout of daemon onbereikbaar). */
  panelUpdates: z.number().int().nullable(),
  /** Nieuwste beschikbare commit (zonder CI-status). */
  latest: z.object({ sha: z.string(), date: z.string().nullable(), message: z.string() }).nullable(),
  /** Nodes waarvan de daemon uit een andere commit komt dan het panel. */
  outdatedNodes: z.array(z.object({ id: Id, name: z.string(), isLocal: z.boolean(), commit: z.string().nullable() })),
  /** Laatste keer dat origin is opgehaald (git fetch); null = nog niet. */
  checkedAt: z.date().nullable(),
  /** Zie UpdatesStatus. `panelUpdates` is het exacte aantal versies achter. */
  currentVersion: z.string().nullable(),
  latestVersion: z.string().nullable(),
});
export type UpdatesSummary = z.infer<typeof UpdatesSummary>;

/** Tijdvak "HH:MM"-"HH:MM" (Europe/Amsterdam); start > end loopt over middernacht, start = end = de hele dag. */
const HHMM = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/);
export const NodeUpdateWindow = z.object({ start: HHMM, end: HHMM });
export type NodeUpdateWindow = z.infer<typeof NodeUpdateWindow>;
/** Beheer › Updates: nodes automatisch mee-updaten na een panel-update, alleen binnen het onderhoudsvenster (null = altijd). */
export const NodeUpdateSettings = z.object({ auto: z.boolean(), window: NodeUpdateWindow.nullable() });
export type NodeUpdateSettings = z.infer<typeof NodeUpdateSettings>;
export const NodeUpdateState = z.enum(["running", "success", "failed", "rolled_back"]);
export type NodeUpdateState = z.infer<typeof NodeUpdateState>;
/** Laatste update van een node naar een panelrelease (deploy/node-update.sh op de node). */
export const NodeUpdateRun = z.object({
  state: NodeUpdateState,
  /** Commit van de daemon vóór de update; null = onbekend. */
  from: z.string().nullable(),
  /** Doelversie (de panelversie bij de start). */
  to: z.string(),
  step: z.string(),
  error: z.string().nullable(),
  logTail: z.string(),
  trigger: z.enum(["manual", "auto"]),
  startedAt: z.date(),
  finishedAt: z.date().nullable(),
});
export type NodeUpdateRun = z.infer<typeof NodeUpdateRun>;
export const NodeUpdateNode = z.object({
  id: Id,
  name: z.string(),
  isLocal: z.boolean(),
  online: z.boolean(),
  /** Commit van de daemon; null = onbekend. */
  commit: z.string().nullable(),
  /** Daemon uit een andere commit dan het panel. */
  outdated: z.boolean(),
  /** Kan de daemon zichzelf bijwerken (POST /api/node-update)? local = gaat mee met het panel; no = oude daemon (handmatig commando). */
  support: z.enum(["yes", "no", "unknown", "local"]),
  run: NodeUpdateRun.nullable(),
});
export type NodeUpdateNode = z.infer<typeof NodeUpdateNode>;
export const NodeUpdatesOverview = z.object({
  /** Versie en commit van het panel = het doel; null = ontwikkelbuild (dan geen node-updates). */
  panelVersion: z.string().nullable(),
  panelCommit: z.string().nullable(),
  settings: NodeUpdateSettings,
  /** Nu binnen het onderhoudsvenster? */
  inWindow: z.boolean(),
  nodes: z.array(NodeUpdateNode),
  /** One-liner voor nodes zonder update-endpoint (op de node als root); null zonder panelversie. */
  manualCommand: z.string().nullable(),
});
export type NodeUpdatesOverview = z.infer<typeof NodeUpdatesOverview>;

export const DashboardAlert = z.object({
  kind: z.enum(["emergency_login", "node_offline", "install_failed", "backup_failed", "disk_low", "npm_error", "dns_nameserver"]),
  message: z.string(),
  at: z.date(),
  serverUuid: Uuid.nullable(),
  nodeId: Id.nullable(),
});

// ---------- Minecraft: plugins, mods, modpacks, versiekiezer ----------

export const ContentSource = z.enum(["modrinth", "hangar", "curseforge"]);
export type ContentSource = z.infer<typeof ContentSource>;
/** Plugin (`plugins/`) of mod (`mods/`). */
export const ContentKind = z.enum(["plugin", "mod"]);
export type ContentKind = z.infer<typeof ContentKind>;

/** Wat een server voor plugins/mods ondersteunt (afgeleid van template en variabelen). `supported: false` = geen tabblad. */
export const ContentInfo = z.object({
  supported: z.boolean(),
  kind: ContentKind.nullable(),
  /** Map in de serverroot: `/plugins` of `/mods`. */
  directory: z.string().nullable(),
  /** Modrinth-loaders waarop gefilterd wordt (bv. paper, spigot, bukkit of fabric). */
  loaders: z.array(z.string()),
  sources: z.array(ContentSource),
  /** Minecraft-versie van de server (`latest` is al omgezet); null voor een proxy. */
  gameVersion: z.string().nullable(),
  /** Modpacks (.mrpack) importeren kan alleen op Fabric. */
  modpacks: z.boolean(),
  /**
   * CurseForge staat in `sources` als de template het ondersteunt; `curseforgeEnabled` is false zolang de admin geen
   * API-sleutel heeft ingesteld (dan geeft elke CurseForge-aanroep PRECONDITION_FAILED `CURSEFORGE_DISABLED`).
   */
  curseforgeEnabled: z.boolean().default(false),
});
export type ContentInfo = z.infer<typeof ContentInfo>;

export const ContentHit = z.object({
  source: ContentSource,
  /** Modrinth: project-id; Hangar: slug. */
  projectId: z.string(),
  name: z.string(),
  description: z.string(),
  author: z.string(),
  downloads: z.number().int(),
  iconUrl: z.string().nullable(),
  /** Pagina op de bronsite. */
  url: z.string(),
});
export type ContentHit = z.infer<typeof ContentHit>;

export const ContentSearchResult = z.object({ hits: z.array(ContentHit), total: z.number().int() });
export type ContentSearchResult = z.infer<typeof ContentSearchResult>;

export const ContentDependency = z.object({
  projectId: z.string(),
  name: z.string(),
  /** Al op de server geïnstalleerd (via het panel). */
  installed: z.boolean(),
});
export type ContentDependency = z.infer<typeof ContentDependency>;

/** Nieuwste compatibele versie van een project plus de verplichte afhankelijkheden. */
export const ContentResolved = z.object({
  hit: ContentHit,
  versionId: z.string(),
  versionNumber: z.string(),
  filename: z.string(),
  size: z.number().int(),
  dependencies: z.array(ContentDependency),
});
export type ContentResolved = z.infer<typeof ContentResolved>;

export const InstalledContent = z.object({
  id: Id,
  source: ContentSource,
  projectId: z.string(),
  name: z.string(),
  versionId: z.string(),
  versionNumber: z.string(),
  filename: z.string(),
  kind: ContentKind,
  installedAt: z.date(),
});
export type InstalledContent = z.infer<typeof InstalledContent>;

export const ContentUpdate = z.object({ id: Id, versionId: z.string(), versionNumber: z.string() });
export type ContentUpdate = z.infer<typeof ContentUpdate>;

export const ModpackSource = z.discriminatedUnion("type", [
  z.object({ type: z.literal("modrinth"), projectId: z.string().min(1).max(64), versionId: z.string().min(1).max(64).optional() }),
  /** Een `.mrpack` dat al in de bestanden van de server staat (max 5 MB; groter: kies de Modrinth-bron). */
  z.object({ type: z.literal("file"), path: FilePath }),
  /**
   * CurseForge-modpack (numerieke project-id, optioneel file-id). Heeft het bestand een server-pack, dan wordt dat
   * gebruikt; anders de mods uit manifest.json plus `overrides/`. Alleen Fabric-packs.
   */
  z.object({ type: z.literal("curseforge"), projectId: z.string().regex(/^\d{1,12}$/), fileId: z.string().regex(/^\d{1,12}$/).optional() }),
]);
export type ModpackSource = z.infer<typeof ModpackSource>;

export const ModpackResult = z.object({
  name: z.string(),
  minecraftVersion: z.string(),
  loaderVersion: z.string().nullable(),
  filesInstalled: z.number().int(),
  /** Bestanden die voor clients zijn (`server: unsupported`) en dus overgeslagen zijn. */
  filesSkipped: z.number().int(),
  overridesApplied: z.number().int(),
  reinstalled: z.boolean(),
  /** CurseForge: het server-pack van de auteur is gebruikt in plaats van de losse mods. */
  serverPack: z.boolean().default(false),
  /**
   * CurseForge: mods die de auteur niet via de API laat downloaden (of die niet meer bestaan). Ze zijn niet
   * geïnstalleerd; zet ze zelf in de map (`path`) via SFTP of de bestandsbeheerder.
   */
  notDownloadable: z.array(z.object({ name: z.string(), filename: z.string().nullable(), path: z.string(), url: z.string().nullable() })).default([]),
});
export type ModpackResult = z.infer<typeof ModpackResult>;

export const VersionOption = z.object({ id: z.string(), stable: z.boolean() });
/** Beschikbare versies voor de versiekiezer (uit PaperMC Fill of Fabric meta, een uur gecachet). */
export const VersionOptions = z.object({
  /** Variabelen die de kiezer vervangt; leeg = geen kiezer (andere template). */
  variables: z.object({ version: z.string().nullable(), build: z.string().nullable(), loader: z.string().nullable() }),
  versions: z.array(VersionOption),
  /** Builds van `minecraftVersion` (nieuwste eerst), Paper/Folia/Velocity. */
  builds: z.array(z.string()),
  /** Loader-versies (nieuwste eerst), Fabric. */
  loaderVersions: z.array(VersionOption),
});
export type VersionOptions = z.infer<typeof VersionOptions>;
// ---------- quota's ----------

/** Quotum per gebruiker. Geen quotum = de gebruiker kan zelf geen servers maken. null bij lijsten = alles toegestaan. */
export const QuotaInput = z.object({
  /** Som van ramMb over alle eigen servers. */
  maxRamMb: z.number().int().min(0),
  maxDiskMb: z.number().int().min(0),
  /** Som van cpuPct (100 = één core). Servers van quotum-gebruikers hebben altijd een CPU-limiet > 0. */
  maxCpuPct: z.number().int().min(0),
  maxServers: z.number().int().min(0),
  maxDatabases: z.number().int().min(0),
  templateIds: z.array(Id).nullable(),
  nodeIds: z.array(Id).nullable(),
  /** Poorten per game-server; null = geen aparte grens (alleen wat vrij is). */
  maxPortsPerServer: z.number().int().min(1).max(100).nullable(),
});
export type QuotaInput = z.infer<typeof QuotaInput>;

export const QuotaUsage = z.object({
  ramMb: z.number().int(),
  diskMb: z.number().int(),
  cpuPct: z.number().int(),
  servers: z.number().int(),
  databases: z.number().int(),
});
export type QuotaUsage = z.infer<typeof QuotaUsage>;

export const QuotaOverview = z.object({
  quota: QuotaInput,
  usage: QuotaUsage,
  /** Templates en nodes waaruit de gebruiker mag kiezen (al gefilterd op het quotum). `slug` herkent de wizard (paper, fabric, …). */
  templates: z.array(
    z.object({
      id: Id,
      slug: z.string(),
      name: z.string(),
      type: ServerType,
      /** Voor de wizard "Nieuwe server" (optioneel, zodat oudere implementaties geldig blijven). */
      description: z.string().nullable().optional(),
      /** Alleen de variabelen die de gebruiker zelf mag invullen (`user_editable`), met hun patroon. */
      variables: z.array(TemplateVariable).optional(),
      ports: z.array(TemplatePortInfo).optional(),
      recommended: TemplateRecommended.nullable().optional(),
    }),
  ),
  nodes: z.array(z.object({ id: Id, name: z.string(), supportsDomains: z.boolean() })),
});
export type QuotaOverview = z.infer<typeof QuotaOverview>;

export const UserQuotaUsage = z.object({
  user: UserPublic,
  quota: QuotaInput.nullable(),
  usage: QuotaUsage,
});
export type UserQuotaUsage = z.infer<typeof UserQuotaUsage>;

/** Eigen limieten van een server (zonder swap: die staat voor quotum-gebruikers op 0). */
export const OwnLimits = z.object({
  cpuPct: z.number().int().min(1).max(6400),
  ramMb: z.number().int().min(64),
  diskMb: z.number().int().min(64),
});
export type OwnLimits = z.infer<typeof OwnLimits>;

// ---------- meldingen (in het panel, Discord, e-mail) ----------

/**
 * Soorten gebeurtenissen waarvoor een gebruiker per kanaal kiest. `node_offline` en `image_update`
 * zijn alleen voor admins (zie ADMIN_NOTIFICATION_EVENTS).
 */
export const NotificationEvent = z.enum([
  "server_crashed",
  "server_unreachable",
  "disk",
  "backup_failed",
  "backup_completed",
  "install_failed",
  "ssl_failed",
  "login_new_ip",
  "node_offline",
  "image_update",
  "usage_alarm",
  "server_cloned",
  "maintenance",
  "deploy_failed",
  "deploy_succeeded",
  /** Admin: een nieuwe panelversie is beschikbaar. */
  "panel_update",
  /** Admin: mailserver, uitgaande limiet overschreden / mailbox geblokkeerd, IP geblokkeerd na brute force. */
  "mail_security",
  /** Je bent domeinbeheerder van een maildomein geworden, je rechten veranderden of je bent verwijderd. */
  "mail_access",
  /** Een uptime-check van buitenaf faalt N keer op rij, en weer bij herstel. */
  "uptime",
  /** Admin: een nieuwe soort fout in het foutenoverzicht (of een opgeloste die terugkomt). */
  "error_new",
  /** Admin: er is een nieuw admin-account aangemaakt of een gebruiker is admin gemaakt (in de inbox altijd aan). */
  "admin_security",
  /** Een eigen domein (website, mail of DNS-zone) is vanzelf geverifieerd en nu actief. */
  "domain_active",
]);
export type NotificationEvent = z.infer<typeof NotificationEvent>;
export const ADMIN_NOTIFICATION_EVENTS: readonly NotificationEvent[] = ["node_offline", "image_update", "panel_update", "mail_security", "error_new", "admin_security"];
/** `push`: Web Push naar de browsers/apparaten van de gebruiker (account.push). */
export const NotificationChannel = z.enum(["panel", "discord", "email", "push"]);
export type NotificationChannel = z.infer<typeof NotificationChannel>;
/** `push` ontbreekt bij oudere clients en opgeslagen voorkeuren: dan uit. */
export const ChannelPrefs = z.object({ panel: z.boolean(), discord: z.boolean(), email: z.boolean(), push: z.boolean().default(false) });
export type ChannelPrefs = z.infer<typeof ChannelPrefs>;
/** Volledige tabel: elke gebeurtenis heeft een rij. */
export const NotificationPrefs = z.record(NotificationEvent, ChannelPrefs);
export type NotificationPrefs = z.infer<typeof NotificationPrefs>;

/** Standaard: overal het panel en Discord; e-mail voor wat echt aandacht vraagt. */
/** Push staat standaard aan voor crash, onbereikbaar, volle schijf, mislukte backup, offline node en updates (alleen als er een apparaat is aangemeld). */
export const DEFAULT_NOTIFICATION_PREFS: NotificationPrefs = {
  server_crashed: { panel: true, discord: true, email: true, push: true },
  server_unreachable: { panel: true, discord: true, email: true, push: true },
  disk: { panel: true, discord: true, email: true, push: true },
  backup_failed: { panel: true, discord: true, email: true, push: true },
  backup_completed: { panel: false, discord: false, email: false, push: false },
  install_failed: { panel: true, discord: true, email: false, push: false },
  ssl_failed: { panel: true, discord: true, email: true, push: false },
  login_new_ip: { panel: true, discord: false, email: true, push: false },
  node_offline: { panel: true, discord: true, email: true, push: true },
  image_update: { panel: true, discord: false, email: false, push: true },
  usage_alarm: { panel: true, discord: true, email: false, push: false },
  server_cloned: { panel: true, discord: false, email: false, push: false },
  maintenance: { panel: true, discord: true, email: true, push: false },
  deploy_failed: { panel: true, discord: true, email: true, push: false },
  deploy_succeeded: { panel: false, discord: false, email: false, push: false },
  panel_update: { panel: true, discord: false, email: false, push: true },
  /** Mailserver: uitgaande limiet overschreden / mailbox geblokkeerd, IP geblokkeerd na brute force (alleen admins). */
  mail_security: { panel: true, discord: true, email: true, push: true },
  mail_access: { panel: true, discord: false, email: true, push: false },
  uptime: { panel: true, discord: true, email: true, push: true },
  error_new: { panel: true, discord: true, email: false, push: false },
  admin_security: { panel: true, discord: true, email: true, push: true },
  domain_active: { panel: true, discord: false, email: true, push: false },
};

export const EmailAddress = z.string().trim().toLowerCase().max(254).pipe(z.email());
export const EmailStatus = z.object({
  /** Geverifieerd adres waar meldingen heen gaan (null = geen). */
  address: z.string().nullable(),
  /** Adres dat op verificatie wacht (link verstuurd). */
  pending: z.string().nullable(),
});
export type EmailStatus = z.infer<typeof EmailStatus>;

export const NotificationSettings = z.object({
  prefs: NotificationPrefs,
  email: EmailStatus,
  /** Eigen Discord-webhook ingesteld. */
  discordSet: z.boolean(),
  /** De admin heeft SMTP ingesteld (anders kan e-mail niet). */
  emailAvailable: z.boolean(),
});
export type NotificationSettings = z.infer<typeof NotificationSettings>;

export const InboxLevel = z.enum(["info", "success", "warning", "error"]);
export const InboxItem = z.object({
  id: Id,
  event: NotificationEvent,
  level: InboxLevel,
  title: z.string(),
  body: z.string(),
  server: z.object({ uuid: Uuid, name: z.string() }).nullable(),
  /** Pad binnen het panel, bv. /servers/<uuid>. */
  link: z.string().nullable(),
  createdAt: z.date(),
  readAt: z.date().nullable(),
});
export type InboxItem = z.infer<typeof InboxItem>;

export const SmtpSecurity = z.enum(["tls", "starttls", "none"]);
export type SmtpSecurity = z.infer<typeof SmtpSecurity>;
/** SMTP zoals de admin hem ziet (nooit het wachtwoord). `host: null` = niet ingesteld. */
export const SmtpSettings = z.object({
  host: z.string().nullable(),
  port: z.number().int().min(1).max(65535),
  security: SmtpSecurity,
  username: z.string().nullable(),
  passwordSet: z.boolean(),
  from: z.string().nullable(),
  fromName: z.string().nullable(),
});
export type SmtpSettings = z.infer<typeof SmtpSettings>;
export const SmtpInput = z.object({
  /** null = SMTP uitzetten (alles wissen). */
  host: z.string().trim().min(1).max(253).regex(/^[A-Za-z0-9.-]+$|^\[[0-9a-fA-F:.]+\]$/, "invalid host").nullable(),
  port: z.number().int().min(1).max(65535),
  security: SmtpSecurity,
  username: z.string().max(254).nullable(),
  /** Weggelaten = ongewijzigd, null = wissen. */
  password: z.string().max(500).nullable().optional(),
  from: EmailAddress.nullable(),
  fromName: z.string().trim().max(100).nullable(),
});
export type SmtpInput = z.infer<typeof SmtpInput>;

// ---------- openbare statuspagina's ----------

/** 3-48 tekens, kleine letters, cijfers en streepjes (niet aan begin of eind). */
export const StatusSlug = z.string().trim().toLowerCase().regex(/^[a-z0-9][a-z0-9-]{1,46}[a-z0-9]$/, "INVALID_SLUG");
export const StatusPageKind = z.enum(["server", "network"]);
export const StatusPage = z.object({
  id: Id,
  slug: z.string(),
  kind: StatusPageKind,
  title: z.string(),
  description: z.string().nullable(),
  enabled: z.boolean(),
  showAddress: z.boolean(),
  showPlayers: z.boolean(),
  servers: z.array(z.object({ uuid: Uuid, name: z.string() })),
  createdAt: z.date(),
});
export type StatusPage = z.infer<typeof StatusPage>;
export const StatusPageInput = z.object({
  slug: StatusSlug,
  title: z.string().trim().min(1).max(100),
  description: z.string().trim().max(500).nullable().default(null),
  enabled: z.boolean().default(true),
  showAddress: z.boolean().default(false),
  showPlayers: z.boolean().default(true),
  /** Op volgorde; alleen eigen servers. */
  serverUuids: z.array(Uuid).min(1).max(50),
});
export const StatusCandidate = z.object({
  uuid: Uuid,
  name: z.string(),
  type: ServerType,
  templateName: z.string(),
  /** Proxy (Velocity): de backends van zijn netwerk, om in één keer toe te voegen. */
  networkMembers: z.array(Uuid),
});
export type StatusCandidate = z.infer<typeof StatusCandidate>;

/** Wat een bezoeker ziet. Bewust zonder uuid's, IP's (tenzij showAddress), node of eigenaar. */
export const PublicServerState = z.enum(["online", "starting", "sleeping", "offline", "maintenance", "unknown"]);
export type PublicServerState = z.infer<typeof PublicServerState>;
export const PublicStatusServer = z.object({
  name: z.string(),
  type: ServerType,
  state: PublicServerState,
  players: z.object({ online: z.number().int(), max: z.number().int() }).nullable(),
  /** Percentages 0-100; null = nog geen metingen. */
  uptime24h: z.number().nullable(),
  uptime7d: z.number().nullable(),
  /** Per uur (oudste eerst, 24 stuks) en per dag (7 stuks). */
  hours: z.array(z.number().nullable()),
  days: z.array(z.number().nullable()),
  address: z.string().nullable(),
  /** Uptime-checks van buitenaf (uptimebalk per dienst); leeg = geen checks. */
  checks: z.array(PublicUptimeCheck).optional(),
});
export type PublicStatusServer = z.infer<typeof PublicStatusServer>;
export const PublicStatus = z.object({
  title: z.string(),
  description: z.string().nullable(),
  kind: StatusPageKind,
  branding: Branding,
  overall: z.enum(["operational", "degraded", "down", "unknown"]),
  servers: z.array(PublicStatusServer),
  updatedAt: z.date(),
});
export type PublicStatus = z.infer<typeof PublicStatus>;
// ---------- server dupliceren ----------

export const CloneStepKey = z.enum(["create", "files", "databases", "domain", "finish"]);
export type CloneStepKey = z.infer<typeof CloneStepKey>;
export const CloneStepStatus = z.enum(["pending", "running", "done", "failed", "skipped"]);
export const CloneStatus = z.enum(["running", "succeeded", "failed", "canceled"]);
export type CloneStatus = z.infer<typeof CloneStatus>;
export const CloneJob = z.object({
  id: Id,
  status: CloneStatus,
  /** `exists: false` = die server is (inmiddels) verwijderd. */
  source: z.object({ uuid: Uuid, name: z.string(), exists: z.boolean() }),
  target: z.object({ uuid: Uuid, name: z.string(), exists: z.boolean() }),
  steps: z.array(z.object({ key: CloneStepKey, status: CloneStepStatus })),
  /** Zelfde node: de daemon kopieert lokaal; anders via het panel (zoals verplaatsen). */
  sameNode: z.boolean(),
  /** De bron draaide tijdens het kopiëren (Minecraft: wereld bevroren met save-off). */
  live: z.boolean(),
  bytesCopied: z.number().int(),
  /** Laatst gemeten schijfgebruik van de bron (schatting); null = onbekend. */
  bytesTotal: z.number().int().nullable(),
  /** Gekopieerde databases: oude naam → nieuwe naam + gebruiker. Configbestanden wijzen nog naar de oude! */
  databases: z.array(z.object({ from: z.string(), to: z.string(), username: z.string() })),
  domain: z.string().nullable(),
  warnings: z.array(z.string()),
  errorCode: z.string().nullable(),
  error: z.string().nullable(),
  startedAt: z.date(),
  finishedAt: z.date().nullable(),
});
export type CloneJob = z.infer<typeof CloneJob>;

/** Wat het dupliceerformulier moet weten over de bron (servers.cloneOptions). */
export const CloneOptions = z.object({
  type: ServerType,
  limits: Limits,
  /** Aantal poorten dat de kopie krijgt (game; Bedrock telt mee). */
  ports: z.number().int(),
  /** Databases van de bron; `copyable` = op een door de daemon beheerde MariaDB (dump/restore kan). */
  databases: z.array(z.object({ name: z.string(), copyable: z.boolean() })),
  /** Quotum van de eigenaar (gebruikers) met wat er nog vrij is; null voor admins of zonder quotum. */
  quota: z.object({ ramMb: z.number().int(), diskMb: z.number().int(), cpuPct: z.number().int(), servers: z.number().int(), databases: z.number().int() }).nullable(),
  /** Gebruiker zonder quotum kan niet dupliceren (FORBIDDEN NO_QUOTA). */
  allowed: z.boolean(),
  /** Admin: mag eigenaar en node kiezen. */
  isAdmin: z.boolean(),
  /** Vrije allocations op de node van de bron. */
  freeAllocations: z.number().int(),
  /** Waarschuwingen die vooraf al vaststaan (Velocity-netwerk, Bedrock, …), als codes. */
  notes: z.array(z.enum(["proxy_members_not_cloned", "backend_not_in_network", "bedrock_new_port", "live_copy", "domains_not_cloned", "subusers_not_cloned", "external_databases"])),
  /** Lopende kopie van deze bron (dan kan er geen tweede bij). */
  running: CloneJob.nullable(),
});
export type CloneOptions = z.infer<typeof CloneOptions>;

export const CloneInput = z.object({
  name: z.string().trim().min(1).max(100),
  /** Weggelaten = dezelfde limieten als de bron (gebruikers: binnen het quotum). */
  limits: OwnLimits.optional(),
  /** Databases op de MariaDB van de node meekopiëren naar nieuwe databases met nieuwe gebruikers. */
  copyDatabases: z.boolean().default(false),
  /** Alleen websites: meteen dit (nieuwe) domein koppelen. */
  domain: Hostname.nullable().default(null),
  /** Na het kopiëren starten. */
  startAfter: z.boolean().default(false),
  /** Alleen admins: andere eigenaar / node / allocations (eerste = primair). */
  ownerId: Id.optional(),
  nodeId: Id.optional(),
  allocationIds: z.array(Id).optional(),
});

// ---------- staging → productie (websites publiceren) ----------

export const PublishStepKey = z.enum(["backup", "prepare", "stop", "files", "databases", "start", "finish"]);
export type PublishStepKey = z.infer<typeof PublishStepKey>;
export const PublishStatus = z.enum(["running", "succeeded", "failed"]);
/** Uitsluiting: pad of naam zoals .gitignore (zonder `**`/`!`); `/` aan het eind = alleen mappen. */
export const PublishExclude = z.string().trim().min(1).max(512).regex(/^[^\\\0]+$/);
/** Standaarduitsluitingen met een code voor de uitleg in de UI. */
export const PublishExcludeKind = z.enum(["wp_config", "env", "nextcloud_config", "panel_settings", "php_runtime", "uploads", "user_data"]);
export const PublishJob = z.object({
  id: Id,
  status: PublishStatus,
  staging: z.object({ uuid: Uuid, name: z.string(), exists: z.boolean() }),
  production: z.object({ uuid: Uuid, name: z.string(), exists: z.boolean() }),
  steps: z.array(z.object({ key: PublishStepKey, status: CloneStepStatus })),
  options: z.object({ files: z.boolean(), databases: z.boolean(), exclude: z.array(z.string()), rewriteUrls: z.boolean(), backup: z.boolean(), sameNode: z.boolean() }),
  /** Backup van productie vóór het publiceren (null = overgeslagen). */
  backupId: Id.nullable(),
  /** Gepubliceerde databases: staging → productie. */
  databases: z.array(z.object({ from: z.string(), to: z.string() })),
  /** Paden waarvan productie zijn eigen versie hield (uitsluitingen die bestonden). */
  kept: z.array(z.string()),
  /** URL-vervanging in de databases (host van staging → host van productie). */
  urlRewrite: z.object({ from: z.string(), to: z.string(), replaced: z.number().int(), skipped: z.number().int() }).nullable(),
  warnings: z.array(z.string()),
  /** Na een fout: true = productie is teruggezet zoals hij was; false = terugzetten mislukte (zie error); null = n.v.t. */
  restored: z.boolean().nullable(),
  errorCode: z.string().nullable(),
  error: z.string().nullable(),
  startedAt: z.date(),
  finishedAt: z.date().nullable(),
});
export type PublishJob = z.infer<typeof PublishJob>;

/** Staging-relatie van een website en wat er kan (publish.info, voor staging én productie). */
export const PublishInfo = z.object({
  /** `staging`: kopie van een (nog bestaande) website; `production`: heeft staging-kopieën; anders `none`. */
  role: z.enum(["staging", "production", "none"]),
  isWeb: z.boolean(),
  /** Bij een staging-site: de productiesite. */
  production: z.object({ uuid: Uuid, name: z.string(), sameNode: z.boolean() }).nullable(),
  /** Staging-kopieën van deze site (die de gebruiker kan zien). */
  stagings: z.array(z.object({ uuid: Uuid, name: z.string(), lastPublishedAt: z.date().nullable() })),
  /** Mag deze gebruiker nu publiceren (alleen bij role staging); anders de reden als code. */
  canPublish: z.boolean(),
  reason: z.string().nullable(),
  /** Er is een S3-doel voor de node van productie (anders alleen "zonder backup doorgaan"). */
  backupAvailable: z.boolean(),
  /** Databaseparen op basisnaam; `unmatched` = staging-databases zonder tegenhanger (worden niet gepubliceerd). */
  databases: z.array(z.object({ from: z.string(), to: z.string() })),
  unmatchedDatabases: z.array(z.string()),
  defaultExcludes: z.array(z.object({ pattern: z.string(), kind: PublishExcludeKind })),
  /** Herkende app (voor siteurl/home). */
  app: z.enum(["wordpress", "nextcloud", "grav"]).nullable(),
  /** Host van staging en productie voor de URL-vervanging (null = geen domein). */
  stagingHost: z.string().nullable(),
  productionHost: z.string().nullable(),
  notes: z.array(z.enum(["production_git_deploy", "cross_node", "no_domains", "databases_external"])),
  running: PublishJob.nullable(),
});
export type PublishInfo = z.infer<typeof PublishInfo>;

export const PublishInput = z.object({
  files: z.boolean().default(true),
  databases: z.boolean().default(false),
  /** Verplicht `true` als `databases`: productiedata (bestellingen, reacties, accounts) wordt overschreven. */
  confirmDatabases: z.boolean().default(false),
  /** Weggelaten = de standaarduitsluitingen. Namen `.panel-*` op het hoogste niveau gaan nooit mee. */
  exclude: z.array(PublishExclude).max(100).optional(),
  /** Host van staging → host van productie in de databases (veilig voor geserialiseerde PHP-data). */
  rewriteUrls: z.boolean().default(true),
  /** Zonder S3-doel: expliciet zonder backup doorgaan (anders PRECONDITION_FAILED `BACKUP_UNAVAILABLE`). */
  skipBackup: z.boolean().default(false),
});

// ---------- verbruiksalarmen ----------

export const AlarmMetric = z.enum(["cpu", "ram", "disk"]);
export type AlarmMetric = z.infer<typeof AlarmMetric>;
const AlarmPct = z.number().int().min(10).max(100);
/** Drempels in procent van de limiet van de server; null = dat alarm uit. CPU en RAM moeten `durationMinutes` aanhouden. */
export const AlarmConfig = z.object({
  enabled: z.boolean(),
  cpuPct: AlarmPct.nullable(),
  ramPct: AlarmPct.nullable(),
  durationMinutes: z.number().int().min(1).max(120),
  diskPct: AlarmPct.nullable(),
});
export type AlarmConfig = z.infer<typeof AlarmConfig>;
/** Standaard voor servers zonder eigen instelling, plus de cooldown (geldt voor alle servers). */
export const AlarmDefaults = AlarmConfig.extend({ cooldownMinutes: z.number().int().min(5).max(1440) });
export type AlarmDefaults = z.infer<typeof AlarmDefaults>;
export const ActiveAlarm = z.object({
  server: z.object({ uuid: Uuid, name: z.string() }),
  owner: UserPublic,
  metric: AlarmMetric,
  /** Laatst gemeten waarde in procent van de limiet. */
  valuePct: z.number(),
  thresholdPct: z.number().int(),
  since: z.date(),
});
export type ActiveAlarm = z.infer<typeof ActiveAlarm>;
export const ServerAlarms = z.object({
  /** true = geen eigen instelling, de standaard van de admin geldt. */
  useDefaults: z.boolean(),
  /** Wat nu geldt (eigen of standaard). */
  config: AlarmConfig,
  defaults: AlarmDefaults,
  /** Crashmelding (server_crashed) voor deze server; staat los van de drempels. */
  notifyOffline: z.boolean(),
  active: z.array(ActiveAlarm.omit({ server: true, owner: true })),
});
export type ServerAlarms = z.infer<typeof ServerAlarms>;

// ---------- Web Push (PWA) ----------

/** Base64url zonder opvulling (zoals PushSubscription.toJSON() de sleutels geeft). */
const B64Url = z.string().regex(/^[A-Za-z0-9_-]+$/);
/** Abonnement uit de browser (PushSubscription.toJSON()). Alleen https-eindpunten van bekende pushdiensten (anders BAD_REQUEST `PUSH_ENDPOINT_NOT_ALLOWED`). */
export const PushSubscriptionInput = z.object({
  endpoint: z.string().url().max(2000).startsWith("https://"),
  keys: z.object({ p256dh: B64Url.min(80).max(100), auth: B64Url.min(16).max(32) }),
  /** Naam van het apparaat (bv. "Firefox op Linux"); standaard afgeleid van de user-agent. */
  name: z.string().trim().max(100).optional(),
});
export type PushSubscriptionInput = z.infer<typeof PushSubscriptionInput>;
export const PushDevice = z.object({
  id: Id,
  name: z.string(),
  /** Host van de pushdienst (bv. fcm.googleapis.com), nooit het volledige eindpunt. */
  service: z.string(),
  createdAt: z.date(),
  lastUsedAt: z.date().nullable(),
  /** Laatste fout bij bezorgen (null = goed). Na herhaalde fouten of 404/410 ruimt het panel het abonnement op. */
  lastError: z.string().nullable(),
});
export type PushDevice = z.infer<typeof PushDevice>;
export const PushConfig = z.object({
  /** Publieke VAPID-sleutel (base64url, applicationServerKey). Het panel maakt het sleutelpaar zelf. */
  publicKey: z.string(),
  devices: z.array(PushDevice),
});
export type PushConfig = z.infer<typeof PushConfig>;
export const PushTestResult = z.object({ sent: z.number().int(), failed: z.number().int() });
export type PushTestResult = z.infer<typeof PushTestResult>;

// ---------- zoeken (commandopalet) ----------

export const SearchKind = z.enum(["server", "website", "database", "domain", "mailbox", "user"]);
export type SearchKind = z.infer<typeof SearchKind>;
export const SearchInput = z.object({
  q: z.string().trim().min(1).max(100),
  /** Per soort. */
  limit: z.number().int().min(1).max(20).default(6),
});
export const SearchHit = z.object({
  kind: SearchKind,
  /** Uniek binnen de soort (uuid of id als tekst). */
  id: z.string(),
  title: z.string(),
  subtitle: z.string().nullable(),
  /** Pad in het panel. */
  href: z.string().startsWith("/"),
  /** Server waar de hit bij hoort (servers, websites, databases, domeinen). */
  serverUuid: Uuid.nullable(),
  status: ServerStatus.nullable(),
  /** Rechten van de zoekende gebruiker op die server (voor acties in het palet); leeg bij andere soorten. */
  permissions: z.array(Permission),
});
export type SearchHit = z.infer<typeof SearchHit>;
export const SearchResults = z.object({ hits: z.array(SearchHit) });
export type SearchResults = z.infer<typeof SearchResults>;

// ---------- verbruik per gebruiker ----------

export const UsageRange = z.enum(["24h", "7d", "30d"]);
export type UsageRange = z.infer<typeof UsageRange>;
/** Eén stap: som over alle servers van de gebruiker (null = geen enkele meting). */
export const UsagePoint = z.object({
  t: z.date(),
  cpuPct: z.number().nullable(),
  memoryBytes: z.number().nullable(),
  diskBytes: z.number().nullable(),
});
export type UsagePoint = z.infer<typeof UsagePoint>;
/** Backupopslag per dag (dagelijkse momentopname, 90 dagen bewaard). */
export const UsageBackupPoint = z.object({ t: z.date(), bytes: z.number() });
export const UsageServer = z.object({
  uuid: Uuid,
  name: z.string(),
  type: ServerType,
  status: ServerStatus,
  /** Gemiddelde en piek over de periode; null = geen metingen. */
  cpuAvgPct: z.number().nullable(),
  cpuMaxPct: z.number().nullable(),
  memoryAvgBytes: z.number().nullable(),
  memoryMaxBytes: z.number().nullable(),
  /** Laatste meting. */
  diskBytes: z.number().nullable(),
  backupBytes: z.number(),
  backupCount: z.number().int(),
  cpuLimitPct: z.number(),
  memoryLimitBytes: z.number(),
  diskLimitBytes: z.number(),
});
export type UsageServer = z.infer<typeof UsageServer>;
export const UsageTotals = z.object({
  servers: z.number().int(),
  cpuAvgPct: z.number().nullable(),
  memoryAvgBytes: z.number().nullable(),
  diskBytes: z.number().nullable(),
  backupBytes: z.number(),
  cpuLimitPct: z.number(),
  memoryLimitBytes: z.number(),
  diskLimitBytes: z.number(),
});
export type UsageTotals = z.infer<typeof UsageTotals>;
export const UsageReport = z.object({
  range: UsageRange,
  stepSeconds: z.number().int(),
  from: z.date(),
  to: z.date(),
  user: UserPublic,
  totals: UsageTotals,
  points: z.array(UsagePoint),
  backupPoints: z.array(UsageBackupPoint),
  /** Alleen servers waarvan de gebruiker eigenaar is. */
  servers: z.array(UsageServer),
});
export type UsageReport = z.infer<typeof UsageReport>;
export const UsageSort = z.enum(["cpu", "memory", "disk", "backup", "servers"]);
export const UserUsageRow = z.object({
  user: UserPublic,
  servers: z.number().int(),
  cpuAvgPct: z.number().nullable(),
  memoryAvgBytes: z.number().nullable(),
  diskBytes: z.number().nullable(),
  backupBytes: z.number(),
});
export type UserUsageRow = z.infer<typeof UserUsageRow>;

// ---------- pakketten en facturatie ----------
export * from "./billing-schemas";
export * from "./hostops-schemas";
export * from "./mail-schemas";
export * from "./mail-suggestions-schemas";
export * from "./dmarc-schemas";
export * from "./mail-quarantine-schemas";
export * from "./mail-features-schemas";
export * from "./backup-verify-schemas";
export * from "./mail-security-schemas";
export * from "./mail-admins-schemas";
export * from "./setup-schemas";
export * from "./dr-schemas";
export * from "./dns-schemas";
export * from "./activation-schemas";

// ---------- Minecraft: BlueMap ----------

/** Poort van de BlueMap-webserver in de container (nooit gepubliceerd; Caddy bereikt hem via panel-site-<uuid>). */
export const BLUEMAP_PORT = 8100;

/**
 * BlueMap (3D-kaart) op Paper/Folia/Fabric. `supported: false` met `reason`: `NOT_SUPPORTED` (andere template),
 * `DOMAINS_NOT_ALLOWED` (admin heeft domeinen voor deze server niet toegestaan), `NODE_HAS_NO_DOMAINS`.
 */
export const BlueMapStatus = z.object({
  supported: z.boolean(),
  reason: z.enum(["NOT_SUPPORTED", "DOMAINS_NOT_ALLOWED", "NODE_HAS_NO_DOMAINS"]).nullable(),
  enabled: z.boolean(),
  /** Geïnstalleerde BlueMap-versie (uit de Plugins/Mods-lijst). */
  version: z.string().nullable(),
  /** Het (alleen-lezen) domein van de kaart; verificatie en SSL zoals bij elk domein. */
  domain: Domain.nullable(),
  /** https://<hostname>/ zodra het domein geverifieerd is, anders null. */
  url: z.string().nullable(),
  port: z.number().int(),
});
export type BlueMapStatus = z.infer<typeof BlueMapStatus>;

// ---------- CurseForge (admin) ----------

export const CurseforgeSettings = z.object({ keySet: z.boolean() });
export type CurseforgeSettings = z.infer<typeof CurseforgeSettings>;
/** `apiKey: null` wist de sleutel (CurseForge uit). De sleutel wordt bij het opslaan bij CurseForge gecontroleerd. */
export const CurseforgeSettingsInput = z.object({ apiKey: z.string().trim().min(20).max(200).regex(/^[A-Za-z0-9$./+=_-]+$/).nullable() });

// ---------- rondleiding bij het eerste gebruik ----------

/** De twee delen van de rondleiding: Panel (iedereen) en Beheer (admins). */
export const TourId = z.enum(["user", "admin"]);
export type TourId = z.infer<typeof TourId>;
export const TourStatus = z.enum(["completed", "skipped"]);
export type TourStatus = z.infer<typeof TourStatus>;
/** Wat de gebruiker van een deel gezien heeft: `version` = hoogste stapversie (stappen met een hogere versie komen later alsnog). */
export const TourProgress = z.object({ tour: TourId, version: z.number().int().min(0), status: TourStatus, updatedAt: z.date() });
export type TourProgress = z.infer<typeof TourProgress>;

// ---------- wizard "Nieuwe Minecraft-server" ----------

/** Modpack-bronnen in de wizard (CurseForge alleen met API-sleutel; alleen Fabric-packs). */
export const ModpackSearchSource = z.enum(["modrinth", "curseforge"]);
export type ModpackSearchSource = z.infer<typeof ModpackSearchSource>;
export * from "./observability-schemas";
export * from "./system-status-schemas";

// ---------- accounts aanmaken (Beheer › Gebruikers › Nieuwe gebruiker) ----------

/** Geldigheid van een uitnodigingslink. */
export const INVITE_TTL_HOURS = 72;
export const UserRole = z.enum(["user", "admin"]);
export type UserRole = z.infer<typeof UserRole>;
/** `invite`: eenmalige link (aanbevolen); `password`: tijdelijk wachtwoord dat bij de eerste login gewijzigd moet worden. */
export const AccountAccess = z.enum(["invite", "password"]);
export type AccountAccess = z.infer<typeof AccountAccess>;
export const DisplayName = z.string().trim().min(1).max(64);

export const CreateAccountInput = z.object({
  username: LoginUsername,
  displayName: DisplayName,
  discordId: DiscordId.optional(),
  /** Voor meldingen; geverifieerd zodra de gebruiker een gemailde uitnodiging accepteert, anders via een verificatiemail. */
  email: EmailAddress.optional(),
  role: UserRole.default("user"),
  quota: QuotaInput.optional(),
  access: AccountAccess.default("invite"),
  /** Uitnodiging ook mailen (alleen met `email` en ingestelde SMTP). */
  sendEmail: z.boolean().default(false),
});
export type CreateAccountInput = z.infer<typeof CreateAccountInput>;

/** De link komt maar één keer terug (alleen de hash staat in de database). */
export const InviteLink = z.object({
  url: z.string(),
  expiresAt: z.date(),
  /** Per e-mail verstuurd. */
  emailed: z.boolean(),
  /** Mailen gevraagd maar mislukt of SMTP niet ingesteld: de link is wel geldig. */
  emailError: z.enum(["SMTP_NOT_CONFIGURED", "NO_EMAIL", "EMAIL_FAILED"]).nullable(),
});
export type InviteLink = z.infer<typeof InviteLink>;

export const TemporaryPassword = z.object({ username: z.string(), password: z.string() });
export type TemporaryPassword = z.infer<typeof TemporaryPassword>;

export const CreateAccountResult = z.object({
  user: AdminUser,
  invite: InviteLink.nullable(),
  temporaryPassword: TemporaryPassword.nullable(),
});
export type CreateAccountResult = z.infer<typeof CreateAccountResult>;

export const InviteToken = z.string().min(20).max(200).regex(/^[A-Za-z0-9_-]+$/);
/**
 * Wat de uitnodigingspagina toont. `totp`: `setup` = een admin moet nu TOTP instellen; `verify` = het account heeft
 * TOTP al (code vereist); `none` = niet nodig.
 */
export const InviteInfo = z.object({
  username: z.string(),
  displayName: z.string().nullable(),
  isAdmin: z.boolean(),
  totp: z.enum(["setup", "verify", "none"]),
  expiresAt: z.date(),
});
export type InviteInfo = z.infer<typeof InviteInfo>;

// ---------- delen: uitnodigen per e-mail (servers en DNS-zones) ----------

/**
 * Uitnodigen met alleen een e-mailadres (Server › Gebruikers, DNS-zone › Delen). Er ontstaat altijd eerst een open
 * uitnodiging (tabel `resource_invites`, alleen de SHA-256 van het token), ook als er al een account met dat adres
 * bestaat: zo verraden het antwoord en de lijst niet of een adres een account heeft. Een bestaand account met dat
 * bevestigde adres krijgt dezelfde mail en accepteert met één klik (ingelogd). Zonder account maakt de ontvanger er
 * met de link `/invite/r/<token>` een aan (gebruikersnaam + wachtwoord; zonder quotum en zonder eigen DNS, alleen deze
 * toegang). De link werkt één keer en verloopt na RESOURCE_INVITE_TTL_HOURS.
 */
export const RESOURCE_INVITE_TTL_HOURS = 168;
/** Uitnodigingen (nieuw en opnieuw versturen) per uitnodiger per uur. */
export const RESOURCE_INVITE_PER_INVITER_HOUR = 20;
/** Uitnodigingen per server/zone per uur. */
export const RESOURCE_INVITE_PER_RESOURCE_HOUR = 10;
/** Mails naar hetzelfde adres per dag (alle uitnodigers samen). */
export const RESOURCE_INVITE_PER_EMAIL_DAY = 5;

/** Rol van een lid op een gedeelde DNS-zone: beheren (records, import, controle), alleen lezen, of alleen mailrecords. */
export const DnsZoneMemberRole = z.enum(["manage", "read", "mail"]);
export type DnsZoneMemberRole = z.infer<typeof DnsZoneMemberRole>;

export const InviteResource = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("server"), uuid: Uuid }),
  z.object({ kind: z.literal("dns_zone"), zoneId: Id }),
]);
export type InviteResource = z.infer<typeof InviteResource>;

/** Open uitnodiging zoals de uitnodiger hem ziet (nooit de link zelf). */
export const ResourceInvite = z.object({
  id: Id,
  email: z.string(),
  /** Server: de rechten na acceptatie (leeg bij een zone). */
  permissions: z.array(Permission),
  /** Zone: de rol na acceptatie (null bij een server). */
  dnsRole: DnsZoneMemberRole.nullable(),
  invitedBy: z.string().nullable(),
  expiresAt: z.date(),
  /** Laatste keer verstuurd. */
  sentAt: z.date(),
  expired: z.boolean(),
  createdAt: z.date(),
});
export type ResourceInvite = z.infer<typeof ResourceInvite>;

export const ResourceInviteCreate = z.object({
  resource: InviteResource,
  email: EmailAddress,
  /** Server: de rechten (nooit meer dan de uitnodiger zelf heeft). */
  permissions: z.array(Permission).default([]),
  /** Zone: verplicht. */
  dnsRole: DnsZoneMemberRole.nullable().default(null),
});
export type ResourceInviteCreate = z.infer<typeof ResourceInviteCreate>;

/** Hetzelfde antwoord of het adres al een account heeft of niet. */
export const ResourceInviteSent = z.object({ ok: z.literal(true), email: z.string(), expiresAt: z.date() });
export type ResourceInviteSent = z.infer<typeof ResourceInviteSent>;

/** Wat de pagina /invite/r/<token> toont. */
export const ResourceInviteInfo = z.object({
  kind: z.enum(["server", "dns_zone"]),
  /** Servernaam of zonenaam. */
  resourceName: z.string(),
  /** Alleen bij een server: gameserver of website. */
  serverType: z.enum(["game", "web"]).nullable(),
  invitedBy: z.string().nullable(),
  email: z.string(),
  permissions: z.array(Permission),
  dnsRole: DnsZoneMemberRole.nullable(),
  expiresAt: z.date(),
});
export type ResourceInviteInfo = z.infer<typeof ResourceInviteInfo>;

/** Na acceptatie: waar de gebruiker heen gaat. */
export const ResourceInviteAccepted = z.object({ ok: z.literal(true), kind: z.enum(["server", "dns_zone"]), href: z.string() });
export type ResourceInviteAccepted = z.infer<typeof ResourceInviteAccepted>;

/** Lid van een gedeelde zone. */
export const DnsZoneMember = z.object({
  user: UserPublic,
  role: DnsZoneMemberRole,
  addedBy: z.string().nullable(),
  createdAt: z.date(),
});
export type DnsZoneMember = z.infer<typeof DnsZoneMember>;

/**
 * Verhuizen naar een andere node (admin.servers.transfer). DNS: domeinen in een zone van de eigen DNS worden vóór de
 * route op de doelnode omgezet (`switched`); `manual` = domeinen buiten de eigen DNS (de gebruiker zet ze zelf om);
 * `notPropagated` = secundaire nameservers die binnen de wachttijd de nieuwe serial nog niet hadden.
 */
export const TransferDns = z.object({
  switched: z.array(z.string()),
  manual: z.array(z.string()),
  notPropagated: z.array(z.string()),
});
export type TransferDns = z.infer<typeof TransferDns>;

export const TransferResult = z.object({ ok: z.literal(true), dns: TransferDns, warnings: z.array(z.string()) });
export type TransferResult = z.infer<typeof TransferResult>;

/** Stap van een lopende verhuizing (in volgorde). */
export const TransferStep = z.enum(["stopping", "creating", "copying", "databases", "dns", "routes", "switching", "starting", "cleanup"]);
export type TransferStep = z.infer<typeof TransferStep>;

export const TransferStatus = z.object({ step: TransferStep, startedAt: z.date(), dns: TransferDns.nullable() });
export type TransferStatus = z.infer<typeof TransferStatus>;
