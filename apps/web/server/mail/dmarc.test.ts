/**
 * mail.dmarc.* en myMail.dmarc.*: ophalen via een nep-daemon, opslaan (dedup, onbekende domeinen, ack pas na het
 * opslaan), opruimen na 180 dagen, overzicht/advies, paginering, detail en rechten. Echte Postgres (harness).
 */
import { eq } from "drizzle-orm";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { DaemonMailDmarcBatch } from "@panel/api";

type DaemonMailDmarcMessage = DaemonMailDmarcBatch["messages"][number];
import { getDb, schema } from "../db";
import { setDnsLookup, type DnsLookup } from "../lib/dns";
import type { RecordedRequest } from "../test/fake-daemon";
import { OWNER, useHarness, type TestUser } from "../test/harness";
import { dmarcTick, fetchDmarc, purgeDmarc, storeReport } from "./dmarc";

const h = useHarness({ env: { MAIL_HOSTNAME: "mail.panel.test", MAIL_PUBLIC_IPV4: "203.0.113.10" } });
let admin: TestUser, klant: TestUser, ander: TestUser;
let dPanel = 0, dKlant = 0, dUnverified = 0;
const D = 86_400_000;

const spool = { files: new Map<string, DaemonMailDmarcMessage>(), acked: [] as string[], status: 200 };

function override(r: RecordedRequest): { status: number; body?: unknown } | undefined {
  const path = r.path.split("?")[0]!;
  if (!path.startsWith("/api/mail/dmarc/")) return undefined;
  if (spool.status !== 200) return { status: spool.status, body: { error: spool.status === 409 ? "mail_not_running" : "unavailable", message: "x" } };
  if (r.method === "GET" && path === "/api/mail/dmarc/reports") {
    const limit = Number(new URLSearchParams(r.path.split("?")[1]).get("limit") ?? 20);
    const all = [...spool.files.keys()].sort();
    return { status: 200, body: { messages: all.slice(0, limit).map((k) => spool.files.get(k)), remaining: Math.max(0, all.length - limit) } };
  }
  if (r.method === "POST" && path === "/api/mail/dmarc/reports/ack") {
    for (const id of (r.body as { ids: string[] }).ids) {
      spool.acked.push(id);
      spool.files.delete(id);
    }
    return { status: 204 };
  }
  return { status: 404, body: { error: "not_found", message: "?" } };
}

const day = (daysAgo: number) => new Date(Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth(), new Date().getUTCDate()) - daysAgo * D);
function report(org: string, id: string, domain: string, daysAgo: number, recs: Array<[string, number, boolean, boolean]>, p = "none") {
  return {
    org_name: org,
    org_email: "noreply@reporter.test",
    report_id: id,
    begin: day(daysAgo).toISOString(),
    end: new Date(day(daysAgo).getTime() + D - 1000).toISOString(),
    domain,
    adkim: "r",
    aspf: "r",
    p,
    pct: 100,
    errors: [],
    records: recs.map(([ip, count, dkim, spf]) => ({ source_ip: ip, count, disposition: "none", dkim_aligned: dkim, spf_aligned: spf, header_from: domain, dkim_domain: dkim ? domain : "spoof.test", dkim_result: dkim ? "pass" : "fail", spf_domain: domain, spf_result: spf ? "pass" : "fail", reasons: [] })),
  };
}
const put = (id: string, reports: unknown[], error?: string) => spool.files.set(id, { id, reports, ...(error ? { error } : {}) } as DaemonMailDmarcMessage);

const zone: Record<string, string[]> = {};
const fakeDns: DnsLookup = { a: async () => [], aaaa: async () => [], cname: async () => [], ns: async () => [], srv: async () => [], mx: async () => [], txt: async (n) => zone[n] ?? [], ptr: async () => [] };

beforeAll(async () => {
  h.daemon.override = override;
  setDnsLookup(fakeDns);
  admin = await h.user({ discordId: OWNER, name: "eigenaar", admin: true, totp: true });
  klant = await h.user({ discordId: "280000000000000011", name: "klant" });
  ander = await h.user({ discordId: "280000000000000012", name: "ander" });
  const db = getDb();
  await db.insert(schema.mailUserQuotas).values([{ userId: klant.id, enabled: true, maxDomains: 2, maxMailboxes: 2, maxAliases: 2, maxStorageMb: 100 }, { userId: ander.id, enabled: true, maxDomains: 2, maxMailboxes: 2, maxAliases: 2, maxStorageMb: 100 }]);
  const rows = await db
    .insert(schema.mailDomains)
    .values([
      { domain: "panel.test", verifiedAt: new Date() },
      { domain: "klant.test", verifiedAt: new Date(), ownerUserId: klant.id, dnsLastCheck: { dmarc: { status: "ok", actual: ["v=DMARC1; p=none; rua=mailto:dmarc@klant.test"], value: "x" } } },
      { domain: "nogniet.test", ownerUserId: klant.id },
    ])
    .returning();
  [dPanel, dKlant, dUnverified] = rows.map((r) => r.id) as [number, number, number];
});

