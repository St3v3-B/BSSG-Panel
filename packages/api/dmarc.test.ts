import { describe, expect, it } from "vitest";
import { dmarcAdvice, dmarcAuthorizationName, dmarcAuthorizationNeeded, dmarcDayKeys, dmarcHasRua, dmarcRecordValue, dmarcReportAddress, type DmarcAdviceInput } from "./dmarc-util";
import { createMock, mockSession } from "./mock";
import { buildRouter, createCallerFactory, type Ctx } from "./trpc-builder";

const ctx = (role: "admin" | "user"): Ctx => ({ session: mockSession(role), ip: "127.0.0.1", userAgent: "test", resHeaders: new Headers() });
const H = "mail.panel.test";

describe("dmarc-util", () => {
  it("rapportadres, record en autorisatie", () => {
    expect(dmarcReportAddress(H)).toBe("dmarc-reports@mail.panel.test");
    expect(dmarcReportAddress(null)).toBeNull();
    expect(dmarcRecordValue("klant.test", H)).toBe("v=DMARC1; p=none; rua=mailto:dmarc-reports@mail.panel.test");
    expect(dmarcRecordValue("klant.test", H, "quarantine", 50)).toBe("v=DMARC1; p=quarantine; pct=50; rua=mailto:dmarc-reports@mail.panel.test");
    expect(dmarcRecordValue("klant.test", null)).toBe("v=DMARC1; p=none; rua=mailto:dmarc@klant.test");
    expect(dmarcAuthorizationName("klant.test", H)).toBe("klant.test._report._dmarc.mail.panel.test");
    expect(dmarcAuthorizationNeeded("klant.test", H)).toBe(true);
    expect(dmarcAuthorizationNeeded("panel.test", H)).toBe(false);
    expect(dmarcAuthorizationNeeded("mail.panel.test", H)).toBe(false);
    expect(dmarcAuthorizationNeeded("xpanel.test", H)).toBe(true);
  });

  it("herkent het rapportadres in rua", () => {
    expect(dmarcHasRua(["v=DMARC1; p=none; rua=mailto:dmarc-reports@mail.panel.test"], H)).toBe(true);
    expect(dmarcHasRua(["v=DMARC1;p=reject;rua=mailto:a@klant.test,MAILTO:DMARC-REPORTS@MAIL.PANEL.TEST!10m"], H)).toBe(true);
    expect(dmarcHasRua(["v=DMARC1; p=none; rua=mailto:dmarc@klant.test"], H)).toBe(false);
    expect(dmarcHasRua(["v=DMARC1; p=none; ruf=mailto:dmarc-reports@mail.panel.test"], H)).toBe(false);
    expect(dmarcHasRua([], null)).toBe(false);
  });

  it("dagenreeks in UTC tot en met vandaag", () => {
    const k = dmarcDayKeys(7, new Date("2026-03-29T23:30:00Z"));
    expect(k).toHaveLength(7);
    expect(k[0]).toBe("2026-03-23");
    expect(k[6]).toBe("2026-03-29");
  });

  const base = (over: Partial<DmarcAdviceInput> = {}): DmarcAdviceInput => ({
    mailHostname: H,
    domain: "klant.test",
    policy: { p: "none", pct: null },
    totals: { reports: 30, messages: 1000, passed: 995, failed: 5, dkimAligned: 990, spfAligned: 980 },
    sources: [
      { ip: "203.0.113.10", messages: 980, passed: 980, failed: 0, dkimAligned: 975, spfAligned: 980 },
      { ip: "198.51.100.25", messages: 15, passed: 15, failed: 0, dkimAligned: 15, spfAligned: 0 },
      { ip: "192.0.2.66", messages: 5, passed: 0, failed: 5, dkimAligned: 0, spfAligned: 0 },
    ],
    coverageDays: 30,
    ruaConfigured: true,
    ...over,
  });
  const ids = (x: DmarcAdviceInput) => dmarcAdvice(x).map((a) => a.id);

  it("advies: p=none → quarantine als bijna alles slaagt over genoeg tijd", () => {
    const a = dmarcAdvice(base());
    expect(a.map((x) => x.id)).toEqual(["fix_sources", "forwarding", "to_quarantine"]);
    expect(a[0]!.params).toEqual({ ips: ["192.0.2.66"], messages: 5 });
    expect(a[1]!.params.ips).toEqual(["198.51.100.25"]);
    expect(a[2]!.params.record).toBe("v=DMARC1; p=quarantine; rua=mailto:dmarc-reports@mail.panel.test");
  });

  it("advies: te kort, te weinig of te veel fouten → beleid houden", () => {
    expect(ids(base({ coverageDays: 5 }))).toContain("keep_policy");
    expect(ids(base({ totals: { reports: 1, messages: 50, passed: 50, failed: 0, dkimAligned: 50, spfAligned: 50 }, sources: [] }))).toEqual(["keep_policy"]);
    const bad = dmarcAdvice(base({ totals: { reports: 30, messages: 1000, passed: 900, failed: 100, dkimAligned: 900, spfAligned: 900 } }));
    expect(bad.find((x) => x.id === "keep_policy")!.params.passPct).toBe(90);
  });

  it("advies: quarantine → reject, reject = goed, pct, rua ontbreekt, geen rapporten", () => {
    expect(ids(base({ policy: { p: "quarantine", pct: null } }))).toContain("to_reject");
    expect(ids(base({ policy: { p: "quarantine", pct: null }, coverageDays: 20 }))).toContain("keep_policy");
    expect(ids(base({ policy: { p: "reject", pct: null } }))).toContain("all_good");
    const pct = dmarcAdvice(base({ policy: { p: "quarantine", pct: 25 } })).find((x) => x.id === "pct_partial")!;
    expect(pct.params).toEqual({ pct: 25, record: "v=DMARC1; p=quarantine; rua=mailto:dmarc-reports@mail.panel.test" });
    expect(ids(base({ ruaConfigured: false, totals: { reports: 0, messages: 0, passed: 0, failed: 0, dkimAligned: 0, spfAligned: 0 }, sources: [] }))).toEqual(["rua_missing", "no_reports"]);
  });
});

