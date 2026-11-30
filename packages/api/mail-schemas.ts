/**
 * Schema's voor de mailmodule (`mail.*`): domeinen, mailboxen, aliassen, DKIM, DNS-records,
 * systeemcheck, wachtrij. Wordt via ./schemas.ts geëxporteerd. Alles is admin in deze ronde.
 *
 * Fouten (message): CONFLICT `MAIL_DOMAIN_EXISTS` / `MAIL_ADDRESS_EXISTS`, PRECONDITION_FAILED
 * `MAIL_NOT_CONFIGURED` (MAIL_HOSTNAME leeg), `MAIL_CHECKS_FAILED` (enable met een rode verplichte check),
 * `MAIL_MAILBOX_LIMIT` (max_mailboxes bereikt), `MAIL_DOMAIN_QUOTA` (som van de quota > max_quota_mb),
 * `MAIL_NO_DNS_PROVIDER` / `MAIL_ZONE_NOT_FOUND` (applyDns), BAD_REQUEST `MAIL_INVALID_TARGET` (aliasdoel),
 * `MAIL_POSTMASTER_TARGET_REQUIRED`, BAD_GATEWAY `CLOUDFLARE_ERROR: …`, NOT_FOUND `MAIL_DOMAIN_NOT_FOUND` /
 * `MAIL_MAILBOX_NOT_FOUND` / `MAIL_ALIAS_NOT_FOUND`, INTERNAL_SERVER_ERROR `DAEMON_UNREACHABLE`, NOT_FOUND `MAIL_QUEUE_ITEM_NOT_FOUND`.
 *
 * Mailhosting voor klanten (`myMail.*`, en de quota van een domeineigenaar die ook voor admins gelden):
 * FORBIDDEN `MAIL_NOT_ENABLED` (geen MAIL_HOSTNAME of geen quota met enabled), PRECONDITION_FAILED
 * `MAIL_QUOTA_DOMAINS` / `MAIL_QUOTA_MAILBOXES` / `MAIL_QUOTA_ALIASES` / `MAIL_QUOTA_STORAGE`, CONFLICT `MAIL_DOMAIN_TAKEN`
 * (bestaat al, ook bij een ander), BAD_REQUEST `MAIL_DOMAIN_FORBIDDEN` (panel-/node-/maildomein of een subdomein
 * daarvan, freemail), PRECONDITION_FAILED `MAIL_DOMAIN_UNVERIFIED` (mailbox/alias/DNS-check vóór de verificatie).
 * Andermans domein/mailbox/alias → NOT_FOUND (zelfde als niet bestaand).
 */
import { z } from "zod";
import { DomainActivation } from "./activation-schemas";
import { MailDomainAccess } from "./mail-admins-schemas";

const Id = z.number().int().positive();

// ---------- invoer ----------

/** Maildomein: kleine letters, minstens twee labels, geen wildcard. */
export const MailDomainName = z
  .string()
  .trim()
  .toLowerCase()
  .min(3)
  .max(253)
  .regex(/^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/, "invalid domain name");

/** Local part (deel voor de @): letters, cijfers en . _ + - ; niet beginnen/eindigen met een punt, geen "..". */
export const MailLocalPart = z
  .string()
  .trim()
  .toLowerCase()
  .min(1)
  .max(64)
  .regex(/^[a-z0-9_+-]+(\.[a-z0-9_+-]+)*$/, "invalid local part");

