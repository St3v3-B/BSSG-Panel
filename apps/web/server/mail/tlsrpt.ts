/**
 * SMTP-TLS-rapporten (RFC 8460), zoals de DMARC-rapporten (dmarc.ts): Postfix zet berichten aan
 * `tls-reports@<MAIL_HOSTNAME>` in zijn spoolvolume, de daemon parst ze (Go, strikte limieten), het panel haalt ze
 * elke 5 minuten op, bewaart alleen rapporten voor bekende, geverifieerde maildomeinen (dedup op rapporteur +
 * report-id), bevestigt pas na het opslaan en ruimt ze na 180 dagen op. Procedures `mail.tlsrpt.*` (admin) en
 * `myMail.tlsrpt.*` (klant, alleen eigen domeinen).
 */
import type { DaemonMailTlsBatch, DaemonMailTlsReport, Implementation, TlsRptFetchResult, TlsRptOverview } from "@panel/api";
import { dmarcDayKeys } from "@panel/api";
import { TRPCError } from "@trpc/server";
import { and, count, desc, eq, gte, inArray, isNotNull, lt, type SQL } from "drizzle-orm";
import { logActivity } from "../activity";
import { DaemonHttpError, toTrpcError } from "../daemon";
import { getDb, schema } from "../db";
import { getEnv } from "../env";
import { mailDaemon } from "./daemon";
import { tlsRptAddress, tlsRptRecordValue } from "./mta-sts";
import { requireMyMail } from "./quota";

const D = 86_400_000;
export const TLSRPT_RETENTION_DAYS = 180;
const R = schema.mailTlsReports;
type MailTlsPolicySummary = (typeof R.$inferSelect)["policies"][number];
const notFound = (m: string): never => {
  throw new TRPCError({ code: "NOT_FOUND", message: m });
};

const num = (n: unknown) => (typeof n === "number" && Number.isFinite(n) && n >= 0 ? Math.floor(n) : 0);
const str = (v: unknown, max: number) => (typeof v === "string" && v ? v.slice(0, max) : null);

type Outcome = "stored" | "duplicate" | "unknown";

/** Eén geparst rapport opslaan; een onbekend/ongeverifieerd domein of een periode buiten de bewaartermijn → unknown. */
export async function storeTlsReport(r: DaemonMailTlsReport, now = new Date()): Promise<Outcome> {
  const begin = new Date(r.begin);
  const end = new Date(r.end);
  if (Number.isNaN(begin.getTime()) || Number.isNaN(end.getTime())) return "unknown";
  if (end.getTime() < now.getTime() - TLSRPT_RETENTION_DAYS * D || begin.getTime() > now.getTime() + D) return "unknown";
  const domain = String(r.domain ?? "").toLowerCase();
  const [dom] = await getDb()
    .select({ id: schema.mailDomains.id })
    .from(schema.mailDomains)
    .where(and(eq(schema.mailDomains.domain, domain), isNotNull(schema.mailDomains.verifiedAt)));
  if (!dom) return "unknown";
  const policies: MailTlsPolicySummary[] = (r.policies ?? []).slice(0, 100).map((p) => ({
    type: String(p.type).slice(0, 32),
    domain: String(p.domain).slice(0, 253),
    mx: (p.mx ?? []).slice(0, 20).map((x) => String(x).slice(0, 253)),
    success: num(p.success),
    failure: num(p.failure),
    failures: (p.failures ?? []).slice(0, 50).map((f) => ({
      resultType: String(f.result_type).slice(0, 64),
      sendingMtaIp: str(f.sending_mta_ip, 64),
      receivingMxHostname: str(f.receiving_mx_hostname, 253),
      count: num(f.count),
      reason: str(f.reason, 300),
    })),
  }));
  const [row] = await getDb()
    .insert(R)
    .values({
      domainId: dom.id,
      domain,
      orgName: String(r.org_name).slice(0, 200),
      contactInfo: str(r.contact_info, 200),
      reportId: String(r.report_id).slice(0, 200),
      beginAt: begin,
      endAt: end,
      successCount: policies.reduce((n, p) => n + p.success, 0),
      failureCount: policies.reduce((n, p) => n + p.failure, 0),
      policies,
      receivedAt: now,
    })
    .onConflictDoNothing({ target: [R.orgName, R.reportId] })
    .returning({ id: R.id });
  return row ? "stored" : "duplicate";
}

