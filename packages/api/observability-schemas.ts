/**
 * Observability: Prometheus-instellingen, de monitoringpagina en het foutenoverzicht in Beheer, en de
 * uptime-checks van buitenaf (gebruikers, eigen servers). Zie docs/monitoring.md.
 */
import { z } from "zod";

const Id = z.number().int().positive();
const Uuid = z.string().uuid();

// ---------- metrics (/api/metrics) ----------

export const MetricsSettings = z.object({
  /** Uit = /api/metrics antwoordt 404. */
  enabled: z.boolean(),
  /** Zonder token toegestaan vanaf localhost (direct op 127.0.0.1:3000, niet via Caddy). */
  allowLocal: z.boolean(),
  /** Er is een bearer-token ingesteld (het token zelf komt nooit terug). */
  tokenSet: z.boolean(),
  /** Eerste 4 tekens van het token, om het te herkennen. */
  tokenHint: z.string().nullable(),
  tokenCreatedAt: z.date().nullable(),
});
export type MetricsSettings = z.infer<typeof MetricsSettings>;
export const MetricsSettingsInput = z.object({ enabled: z.boolean(), allowLocal: z.boolean() });

// ---------- monitoringpagina ----------

export const MonitoringRange = z.enum(["6h", "24h", "7d", "14d"]);
export type MonitoringRange = z.infer<typeof MonitoringRange>;

export const MonitoringNode = z.object({
  id: Id,
  name: z.string(),
  online: z.boolean(),
  cpuPct: z.number().nullable(),
  ramPct: z.number().nullable(),
  diskPct: z.number().nullable(),
});
export type MonitoringNode = z.infer<typeof MonitoringNode>;

export const MonitoringBackupLocation = z.object({
  /** null = standaardlocatie / zonder locatie. */
  id: Id.nullable(),
  name: z.string(),
  lastSuccessAt: z.date().nullable(),
  failed24h: z.number().int(),
});

/** Meetreeksen, allemaal even lang als `times` (null = geen meting). */
export const MonitoringHistory = z.object({
  /** Begin van elk tijdvak. */
  times: z.array(z.date()),
  /** Stap tussen twee punten (seconden). */
  stepSeconds: z.number().int(),
  series: z.record(z.string(), z.array(z.number().nullable())),
});
export type MonitoringHistory = z.infer<typeof MonitoringHistory>;

export const MonitoringOverview = z.object({
  now: z.object({
    activeSessions: z.number().int(),
    realtimeConnections: z.number().int(),
    /** tRPC-verzoeken per minuut (laatste minuut). */
    requestsPerMinute: z.number(),
    /** Fouten (5xx) per minuut. */
    errorsPerMinute: z.number(),
    p95Ms: z.number().nullable(),
    /** Vertraging van de scheduler-tik (seconden) en schema's die te laat zijn. */
    schedulerLagSeconds: z.number().nullable(),
    schedulesOverdue: z.number().int(),
    /** Meldingen in de wachtrij (outbox, nog niet verstuurd). */
    outboxPending: z.number().int(),
    /** Postfix-wachtrij; null = geen mail of daemon niet bereikbaar. */
    mailQueue: z.number().int().nullable(),
    mailQuarantine: z.number().int(),
    mailLimitHits24h: z.number().int(),
    serversByStatus: z.record(z.string(), z.number().int()),
    openErrors: z.number().int(),
    uptimeDown: z.number().int(),
    backupsFailed24h: z.number().int(),
    verifyFailed7d: z.number().int(),
  }),
  nodes: z.array(MonitoringNode),
  backupLocations: z.array(MonitoringBackupLocation),
  history: MonitoringHistory,
});
export type MonitoringOverview = z.infer<typeof MonitoringOverview>;

// ---------- foutenoverzicht ----------

export const ErrorSource = z.enum(["server_crash", "backup", "backup_verify", "deploy", "install", "import", "update", "clone", "move", "daemon", "panel_5xx"]);
export type ErrorSource = z.infer<typeof ErrorSource>;

export const ErrorGroup = z.object({
  id: Id,
  source: ErrorSource,
  kind: z.string(),
  /** Genormaliseerde oorzaak (zonder persoonsgegevens/geheimen); bepaalt de groep. */
  cause: z.string(),
  lastMessage: z.string(),
  count: z.number().int(),
  firstSeenAt: z.date(),
  lastSeenAt: z.date(),
  resolvedAt: z.date().nullable(),
  resolvedBy: z.string().nullable(),
  server: z.object({ uuid: Uuid, name: z.string() }).nullable(),
  node: z.object({ id: Id, name: z.string() }).nullable(),
  /** Pad in het panel naar de details/log. */
  link: z.string().nullable(),
});
export type ErrorGroup = z.infer<typeof ErrorGroup>;