beforeEach(() => {
  spool.status = 200;
});

describe("ophalen en opslaan", () => {
  it("slaat geldige rapporten op, telt dubbele/onbekende/kapotte, en bevestigt pas daarna", async () => {
    put("1.A.1.eml", [report("Reporter One", "r1", "panel.test", 3, [["203.0.113.10", 90, true, true], ["198.51.100.25", 5, true, false], ["192.0.2.66", 5, false, false]])]);
    put("2.B.2.eml", [report("Reporter One", "r1", "panel.test", 3, [["203.0.113.10", 90, true, true]])]); // dubbel
    put("3.C.3.eml", [report("Reporter One", "r2", "vreemd.test", 3, [["203.0.113.10", 1, true, true]])]); // onbekend domein
    put("4.D.4.eml", [report("Reporter One", "r3", "nogniet.test", 3, [["203.0.113.10", 1, true, true]])]); // ongeverifieerd
    put("5.E.5.eml", [], "zip: 17 entries (max 16)");
    put("6.F.6.eml", [report("Mailbox Test", "m1", "klant.test", 2, [["203.0.113.10", 40, true, true], ["192.0.2.7", 10, false, false]], "quarantine"), report("Reporter One", "r4", "klant.test", 1, [["2001:db8::10", 50, true, true]], "quarantine")]);
    put("7.G.7.eml", [report("Reporter One", "old", "panel.test", 200, [["203.0.113.10", 1, true, true]])]); // ouder dan de bewaartermijn
    const r = await admin.api.mail.dmarc.fetchNow();
    expect(r).toEqual({ messages: 7, stored: 3, duplicates: 1, ignored: 3, invalid: 1 });
    expect(spool.files.size).toBe(0);
    expect(spool.acked).toHaveLength(7);
    const rows = await getDb().select().from(schema.mailDmarcReports);
    expect(rows.map((x) => x.reportId).sort()).toEqual(["m1", "r1", "r4"]);
    const r1 = rows.find((x) => x.reportId === "r1")!;
    expect(r1).toMatchObject({ domainId: dPanel, messages: 100, passed: 95, dkimAligned: 95, spfAligned: 90, policyP: "none" });
    expect(await getDb().select().from(schema.mailDmarcRecords).where(eq(schema.mailDmarcRecords.dmarcReportId, r1.id))).toHaveLength(3);
    expect((await getDb().select().from(schema.activityLog).where(eq(schema.activityLog.action, "admin.mail.dmarc.fetch"))).length).toBe(1);
  });

  it("meerdere rondes bij een volle spool; daemon onbereikbaar of mailstack uit", async () => {
    for (let i = 0; i < 60; i++) put(`${100 + i}.X.${i}.eml`, [report("Bulk", `b${i}`, "panel.test", 10, [["203.0.113.10", 1, true, true]])]);
    const r = await fetchDmarc();
    expect(r.stored).toBe(60);
    expect(spool.files.size).toBe(0);
    // Daemon onbereikbaar → nette fout.
    spool.status = 503;
    await expect(admin.api.mail.dmarc.fetchNow()).rejects.toBeTruthy();
    // Mailstack uit (409): de tik slaat stil over.
    spool.status = 409;
    await expect(dmarcTick(new Date(Date.now() + 10 * 60_000))).resolves.toBeUndefined();
  });

  it("storeReport negeert onzin", async () => {
    expect(await storeReport({ ...report("X", "bad", "panel.test", 1, []), begin: "geen datum" } as never)).toBe("ignored");
    expect(await storeReport(report("X", "future", "panel.test", -5, []) as never)).toBe("ignored");
  });

  it("ruimt rapporten ouder dan 180 dagen op", async () => {
    const [row] = await getDb().insert(schema.mailDmarcReports).values({ domainId: dPanel, domain: "panel.test", orgName: "Oud", reportId: "oud-1", beginAt: new Date(Date.now() - 200 * D), endAt: new Date(Date.now() - 199 * D), policyP: "none" }).returning();
    await getDb().insert(schema.mailDmarcRecords).values({ dmarcReportId: row!.id, sourceIp: "192.0.2.1", count: 1, disposition: "none", dkimAligned: true, spfAligned: true, headerFrom: "panel.test" });
    expect(await purgeDmarc()).toBe(1);
    expect(await getDb().select().from(schema.mailDmarcRecords).where(eq(schema.mailDmarcRecords.dmarcReportId, row!.id))).toHaveLength(0);
  });
});