const BATCH = 50;
const MAX_ROUNDS = 20;
let fetching: Promise<TlsRptFetchResult> | null = null;

/** Haalt alles op wat klaarstaat, slaat op en bevestigt daarna (zoals fetchDmarc). */
export function fetchTlsReports(now = new Date()): Promise<TlsRptFetchResult> {
  fetching ??= (async () => {
    const total: TlsRptFetchResult = { fetched: 0, stored: 0, duplicates: 0, unknownDomain: 0, invalid: 0, remaining: 0 };
    const d = await mailDaemon();
    for (let round = 0; round < MAX_ROUNDS; round++) {
      const b: DaemonMailTlsBatch = await d.tlsReports(BATCH);
      if (!b.messages?.length) break;
      for (const m of b.messages) {
        total.fetched++;
        if (!m.reports?.length) {
          total.invalid++;
          continue;
        }
        for (const r of m.reports) {
          const o = await storeTlsReport(r, now);
          if (o === "stored") total.stored++;
          else if (o === "duplicate") total.duplicates++;
          else total.unknownDomain++;
        }
      }
      await d.ackTlsReports(b.messages.map((m) => m.id));
      total.remaining = b.remaining ?? 0;
      if (!b.remaining) break;
    }
    return total;
  })().finally(() => {
    fetching = null;
  });
  return fetching;
}

export async function purgeTlsReports(now = new Date()): Promise<number> {
  const gone = await getDb()
    .delete(R)
    .where(lt(R.endAt, new Date(now.getTime() - TLSRPT_RETENTION_DAYS * D)))
    .returning({ id: R.id });
  return gone.length;
}

let lastFetch = 0;
let lastPurge = 0;
/** Vanuit de scheduler (na dmarcTick): elke 5 minuten ophalen, eens per uur opruimen. */
export async function tlsRptTick(now = new Date()): Promise<void> {
  if (!getEnv().MAIL_HOSTNAME) return;
  if (now.getTime() - lastPurge >= 3_600_000) {
    lastPurge = now.getTime();
    await purgeTlsReports(now).catch((e) => console.warn(`[mail] tlsrpt purge: ${(e as Error).message}`));
  }
  if (now.getTime() - lastFetch < 5 * 60_000) return;
  lastFetch = now.getTime();
  try {
    await fetchTlsReports(now);
  } catch (e) {
    if (e instanceof DaemonHttpError && (e.status === 409 || e.status === 404)) return;
    console.warn(`[mail] tlsrpt fetch: ${(e as Error).message}`);
  }
}

/** Alleen voor tests. */
export function resetTlsRptTick(): void {
  lastFetch = 0;
  lastPurge = 0;
}

// ---------- lezen ----------

async function domainOf(domainId: number | null, userId: number | null) {
  if (domainId === null) {
    if (userId !== null) notFound("MAIL_DOMAIN_NOT_FOUND");
    return null;
  }
  const [d] = await getDb()
    .select({ id: schema.mailDomains.id, domain: schema.mailDomains.domain })
    .from(schema.mailDomains)
    .where(and(eq(schema.mailDomains.id, domainId), userId === null ? undefined : eq(schema.mailDomains.ownerUserId, userId)));
  return d ?? notFound("MAIL_DOMAIN_NOT_FOUND");
}

