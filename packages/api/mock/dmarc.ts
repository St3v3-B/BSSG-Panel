/**
 * Mock voor mail.dmarc.* en myMail.dmarc.*: dagelijkse rapporten van drie rapporteurs over de laatste 75 dagen voor
 * panel.test (p=none, één vervalsende bron en een doorstuurder) en blokgenoot.test (van gebruiker 2, p=quarantine).
 * Alleen .test-domeinen en documentatie-IP's.
 */
import { TRPCError } from "@trpc/server";
import { dmarcAdvice, dmarcAuthorizationName, dmarcAuthorizationNeeded, dmarcDayKeys, dmarcRecordValue, dmarcReportAddress } from "../dmarc-util";
import type * as s from "../schemas";
import type { Implementation } from "../trpc-builder";

const D = 86_400_000;
const MAIL_HOSTNAME = "mail.panel.test";

interface MockDomainRef {
  id: number;
  domain: string;
  ownerUserId: number | null;
  verifiedAt: Date | null;
}

type Rep = s.DmarcReportDetail;

const REPORTERS = [
  { org: "Reporter One", email: "noreply-dmarc@reporter-one.test" },
  { org: "Mailbox Test Inc.", email: "dmarc@mailbox.test" },
  { org: "Ontvanger NL", email: "rua@ontvanger.test" },
];

/** Deterministisch pseudo-toeval, zodat screenshots en tests stabiel zijn. */
function rng(seed: number) {
  let x = seed;
  return () => {
    x = (x * 1103515245 + 12345) % 2147483648;
    return x / 2147483648;
  };
}

function record(ip: string, count: number, dkim: boolean, spf: boolean, domain: string, extra: Partial<s.DmarcRecordRow> = {}): s.DmarcRecordRow {
  return {
    sourceIp: ip,
    count,
    disposition: "none",
    dkimAligned: dkim,
    spfAligned: spf,
    headerFrom: domain,
    envelopeFrom: spf ? domain : "forwarder.test",
    dkimDomain: dkim ? domain : null,
    dkimSelector: dkim ? "dkim" : null,
    dkimResult: dkim ? "pass" : "none",
    spfDomain: spf ? domain : "forwarder.test",
    spfResult: spf ? "pass" : "fail",
    reasons: [],
    ...extra,
  };
}

function generate(domainId: number, domain: string, p: s.DmarcPolicy, seed: number, nextId: () => number): Rep[] {
  const r = rng(seed);
  const out: Rep[] = [];
  const today = Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth(), new Date().getUTCDate());
  for (let day = 75; day >= 1; day--) {
    const begin = new Date(today - day * D);
    REPORTERS.forEach((rep, i) => {
      if (r() < 0.15) return; // niet elke rapporteur elke dag
      const base = Math.round(20 + r() * 60) * (3 - i);
      const recs = [record("203.0.113.10", base, true, true, domain), record("2001:db8::10", Math.round(base / 4), true, true, domain)];
      if (r() < 0.5) recs.push(record("198.51.100.25", Math.round(1 + r() * 6), true, false, domain, { reasons: ["forwarded"] }));
      if (domainId === 1 && r() < 0.35) recs.push(record("192.0.2.66", Math.round(1 + r() * 9), false, false, domain, { disposition: p === "none" ? "none" : p, envelopeFrom: "spoof.test", spfDomain: "spoof.test", dkimResult: "fail", dkimDomain: "spoof.test" }));
      if (domainId === 1 && day < 20 && r() < 0.3) recs.push(record("198.51.100.140", Math.round(3 + r() * 12), false, true, domain, { spfAligned: false, spfResult: "softfail", envelopeFrom: "newsletter.test", spfDomain: "newsletter.test" }));
      const messages = recs.reduce((n, x) => n + x.count, 0);
      const passed = recs.filter((x) => x.dkimAligned || x.spfAligned).reduce((n, x) => n + x.count, 0);
      out.push({
        id: nextId(),
        domainId,
        domain,
        orgName: rep.org,
        orgEmail: rep.email,
        reportId: `${rep.org.split(" ")[0]!.toLowerCase()}-${domain}-${begin.toISOString().slice(0, 10)}`,
        beginAt: begin,
        endAt: new Date(begin.getTime() + D - 1000),
        policyP: p,
        policySp: null,
        policyAdkim: "r",
        policyAspf: "r",
        policyPct: 100,
        messages,
        passed,
        dkimAligned: recs.filter((x) => x.dkimAligned).reduce((n, x) => n + x.count, 0),
        spfAligned: recs.filter((x) => x.spfAligned).reduce((n, x) => n + x.count, 0),
        receivedAt: new Date(begin.getTime() + D + 3 * 3600_000),
        errors: [],
        records: recs.sort((a, b) => b.count - a.count),
        recordsTruncated: false,
      });
    });
  }
  return out;
}

