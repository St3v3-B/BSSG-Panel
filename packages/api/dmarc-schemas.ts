/**
 * Schema's voor DMARC-aggregaterapporten (`mail.dmarc.*` voor admins, `myMail.dmarc.*` voor klanten).
 * Wordt via ./schemas.ts geëxporteerd.
 *
 * Rapporten komen binnen op `dmarc-reports@<MAIL_HOSTNAME>` (het `rua`-adres dat het panel aanbeveelt), de daemon
 * parst ze en het panel bewaart ze 180 dagen (op het einde van de rapportperiode). Alleen rapporten voor bekende
 * maildomeinen worden bewaard. "pass" = DMARC geslaagd = DKIM- of SPF-alignment geslaagd (policy_evaluated).
 *
 * Fouten: NOT_FOUND `MAIL_DOMAIN_NOT_FOUND` / `DMARC_REPORT_NOT_FOUND` (ook andermans id), FORBIDDEN
 * `MAIL_NOT_ENABLED` (myMail), PRECONDITION_FAILED `MAIL_NOT_CONFIGURED` (fetchNow zonder MAIL_HOSTNAME),
 * INTERNAL_SERVER_ERROR `DAEMON_UNREACHABLE` (fetchNow).
 */
import { z } from "zod";

const Id = z.number().int().positive();
const Count = z.number().int().nonnegative();

/** Periode in dagen terug vanaf nu. */
export const DmarcDays = z.union([z.literal(7), z.literal(30), z.literal(90), z.literal(180)]);
export type DmarcDays = z.infer<typeof DmarcDays>;

export const DmarcPolicy = z.enum(["none", "quarantine", "reject"]);
export type DmarcPolicy = z.infer<typeof DmarcPolicy>;

/** Admin: `domainId: null` = alle domeinen. */
export const DmarcAdminQuery = z.object({ domainId: Id.nullable().default(null), days: DmarcDays.default(30) });
/** Klant: altijd één eigen domein. */
export const DmarcDomainQuery = z.object({ domainId: Id, days: DmarcDays.default(30) });

export const DmarcTotals = z.object({
  reports: Count,
  messages: Count,
  passed: Count,
  failed: Count,
  dkimAligned: Count,
  spfAligned: Count,
});
export type DmarcTotals = z.infer<typeof DmarcTotals>;

/** Eén dag (UTC, `YYYY-MM-DD`, op het begin van de rapportperiode); dagen zonder rapporten tellen 0. */
export const DmarcDay = z.object({ date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/), passed: Count, failed: Count, dkimAligned: Count, spfAligned: Count });
export type DmarcDay = z.infer<typeof DmarcDay>;

export const DmarcSource = z.object({
  ip: z.string(),
  messages: Count,
  passed: Count,
  failed: Count,
  dkimAligned: Count,
  spfAligned: Count,
});
export type DmarcSource = z.infer<typeof DmarcSource>;

export const DmarcReporter = z.object({ orgName: z.string(), reports: Count, messages: Count, passed: Count });
export type DmarcReporter = z.infer<typeof DmarcReporter>;

/**
 * Advies (de UI vertaalt `id` en vult `params` in):
 * - `rua_missing`: het laatst gecontroleerde `_dmarc`-record bevat het rapportadres niet.
 * - `no_reports`: geen rapporten in de periode (record net gezet, of geen mail verstuurd).
 * - `fix_sources`: bronnen die op DKIM én SPF falen (`params.ips`, `params.messages`): eigen dienst → SPF aanvullen
 *   (`include:`/`ip4:`) of DKIM laten ondertekenen; onbekend → waarschijnlijk vervalsing.
 * - `forwarding`: bronnen die DKIM halen maar SPF niet (doorsturen, mailinglijsten); geen actie nodig.
 * - `to_quarantine`: p=none, ≥ 98% pass over ≥ 14 dagen met ≥ 100 berichten → naar `p=quarantine`.
 * - `to_reject`: p=quarantine, ≥ 99% pass over ≥ 30 dagen met ≥ 100 berichten → naar `p=reject`.
 * - `keep_policy`: te weinig pass (`params.passPct`) of te weinig gegevens om het beleid te verscherpen.
 * - `pct_partial`: `pct` < 100 (`params.pct`): het beleid geldt maar voor een deel van de mail.
 * - `all_good`: p=reject en vrijwel alles slaagt.
 */
export const DmarcAdviceId = z.enum(["rua_missing", "no_reports", "fix_sources", "forwarding", "to_quarantine", "to_reject", "keep_policy", "pct_partial", "all_good"]);
export type DmarcAdviceId = z.infer<typeof DmarcAdviceId>;
export const DmarcAdvice = z.object({
  id: DmarcAdviceId,
  level: z.enum(["ok", "info", "warning"]),
  params: z.object({
    ips: z.array(z.string()).optional(),
    messages: Count.optional(),
    passPct: z.number().min(0).max(100).optional(),
    pct: z.number().int().min(0).max(100).optional(),
    /** Voorgestelde nieuwe `_dmarc`-waarde (to_quarantine/to_reject/pct_partial). */
    record: z.string().optional(),
  }),
});
export type DmarcAdvice = z.infer<typeof DmarcAdvice>;