describe("dmarc-mock via de echte router", () => {
  const mock = createMock();
  const admin = createCallerFactory(buildRouter(mock))(ctx("admin"));
  const user = createCallerFactory(buildRouter(mock))(ctx("user"));

  it("admin: overzicht, rapporten, detail, autorisaties", async () => {
    const all = await admin.mail.dmarc.overview({ domainId: null, days: 30 });
    expect(all.series).toHaveLength(30);
    expect(all.totals.messages).toBeGreaterThan(0);
    expect(all.advice).toEqual([]);
    const one = await admin.mail.dmarc.overview({ domainId: 1, days: 90 });
    expect(one.policy?.p).toBe("none");
    expect(one.record?.value).toContain("rua=mailto:dmarc-reports@mail.panel.test");
    expect(one.advice.map((a) => a.id)).toContain("fix_sources");
    expect(one.sources.map((s) => s.ip)).toContain("192.0.2.66");
    const p1 = await admin.mail.dmarc.reports({ domainId: 1, days: 30, limit: 10 });
    expect(p1.items).toHaveLength(10);
    const p2 = await admin.mail.dmarc.reports({ domainId: 1, days: 30, limit: 10, cursor: p1.nextCursor! });
    expect(p2.items[0]!.id).not.toBe(p1.items[0]!.id);
    const det = await admin.mail.dmarc.report({ id: p1.items[0]!.id });
    expect(det.records.length).toBeGreaterThan(0);
    const auth = await admin.mail.dmarc.authorizations();
    expect(auth.find((a) => a.domain === "blokgenoot.test")).toMatchObject({ needed: true, name: "blokgenoot.test._report._dmarc.mail.panel.test" });
    expect(auth.find((a) => a.domain === "panel.test")!.needed).toBe(false);
    expect((await admin.mail.dmarc.fetchNow()).messages).toBe(2);
  });

  it("klant: alleen eigen domeinen en rapporten", async () => {
    const o = await user.myMail.dmarc.overview({ domainId: 4, days: 30 });
    expect(o.policy?.p).toBe("quarantine");
    await expect(user.myMail.dmarc.overview({ domainId: 1, days: 30 })).rejects.toMatchObject({ code: "NOT_FOUND" });
    const own = await user.myMail.dmarc.reports({ domainId: 4, days: 7, limit: 5 });
    await user.myMail.dmarc.report({ id: own.items[0]!.id });
    const other = await admin.mail.dmarc.reports({ domainId: 1, days: 7, limit: 1 });
    await expect(user.myMail.dmarc.report({ id: other.items[0]!.id })).rejects.toMatchObject({ code: "NOT_FOUND", message: "DMARC_REPORT_NOT_FOUND" });
    await expect(user.mail.dmarc.overview({ domainId: null, days: 30 })).rejects.toMatchObject({ code: "FORBIDDEN" });
  });
});