/** Volledig e-mailadres (local part + domein, zelfde regels als hierboven). */
export const MailAddress = z
  .string()
  .trim()
  .toLowerCase()
  .max(254)
  .regex(/^[a-z0-9_+-]+(\.[a-z0-9_+-]+)*@([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/, "invalid e-mail address");

/** Minimaal 12 tekens (Argon2id in de database). */
export const MailPassword = z.string().min(12).max(200);

/** Quota in MB; 0 = onbeperkt (alleen bij domeinen). */
const QuotaMb = z.number().int().min(0).max(10_000_000);

// ---------- status en systeemcheck ----------

export const MailCheckId = z.enum(["outbound_25", "inbound_ports", "ptr", "fcrdns", "helo", "blacklists", "certificate", "ports_free", "clock", "disk"]);
export type MailCheckId = z.infer<typeof MailCheckId>;

export const MailCheck = z.object({
  id: MailCheckId,
  ok: z.boolean(),
  /** Verplicht: rood blokkeert `mail.enable`. */
  required: z.boolean(),
  detail: z.string(),
  /** Wat te doen (van de daemon). */
  hint: z.string().nullable(),
  data: z.record(z.string(), z.unknown()).nullable(),
});
export type MailCheck = z.infer<typeof MailCheck>;

export const MailCheckReport = z.object({
  checkedAt: z.date(),
  checks: z.array(MailCheck),
  /** Alle verplichte checks groen. */
  ok: z.boolean(),
});
export type MailCheckReport = z.infer<typeof MailCheckReport>;

export const MailContainer = z.object({ name: z.string(), state: z.string(), health: z.string().nullable() });
export type MailContainer = z.infer<typeof MailContainer>;

export const MailQueueCounts = z.object({ active: z.number().int(), deferred: z.number().int(), hold: z.number().int() });

export const MailStatus = z.object({
  /** MAIL_HOSTNAME gezet. */
  configured: z.boolean(),
  mailHostname: z.string().nullable(),
  /** false = daemon onbereikbaar of fout; dan zijn enabled/containers/queue onbekend (false/[]/null). */
  reachable: z.boolean(),
  enabled: z.boolean(),
  containers: z.array(MailContainer),
  queue: MailQueueCounts.nullable(),
  vmailBytes: z.number().int().nullable(),
  /** Samenvatting van het laatste systeemcheck-rapport (null = nooit gecontroleerd). */
  lastCheck: z.object({ checkedAt: z.date(), ok: z.boolean(), failedRequired: z.array(MailCheckId) }).nullable(),
  counts: z.object({ domains: z.number().int(), mailboxes: z.number().int(), aliases: z.number().int() }),
});
export type MailStatus = z.infer<typeof MailStatus>;

// ---------- domeinen ----------

export const MailDnsStatus = z.enum(["pending", "ok", "error"]);
export type MailDnsStatus = z.infer<typeof MailDnsStatus>;

export const MailDomain = z.object({
  id: Id,
  domain: z.string(),
  description: z.string().nullable(),
  /** 0 = onbeperkt. */
  maxMailboxes: z.number().int(),
  /** 0 = onbeperkt; bovengrens voor de som van de mailbox-quota. */
  maxQuotaMb: z.number().int(),
  dnsStatus: MailDnsStatus,
  dnsCheckedAt: z.date().nullable(),
  active: z.boolean(),
  ownerUserId: Id.nullable(),
  /** Eigenaar (klant); null = van de beheerder. */
  owner: z.object({ id: Id, name: z.string() }).nullable(),
  /** null = eigendom nog niet bewezen: het domein werkt pas na de verificatie (TXT-record). */
  verifiedAt: z.date().nullable(),
  createdAt: z.date(),
  mailboxCount: z.number().int(),
  aliasCount: z.number().int(),
  /** Som van quota_mb van de mailboxen. */
  quotaAllocatedMb: z.number().int(),
  /** MTA-STS-modus (RFC 8461): none = geen policy. */
  mtaStsMode: z.enum(["none", "testing", "enforce"]),
  /** Rol en rechten van de aanroeper op dit domein (admin, eigenaar of domeinbeheerder); zie ./mail-admins-schemas.ts. */
  access: MailDomainAccess,
  /**
   * Beheer vervalt met de eigenaar: true als het domein een eigenaar heeft die geen mail meer heeft (geen pakket/quota of
   * mail uit) en er domeinbeheerders zijn. Die zijn dan gepauzeerd (geen toegang) tot de eigenaar zijn mail terugkrijgt.
   * Altijd false voor een domein zonder eigenaar (van het panel).
   */
  adminsPaused: z.boolean(),
  /** Automatische verificatie (zie ./activation-schemas.ts). */
  activation: DomainActivation.optional(),
});
export type MailDomain = z.infer<typeof MailDomain>;

export const MailDkim = z.object({
  selector: z.string(),
  /** Base64 DER (het p=-veld). */
  publicKey: z.string(),
  createdAt: z.date(),
  rotatedAt: z.date().nullable(),
});
export type MailDkim = z.infer<typeof MailDkim>;

export const MailDomainDetail = MailDomain.extend({ dkim: MailDkim.nullable() });
export type MailDomainDetail = z.infer<typeof MailDomainDetail>;

export const MailDomainCreateInput = z.object({
  domain: MailDomainName,
  description: z.string().trim().max(200).nullable().default(null),
  maxMailboxes: z.number().int().min(0).max(100_000).default(0),
  maxQuotaMb: QuotaMb.default(0),
  /** Optioneel meteen een eerste mailbox; postmaster@ en abuse@ wijzen er dan naar. */
  firstMailbox: z
    .object({ localPart: MailLocalPart, name: z.string().trim().max(100).default(""), password: MailPassword, quotaMb: QuotaMb.min(1).default(1024) })
    .nullable()
    .default(null),
  /** Doel voor postmaster@ en abuse@ als er geen eerste mailbox is (verplicht in dat geval). */
  postmasterTo: MailAddress.nullable().default(null),
});

export const MailDomainUpdateInput = z.object({
  id: Id,
  description: z.string().trim().max(200).nullable().optional(),
  maxMailboxes: z.number().int().min(0).max(100_000).optional(),
  maxQuotaMb: QuotaMb.optional(),
  active: z.boolean().optional(),
  /** Andere eigenaar (null = beheerder). De quota van de nieuwe eigenaar moet het domein (met inhoud) toelaten. */
  ownerUserId: Id.nullable().optional(),
});

/** Klant: domein toevoegen. Het domein is pas actief na de verificatie (zie MailVerification). */
export const MyMailDomainCreateInput = z.object({
  domain: MailDomainName,
  description: z.string().trim().max(200).nullable().default(null),
});

// ---------- DNS-records ----------

export const MailDnsRecordId = z.enum([
  "a", "aaaa", "mx", "spf", "dkim", "dmarc", "ptr",
  // Automatische instellingen voor mailprogramma's (section "autoconfig", altijd required: false):
  // CNAME autoconfig./autodiscover. → MAIL_HOSTNAME, SRV _autodiscover._tcp (Outlook) en RFC 6186 (_imaps/_submissions).
  "autoconfig", "autodiscover", "srv_autodiscover", "srv_imaps", "srv_submissions",
  // Agenda en contacten (section "autoconfig", alleen als de DAV-dienst aan staat): RFC 6764 SRV + TXT path.
  "srv_caldavs", "srv_carddavs",
  // MTA-STS en TLS-RPT (section "mta_sts", nooit verplicht): TXT _mta-sts (id), CNAME mta-sts. → MAIL_HOSTNAME,
  // TXT _smtp._tls (rua=mailto:tls-reports@MAIL_HOSTNAME).
  "mta_sts", "mta_sts_host", "tlsrpt",
  // Alleen bij de mailserver zelf (mail.dns): SPF van MAIL_HOSTNAME (HELO/bounces) en per extern maildomein de
  // DMARC-autorisatie `<domein>._report._dmarc.<MAIL_HOSTNAME>` (RFC 7489 §7.1).
  "host_spf", "dmarc_auth",
]);
export const MailDnsRecordStatus = z.enum(["ok", "missing", "wrong", "unchecked"]);

export const MailDnsRecord = z.object({
  id: MailDnsRecordId,
  type: z.enum(["A", "AAAA", "MX", "TXT", "PTR", "CNAME", "SRV"]),
  /** Volledige naam (fqdn, zonder punt aan het eind); bij PTR het IP. */
  name: z.string(),
  /** Te zetten waarde (bij MX zonder prioriteit; bij SRV `<gewicht> <poort> <doel>`, prioriteit in `priority`). */
  value: z.string(),
  priority: z.number().int().nullable(),
  /** false = alleen informatie/advies (A/AAAA van de mailhost, PTR); telt niet mee voor dns_status. */
  required: z.boolean(),
  status: MailDnsRecordStatus,
  /** Gevonden waarden bij de laatste controle. */
  actual: z.array(z.string()),
  /** Waar het record gezet moet worden: dns = bij de DNS-provider, hosting = PTR bij de provider van het IP. */
  where: z.enum(["dns", "hosting"]),
  /**
   * Groep in het scherm. Ontbreekt = "mail" (bezorging/afzender). "autoconfig" = aanbevolen records waarmee
   * mailprogramma's de instellingen zelf vinden; tellen nooit mee voor dns_status of de verificatie.
   */
  section: z.enum(["mail", "autoconfig", "mta_sts"]).optional(),
  /**
   * Wie het record zet (zie MailDnsAuto): `own_dns` = het panel in een zone op de eigen DNS, `cloudflare` = het panel via
   * een gekoppelde Cloudflare-zone, `manual` = de gebruiker zelf (of bij PTR de hoster). Ontbreekt = onbekend.
   */
  via: z.enum(["own_dns", "cloudflare", "manual"]).optional(),
  /** Het panel zet dit record niet omdat er een eigen record mee botst (zie MailDnsAuto.conflicts). */
  conflict: z.boolean().optional(),
});
export type MailDnsRecord = z.infer<typeof MailDnsRecord>;

/** Een eigen record dat botst met een mailrecord van het panel (wordt niet overschreven). */
export const MailDnsConflict = z.object({
  name: z.string(),
  type: z.string(),
  /** Wat het panel wil zetten. */
  wanted: z.array(z.string()),
  /** Wat er nu staat (de waarden van de gebruiker). */
  found: z.array(z.string()),
});
export type MailDnsConflict = z.infer<typeof MailDnsConflict>;

/**
 * Automatisch zetten van de mailrecords (docs/mail.md, "Records worden automatisch gezet"). Per record: eigen DNS als de
 * zone daar staat, anders een gekoppelde Cloudflare-zone, anders zelf zetten. Botsingen worden gemeld, niet overschreven.
 */
export const MailDnsAuto = z.object({
  /** `mixed` = verschillende records op verschillende plekken; `off` = uit (mailserver uit of geen MAIL_HOSTNAME). */
  via: z.enum(["own_dns", "cloudflare", "manual", "mixed", "off"]),
  /** Zone op de eigen DNS of in Cloudflare (de meest gebruikte), null bij `manual`/`off`. */
  zone: z.string().nullable(),
  /** Records die het panel gezet heeft (of die al goed stonden). */
  set: z.number().int(),
  /** Records die de gebruiker zelf moet zetten (zonder PTR). */
  manual: z.number().int(),
  conflicts: z.array(MailDnsConflict),
  /** Mag de aanroeper de botsingen laten vervangen (`replaceDnsConflicts`)? Cloudflare: alleen een admin. */
  canReplace: z.boolean(),
  /** Laatste keer dat het panel de records zette (Cloudflare) of de zone synchroniseerde (eigen DNS). */
  syncedAt: z.date().nullable(),
  /** Laatste fout bij het zetten (bv. Cloudflare onbereikbaar), anders null. */
  error: z.string().nullable(),
});
export type MailDnsAuto = z.infer<typeof MailDnsAuto>;

/** Samenvatting na het (opnieuw) zetten: aantallen over de mailserver en alle maildomeinen. */
export const MailDnsSummary = z.object({
  /** Records die het panel gezet heeft (eigen DNS of Cloudflare). */
  set: z.number().int(),
  /** Records die de beheerder zelf moet zetten (zonder PTR). */
  manual: z.number().int(),
  conflicts: z.number().int(),
  /** Aantal maildomeinen dat meegenomen is. */
  domains: z.number().int(),
  /** Reverse DNS: zet de hoster van het IP, nooit het panel (null zonder bekend IPv4). */
  ptr: z.object({ name: z.string(), value: z.string() }).nullable(),
});
export type MailDnsSummary = z.infer<typeof MailDnsSummary>;

/** Eigendomsbewijs: TXT-record `name` met precies `value`. */
export const MailVerification = z.object({
  name: z.string(),
  value: z.string(),
  status: MailDnsRecordStatus,
  actual: z.array(z.string()),
  checkedAt: z.date().nullable(),
});
export type MailVerification = z.infer<typeof MailVerification>;

export const MailDnsRecords = z.object({
  domainId: Id,
  domain: z.string(),
  mailHostname: z.string().nullable(),
  dnsStatus: MailDnsStatus,
  checkedAt: z.date().nullable(),
  records: z.array(MailDnsRecord),
  /** Cloudflare-provider die de zone van het domein beheert (dan kan `applyDns`). Altijd null voor klanten. */
  cloudflare: z.object({ providerId: Id, zone: z.string() }).nullable(),
  /** Alleen bij een ongeverifieerd domein: het verificatierecord (eerste stap). */
  verification: MailVerification.nullable(),
  /** Wie de records zet en wat er botst (null = nog niet van toepassing, bv. ongeverifieerd). */
  auto: MailDnsAuto.nullable().optional(),
});
export type MailDnsRecords = z.infer<typeof MailDnsRecords>;

/**
 * De records van de mailserver zelf (mail.dns.*): A/AAAA van MAIL_HOSTNAME, SPF van de host, DMARC-autorisaties voor
 * externe maildomeinen en de PTR (die zet de hoster; het panel controleert hem alleen).
 */
export const MailHostDns = z.object({
  mailHostname: z.string().nullable(),
  /** Het panel zet mailrecords (uit na `mail.disable` met `removeDns`). */
  active: z.boolean(),
  records: z.array(MailDnsRecord),
  auto: MailDnsAuto.nullable(),
  checkedAt: z.date().nullable(),
});
export type MailHostDns = z.infer<typeof MailHostDns>;

export const MailEnableResult = z.object({ ok: z.literal(true), dns: MailDnsSummary });
export type MailEnableResult = z.infer<typeof MailEnableResult>;

export const MailDisableInput = z.object({
  /** De mailrecords die het panel zette (eigen DNS en Cloudflare) weghalen. Eigen records blijven altijd staan. */
  removeDns: z.boolean().default(true),
});
export const MailDisableResult = z.object({ ok: z.literal(true), dnsRemoved: z.number().int() });
export type MailDisableResult = z.infer<typeof MailDisableResult>;

// ---------- mailboxen ----------

export const MailMailbox = z.object({
  id: Id,
  domainId: Id,
  localPart: z.string(),
  address: z.string(),
  name: z.string(),
  quotaMb: z.number().int(),
  /** Uit doveadm via de daemon; null = onbekend (daemon onbereikbaar of mailbox nog leeg). */
  usedBytes: z.number().int().nullable(),
  lastLogin: z.date().nullable(),
  active: z.boolean(),
  createdAt: z.date(),
  /** Gedeelde mailbox (geen eigen login; leden zien hem onder `Shared/<adres>/`). */
  shared: z.boolean(),
  /** Aantal leden (alleen bij een gedeelde mailbox, anders 0). */
  memberCount: z.number().int(),
  /** Versturen geblokkeerd (zie mail.mailboxSecurity); null = mag versturen. */
  sendBlockedAt: z.date().nullable(),
});
export type MailMailbox = z.infer<typeof MailMailbox>;

export const MailMailboxCreateInput = z.object({
  domainId: Id,
  localPart: MailLocalPart,
  name: z.string().trim().max(100).default(""),
  password: MailPassword,
  quotaMb: QuotaMb.min(1).default(1024),
  active: z.boolean().default(true),
});

export const MailMailboxUpdateInput = z.object({
  id: Id,
  name: z.string().trim().max(100).optional(),
  quotaMb: QuotaMb.min(1).optional(),
  active: z.boolean().optional(),
});

// ---------- aliassen ----------

export const MailAlias = z.object({
  id: Id,
  domainId: Id,
  /** `local@domein`, of `@domein` voor de catch-all. */
  address: z.string(),
  catchAll: z.boolean(),
  goto: z.array(z.string()),
  active: z.boolean(),
  createdAt: z.date(),
});
export type MailAlias = z.infer<typeof MailAlias>;

export const MailAliasCreateInput = z.object({
  domainId: Id,
  /** null = catch-all (`@domein`). */
  localPart: MailLocalPart.nullable(),
  goto: z.array(MailAddress).min(1).max(50),
  active: z.boolean().default(true),
});

export const MailAliasUpdateInput = z.object({
  id: Id,
  goto: z.array(MailAddress).min(1).max(50).optional(),
  active: z.boolean().optional(),
});

// ---------- wachtrij ----------

export const MailQueueId = z.string().regex(/^[0-9A-Za-z]{5,32}$/, "invalid queue id");

export const MailQueueItem = z.object({
  queueId: z.string(),
  sender: z.string(),
  recipients: z.array(z.string()),
  size: z.number().int(),
  arrivalTime: z.date(),
  reason: z.string().nullable(),
});
export type MailQueueItem = z.infer<typeof MailQueueItem>;

// ---------- mailhosting voor klanten (quota) ----------

/** Limieten; 0 = niets toegestaan. Opslag = som van de quota (quota_mb) van alle mailboxen in de eigen domeinen. */
export const MailQuotaLimits = z.object({
  maxDomains: z.number().int().min(0).max(10_000),
  maxMailboxes: z.number().int().min(0).max(1_000_000),
  /** postmaster@ en abuse@ tellen niet mee. */
  maxAliases: z.number().int().min(0).max(1_000_000),
  maxStorageMb: z.number().int().min(0).max(100_000_000),
});
export type MailQuotaLimits = z.infer<typeof MailQuotaLimits>;

export const MailQuotaUsage = z.object({
  domains: z.number().int(),
  mailboxes: z.number().int(),
  aliases: z.number().int(),
  /** Toegewezen: som van quota_mb. */
  storageAllocatedMb: z.number().int(),
  /** Werkelijk gebruik volgens Dovecot (daemon, best effort); null = onbekend. */
  storageUsedBytes: z.number().int().nullable(),
});
export type MailQuotaUsage = z.infer<typeof MailQuotaUsage>;

export const MailQuotaOverview = z.object({
  /** Effectief: mail aan voor deze gebruiker (MAIL_HOSTNAME gezet en quota met enabled). */
  enabled: z.boolean(),
  /** Waar de effectieve limieten vandaan komen: eigen instelling van de admin, de pakketten, of nergens (geen mail). */
  source: z.enum(["override", "plan", "none"]),
  /** Effectieve limieten (null = geen mail). */
  limits: MailQuotaLimits.nullable(),
  /** Instelling van de admin (null = geen; dan gelden de pakketten). */
  override: MailQuotaLimits.extend({ enabled: z.boolean() }).nullable(),
  /** Som van de mail-limieten van de lopende pakketten (null = geen pakket met mail). */
  plan: MailQuotaLimits.nullable(),
  usage: MailQuotaUsage,
  mailHostname: z.string().nullable(),
});
export type MailQuotaOverview = z.infer<typeof MailQuotaOverview>;

export const MailUserQuotaInput = MailQuotaLimits.extend({ userId: Id, enabled: z.boolean() });
