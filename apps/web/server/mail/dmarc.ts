/**
 * DMARC-aggregaterapporten: ophalen via de daemon (elke 5 minuten), bewaren (alleen bekende, geverifieerde
 * maildomeinen; dedup op rapporteur + report-id), opruimen na 180 dagen, en de procedures `mail.dmarc.*` (admin) en
 * `myMail.dmarc.*` (klant, alleen eigen domeinen).
 *
 * Waarom zo: Postfix zet elk rapportbericht als bestand in zijn spoolvolume (dmarc-store); de daemon parst het (Go,
 * strikte limieten, geen externe entities) en het panel haalt het op met dezelfde node-token-verbinding als de rest van
 * de mailmodule. Er komt geen nieuwe poort of nieuw wachtwoord bij, en bevestigen (ack) gebeurt pas na het opslaan:
 * valt het panel tussendoor weg, dan komt hetzelfde bericht de volgende keer opnieuw en vangt de unieke index
 * (org_name, report_id) het dubbele op.
 */
import {
  DMARC_RETENTION_DAYS,
  dmarcAdvice,
  dmarcAuthorizationName,
  dmarcAuthorizationNeeded,
  dmarcDayKeys,
  dmarcHasRua,
  dmarcPolicyOf,
  dmarcRecordValue,
  dmarcReportAddress,
  type DaemonMailDmarcBatch,
  type DaemonMailDmarcReport,
  type DmarcAuthorization,
  type DmarcDays,
  type DmarcFetchResult,
  type DmarcOverview,
  type DmarcReportDetail,
  type DmarcReportPage,
  type DmarcSource,
  type Implementation,
} from "@panel/api";
import { TRPCError } from "@trpc/server";
import { and, desc, eq, gte, inArray, isNotNull, lt, max, min, or, sql, type SQL } from "drizzle-orm";
import { logActivity } from "../activity";
import { call, DaemonHttpError, toTrpcError } from "../daemon";
import { getDb, schema } from "../db";
import { getEnv } from "../env";
import { dns } from "../lib/dns";
import { MailDaemonClient } from "./daemon";
import { requireMyMail } from "./quota";

const D = 86_400_000;
const R = schema.mailDmarcReports;
const C = schema.mailDmarcRecords;
const notFound = (m: string): never => {
  throw new TRPCError({ code: "NOT_FOUND", message: m });
};

// ---------- daemon ----------

class DmarcDaemonClient extends MailDaemonClient {
  dmarcFetch(limit: number) {
    return this.request<DaemonMailDmarcBatch>("GET", `/api/mail/dmarc/reports?limit=${limit}`, undefined, 60_000);
  }
  dmarcAck(ids: string[]) {
    return this.request<void>("POST", "/api/mail/dmarc/reports/ack", { ids }, 30_000);
  }
}

/** Zelfde lokale node als mailDaemon(). */
async function dmarcDaemon(): Promise<DmarcDaemonClient> {
  const env = getEnv();
  const [n] = await getDb().select({ id: schema.nodes.id }).from(schema.nodes).where(eq(schema.nodes.isLocal, true));
  return new DmarcDaemonClient({ nodeId: n?.id ?? 0, baseUrl: env.DAEMON_URL, token: env.NODE_TOKEN });
}

// ---------- opslaan ----------

type Outcome = "stored" | "duplicate" | "ignored";

const num = (n: unknown) => (typeof n === "number" && Number.isFinite(n) && n >= 0 ? Math.floor(n) : 0);
const str = (v: unknown, maxLen: number) => (typeof v === "string" && v ? v.slice(0, maxLen) : null);

