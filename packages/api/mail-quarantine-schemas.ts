/**
 * Schema's voor quarantaine, message trace en mailstatistieken (`mail.quarantine.*`, `mail.allowlist.*`,
 * `mail.trace.*`, `mail.stats` en dezelfde onder `myMail.*`). Wordt via ./schemas.ts geëxporteerd.
 *
 * Quarantaine = de hold-queue van Postfix: Rspamd zet binnenkomende mail met actie `reject` (spamscore) of een virus
 * (ClamAV) op hold in plaats van hem te weigeren. Het panel spiegelt de hold-queue in `mail.quarantine` (numeriek id).
 * Een klant ziet alleen berichten met een ontvanger in een eigen domein, en daarvan alleen de eigen ontvangers.
 *
 * Fouten (message): NOT_FOUND `MAIL_QUARANTINE_NOT_FOUND` (ook andermans id, of al vrijgegeven/verwijderd),
 * `MAIL_TRACE_NOT_FOUND`, `MAIL_ALLOW_NOT_FOUND`, `MAIL_DOMAIN_NOT_FOUND`; PRECONDITION_FAILED `MAIL_QUARANTINE_SHARED`
 * (klant: het bericht heeft ook ontvangers buiten de eigen domeinen, alleen de beheerder kan het vrijgeven of
 * verwijderen), `MAIL_QUARANTINE_GONE` (staat niet meer in de hold-queue; de rij wordt bijgewerkt), CONFLICT
 * `MAIL_ALLOW_EXISTS`, INTERNAL_SERVER_ERROR `DAEMON_UNREACHABLE`.
 */
import { z } from "zod";

const Id = z.number().int().positive();

// ---------- quarantaine ----------

export const MailQuarantineReason = z.enum(["spam", "virus", "other"]);
export type MailQuarantineReason = z.infer<typeof MailQuarantineReason>;

/** held = staat in de hold-queue; released = vrijgegeven (afgeleverd); deleted = verwijderd; expired = opgeruimd (bewaartermijn of omvang). */
export const MailQuarantineStatus = z.enum(["held", "released", "deleted", "expired"]);
export type MailQuarantineStatus = z.infer<typeof MailQuarantineStatus>;

export const MailQuarantineItem = z.object({
  id: Id,
  queueId: z.string(),
  receivedAt: z.date(),
  /** Envelope-afzender (leeg bij een bounce). */
  sender: z.string(),
  /** From-regel (zoals in het bericht, max 300 tekens; null = geen). */
  fromHeader: z.string().nullable(),
  /** Envelope-ontvangers; voor een klant alleen die in de eigen domeinen. */
  recipients: z.array(z.string()),
  subject: z.string().nullable(),
  messageId: z.string().nullable(),
  size: z.number().int(),
  reason: MailQuarantineReason,
  /** Spamscore van Rspamd (null = onbekend). */
  score: z.number().nullable(),
  /** Belangrijkste Rspamd-symbolen (hoogste score eerst, max 12). */
  symbols: z.array(z.string()),
  /** Naam van het virus (ClamAV), alleen bij reason virus. */
  virus: z.string().nullable(),
  status: MailQuarantineStatus,
  /** Wanneer vrijgegeven/verwijderd/opgeruimd. */
  closedAt: z.date().nullable(),
  /** Wanneer het bericht volgens de bewaartermijn wordt opgeruimd. */
  expiresAt: z.date(),
  /** Klant: het bericht heeft ook ontvangers buiten de eigen domeinen (vrijgeven/verwijderen kan alleen de beheerder). */
  shared: z.boolean(),
});
export type MailQuarantineItem = z.infer<typeof MailQuarantineItem>;

const Page = z.number().int().min(1).max(10_000).default(1);
const PageSize = z.number().int().min(5).max(100).default(25);

export const MailQuarantineListInput = z
  .object({
    status: MailQuarantineStatus.default("held"),
    reason: MailQuarantineReason.optional(),
    /** Zoekt in afzender, ontvangers, onderwerp, message-id en queue-id (hoofdletterongevoelig). */
    search: z.string().trim().max(200).optional(),
    /** Alleen berichten met een ontvanger in dit maildomein. */
    domainId: Id.optional(),
    page: Page,
    pageSize: PageSize,
  })
  .default({ status: "held", page: 1, pageSize: 25 });