const summary = (x: Rep): s.DmarcReportSummary => ({
  id: x.id,
  domainId: x.domainId,
  domain: x.domain,
  orgName: x.orgName,
  orgEmail: x.orgEmail,
  reportId: x.reportId,
  beginAt: x.beginAt,
  endAt: x.endAt,
  policyP: x.policyP,
  messages: x.messages,
  passed: x.passed,
  dkimAligned: x.dkimAligned,
  spfAligned: x.spfAligned,
  receivedAt: x.receivedAt,
});

/** Overzicht zoals de server het berekent (zelfde regels: zie apps/web/server/mail/dmarc.ts). */
export function dmarcOverviewOf(reps: Rep[], days: s.DmarcDays, domain: { id: number; domain: string } | null, mailHostname: string | null, now = new Date()): s.DmarcOverview {
  const since = now.getTime() - days * D;
  const inRange = reps.filter((r) => r.beginAt.getTime() >= since);
  const keys = dmarcDayKeys(days, now);
  const byDay = new Map(keys.map((k) => [k, { date: k, passed: 0, failed: 0, dkimAligned: 0, spfAligned: 0 }]));
  const sources = new Map<string, s.DmarcSource>();
  const reporters = new Map<string, s.DmarcReporter>();
  const totals = { reports: inRange.length, messages: 0, passed: 0, failed: 0, dkimAligned: 0, spfAligned: 0 };
  for (const r of inRange) {
    const d = byDay.get(r.beginAt.toISOString().slice(0, 10));
    if (d) {
      d.passed += r.passed;
      d.failed += r.messages - r.passed;
      d.dkimAligned += r.dkimAligned;
      d.spfAligned += r.spfAligned;
    }
    totals.messages += r.messages;
    totals.passed += r.passed;
    totals.dkimAligned += r.dkimAligned;
    totals.spfAligned += r.spfAligned;
    const o = reporters.get(r.orgName) ?? { orgName: r.orgName, reports: 0, messages: 0, passed: 0 };
    o.reports++;
    o.messages += r.messages;
    o.passed += r.passed;
    reporters.set(r.orgName, o);
    for (const x of r.records) {
      const src = sources.get(x.sourceIp) ?? { ip: x.sourceIp, messages: 0, passed: 0, failed: 0, dkimAligned: 0, spfAligned: 0 };
      src.messages += x.count;
      if (x.dkimAligned || x.spfAligned) src.passed += x.count;
      else src.failed += x.count;
      if (x.dkimAligned) src.dkimAligned += x.count;
      if (x.spfAligned) src.spfAligned += x.count;
      sources.set(x.sourceIp, src);
    }
  }
  totals.failed = totals.messages - totals.passed;
  const latest = [...inRange].sort((a, b) => b.beginAt.getTime() - a.beginAt.getTime())[0];
  const policy = domain && latest ? { p: latest.policyP, sp: latest.policySp, pct: latest.policyPct, adkim: latest.policyAdkim, aspf: latest.policyAspf } : null;
  const oldest = inRange.reduce((m, r) => Math.min(m, r.beginAt.getTime()), now.getTime());
  const srcList = [...sources.values()].sort((a, b) => b.messages - a.messages);
  return {
    reportAddress: dmarcReportAddress(mailHostname),
    domain,
    days,
    totals,
    series: [...byDay.values()],
    sources: srcList.slice(0, 10),
    reporters: [...reporters.values()].sort((a, b) => b.messages - a.messages).slice(0, 10),
    policy,
    record: domain && mailHostname ? { name: `_dmarc.${domain.domain}`, value: dmarcRecordValue(domain.domain, mailHostname, policy?.p ?? "none", policy?.pct ?? null) } : null,
    advice: domain ? dmarcAdvice({ mailHostname, domain: domain.domain, policy: policy ? { p: policy.p, pct: policy.pct } : null, totals, sources: srcList, coverageDays: Math.floor((now.getTime() - oldest) / D), ruaConfigured: true }) : [],
    lastReceivedAt: reps.reduce<Date | null>((m, r) => (!m || r.receivedAt > m ? r.receivedAt : m), null),
  };
}