/** Eén geparst rapport opslaan. Onbekend/ongeverifieerd domein, te oud of in de toekomst → ignored. */
export async function storeReport(r: DaemonMailDmarcReport, now = new Date()): Promise<Outcome> {
  const begin = new Date(r.begin);
  const end = new Date(r.end);
  if (Number.isNaN(begin.getTime()) || Number.isNaN(end.getTime())) return "ignored";
  if (end.getTime() < now.getTime() - DMARC_RETENTION_DAYS * D || begin.getTime() > now.getTime() + D) return "ignored";
  const domain = String(r.domain ?? "").toLowerCase();
  const db = getDb();
  const [dom] = await db
    .select({ id: schema.mailDomains.id })
    .from(schema.mailDomains)
    .where(and(eq(schema.mailDomains.domain, domain), isNotNull(schema.mailDomains.verifiedAt)));
  if (!dom) return "ignored";
  const records = (r.records ?? []).map((x) => ({
    sourceIp: String(x.source_ip).slice(0, 64),
    count: num(x.count),
    disposition: dmarcPolicyOf(x.disposition),
    dkimAligned: !!x.dkim_aligned,
    spfAligned: !!x.spf_aligned,
    headerFrom: String(x.header_from ?? "").slice(0, 253),
    envelopeFrom: str(x.envelope_from, 253),
    dkimDomain: str(x.dkim_domain, 253),
    dkimSelector: str(x.dkim_selector, 63),
    dkimResult: str(x.dkim_result, 24),
    spfDomain: str(x.spf_domain, 253),
    spfResult: str(x.spf_result, 24),
    reasons: (x.reasons ?? []).slice(0, 5).map((y) => String(y).slice(0, 230)),
  }));
  const sumIf = (f: (x: (typeof records)[number]) => boolean) => records.reduce((n, x) => n + (f(x) ? x.count : 0), 0);
  return db.transaction(async (tx) => {
    const [row] = await tx
      .insert(R)
      .values({
        domainId: dom.id,
        domain,
        orgName: String(r.org_name).slice(0, 200),
        orgEmail: str(r.org_email, 254),
        reportId: String(r.report_id).slice(0, 200),
        beginAt: begin,
        endAt: end,
        policyP: dmarcPolicyOf(r.p),
        policySp: r.sp ? dmarcPolicyOf(r.sp) : null,
        policyAdkim: str(r.adkim, 8),
        policyAspf: str(r.aspf, 8),
        policyPct: typeof r.pct === "number" && r.pct >= 0 && r.pct <= 100 ? r.pct : null,
        errors: (r.errors ?? []).slice(0, 10).map((e) => String(e).slice(0, 500)),
        messages: sumIf(() => true),
        passed: sumIf((x) => x.dkimAligned || x.spfAligned),
        dkimAligned: sumIf((x) => x.dkimAligned),
        spfAligned: sumIf((x) => x.spfAligned),
        receivedAt: now,
      })
      .onConflictDoNothing({ target: [R.orgName, R.reportId] })
      .returning({ id: R.id });
    if (!row) return "duplicate" as const;
    for (let i = 0; i < records.length; i += 1000) await tx.insert(C).values(records.slice(i, i + 1000).map((x) => ({ ...x, dmarcReportId: row.id })));
    return "stored" as const;
  });
}

/** Eén batch van de daemon verwerken (zonder ack). */
export async function ingestBatch(b: DaemonMailDmarcBatch, now = new Date()): Promise<DmarcFetchResult> {
  const res: DmarcFetchResult = { messages: 0, stored: 0, duplicates: 0, ignored: 0, invalid: 0 };
  for (const m of b.messages ?? []) {
    res.messages++;
    if (!m.reports?.length) {
      res.invalid++;
      continue;
    }
    for (const r of m.reports) {
      const o = await storeReport(r, now);
      if (o === "stored") res.stored++;
      else if (o === "duplicate") res.duplicates++;
      else res.ignored++;
    }
  }
  return res;
}

const BATCH = 50;
const MAX_ROUNDS = 20;
let fetching: Promise<DmarcFetchResult> | null = null;

