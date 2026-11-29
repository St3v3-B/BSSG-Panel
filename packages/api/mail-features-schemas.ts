/**
 * Schema's voor de uitbreidingen van de mailmodule (`mail.*` voor admins, `myMail.*` voor klanten):
 * MTA-STS/TLS-RPT, distributielijsten, gedeelde mailboxen, mail importeren (IMAP), mailboxen in de backups en de
 * DAV-dienst (agenda en contacten). Wordt via ./schemas.ts geëxporteerd. Zie docs/mail.md.
 *
 * Fouten (message): NOT_FOUND `MAIL_LIST_NOT_FOUND` / `MAIL_IMPORT_NOT_FOUND` / `MAIL_BACKUP_NOT_FOUND` /
 * `MAIL_BACKUP_POLICY_NOT_FOUND` / `MAIL_BACKUP_ITEM_NOT_FOUND` (ook andermans id), CONFLICT `MAIL_ADDRESS_EXISTS`
 * (lijstadres bestaat al als mailbox/alias/lijst), `MAIL_IMPORT_RUNNING` (er loopt al een import voor deze mailbox),
 * `MAIL_BACKUP_RUNNING` (er loopt al een backup of herstel), PRECONDITION_FAILED `MAIL_DOMAIN_UNVERIFIED`,
 * `MAIL_QUOTA_ALIASES` (een lijst telt als alias), `MAIL_QUOTA_MAILBOXES` / `MAIL_QUOTA_STORAGE` (gedeelde mailbox),
 * `MAIL_NOT_SHARED` (leden alleen bij een gedeelde mailbox), `MAIL_IMPORT_PASSWORD_REQUIRED` (opnieuw uitvoeren na
 * afloop: het wachtwoord is gewist), `MAIL_BACKUP_INCOMPLETE` (herstel van een mislukt item), `NO_S3_TARGET`,
 * `MAIL_DAV_NOT_CONFIGURED`, BAD_REQUEST `MAIL_INVALID_MEMBER` (lid in een ander domein van iemand anders, of de
 * gedeelde mailbox zelf), `MAIL_IMPORT_HOST_FORBIDDEN` (bron is het panel, de mailserver of een privé-adres),
 * `MAIL_INVALID_FOLDER`.
 */
import { z } from "zod";
import { MailBackupVerification } from "./backup-verify-schemas";

const Id = z.number().int().positive();
const Count = z.number().int().nonnegative();

const LocalPart = z
  .string()
  .trim()
  .toLowerCase()
  .min(1)
  .max(64)
  .regex(/^[a-z0-9_+-]+(\.[a-z0-9_+-]+)*$/, "invalid local part");
