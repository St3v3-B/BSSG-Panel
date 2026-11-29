/**
 * Schema's voor de beveiliging van de mailserver (docs/mail.md): uitgaande limieten per mailbox (Rspamd), automatisch
 * blokkeren van verzenden, brute-force-blokkades per IP (Dovecot/Postfix/webmail), postscreen-lijsten, app-wachtwoorden
 * en webmail-2FA per mailbox, en de relay-host (smarthost). Wordt via ./schemas.ts geëxporteerd.
 *
 * Fouten (message): NOT_FOUND `MAIL_MAILBOX_NOT_FOUND` / `MAIL_IP_BLOCK_NOT_FOUND` / `MAIL_APP_PASSWORD_NOT_FOUND`,
 * BAD_REQUEST `MAIL_INVALID_CIDR` (ongeldig IP/CIDR), `MAIL_IP_PROTECTED` (loopback, privé-adressen, de eigen IP's van
 * de machine en de lijst "nooit blokkeren" kunnen niet geblokkeerd worden), PRECONDITION_FAILED `MAIL_APP_PASSWORD_LIMIT`
 * (max. 20 per mailbox), `MAIL_RELAY_PASSWORD_REQUIRED` (gebruiker zonder wachtwoord), BAD_REQUEST `MAIL_RELAY_INVALID`
 * (de daemon weigert host/poort/gegevens), INTERNAL_SERVER_ERROR `DAEMON_UNREACHABLE`.
 */
import { z } from "zod";

const Id = z.number().int().positive();

/** 0 = geen limiet. */
export const MailSendLimit = z.number().int().min(0).max(1_000_000);

/** IP-adres of CIDR (IPv4/IPv6); de server normaliseert (bv. `203.0.113.7` → `203.0.113.7/32`). */
export const MailCidr = z.string().trim().min(2).max(64);

export const MailBruteForceSettings = z.object({
  enabled: z.boolean(),
  /** Zoveel mislukte logins per IP binnen het venster → blokkade. */
  maxFailures: z.number().int().min(3).max(1000),
  windowMinutes: z.number().int().min(1).max(1440),
  /** Eerste blokkade; elke volgende binnen 30 dagen duurt 4× zo lang, tot maxBlockMinutes. */
  blockMinutes: z.number().int().min(1).max(10_080),
  maxBlockMinutes: z.number().int().min(1).max(525_600),
});
export type MailBruteForceSettings = z.infer<typeof MailBruteForceSettings>;

export const MailSecuritySettings = z.object({
  /** Standaard uitgaande limiet per mailbox (ontvangers per klokuur en per dag, UTC). */
  sendLimitHour: MailSendLimit,
  sendLimitDay: MailSendLimit,
  /**
   * Mailbox automatisch voor verzenden blokkeren zodra de pogingen in een venster (verstuurd + geweigerd) dit veelvoud
   * van de limiet halen; 0 = nooit automatisch blokkeren (alleen een melding).
   */
  autoBlockFactor: z.number().int().min(0).max(100),
  bruteForce: MailBruteForceSettings,
  /** Nooit blokkeren (naast loopback, privé-adressen en de eigen IP's van de machine). */
  neverBlock: z.array(MailCidr).max(200),
  /** postscreen (poort 25): altijd doorlaten / altijd weigeren. */
  postscreenAllow: z.array(MailCidr).max(1000),
  postscreenDeny: z.array(MailCidr).max(1000),
});
export type MailSecuritySettings = z.infer<typeof MailSecuritySettings>;

export const MailSendWindow = z.enum(["hour", "day"]);

export const MailSendLimitHit = z.object({
  id: Id,
  mailboxId: Id.nullable(),
  address: z.string(),
  at: z.date(),
  window: MailSendWindow,
  /** Al verstuurd in het venster op het moment van de weigering. */
  sent: z.number().int(),
  limit: z.number().int(),
  /** Geweigerde ontvangers in het venster tot dan. */
  refused: z.number().int(),
  queueId: z.string().nullable(),
});
export type MailSendLimitHit = z.infer<typeof MailSendLimitHit>;

export const MailBlockedSender = z.object({
  mailboxId: Id,
  domainId: Id,
  address: z.string(),
  blockedAt: z.date(),
  reason: z.string().nullable(),
});
export type MailBlockedSender = z.infer<typeof MailBlockedSender>;

export const MailIpBlockReason = z.enum(["bruteforce", "manual"]);

export const MailIpBlock = z.object({
  id: Id,
  ip: z.string(),
  reason: MailIpBlockReason,
  /** Hoeveelste blokkade van dit IP binnen 30 dagen. */
  level: z.number().int(),
  failures: z.number().int(),
  /** imap, pop3, sieve, submission, submissions, webmail */
  services: z.array(z.string()),
  usernames: z.array(z.string()),
  note: z.string().nullable(),
  createdAt: z.date(),
  expiresAt: z.date(),
  liftedAt: z.date().nullable(),
  active: z.boolean(),
});
export type MailIpBlock = z.infer<typeof MailIpBlock>;

export const MailIpBlockListInput = z.object({ status: z.enum(["active", "all"]).default("active"), limit: z.number().int().min(1).max(500).default(100) }).default({ status: "active", limit: 100 });
export const MailIpBlockCreateInput = z.object({ ip: z.string().trim().min(2).max(64), minutes: z.number().int().min(1).max(525_600), note: z.string().trim().max(200).nullable().default(null) });