/** Haalt alles op wat klaarstaat (max. 20 × 50 berichten per keer), slaat op en bevestigt daarna. */
export function fetchDmarc(now = new Date()): Promise<DmarcFetchResult> {
  fetching ??= (async () => {
    const total: DmarcFetchResult = { messages: 0, stored: 0, duplicates: 0, ignored: 0, invalid: 0 };
    const d = await dmarcDaemon();
    for (let round = 0; round < MAX_ROUNDS; round++) {
      const b = await d.dmarcFetch(BATCH);
      if (!b.messages?.length) break;
      const r = await ingestBatch(b, now);
      for (const k of Object.keys(total) as Array<keyof DmarcFetchResult>) total[k] += r[k];
      await d.dmarcAck(b.messages.map((m) => m.id));
      if (!b.remaining) break;
    }
    if (total.invalid) console.warn(`[mail] dmarc: ${total.invalid} message(s) without a valid report skipped`);
    return total;
  })().finally(() => {
    fetching = null;
  });
  return fetching;
}

/** Rapporten waarvan de periode langer dan de bewaartermijn geleden eindigde. */
export async function purgeDmarc(now = new Date()): Promise<number> {
  const gone = await getDb()
    .delete(R)
    .where(lt(R.endAt, new Date(now.getTime() - DMARC_RETENTION_DAYS * D)))
    .returning({ id: R.id });
  return gone.length;
}

let lastFetch = 0;
let lastPurge = 0;
/** Vanuit de scheduler: elke 5 minuten ophalen (alleen met MAIL_HOSTNAME), eens per uur opruimen. */
export async function dmarcTick(now = new Date()): Promise<void> {
  if (!getEnv().MAIL_HOSTNAME) return;
  if (now.getTime() - lastPurge >= 3_600_000) {
    lastPurge = now.getTime();
    await purgeDmarc(now).catch((e) => console.warn(`[mail] dmarc purge: ${(e as Error).message}`));
  }
  if (now.getTime() - lastFetch < 5 * 60_000) return;
  lastFetch = now.getTime();
  try {
    await fetchDmarc(now);
  } catch (e) {
    // Mailstack uit (409) of een oude daemon zonder het endpoint (404): stil overslaan.
    if (e instanceof DaemonHttpError && (e.status === 409 || e.status === 404)) return;
    console.warn(`[mail] dmarc fetch: ${(e as Error).message}`);
  }
}

// ---------- lezen ----------

type Filter = { domainIds: number[] | null };

/** Domeinfilter: admin met null = alles; anders precies dit domein (klant: alleen als het van hem is). */
async function domainFilter(domainId: number | null, userId: number | null): Promise<{ filter: Filter; domain: typeof schema.mailDomains.$inferSelect | null }> {
  if (domainId === null) {
    if (userId !== null) notFound("MAIL_DOMAIN_NOT_FOUND");
    return { filter: { domainIds: null }, domain: null };
  }
  const [d] = await getDb()
    .select()
    .from(schema.mailDomains)
    .where(and(eq(schema.mailDomains.id, domainId), userId === null ? undefined : eq(schema.mailDomains.ownerUserId, userId)));
  if (!d) notFound("MAIL_DOMAIN_NOT_FOUND");
  return { filter: { domainIds: [d!.id] }, domain: d! };
}

const whereReports = (f: Filter, since: Date | null): SQL | undefined => and(f.domainIds ? inArray(R.domainId, f.domainIds) : undefined, since ? gte(R.beginAt, since) : undefined);
const n = (v: unknown) => Number(v ?? 0);