export const MailQuarantineList = z.object({
  items: z.array(MailQuarantineItem),
  total: z.number().int(),
  page: z.number().int(),
  pageSize: z.number().int(),
  /** Totale grootte van wat nu in quarantaine staat (binnen het bereik van de aanvrager). */
  heldBytes: z.number().int(),
});
export type MailQuarantineList = z.infer<typeof MailQuarantineList>;

/**
 * Veilige voorvertoning: de daemon parseert het bericht; het panel krijgt alleen tekst (geen HTML, geen externe
 * inhoud, geen bijlagen). Een HTML-only bericht wordt tot platte tekst teruggebracht (`fromHtml`).
 */
export const MailQuarantinePreview = z.object({
  id: Id,
  /** Een vaste selectie kopregels (From, To, Cc, Reply-To, Subject, Date, Message-ID, Return-Path, X-Panel-Quarantine, Authentication-Results, Received …), gedecodeerd. */
  headers: z.array(z.object({ name: z.string(), value: z.string() })),
  text: z.string(),
  /** Tekst ingekort (max 200 kB). */
  truncated: z.boolean(),
  /** Er was alleen HTML; `text` is de HTML zonder tags. */
  fromHtml: z.boolean(),
  attachments: z.array(z.object({ filename: z.string(), contentType: z.string(), size: z.number().int() })),
});
export type MailQuarantinePreview = z.infer<typeof MailQuarantinePreview>;

export const MailQuarantineReleaseInput = z.object({
  id: Id,
  /** Ook de afzender (envelope-adres) voortaan toestaan voor de ontvangende domeinen (binnen het eigen bereik). */
  allowSender: z.boolean().default(false),
});

export const MailQuarantineSettings = z.object({
  /** Bewaartermijn van quarantaine én message trace, in dagen. */
  retentionDays: z.number().int().min(1).max(90),
  /** Bovengrens van de hele quarantaine; daarboven worden de oudste berichten opgeruimd. */
  maxSizeMb: z.number().int().min(10).max(102_400),
});
export type MailQuarantineSettings = z.infer<typeof MailQuarantineSettings>;

/** Toegestane afzender: mail van `sender` aan `domain` gaat niet in quarantaine voor spam (virussen wel). */
export const MailAllowEntry = z.object({
  id: Id,
  domainId: Id,
  domain: z.string(),
  /** Volledig adres, of `@domein` voor alle adressen van een domein. */
  sender: z.string(),
  createdAt: z.date(),
});
export type MailAllowEntry = z.infer<typeof MailAllowEntry>;