const Address = z
  .string()
  .trim()
  .toLowerCase()
  .max(254)
  .regex(/^[a-z0-9_+-]+(\.[a-z0-9_+-]+)*@([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/, "invalid e-mail address");

// ---------- MTA-STS en TLS-RPT ----------

export const MailMtaStsMode = z.enum(["none", "testing", "enforce"]);
export type MailMtaStsMode = z.infer<typeof MailMtaStsMode>;
export const MailMtaStsInput = z.object({ id: Id, mode: MailMtaStsMode });

/** Periode in dagen terug vanaf nu (zoals DMARC). */
export const TlsRptDays = z.union([z.literal(7), z.literal(30), z.literal(90), z.literal(180)]);
export const TlsRptAdminQuery = z.object({ domainId: Id.nullable().default(null), days: TlsRptDays.default(30) });
export const TlsRptDomainQuery = z.object({ domainId: Id, days: TlsRptDays.default(30) });

/** Dag (UTC, begin van de rapportperiode) met geslaagde en mislukte TLS-sessies. */
export const TlsRptDay = z.object({ date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/), success: Count, failure: Count });
/** Foutsoort (RFC 8460 §4.3, bv. `certificate-expired`, `sts-policy-fetch-error`) met aantal en voorbeelden. */
export const TlsRptFailureType = z.object({ resultType: z.string(), count: Count, mx: z.array(z.string()), sendingIps: z.array(z.string()) });

export const TlsRptOverview = z.object({
  domain: z.object({ id: Id, domain: z.string() }).nullable(),
  days: TlsRptDays,
  /** `tls-reports@<MAIL_HOSTNAME>`; null zonder MAIL_HOSTNAME. */
  reportAddress: z.string().nullable(),
  totals: z.object({ reports: Count, success: Count, failure: Count }),
  perDay: z.array(TlsRptDay),
  failureTypes: z.array(TlsRptFailureType),
  reporters: z.array(z.object({ orgName: z.string(), reports: Count, success: Count, failure: Count })),
  /** Aanbevolen `_smtp._tls`-record (alleen met één domein en MAIL_HOSTNAME). */
  record: z.object({ name: z.string(), value: z.string() }).nullable(),
});
export type TlsRptOverview = z.infer<typeof TlsRptOverview>;

export const TlsRptReportsInput = z.object({ domainId: Id.nullable().default(null), page: z.number().int().min(1).max(10_000).default(1), pageSize: z.number().int().min(5).max(100).default(25) });
export const TlsRptReportsDomainInput = TlsRptReportsInput.extend({ domainId: Id });

export const TlsRptPolicy = z.object({
  type: z.string(),
  domain: z.string(),
  mx: z.array(z.string()),
  success: Count,
  failure: Count,
  failures: z.array(z.object({ resultType: z.string(), sendingMtaIp: z.string().nullable(), receivingMxHostname: z.string().nullable(), count: Count, reason: z.string().nullable() })),
});
export const TlsRptReport = z.object({
  id: Id,
  domainId: Id,
  domain: z.string(),
  orgName: z.string(),
  contactInfo: z.string().nullable(),
  reportId: z.string(),
  beginAt: z.date(),
  endAt: z.date(),
  success: Count,
  failure: Count,
  policies: z.array(TlsRptPolicy),
  receivedAt: z.date(),
});
export type TlsRptReport = z.infer<typeof TlsRptReport>;
export const TlsRptReportPage = z.object({ items: z.array(TlsRptReport), total: Count, page: z.number().int(), pageSize: z.number().int() });
export type TlsRptReportPage = z.infer<typeof TlsRptReportPage>;
export const TlsRptFetchResult = z.object({ fetched: Count, stored: Count, duplicates: Count, unknownDomain: Count, invalid: Count, remaining: Count });
export type TlsRptFetchResult = z.infer<typeof TlsRptFetchResult>;

// ---------- distributielijsten ----------

export const MailList = z.object({
  id: Id,
  domainId: Id,
  address: z.string(),
  name: z.string(),
  membersOnly: z.boolean(),
  active: z.boolean(),
  members: z.array(z.string()),
  createdAt: z.date(),
});
export type MailList = z.infer<typeof MailList>;
export const MailListCreateInput = z.object({
  domainId: Id,
  localPart: LocalPart,
  name: z.string().trim().max(100).default(""),
  membersOnly: z.boolean().default(false),
  members: z.array(Address).min(1).max(500),
  active: z.boolean().default(true),
});
export const MailListUpdateInput = z.object({
  id: Id,
  name: z.string().trim().max(100).optional(),
  membersOnly: z.boolean().optional(),
  members: z.array(Address).min(1).max(500).optional(),
  active: z.boolean().optional(),
});

// ---------- gedeelde mailboxen ----------

/** read = lezen (eigen gelezen-vlaggen), write = ook verplaatsen, verwijderen, opslaan en mappen maken. */
export const MailShareRights = z.enum(["read", "write"]);
export const MailMailboxMember = z.object({ memberId: Id, address: z.string(), rights: MailShareRights, sendAs: z.boolean() });
export type MailMailboxMember = z.infer<typeof MailMailboxMember>;
export const MailSharedCreateInput = z.object({
  domainId: Id,
  localPart: LocalPart,
  name: z.string().trim().max(100).default(""),
  quotaMb: z.number().int().min(1).max(10_000_000).default(1024),
});
export const MailSetMembersInput = z.object({
  mailboxId: Id,
  members: z.array(z.object({ memberId: Id, rights: MailShareRights.default("write"), sendAs: z.boolean().default(true) })).max(200),
});

// ---------- mail importeren ----------

export const MailImportStatus = z.enum(["pending", "running", "completed", "failed", "cancelled"]);
export type MailImportStatus = z.infer<typeof MailImportStatus>;
export const MailImportHost = z
  .string()
  .trim()
  .toLowerCase()
  .min(1)
  .max(253)
  .regex(/^(([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}|\d{1,3}(\.\d{1,3}){3})$/, "invalid host");
export const MailImport = z.object({
  id: Id,
  mailboxId: Id,
  address: z.string(),
  host: z.string(),
  port: z.number().int(),
  security: z.enum(["ssl", "starttls"]),
  username: z.string(),
  /** Het wachtwoord staat nog (versleuteld) klaar; na afloop altijd false. */
  hasPassword: z.boolean(),
  status: MailImportStatus,
  messagesTotal: Count.nullable(),
  messagesTransferred: Count,
  messagesSkipped: Count,
  bytesTransferred: Count,
  foldersTotal: Count.nullable(),
  foldersDone: Count,
  error: z.string().nullable(),
  runs: Count,
  createdAt: z.date(),
  startedAt: z.date().nullable(),
  finishedAt: z.date().nullable(),
});
export type MailImport = z.infer<typeof MailImport>;
export const MailImportDetail = MailImport.extend({ log: z.string() });
export type MailImportDetail = z.infer<typeof MailImportDetail>;
export const MailImportListInput = z.object({ domainId: Id });
export const MailImportCreateInput = z.object({
  mailboxId: Id,
  host: MailImportHost,
  port: z.number().int().min(1).max(65535).default(993),
  security: z.enum(["ssl", "starttls"]).default("ssl"),
  username: z.string().trim().min(1).max(254),
  password: z.string().min(1).max(500),
});
/** Opnieuw uitvoeren (incrementeel). `password` is nodig als de vorige run klaar is (dan is het gewist). */
export const MailImportRerunInput = z.object({ id: Id, password: z.string().min(1).max(500).optional() });

// ---------- mailboxen in de backups ----------

export const MailBackupStatus = z.enum(["pending", "running", "completed", "partial", "failed"]);
export const MailBackupPolicy = z.object({
  id: Id,
  name: z.string(),
  domainId: Id.nullable(),
  domain: z.string().nullable(),
  ownerUserId: Id.nullable(),
  ownerName: z.string().nullable(),
  s3TargetId: Id.nullable(),
  s3TargetName: z.string().nullable(),
  cron: z.string(),
  keep: z.number().int(),
  active: z.boolean(),
  lastRunAt: z.date().nullable(),
  nextRunAt: z.date().nullable(),
  lastResult: z.string().nullable(),
  createdAt: z.date(),
});
export type MailBackupPolicy = z.infer<typeof MailBackupPolicy>;
const Cron = z.string().trim().min(9).max(100);
/** Precies één van `domainId` (alle mailboxen van dat domein) of `ownerUserId` (alle domeinen van de klant). */
export const MailBackupPolicyInput = z
  .object({
    name: z.string().trim().min(1).max(100),
    domainId: Id.nullable().default(null),
    ownerUserId: Id.nullable().default(null),
    /** null = de standaardlocatie (zoals bij serverbackups: die van de lokale node, of de enige). */
    s3TargetId: Id.nullable().default(null),
    cron: Cron,
    keep: z.number().int().min(1).max(365).default(7),
    active: z.boolean().default(true),
  })
  .refine((v) => (v.domainId === null) !== (v.ownerUserId === null), { message: "exactly one of domainId and ownerUserId" });
export const MailBackupPolicyUpdateInput = z.object({
  id: Id,
  name: z.string().trim().min(1).max(100).optional(),
  s3TargetId: Id.nullable().optional(),
  cron: Cron.optional(),
  keep: z.number().int().min(1).max(365).optional(),
  active: z.boolean().optional(),
});

export const MailBackupItem = z.object({
  id: Id,
  address: z.string(),
  mailboxId: Id.nullable(),
  sizeBytes: Count.nullable(),
  sha256: z.string().nullable(),
  /** MD5 over dezelfde bytes als sha256 (extra controle); null bij oude backups. */
  md5: z.string().nullable().default(null),
  status: z.enum(["pending", "completed", "failed"]),
  error: z.string().nullable(),
  restoreStatus: z.enum(["running", "completed", "failed"]).nullable(),
  restoreFolder: z.string().nullable(),
  restoreError: z.string().nullable(),
  restoredAt: z.date().nullable(),
  /** Laatste hersteltest van dit object (null = nog nooit getest). */
  verification: MailBackupVerification.nullable().default(null),
});
export type MailBackupItem = z.infer<typeof MailBackupItem>;
export const MailBackup = z.object({
  id: Id,
  policyId: Id.nullable(),
  name: z.string(),
  domainId: Id.nullable(),
  domain: z.string().nullable(),
  ownerUserId: Id.nullable(),
  s3TargetName: z.string().nullable(),
  status: MailBackupStatus,
  sizeBytes: Count.nullable(),
  mailboxCount: Count,
  error: z.string().nullable(),
  createdAt: z.date(),
  completedAt: z.date().nullable(),
});
export type MailBackup = z.infer<typeof MailBackup>;
export const MailBackupDetail = MailBackup.extend({ items: z.array(MailBackupItem) });
export type MailBackupDetail = z.infer<typeof MailBackupDetail>;
export const MailBackupListInput = z.object({ domainId: Id.nullable().default(null), ownerUserId: Id.nullable().default(null) });
export const MailBackupCreateInput = z
  .object({ domainId: Id.nullable().default(null), ownerUserId: Id.nullable().default(null), s3TargetId: Id.nullable().default(null), name: z.string().trim().max(100).nullable().default(null) })
  .refine((v) => (v.domainId === null) !== (v.ownerUserId === null), { message: "exactly one of domainId and ownerUserId" });
/** Mapnaam zoals in IMAP (scheidingsteken `/`, bv. `Archief/2024`); `INBOX` = de inbox. */
export const MailFolderName = z
  .string()
  .trim()
  .min(1)
  .max(200)
  .refine((v) => !v.split("/").some((p) => p === "" || p === "." || p === ".." || p.startsWith(".")) && !/[\u0000-\u001f\u007f*%\\]/.test(v), "invalid folder");
/** Herstel van een hele mailbox (`folder` null) of één map; de huidige inhoud van die map/mailbox wordt vervangen. */
export const MailBackupRestoreInput = z.object({ itemId: Id, folder: MailFolderName.nullable().default(null) });
export const MailFolderList = z.object({ folders: z.array(z.object({ name: z.string(), messages: Count.nullable() })) });

// ---------- agenda en contacten (DAV) ----------

export const MailDavStatus = z.object({
  /** MAIL_HOSTNAME gezet (anders kan de dienst niet aan). */
  configured: z.boolean(),
  /** Het profiel `mail-dav` staat aan (COMPOSE_PROFILES). */
  enabled: z.boolean(),
  /** De container panel-radicale draait. */
  running: z.boolean(),
  /** `https://<MAIL_HOSTNAME>/dav/` (null zonder MAIL_HOSTNAME). */
  url: z.string().nullable(),
});
export type MailDavStatus = z.infer<typeof MailDavStatus>;