export async function overview(domainId: number | null, days: DmarcDays, userId: number | null, now = new Date()): Promise<DmarcOverview> {
  const host = getEnv().MAIL_HOSTNAME ?? null;
  const { filter, domain } = await domainFilter(domainId, userId);
  const db = getDb();
  const since = new Date(now.getTime() - days * D);
  const w = whereReports(filter, since);
  const passedExpr = sql<number>`coalesce(sum(${C.count}) filter (where ${C.dkimAligned} or ${C.spfAligned}), 0)`;
  const srcCols = {
    ip: C.sourceIp,
    messages: sql<number>`coalesce(sum(${C.count}), 0)`,
    passed: passedExpr,
    dkimAligned: sql<number>`coalesce(sum(${C.count}) filter (where ${C.dkimAligned}), 0)`,
    spfAligned: sql<number>`coalesce(sum(${C.count}) filter (where ${C.spfAligned}), 0)`,
  };
  const day = sql<string>`to_char(${R.beginAt} at time zone 'UTC', 'YYYY-MM-DD')`;
  const [[t], perDay, sources, failing, forwarded, reporters, [latest], [rx]] = await Promise.all([
    db
      .select({
        reports: sql<number>`count(*)`,
        messages: sql<number>`coalesce(sum(${R.messages}), 0)`,
        passed: sql<number>`coalesce(sum(${R.passed}), 0)`,
        dkimAligned: sql<number>`coalesce(sum(${R.dkimAligned}), 0)`,
        spfAligned: sql<number>`coalesce(sum(${R.spfAligned}), 0)`,
        oldest: min(R.beginAt),
      })
      .from(R)
      .where(w),
    db
      .select({ date: day, messages: sql<number>`sum(${R.messages})`, passed: sql<number>`sum(${R.passed})`, dkimAligned: sql<number>`sum(${R.dkimAligned})`, spfAligned: sql<number>`sum(${R.spfAligned})` })
      .from(R)
      .where(w)
      .groupBy(day),
    db.select(srcCols).from(C).innerJoin(R, eq(R.id, C.dmarcReportId)).where(w).groupBy(C.sourceIp).orderBy(desc(srcCols.messages), C.sourceIp).limit(10),
    db
      .select(srcCols)
      .from(C)
      .innerJoin(R, eq(R.id, C.dmarcReportId))
      .where(and(w, sql`not (${C.dkimAligned} or ${C.spfAligned})`))
      .groupBy(C.sourceIp)
      .orderBy(desc(srcCols.messages), C.sourceIp)
      .limit(5),
    db
      .select(srcCols)
      .from(C)
      .innerJoin(R, eq(R.id, C.dmarcReportId))
      .where(and(w, C.dkimAligned, sql`not ${C.spfAligned}`))
      .groupBy(C.sourceIp)
      .orderBy(desc(srcCols.messages), C.sourceIp)
      .limit(5),
    db
      .select({ orgName: R.orgName, reports: sql<number>`count(*)`, messages: sql<number>`coalesce(sum(${R.messages}), 0)`, passed: sql<number>`coalesce(sum(${R.passed}), 0)` })
      .from(R)
      .where(w)
      .groupBy(R.orgName)
      .orderBy(desc(sql`coalesce(sum(${R.messages}), 0)`), R.orgName)
      .limit(10),
    domain ? db.select().from(R).where(w).orderBy(desc(R.beginAt), desc(R.id)).limit(1) : Promise.resolve([]),
    db.select({ at: max(R.receivedAt) }).from(R).where(whereReports(filter, null)),
  ]);
  const totals = { reports: n(t?.reports), messages: n(t?.messages), passed: n(t?.passed), failed: n(t?.messages) - n(t?.passed), dkimAligned: n(t?.dkimAligned), spfAligned: n(t?.spfAligned) };
  const byDay = new Map(perDay.map((x) => [x.date, x]));
  const series = dmarcDayKeys(days, now).map((date) => {
    const x = byDay.get(date);
    return { date, passed: n(x?.passed), failed: n(x?.messages) - n(x?.passed), dkimAligned: n(x?.dkimAligned), spfAligned: n(x?.spfAligned) };
  });
  const src = (x: (typeof sources)[number]): DmarcSource => ({ ip: x.ip, messages: n(x.messages), passed: n(x.passed), failed: n(x.messages) - n(x.passed), dkimAligned: n(x.dkimAligned), spfAligned: n(x.spfAligned) });
  const policy = latest ? { p: dmarcPolicyOf(latest.policyP), sp: latest.policySp ? dmarcPolicyOf(latest.policySp) : null, pct: latest.policyPct, adkim: latest.policyAdkim, aspf: latest.policyAspf } : null;
  let advice: DmarcOverview["advice"] = [];
  if (domain) {
    const lastDmarc = domain.dnsLastCheck?.dmarc;
    const ruaConfigured = !host || !lastDmarc || lastDmarc.status === "unchecked" ? null : dmarcHasRua(lastDmarc.actual ?? [], host);
    // Alleen de IP's: bronnen met fouten en doorgestuurde bronnen eerst, dan de rest.
    const seen = new Set<string>();
    const forAdvice = [...failing, ...forwarded, ...sources].map(src).filter((x) => !seen.has(x.ip) && seen.add(x.ip));
    const oldest = t?.oldest ? new Date(t.oldest as unknown as string) : now;
    advice = dmarcAdvice({ mailHostname: host, domain: domain.domain, policy: policy ? { p: policy.p, pct: policy.pct } : null, totals, sources: forAdvice, coverageDays: Math.floor((now.getTime() - oldest.getTime()) / D), ruaConfigured });
  }
  return {
    reportAddress: dmarcReportAddress(host),
    domain: domain ? { id: domain.id, domain: domain.domain } : null,
    days,
    totals,
    series,
    sources: sources.map(src),
    reporters: reporters.map((x) => ({ orgName: x.orgName, reports: n(x.reports), messages: n(x.messages), passed: n(x.passed) })),
    policy,
    record: domain && host ? { name: `_dmarc.${domain.domain}`, value: dmarcRecordValue(domain.domain, host, policy?.p ?? "none", policy?.pct ?? null) } : null,
    advice,
    lastReceivedAt: rx?.at ? new Date(rx.at as unknown as string) : null,
  };
}