describe("lezen", () => {
  it("admin-overzicht over alle domeinen en per domein met advies", async () => {
    const all = await admin.api.mail.dmarc.overview({ domainId: null, days: 30 });
    expect(all.reportAddress).toBe("dmarc-reports@mail.panel.test");
    expect(all.totals).toMatchObject({ reports: 63, messages: 260, passed: 245 });
    expect(all.series).toHaveLength(30);
    expect(all.series.reduce((n, d) => n + d.passed + d.failed, 0)).toBe(260);
    expect(all.sources[0]!.ip).toBe("203.0.113.10");
    expect(all.reporters.map((x) => x.orgName)).toEqual(["Reporter One", "Bulk", "Mailbox Test"]);
    expect(all.advice).toEqual([]);
    expect(all.record).toBeNull();

    const one = await admin.api.mail.dmarc.overview({ domainId: dPanel, days: 7 });
    expect(one.totals.messages).toBe(100);
    expect(one.policy).toMatchObject({ p: "none", pct: 100 });
    expect(one.record).toEqual({ name: "_dmarc.panel.test", value: "v=DMARC1; p=none; rua=mailto:dmarc-reports@mail.panel.test" });
    const ids = one.advice.map((a) => a.id);
    expect(ids).toEqual(["fix_sources", "forwarding", "keep_policy"]);
    expect(one.advice[0]!.params).toEqual({ ips: ["192.0.2.66"], messages: 5 });
    expect(one.advice[1]!.params).toEqual({ ips: ["198.51.100.25"], messages: 5 });
    expect(one.lastReceivedAt).toBeInstanceOf(Date);
  });

  it("klant: eigen domein, rua ontbreekt in het DNS-record; andermans domein/rapport → NOT_FOUND", async () => {
    const o = await klant.api.myMail.dmarc.overview({ domainId: dKlant, days: 30 });
    expect(o.totals).toMatchObject({ reports: 2, messages: 100, passed: 90, failed: 10 });
    expect(o.policy?.p).toBe("quarantine");
    expect(o.advice[0]!.id).toBe("rua_missing");
    expect(o.advice[0]!.params.record).toBe("v=DMARC1; p=quarantine; rua=mailto:dmarc-reports@mail.panel.test");
    await expect(klant.api.myMail.dmarc.overview({ domainId: dPanel, days: 30 })).rejects.toMatchObject({ code: "NOT_FOUND", message: "MAIL_DOMAIN_NOT_FOUND" });
    await expect(ander.api.myMail.dmarc.overview({ domainId: dKlant, days: 30 })).rejects.toMatchObject({ code: "NOT_FOUND" });
    const page = await klant.api.myMail.dmarc.reports({ domainId: dKlant, days: 30, limit: 1 });
    expect(page.items[0]!.reportId).toBe("r4"); // nieuwste eerst
    const next = await klant.api.myMail.dmarc.reports({ domainId: dKlant, days: 30, limit: 1, cursor: page.nextCursor! });
    expect(next.items[0]!.reportId).toBe("m1");
    expect(next.nextCursor).toBeNull();
    const det = await klant.api.myMail.dmarc.report({ id: next.items[0]!.id });
    expect(det.records.map((r) => [r.sourceIp, r.count])).toEqual([["203.0.113.10", 40], ["192.0.2.7", 10]]);
    expect(det.recordsTruncated).toBe(false);
    await expect(ander.api.myMail.dmarc.report({ id: det.id })).rejects.toMatchObject({ code: "NOT_FOUND", message: "DMARC_REPORT_NOT_FOUND" });
    const pr = await admin.api.mail.dmarc.reports({ domainId: dPanel, days: 7, limit: 5 });
    await expect(klant.api.myMail.dmarc.report({ id: pr.items[0]!.id })).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect(dUnverified).toBeGreaterThan(0);
  });

  it("admin-paginering over meer pagina's", async () => {
    const seen = new Set<number>();
    let cursor: number | undefined;
    for (let i = 0; i < 10; i++) {
      const p = await admin.api.mail.dmarc.reports({ domainId: null, days: 30, limit: 25, cursor });
      for (const x of p.items) seen.add(x.id);
      if (!p.nextCursor) break;
      cursor = p.nextCursor;
    }
    expect(seen.size).toBe(63);
  });

  it("autorisatierecords: live gecontroleerd, alleen voor geverifieerde domeinen buiten MAIL_HOSTNAME", async () => {
    zone["klant.test._report._dmarc.mail.panel.test"] = ["v=DMARC1"];
    const a = await admin.api.mail.dmarc.authorizations();
    expect(a.map((x) => [x.domain, x.needed, x.status])).toEqual([
      ["klant.test", true, "ok"],
      ["panel.test", false, "unchecked"],
    ]);
  });

  it("rechten: klant kan niet bij mail.dmarc.*, anoniem niet bij myMail.dmarc.*", async () => {
    await expect(klant.api.mail.dmarc.overview({ domainId: null, days: 30 })).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(klant.api.mail.dmarc.fetchNow()).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect((await h.anon()).myMail.dmarc.overview({ domainId: dKlant, days: 30 })).rejects.toMatchObject({ code: "UNAUTHORIZED" });
    const geenMail = await h.user({ discordId: "280000000000000013", name: "zonder" });
    await expect(geenMail.api.myMail.dmarc.overview({ domainId: dKlant, days: 30 })).rejects.toMatchObject({ code: "FORBIDDEN", message: "MAIL_NOT_ENABLED" });
  });
});