export function createDmarcMock(d: { id: () => number; domains: () => MockDomainRef[] }): { mail: Implementation["mail"]["dmarc"]; myMail: Implementation["myMail"]["dmarc"] } {
  let reports: Rep[] = [...generate(1, "panel.test", "none", 7, d.id), ...generate(4, "blokgenoot.test", "quarantine", 11, d.id)];
  const notFound = (m: string): never => {
    throw new TRPCError({ code: "NOT_FOUND", message: m });
  };
  const domainOf = (id: number, userId: number | null) => {
    const x = d.domains().find((y) => y.id === id && (userId === null || y.ownerUserId === userId));
    return x ?? notFound("MAIL_DOMAIN_NOT_FOUND");
  };
  const page = (list: Rep[], cursor: number | undefined, limit: number): s.DmarcReportPage => {
    const sorted = [...list].sort((a, b) => b.beginAt.getTime() - a.beginAt.getTime() || b.id - a.id);
    const start = cursor === undefined ? 0 : sorted.findIndex((r) => r.id === cursor) + 1;
    const items = sorted.slice(start, start + limit);
    return { items: items.map(summary), nextCursor: start + limit < sorted.length ? (items.at(-1)?.id ?? null) : null };
  };
  const since = (days: number) => Date.now() - days * D;
  const detail = (id: number, userId: number | null): Rep => {
    const r = reports.find((x) => x.id === id) ?? notFound("DMARC_REPORT_NOT_FOUND");
    if (userId !== null && d.domains().find((x) => x.id === r.domainId)?.ownerUserId !== userId) notFound("DMARC_REPORT_NOT_FOUND");
    return { ...r, records: r.records.map((x) => ({ ...x, reasons: [...x.reasons] })), errors: [...r.errors] };
  };
  return {
    mail: {
      overview: ({ input }) => {
        const dom = input.domainId === null ? null : domainOf(input.domainId, null);
        return dmarcOverviewOf(dom ? reports.filter((r) => r.domainId === dom.id) : reports, input.days, dom ? { id: dom.id, domain: dom.domain } : null, MAIL_HOSTNAME);
      },
      reports: ({ input }) => page(reports.filter((r) => (input.domainId === null || r.domainId === input.domainId) && r.beginAt.getTime() >= since(input.days)), input.cursor, input.limit),
      report: ({ input }) => detail(input.id, null),
      authorizations: () =>
        d
          .domains()
          .filter((x) => x.verifiedAt)
          .map((x) => ({ domainId: x.id, domain: x.domain, name: dmarcAuthorizationName(x.domain, MAIL_HOSTNAME), value: "v=DMARC1" as const, needed: dmarcAuthorizationNeeded(x.domain, MAIL_HOSTNAME), status: x.id === 4 ? ("ok" as const) : dmarcAuthorizationNeeded(x.domain, MAIL_HOSTNAME) ? ("missing" as const) : ("unchecked" as const) })),
      fetchNow: () => {
        reports = [...reports];
        return { messages: 2, stored: 0, duplicates: 1, ignored: 1, invalid: 0 };
      },
    },
    myMail: {
      overview: ({ input, ctx }) => {
        const dom = domainOf(input.domainId, ctx.session!.userId);
        return dmarcOverviewOf(reports.filter((r) => r.domainId === dom.id), input.days, { id: dom.id, domain: dom.domain }, MAIL_HOSTNAME);
      },
      reports: ({ input, ctx }) => {
        const dom = domainOf(input.domainId, ctx.session!.userId);
        return page(reports.filter((r) => r.domainId === dom.id && r.beginAt.getTime() >= since(input.days)), input.cursor, input.limit);
      },
      report: ({ input, ctx }) => detail(input.id, ctx.session!.userId),
    },
  };
}