const summaryCols = {
  id: R.id,
  domainId: R.domainId,
  domain: R.domain,
  orgName: R.orgName,
  orgEmail: R.orgEmail,
  reportId: R.reportId,
  beginAt: R.beginAt,
  endAt: R.endAt,
  policyP: R.policyP,
  messages: R.messages,
  passed: R.passed,
  dkimAligned: R.dkimAligned,
  spfAligned: R.spfAligned,
  receivedAt: R.receivedAt,
};

export async function reportPage(domainId: number | null, days: DmarcDays, cursor: number | undefined, limit: number, userId: number | null, now = new Date()): Promise<DmarcReportPage> {
  const { filter } = await domainFilter(domainId, userId);
  const db = getDb();
  let after: SQL | undefined;
  if (cursor !== undefined) {
    const [c] = await db.select({ beginAt: R.beginAt, id: R.id }).from(R).where(and(eq(R.id, cursor), whereReports(filter, null)));
    if (!c) return { items: [], nextCursor: null };
    after = or(lt(R.beginAt, c.beginAt), and(eq(R.beginAt, c.beginAt), lt(R.id, c.id)));
  }
  const rows = await db
    .select(summaryCols)
    .from(R)
    .where(and(whereReports(filter, new Date(now.getTime() - days * D)), after))
    .orderBy(desc(R.beginAt), desc(R.id))
    .limit(limit + 1);
  const items = rows.slice(0, limit).map((x) => ({ ...x, policyP: dmarcPolicyOf(x.policyP) }));
  return { items, nextCursor: rows.length > limit ? items.at(-1)!.id : null };
}

const MAX_DETAIL_RECORDS = 1000;

export async function reportDetail(id: number, userId: number | null): Promise<DmarcReportDetail> {
  const db = getDb();
  const [r] = await db
    .select({ r: R, owner: schema.mailDomains.ownerUserId })
    .from(R)
    .innerJoin(schema.mailDomains, eq(schema.mailDomains.id, R.domainId))
    .where(eq(R.id, id));
  if (!r || (userId !== null && r.owner !== userId)) notFound("DMARC_REPORT_NOT_FOUND");
  const recs = await db.select().from(C).where(eq(C.dmarcReportId, id)).orderBy(desc(C.count), C.id).limit(MAX_DETAIL_RECORDS + 1);
  const x = r!.r;
  return {
    id: x.id,
    domainId: x.domainId,
    domain: x.domain,
    orgName: x.orgName,
    orgEmail: x.orgEmail,
    reportId: x.reportId,
    beginAt: x.beginAt,
    endAt: x.endAt,
    policyP: dmarcPolicyOf(x.policyP),
    policySp: x.policySp ? dmarcPolicyOf(x.policySp) : null,
    policyAdkim: x.policyAdkim,
    policyAspf: x.policyAspf,
    policyPct: x.policyPct,
    messages: x.messages,
    passed: x.passed,
    dkimAligned: x.dkimAligned,
    spfAligned: x.spfAligned,
    receivedAt: x.receivedAt,
    errors: x.errors,
    records: recs.slice(0, MAX_DETAIL_RECORDS).map((c) => ({
      sourceIp: c.sourceIp,
      count: c.count,
      disposition: dmarcPolicyOf(c.disposition),
      dkimAligned: c.dkimAligned,
      spfAligned: c.spfAligned,
      headerFrom: c.headerFrom,
      envelopeFrom: c.envelopeFrom,
      dkimDomain: c.dkimDomain,
      dkimSelector: c.dkimSelector,
      dkimResult: c.dkimResult,
      spfDomain: c.spfDomain,
      spfResult: c.spfResult,
      reasons: c.reasons,
    })),
    recordsTruncated: recs.length > MAX_DETAIL_RECORDS,
  };
}