export const DmarcOverview = z.object({
  /** `dmarc-reports@<MAIL_HOSTNAME>`; null zonder MAIL_HOSTNAME. */
  reportAddress: z.string().nullable(),
  domain: z.object({ id: Id, domain: z.string() }).nullable(),
  days: DmarcDays,
  totals: DmarcTotals,
  series: z.array(DmarcDay),
  /** Top 10 op aantal berichten. */
  sources: z.array(DmarcSource),
  /** Top 10 op aantal berichten. */
  reporters: z.array(DmarcReporter),
  /** Gepubliceerd beleid volgens het nieuwste rapport (alleen bij één domein). */
  policy: z.object({ p: DmarcPolicy, sp: DmarcPolicy.nullable(), pct: z.number().int().nullable(), adkim: z.string().nullable(), aspf: z.string().nullable() }).nullable(),
  /** Aanbevolen `_dmarc`-record voor dit domein (alleen bij één domein en met MAIL_HOSTNAME). */
  record: z.object({ name: z.string(), value: z.string() }).nullable(),
  /** Leeg zonder domein; anders advies in volgorde van belang. */
  advice: z.array(DmarcAdvice),
  lastReceivedAt: z.date().nullable(),
});
export type DmarcOverview = z.infer<typeof DmarcOverview>;

export const DmarcReportSummary = z.object({
  id: Id,
  domainId: Id,
  domain: z.string(),
  orgName: z.string(),
  orgEmail: z.string().nullable(),
  reportId: z.string(),
  beginAt: z.date(),
  endAt: z.date(),
  policyP: DmarcPolicy,
  messages: Count,
  passed: Count,
  dkimAligned: Count,
  spfAligned: Count,
  receivedAt: z.date(),
});
export type DmarcReportSummary = z.infer<typeof DmarcReportSummary>;

export const DmarcReportsAdminInput = DmarcAdminQuery.extend({ cursor: Id.optional(), limit: z.number().int().min(1).max(100).default(25) });
export const DmarcReportsDomainInput = DmarcDomainQuery.extend({ cursor: Id.optional(), limit: z.number().int().min(1).max(100).default(25) });
/** Nieuwste eerst; `nextCursor` = id voor de volgende pagina (null = einde). */
export const DmarcReportPage = z.object({ items: z.array(DmarcReportSummary), nextCursor: Id.nullable() });
export type DmarcReportPage = z.infer<typeof DmarcReportPage>;

export const DmarcRecordRow = z.object({
  sourceIp: z.string(),
  count: Count,
  disposition: DmarcPolicy,
  dkimAligned: z.boolean(),
  spfAligned: z.boolean(),
  headerFrom: z.string(),
  envelopeFrom: z.string().nullable(),
  dkimDomain: z.string().nullable(),
  dkimSelector: z.string().nullable(),
  dkimResult: z.string().nullable(),
  spfDomain: z.string().nullable(),
  spfResult: z.string().nullable(),
  reasons: z.array(z.string()),
});
export type DmarcRecordRow = z.infer<typeof DmarcRecordRow>;

export const DmarcReportDetail = DmarcReportSummary.extend({
  policySp: DmarcPolicy.nullable(),
  policyAdkim: z.string().nullable(),
  policyAspf: z.string().nullable(),
  policyPct: z.number().int().nullable(),
  errors: z.array(z.string()),
  /** Gesorteerd op aantal (max. 1000; `recordsTruncated` als er meer zijn). */
  records: z.array(DmarcRecordRow),
  recordsTruncated: z.boolean(),
});
export type DmarcReportDetail = z.infer<typeof DmarcReportDetail>;

/**
 * RFC 7489 §7.1: staat het rapportadres in een ander domein dan het beleidsdomein, dan sturen rapporteurs alleen
 * als `<domein>._report._dmarc.<MAIL_HOSTNAME>` een TXT `v=DMARC1` heeft. `needed: false` als het maildomein zelf
 * (of een bovenliggend domein van MAIL_HOSTNAME) het beleidsdomein is.
 */
export const DmarcAuthorization = z.object({
  domainId: Id,
  domain: z.string(),
  name: z.string(),
  value: z.literal("v=DMARC1"),
  needed: z.boolean(),
  status: z.enum(["ok", "missing", "unchecked"]),
});
export type DmarcAuthorization = z.infer<typeof DmarcAuthorization>;

export const DmarcFetchResult = z.object({
  /** Berichten van de daemon verwerkt */
  messages: Count,
  stored: Count,
  duplicates: Count,
  /** Rapport voor een onbekend domein */
  ignored: Count,
  /** Bericht zonder geldig rapport */
  invalid: Count,
});
export type DmarcFetchResult = z.infer<typeof DmarcFetchResult>;