export async function tlsOverview(domainId: number | null, days: TlsRptOverview["days"], userId: number | null, now = new Date()): Promise<TlsRptOverview> {
  const dom = await domainOf(domainId, userId);
  const keys = dmarcDayKeys(days, now);
  const since = new Date(`${keys[0]}T00:00:00Z`);
  const where: SQL[] = [gte(R.beginAt, since)];
  if (dom) where.push(eq(R.domainId, dom.id));
  const rows = await getDb().select().from(R).where(and(...where)).orderBy(R.beginAt);
  const perDay = new Map(keys.map((k) => [k, { success: 0, failure: 0 }]));
  const types = new Map<string, { resultType: string; count: number; mx: Set<string>; sendingIps: Set<string> }>();
  const reporters = new Map<string, { orgName: string; reports: number; success: number; failure: number }>();
  let success = 0;
  let failure = 0;
  for (const r of rows) {
    success += r.successCount;
    failure += r.failureCount;
    const day = perDay.get(r.beginAt.toISOString().slice(0, 10));
    if (day) {
      day.success += r.successCount;
      day.failure += r.failureCount;
    }
    const rep = reporters.get(r.orgName) ?? { orgName: r.orgName, reports: 0, success: 0, failure: 0 };
    rep.reports++;
    rep.success += r.successCount;
    rep.failure += r.failureCount;
    reporters.set(r.orgName, rep);
    for (const p of r.policies)
      for (const f of p.failures) {
        const t = types.get(f.resultType) ?? { resultType: f.resultType, count: 0, mx: new Set<string>(), sendingIps: new Set<string>() };
        t.count += f.count;
        if (f.receivingMxHostname && t.mx.size < 10) t.mx.add(f.receivingMxHostname);
        if (f.sendingMtaIp && t.sendingIps.size < 10) t.sendingIps.add(f.sendingMtaIp);
        types.set(f.resultType, t);
      }
  }
  const host = getEnv().MAIL_HOSTNAME ?? null;
  return {
    domain: dom,
    days,
    reportAddress: tlsRptAddress(host),
    totals: { reports: rows.length, success, failure },
    perDay: [...perDay].map(([date, v]) => ({ date, ...v })),
    failureTypes: [...types.values()].sort((a, b) => b.count - a.count).map((t) => ({ resultType: t.resultType, count: t.count, mx: [...t.mx], sendingIps: [...t.sendingIps] })),
    reporters: [...reporters.values()].sort((a, b) => b.reports - a.reports),
    record: dom && host ? { name: `_smtp._tls.${dom.domain}`, value: tlsRptRecordValue(host) } : null,
  };
}

export async function tlsReports(domainId: number | null, page: number, pageSize: number, userId: number | null) {
  const dom = await domainOf(domainId, userId);
  const where = dom ? eq(R.domainId, dom.id) : undefined;
  const [{ n } = { n: 0 }] = await getDb().select({ n: count() }).from(R).where(where);
  const rows = await getDb()
    .select()
    .from(R)
    .where(where)
    .orderBy(desc(R.beginAt), desc(R.id))
    .limit(pageSize)
    .offset((page - 1) * pageSize);
  return {
    items: rows.map((r) => ({ id: r.id, domainId: r.domainId, domain: r.domain, orgName: r.orgName, contactInfo: r.contactInfo, reportId: r.reportId, beginAt: r.beginAt, endAt: r.endAt, success: r.successCount, failure: r.failureCount, policies: r.policies, receivedAt: r.receivedAt })),
    total: Number(n),
    page,
    pageSize,
  };
}

export const mailTlsRpt: Implementation["mail"]["tlsrpt"] = {
  overview: ({ input }) => tlsOverview(input.domainId, input.days, null),
  reports: ({ input }) => tlsReports(input.domainId, input.page, input.pageSize, null),
  fetchNow: async ({ ctx }) => {
    if (!getEnv().MAIL_HOSTNAME) throw new TRPCError({ code: "PRECONDITION_FAILED", message: "MAIL_NOT_CONFIGURED" });
    try {
      const r = await fetchTlsReports();
      await logActivity({ action: "admin.mail.tlsrpt.fetch", userId: ctx.session?.userId ?? null, metadata: r, ip: ctx.ip, ctx });
      return r;
    } catch (e) {
      throw toTrpcError(e);
    }
  },
};

export const myMailTlsRpt: Implementation["myMail"]["tlsrpt"] = {
  overview: async ({ input, ctx }) => {
    await requireMyMail(ctx.session!.userId);
    return tlsOverview(input.domainId, input.days, ctx.session!.userId);
  },
  reports: async ({ input, ctx }) => {
    await requireMyMail(ctx.session!.userId);
    return tlsReports(input.domainId, input.page, input.pageSize, ctx.session!.userId);
  },
};

/** Een domein verwijderen verwijdert ook zijn rapporten (cascade); dit is voor tests. */
export async function tlsReportCount(domainIds: number[]): Promise<number> {
  if (!domainIds.length) return 0;
  const [r] = await getDb().select({ n: count() }).from(R).where(inArray(R.domainId, domainIds));
  return Number(r?.n ?? 0);
}