/** `<domein>._report._dmarc.<MAIL_HOSTNAME>` per geverifieerd domein, live (10 tegelijk). */
export async function authorizations(): Promise<DmarcAuthorization[]> {
  const host = getEnv().MAIL_HOSTNAME;
  if (!host) return [];
  const doms = await getDb()
    .select({ id: schema.mailDomains.id, domain: schema.mailDomains.domain })
    .from(schema.mailDomains)
    .where(isNotNull(schema.mailDomains.verifiedAt))
    .orderBy(schema.mailDomains.domain);
  const l = dns();
  const out: DmarcAuthorization[] = [];
  for (let i = 0; i < doms.length; i += 10) {
    out.push(
      ...(await Promise.all(
        doms.slice(i, i + 10).map(async (d) => {
          const name = dmarcAuthorizationName(d.domain, host);
          const needed = dmarcAuthorizationNeeded(d.domain, host);
          if (!needed) return { domainId: d.id, domain: d.domain, name, value: "v=DMARC1" as const, needed, status: "unchecked" as const };
          const txt = await (l.txt?.(name) ?? Promise.resolve([] as string[])).catch(() => [] as string[]);
          const ok = txt.some((x) => /^v=dmarc1\s*(;|$)/i.test(x.trim()));
          return { domainId: d.id, domain: d.domain, name, value: "v=DMARC1" as const, needed, status: ok ? ("ok" as const) : ("missing" as const) };
        }),
      )),
    );
  }
  return out;
}

// ---------- procedures ----------

export const mailDmarc: Implementation["mail"]["dmarc"] = {
  overview: ({ input }) => overview(input.domainId, input.days, null),
  reports: ({ input }) => reportPage(input.domainId, input.days, input.cursor, input.limit, null),
  report: ({ input }) => reportDetail(input.id, null),
  authorizations: () => authorizations(),
  fetchNow: async ({ ctx }) => {
    if (!getEnv().MAIL_HOSTNAME) throw new TRPCError({ code: "PRECONDITION_FAILED", message: "MAIL_NOT_CONFIGURED" });
    let r: DmarcFetchResult;
    try {
      r = await call(() => fetchDmarc());
    } catch (e) {
      if (e instanceof TRPCError) throw e;
      throw toTrpcError(e);
    }
    await logActivity({ action: "admin.mail.dmarc.fetch", userId: ctx.session?.userId ?? null, metadata: { ...r }, ip: ctx.ip, ctx });
    return r;
  },
};

export const myMailDmarc: Implementation["myMail"]["dmarc"] = {
  overview: async ({ input, ctx }) => {
    await requireMyMail(ctx.session!.userId);
    return overview(input.domainId, input.days, ctx.session!.userId);
  },
  reports: async ({ input, ctx }) => {
    await requireMyMail(ctx.session!.userId);
    return reportPage(input.domainId, input.days, input.cursor, input.limit, ctx.session!.userId);
  },
  report: async ({ input, ctx }) => {
    await requireMyMail(ctx.session!.userId);
    return reportDetail(input.id, ctx.session!.userId);
  },
};