/** Adres (`a@b.nl`) of heel domein (`@b.nl`), kleine letters. */
export const MailAllowSender = z
  .string()
  .trim()
  .toLowerCase()
  .max(254)
  .regex(/^([a-z0-9!#$%&'+=?^_{|}~-]+(\.[a-z0-9!#$%&'+=?^_{|}~-]+)*)?@([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/, "invalid sender");

export const MailAllowCreateInput = z.object({ domainId: Id, sender: MailAllowSender });

// ---------- message trace ----------

/**
 * Status van een bericht: queued (nog onderweg), delivered, spam (afgeleverd met spamkenmerk), deferred (wordt opnieuw
 * geprobeerd), bounced (teruggestuurd/verlopen), rejected (geweigerd bij ontvangst), quarantined, released
 * (uit quarantaine vrijgegeven), deleted (uit de wachtrij of quarantaine verwijderd).
 */
export const MailTraceStatus = z.enum(["queued", "delivered", "spam", "deferred", "bounced", "rejected", "quarantined", "released", "deleted"]);
export type MailTraceStatus = z.infer<typeof MailTraceStatus>;

export const MailTraceEventKind = z.enum(["received", "scanned", "queued", "delivered", "deferred", "bounced", "expired", "rejected", "held", "released", "deleted", "removed", "notice"]);
export type MailTraceEventKind = z.infer<typeof MailTraceEventKind>;

export const MailTraceMessage = z.object({
  id: Id,
  /** Postfix-queue-id (null = geweigerd vóór er een queue-id was). */
  queueId: z.string().nullable(),
  messageId: z.string().nullable(),
  sender: z.string(),
  /** Voor een klant bij binnenkomende mail alleen de eigen ontvangers. */
  recipients: z.array(z.string()),
  subject: z.string().nullable(),
  size: z.number().int().nullable(),
  /** in = van buiten; out = ingelogd verstuurd (of een automatisch antwoord). */
  direction: z.enum(["in", "out"]),
  status: MailTraceStatus,
  spamScore: z.number().nullable(),
  /** Verbindende server als `naam[ip]` (null bij lokaal). */
  client: z.string().nullable(),
  firstSeen: z.date(),
  lastSeen: z.date(),
});
export type MailTraceMessage = z.infer<typeof MailTraceMessage>;

export const MailTraceEvent = z.object({
  at: z.date(),
  kind: MailTraceEventKind,
  queueId: z.string().nullable(),
  recipient: z.string().nullable(),
  /** Volgende hop, bv. `dovecot[172.20.0.5]:24` of `mx.voorbeeld.nl[198.51.100.7]:25`. */
  relay: z.string().nullable(),
  dsn: z.string().nullable(),
  /** Antwoord van de server, reden van weigering, Rspamd-actie, … (max 500 tekens). */
  detail: z.string().nullable(),
});
export type MailTraceEvent = z.infer<typeof MailTraceEvent>;

export const MailTraceDetail = MailTraceMessage.extend({
  /** Route: alle stappen op tijd, met queue-id (een bounce krijgt een eigen queue-id). */
  events: z.array(MailTraceEvent),
  /** Rspamd-symbolen (max 12) en actie. */
  symbols: z.array(z.string()),
  spamAction: z.string().nullable(),
  /** Quarantaine-item van dit bericht (null = niet in quarantaine geweest). */
  quarantineId: Id.nullable(),
});
export type MailTraceDetail = z.infer<typeof MailTraceDetail>;

export const MailTraceSearchInput = z
  .object({
    /** Deel van het afzenderadres. */
    sender: z.string().trim().max(254).optional(),
    /** Deel van een ontvangeradres. */
    recipient: z.string().trim().max(254).optional(),
    /** Message-id (met of zonder < >) of queue-id, exact. */
    messageId: z.string().trim().max(300).optional(),
    from: z.date().optional(),
    to: z.date().optional(),
    status: MailTraceStatus.optional(),
    /** Alleen berichten van/aan dit maildomein. */
    domainId: Id.optional(),
    page: Page,
    pageSize: PageSize,
  })
  .default({ page: 1, pageSize: 25 });

export const MailTraceList = z.object({
  items: z.array(MailTraceMessage),
  total: z.number().int(),
  page: z.number().int(),
  pageSize: z.number().int(),
  /** Oudste bewaarde gegevens (bewaartermijn). */
  retentionDays: z.number().int(),
});
export type MailTraceList = z.infer<typeof MailTraceList>;

// ---------- statistieken ----------

export const MailStatsRange = z.enum(["24h", "7d", "30d"]);
export type MailStatsRange = z.infer<typeof MailStatsRange>;

export const MailStatsCategory = z.enum(["delivered", "spam", "quarantined", "rejected", "bounced"]);
export type MailStatsCategory = z.infer<typeof MailStatsCategory>;

const Counts = z.object({ delivered: z.number().int(), spam: z.number().int(), quarantined: z.number().int(), rejected: z.number().int(), bounced: z.number().int() });

export const MailStatsInput = z.object({
  range: MailStatsRange.default("24h"),
  /** Eén maildomein; weglaten = alles (admin) of alle eigen domeinen (klant). */
  domainId: Id.optional(),
});

/**
 * Aantallen berichten per categorie per tijdvak: 24h = per uur (24), 7d = per 6 uur (28), 30d = per dag (30,
 * dagen in Europe/Amsterdam). Een bericht telt één keer, in de categorie waarin het eerst eindigde (een vrijgegeven
 * bericht blijft `quarantined`). Per domein telt binnenkomende mail bij het domein van de ontvanger(s), uitgaande bij dat
 * van de afzender. Bewaard: 400 dagen (los van de bewaartermijn van de trace).
 */
export const MailStats = z.object({
  range: MailStatsRange,
  bucketSeconds: z.number().int(),
  buckets: z.array(Counts.extend({ start: z.date() })),
  totals: Counts,
});
export type MailStats = z.infer<typeof MailStats>;