export const ErrorGroupDetail = ErrorGroup.extend({
  samples: z.array(z.object({ at: z.date(), message: z.string(), server: z.object({ uuid: Uuid, name: z.string() }).nullable() })),
});
export type ErrorGroupDetail = z.infer<typeof ErrorGroupDetail>;

export const ErrorListInput = z.object({
  status: z.enum(["open", "resolved", "all"]).default("open"),
  source: ErrorSource.optional(),
  search: z.string().trim().max(100).optional(),
  cursor: z.string().nullish(),
  limit: z.number().int().min(1).max(100).default(50),
});

export const ErrorSummary = z.object({
  open: z.number().int(),
  bySource: z.record(z.string(), z.number().int()),
});

// ---------- uptime-checks ----------

export const UptimeKind = z.enum(["http", "tcp", "minecraft"]);
export type UptimeKind = z.infer<typeof UptimeKind>;
export const UptimeState = z.enum(["unknown", "up", "down", "paused"]);
export type UptimeState = z.infer<typeof UptimeState>;
export const UptimeInterval = z.union([z.literal(60), z.literal(300), z.literal(900)]);

export const UptimeCheck = z.object({
  id: Id,
  server: z.object({ uuid: Uuid, name: z.string() }),
  kind: UptimeKind,
  /** Wat er gecontroleerd wordt: hostnaam of host:poort. */
  target: z.string(),
  domainId: Id.nullable(),
  allocationId: Id.nullable(),
  enabled: z.boolean(),
  auto: z.boolean(),
  intervalSeconds: UptimeInterval,
  failThreshold: z.number().int().min(1).max(10),
  fromNode: z.object({ id: Id, name: z.string() }).nullable(),
  state: UptimeState,
  consecutiveFailures: z.number().int(),
  lastCheckedAt: z.date().nullable(),
  lastLatencyMs: z.number().int().nullable(),
  lastError: z.string().nullable(),
  uptime24h: z.number().nullable(),
  uptime7d: z.number().nullable(),
  uptime30d: z.number().nullable(),
  /** 30 dagen (oudste eerst), percentage of null. */
  days: z.array(z.number().nullable()),
  canManage: z.boolean(),
});
export type UptimeCheck = z.infer<typeof UptimeCheck>;

/** Wat een gebruiker kan laten controleren: alleen de eigen domeinen en allocations van de server. */
export const UptimeTarget = z.object({
  kind: UptimeKind,
  domainId: Id.nullable(),
  allocationId: Id.nullable(),
  label: z.string(),
  /** Er bestaat al een check voor dit doel. */
  exists: z.boolean(),
});
export type UptimeTarget = z.infer<typeof UptimeTarget>;

export const UptimeTargets = z.object({
  targets: z.array(UptimeTarget),
  /** Nodes waarvandaan ook gecontroleerd kan worden (andere dan die van de server). */
  probeNodes: z.array(z.object({ id: Id, name: z.string() })),
});

export const UptimeCreateInput = z.object({
  uuid: Uuid,
  kind: UptimeKind,
  domainId: Id.optional(),
  allocationId: Id.optional(),
  intervalSeconds: UptimeInterval.default(60),
  failThreshold: z.number().int().min(1).max(10).default(3),
  fromNodeId: Id.nullable().default(null),
});
export const UptimeUpdateInput = z.object({
  id: Id,
  enabled: z.boolean().optional(),
  intervalSeconds: UptimeInterval.optional(),
  failThreshold: z.number().int().min(1).max(10).optional(),
  fromNodeId: Id.nullable().optional(),
});

export const UptimeRange = z.enum(["24h", "7d", "30d"]);
export const UptimeHistory = z.object({
  times: z.array(z.date()),
  stepSeconds: z.number().int(),
  /** Gemiddelde responstijd per vak (ms). */
  latencyMs: z.array(z.number().nullable()),
  /** Uptime per vak (0-100). */
  uptimePct: z.array(z.number().nullable()),
  /** Laatste mislukte checks. */
  failures: z.array(z.object({ at: z.date(), error: z.string().nullable(), fromNode: z.string().nullable() })),
});
export type UptimeHistory = z.infer<typeof UptimeHistory>;

/** Uptimebalk op een openbare statuspagina (geen hostnamen tenzij de pagina het adres toont). */
export const PublicUptimeCheck = z.object({
  kind: UptimeKind,
  label: z.string().nullable(),
  state: z.enum(["up", "down", "unknown"]),
  uptime30d: z.number().nullable(),
  latencyMs: z.number().int().nullable(),
  days: z.array(z.number().nullable()),
});
export type PublicUptimeCheck = z.infer<typeof PublicUptimeCheck>;