/** Mislukte logins per IP in de laatste 24 uur (de meeste eerst). */
export const MailAuthFailureSummary = z.object({
  ip: z.string(),
  failures: z.number().int(),
  services: z.array(z.string()),
  lastAt: z.date(),
  blocked: z.boolean(),
  /** Staat op de lijst die nooit geblokkeerd wordt (of is loopback/privé/eigen IP). */
  protected: z.boolean(),
});
export type MailAuthFailureSummary = z.infer<typeof MailAuthFailureSummary>;

export const MailAppPassword = z.object({
  id: Id,
  name: z.string(),
  createdAt: z.date(),
  lastUsedAt: z.date().nullable(),
  lastUsedIp: z.string().nullable(),
});
export type MailAppPassword = z.infer<typeof MailAppPassword>;

export const MailAppPasswordName = z.string().trim().min(1).max(60);

/** Het wachtwoord staat alleen in dit antwoord (daarna alleen de hash). Vorm `xxxx-xxxx-xxxx-xxxx`. */
export const MailAppPasswordCreated = z.object({ appPassword: MailAppPassword, password: z.string() });
export type MailAppPasswordCreated = z.infer<typeof MailAppPasswordCreated>;

/** Waar een limiet vandaan komt, in volgorde van voorrang: mailbox > klant > pakket (plans.mail_send_limit_*) > standaard. */
export const MailLimitSource = z.enum(["mailbox", "customer", "plan", "default"]);

export const MailMailboxSecurity = z.object({
  mailboxId: Id,
  address: z.string(),
  /** Eigen limiet van de mailbox (null = erft). */
  sendLimitHour: MailSendLimit.nullable(),
  sendLimitDay: MailSendLimit.nullable(),
  /** Wat werkelijk geldt, en waar elk venster vandaan komt. */
  effective: z.object({ hour: z.number().int(), day: z.number().int(), hourSource: MailLimitSource, daySource: MailLimitSource }),
  sendBlockedAt: z.date().nullable(),
  sendBlockedReason: z.string().nullable(),
  /** Hoofdwachtwoord alleen voor de webmail; mailprogramma's met een app-wachtwoord. */
  webmailOnly: z.boolean(),
  /** TOTP aan voor de webmail van deze mailbox. */
  totpEnabled: z.boolean(),
  appPasswords: z.array(MailAppPassword),
  /** Overschrijdingen van de laatste 7 dagen (nieuwste eerst, max. 20). */
  recentHits: z.array(MailSendLimitHit),
});
export type MailMailboxSecurity = z.infer<typeof MailMailboxSecurity>;

export const MailMailboxSecurityUpdateInput = z.object({
  id: Id,
  /** Alleen admins; null = erven, undefined = niet wijzigen. */
  sendLimitHour: MailSendLimit.nullable().optional(),
  sendLimitDay: MailSendLimit.nullable().optional(),
  webmailOnly: z.boolean().optional(),
});

export const MailCustomerSendLimits = z.object({ userId: Id, sendLimitHour: MailSendLimit.nullable(), sendLimitDay: MailSendLimit.nullable() });
export type MailCustomerSendLimits = z.infer<typeof MailCustomerSendLimits>;

export const MailRelaySecurity = z.enum(["starttls", "tls"]);

export const MailRelayHost = z
  .string()
  .trim()
  .toLowerCase()
  .max(253)
  .regex(/^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]([a-z0-9-]{0,61}[a-z0-9])?$/, "host name expected (no IP: the certificate is checked against it)");

export const MailRelaySettings = z.object({
  enabled: z.boolean(),
  host: z.string(),
  port: z.number().int(),
  security: MailRelaySecurity,
  username: z.string(),
  /** Er is een wachtwoord opgeslagen (versleuteld); het wordt nooit teruggegeven. */
  hasPassword: z.boolean(),
  updatedAt: z.date().nullable(),
  /** Laatste keer dat de daemon het kon toepassen (null = nog nooit / mislukt). */
  appliedAt: z.date().nullable(),
  applyError: z.string().nullable(),
});
export type MailRelaySettings = z.infer<typeof MailRelaySettings>;

const RelayCreds = z
  .string()
  .max(256)
  .refine((v) => !/[\u0000-\u001f\u007f]/.test(v) && v.trim() === v, "no control characters or surrounding spaces");

export const MailRelayUpdateInput = z.object({
  enabled: z.boolean(),
  host: z.union([MailRelayHost, z.literal("")]),
  port: z.number().int().min(1).max(65535),
  security: MailRelaySecurity,
  username: RelayCreds.refine((v) => !v.includes(":"), "no ':' in the username"),
  /** null = het opgeslagen wachtwoord houden; "" = weghalen. */
  password: RelayCreds.nullable(),
});
export type MailRelayUpdateInput = z.infer<typeof MailRelayUpdateInput>;

export const MailRelayTestResult = z.object({
  ok: z.boolean(),
  stage: z.enum(["connect", "tls", "auth", "done"]),
  error: z.string().nullable(),
});
export type MailRelayTestResult = z.infer<typeof MailRelayTestResult>;

// ---------- webmail (eigen mailbox) ----------

export const WebmailSecurity = z.object({
  webmailOnly: z.boolean(),
  totpEnabled: z.boolean(),
  appPasswords: z.array(MailAppPassword),
});
export type WebmailSecurity = z.infer<typeof WebmailSecurity>;

export const WebmailTotpSetup = z.object({ secret: z.string(), otpauthUrl: z.string() });
export const TotpCode = z.string().trim().regex(/^\d{6}$/);
