/**
 * Mailrecords automatisch zetten (mail/dns-auto.ts, docs/mail.md "Records worden automatisch gezet"), met een echte
 * PowerDNS (test/docker-dns.ts), een nep-daemon voor /api/mail/* en een nep-Cloudflare (test/fake-cloudflare.ts):
 * aanzetten zet de host-records en die van bestaande maildomeinen op de eigen DNS; een maildomein in een Cloudflare-zone
 * krijgt zijn records daar, een botsende MX wordt gemeld en op verzoek vervangen; DKIM-rotatie werkt het record bij;
 * verwijderen en uitzetten halen alleen de records van het panel weg. Alleen .test-namen en documentatie-IP's.
 */
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { getDb, schema } from "../db";
import { encrypt } from "../lib/crypto";
import { setDnsLookup, type DnsLookup } from "../lib/dns";
import { startDnsStack, type DnsStack } from "../test/docker-dns";
import { startFakeCloudflare, type FakeCloudflare } from "../test/fake-cloudflare";
import type { RecordedRequest } from "../test/fake-daemon";
import { OWNER, useHarness, type TestUser } from "../test/harness";

const CF_TOKEN = "cf-mail-dns-auto-token";
let st: DnsStack;
let cf: FakeCloudflare;
const env: Record<string, string> = {};
beforeAll(async () => {
  st = await startDnsStack();
  Object.assign(env, {
    NODE_PUBLIC_IP: "192.0.2.10",
    MAIL_HOSTNAME: "mail.post.test",
    MAIL_PUBLIC_IPV4: "192.0.2.25",
    MAIL_PUBLIC_IPV6: "2001:db8::25",
    MAIL_DB_PASSWORD: "mail-reader-dns-auto-0123456789",
    PDNS_API_URL: st.apiUrl,
    PDNS_API_KEY: st.apiKey,
    PDNS_DB_PASSWORD: "pdnspdnspdnspdnspdns1234",
    DNS_PRIMARY_HOSTNAME: "ns1.post.test",
    DNS_PRIMARY_IPV4: "192.0.2.53",
  });
}, 180_000);
const h = useHarness({ env });
afterAll(async () => {
  setDnsLookup(null);
  await cf?.stop();
  await st?.stop();
});

// Nep-daemon: systeemcheck groen, mail aan/uit, DKIM.
const daemon = { enabled: false, dkim: new Map<string, string>() };
const ALL = ["outbound_25", "inbound_ports", "ptr", "fcrdns", "helo", "blacklists", "certificate", "ports_free", "clock", "disk"];
function override(r: RecordedRequest): { status: number; body?: unknown } | undefined {
  const path = r.path.split("?")[0]!;
  if (path.startsWith("/api/pdns/")) return { status: 204 };
  if (!path.startsWith("/api/mail/")) return undefined;
  const b = (r.body ?? {}) as Record<string, unknown>;
  if (r.method === "POST" && path === "/api/mail/checks") return { status: 200, body: { checked_at: new Date().toISOString(), checks: ALL.map((id) => ({ id, ok: true, required: true, detail: "ok" })) } };
  if (r.method === "GET" && path === "/api/mail/status") return { status: 200, body: { enabled: daemon.enabled, containers: [], queue: null } };
  if (r.method === "POST" && path === "/api/mail/enable") return (daemon.enabled = true), { status: 204 };
  if (r.method === "POST" && path === "/api/mail/disable") return (daemon.enabled = false), { status: 204 };
  const dk = /^\/api\/mail\/dkim\/([^/]+)$/.exec(path);
  if (dk && r.method === "PUT") return daemon.dkim.set(decodeURIComponent(dk[1]!), String(b.selector)), { status: 204 };
  if (dk && r.method === "DELETE") return daemon.dkim.delete(decodeURIComponent(dk[1]!)), { status: 204 };
  return { status: 204 };
}
const noDns: DnsLookup = { a: async () => [], aaaa: async () => [], cname: async () => [], ns: async () => [], srv: async () => [], txt: async () => [], mx: async () => [], ptr: async () => [] };

let admin: TestUser;
let hostZone = 0;
let klantZone = 0;
let klant = 0;
let cfDomain = 0;

const rrsets = async (zoneId: number) => (await admin.api.dns.zones.get({ id: zoneId })).rrsets;
const vals = async (zoneId: number, name: string, type: string) => ((await rrsets(zoneId)).find((r) => r.name === name && r.type === type)?.values ?? []).map((v) => v.value);
const cfOf = (name: string, type?: string) => cf.records.filter((r) => r.zone === "zcf" && r.name === name && (!type || r.type === type));

beforeAll(async () => {
  h.daemon.override = override;
  setDnsLookup(noDns);
  cf = await startFakeCloudflare(CF_TOKEN);
  admin = await h.user({ discordId: OWNER, name: "eigenaar", admin: true, totp: true });
  await admin.api.admin.dnsServer.setEnabled({ enabled: true });
  hostZone = (await admin.api.dns.zones.create({ name: "post.test", ownerUserId: admin.id })).id;
  klantZone = (await admin.api.dns.zones.create({ name: "klant.test", ownerUserId: admin.id })).id;
  await getDb().insert(schema.dnsProviders).values({ type: "cloudflare", name: "cf", apiTokenEnc: encrypt(CF_TOKEN), zones: [{ id: "zcf", name: "cf.test" }] });
  // Eigen records van de gebruiker in Cloudflare: een MX naar een andere provider, een verificatie-TXT, en een
  // TLS-RPT-record dat al precies goed staat (wordt overgenomen, niet verwijderd).
  cf.records.push({ id: "userMx", zone: "zcf", type: "MX", name: "cf.test", content: "mx.elders.test", priority: 10 });
  cf.records.push({ id: "userTxt", zone: "zcf", type: "TXT", name: "cf.test", content: "google-site-verification=abc" });
  cf.records.push({ id: "userTlsrpt", zone: "zcf", type: "TXT", name: "_smtp._tls.cf.test", content: "v=TLSRPTv1; rua=mailto:tls-reports@mail.post.test" });
}, 180_000);

describe("aanzetten", () => {
  it("mail uit: een nieuw maildomein krijgt nog geen records", async () => {
    const off = await admin.api.mail.disable({ removeDns: true });
    expect(off.ok).toBe(true);
    klant = (await admin.api.mail.domains.create({ domain: "klant.test", postmasterTo: "info@elders.test", description: null, maxMailboxes: 0, maxQuotaMb: 0, firstMailbox: null })).id;
    expect(await vals(klantZone, "@", "MX")).toEqual([]);
    expect(await vals(hostZone, "mail", "A")).toEqual([]);
    const v = await admin.api.mail.domains.dnsRecords({ id: klant });
    expect(v.auto?.via).toBe("off");
  });

  it("aanzetten: host-A/AAAA/SPF, DMARC-autorisatie en de volledige set van het bestaande domein op de eigen DNS", async () => {
    await admin.api.mail.checks.run();
    const r = await admin.api.mail.enable();
    expect(r.ok).toBe(true);
    expect(r.dns.set).toBeGreaterThan(10);
    expect(r.dns.ptr).toEqual({ name: "192.0.2.25", value: "mail.post.test" });
    expect(r.dns.domains).toBe(1);
    expect(await vals(hostZone, "mail", "A")).toEqual(["192.0.2.25"]);
    expect(await vals(hostZone, "mail", "AAAA")).toEqual(["2001:db8::25"]);
    expect(await vals(hostZone, "mail", "TXT")).toContain("v=spf1 a -all");
    expect(await vals(hostZone, "klant.test._report._dmarc.mail", "TXT")).toEqual(["v=DMARC1"]);
    expect(await vals(klantZone, "@", "MX")).toEqual(["10 mail.post.test"]);
    expect(await vals(klantZone, "@", "TXT")).toContain("v=spf1 mx -all");
    expect((await vals(klantZone, "dkim._domainkey", "TXT"))[0]).toMatch(/^v=DKIM1;/);
    expect((await vals(klantZone, "_dmarc", "TXT"))[0]).toMatch(/^v=DMARC1;/);
    expect((await vals(klantZone, "_mta-sts", "TXT"))[0]).toMatch(/^v=STSv1;/);
    expect(await vals(klantZone, "mta-sts", "CNAME")).toEqual(["mail.post.test"]);
    expect((await vals(klantZone, "_smtp._tls", "TXT"))[0]).toMatch(/^v=TLSRPTv1;/);
    expect(await vals(klantZone, "autoconfig", "CNAME")).toEqual(["mail.post.test"]);
    expect(await vals(klantZone, "_imaps._tcp", "SRV")).toEqual(["0 1 993 mail.post.test"]);
    expect(await vals(klantZone, "_submissions._tcp", "SRV")).toEqual(["0 1 465 mail.post.test"]);
  });

  it("status: per record via eigen DNS, samenvatting en host-records met PTR bij de hoster", async () => {
    const v = await admin.api.mail.domains.dnsRecords({ id: klant });
    expect(v.auto).toMatchObject({ via: "own_dns", zone: "klant.test", manual: 0, conflicts: [] });
    expect(v.records.find((r) => r.id === "mx")).toMatchObject({ via: "own_dns" });
    expect(v.records.find((r) => r.id === "ptr")).toMatchObject({ via: "manual", where: "hosting" });
    const host = await admin.api.mail.dns.get();
    expect(host.active).toBe(true);
    expect(host.auto).toMatchObject({ via: "own_dns", zone: "post.test" });
    expect(host.records.map((r) => r.id)).toEqual(["a", "aaaa", "host_spf", "dmarc_auth", "ptr"]);
    expect(host.records.find((r) => r.id === "ptr")).toMatchObject({ name: "192.0.2.25", value: "mail.post.test", where: "hosting" });
    const checked = await admin.api.mail.dns.check();
    expect(checked.checkedAt).not.toBeNull();
    expect(checked.records.find((r) => r.id === "a")!.status).toBe("missing");
  });

  it("DKIM-rotatie op de eigen DNS werkt het record bij", async () => {
    const r = await admin.api.mail.domains.rotateDkim({ id: klant, selector: "nieuw" });
    expect(r.records.find((x) => x.id === "dkim")!.name).toBe("nieuw._domainkey.klant.test");
    expect((await vals(klantZone, "nieuw._domainkey", "TXT"))[0]).toMatch(/^v=DKIM1;/);
    expect(await vals(klantZone, "dkim._domainkey", "TXT")).toEqual([]);
  });
});

describe("Cloudflare", () => {
  it("maildomein in een Cloudflare-zone: records daar, zonder proxy; botsende MX gemeld, eigen records ongemoeid", async () => {
    cfDomain = (await admin.api.mail.domains.create({ domain: "cf.test", postmasterTo: "info@elders.test", description: null, maxMailboxes: 0, maxQuotaMb: 0, firstMailbox: null })).id;
    // Gezet: SPF, DKIM, DMARC, MTA-STS, autoconfig, SRV; niet de MX (botsing).
    expect(cfOf("cf.test", "MX").map((r) => r.content)).toEqual(["mx.elders.test"]);
    expect(cfOf("cf.test", "TXT").map((r) => r.content).sort()).toEqual(["google-site-verification=abc", "v=spf1 mx -all"]);
    expect(cfOf("dkim._domainkey.cf.test", "TXT")[0]!.content).toMatch(/^v=DKIM1;/);
    expect(cfOf("_dmarc.cf.test", "TXT")).toHaveLength(1);
    expect(cfOf("autoconfig.cf.test", "CNAME")[0]).toMatchObject({ content: "mail.post.test", proxied: false });
    expect(cfOf("_imaps._tcp.cf.test", "SRV")[0]!.data).toEqual({ priority: 0, weight: 1, port: 993, target: "mail.post.test" });
    // Het TLS-RPT-record stond er al precies zo: overgenomen, niet dubbel.
    expect(cfOf("_smtp._tls.cf.test")).toHaveLength(1);
    const v = await admin.api.mail.domains.dnsRecords({ id: cfDomain });
    expect(v.auto).toMatchObject({ via: "cloudflare", zone: "cf.test", canReplace: true, conflicts: [{ name: "cf.test", type: "MX", wanted: ["10 mail.post.test"], found: ["10 mx.elders.test"] }] });
    expect(v.records.find((r) => r.id === "mx")).toMatchObject({ via: "cloudflare", conflict: true });
    expect(v.records.find((r) => r.id === "spf")).toMatchObject({ via: "cloudflare" });
    // De DMARC-autorisatie voor cf.test staat in de zone van de mailserver (eigen DNS).
    expect(await vals(hostZone, "cf.test._report._dmarc.mail", "TXT")).toEqual(["v=DMARC1"]);
  });

  it("opnieuw zetten is idempotent en overschrijft de botsing niet", async () => {
    const before = cf.writes();
    await admin.api.mail.domains.syncDns({ id: cfDomain });
    expect(cf.writes()).toBe(before);
    expect(cfOf("cf.test", "MX").map((r) => r.content)).toEqual(["mx.elders.test"]);
  });

  it("vervangen: de oude MX weg, die van het panel erin; andere eigen records blijven", async () => {
    const v = await admin.api.mail.domains.replaceDnsConflicts({ id: cfDomain });
    expect(cfOf("cf.test", "MX").map((r) => [r.content, r.priority])).toEqual([["mail.post.test", 10]]);
    expect(cf.records.some((r) => r.id === "userTxt")).toBe(true);
    expect(v.auto?.conflicts).toEqual([]);
    const [log] = await getDb().select().from(schema.activityLog).where(eq(schema.activityLog.action, "admin.mail.domain.dns_replace"));
    expect(log?.metadata).toMatchObject({ domain: "cf.test", via: "cloudflare", removed: [{ name: "cf.test", type: "MX", value: "10 mx.elders.test" }] });
  });

  it("DKIM-rotatie werkt het record in Cloudflare bij", async () => {
    await admin.api.mail.domains.rotateDkim({ id: cfDomain, selector: "rot2" });
    expect(cfOf("dkim._domainkey.cf.test")).toEqual([]);
    expect(cfOf("rot2._domainkey.cf.test", "TXT")[0]!.content).toMatch(/^v=DKIM1;/);
  });

  it("Cloudflare onbereikbaar: fout in de status, niets kapot", async () => {
    cf.failNext(1);
    await admin.api.mail.domains.syncDns({ id: cfDomain });
    expect((await admin.api.mail.domains.dnsRecords({ id: cfDomain })).auto?.error).toMatch(/CLOUDFLARE_ERROR/);
    await admin.api.mail.domains.syncDns({ id: cfDomain });
    expect((await admin.api.mail.domains.dnsRecords({ id: cfDomain })).auto?.error).toBeNull();
  });

  it("verwijderen haalt alleen de records van het panel weg (ook niet het overgenomen record)", async () => {
    await admin.api.mail.domains.delete({ id: cfDomain });
    expect(cf.records.filter((r) => r.zone === "zcf").map((r) => r.id).sort()).toEqual(["userTlsrpt", "userTxt"]);
    expect(await getDb().select().from(schema.mailCloudflareRecords).where(eq(schema.mailCloudflareRecords.domain, "cf.test"))).toEqual([]);
    // De DMARC-autorisatie voor cf.test is ook weg.
    expect(await vals(hostZone, "cf.test._report._dmarc.mail", "TXT")).toEqual([]);
  });
});

describe("uitzetten", () => {
  it("removeDns: de mailrecords van het panel weg (eigen DNS), eigen records blijven; daarna zet het panel niets meer", async () => {
    await admin.api.dns.records.set({ zoneId: klantZone, name: "eigen", type: "TXT", ttl: 300, values: ["blijft=staan"], previous: null });
    const r = await admin.api.mail.disable({ removeDns: true });
    expect(r.dnsRemoved).toBeGreaterThan(10);
    expect(await vals(klantZone, "@", "MX")).toEqual([]);
    expect(await vals(klantZone, "eigen", "TXT")).toEqual(["blijft=staan"]);
    expect(await vals(hostZone, "mail", "A")).toEqual([]);
    expect(await getDb().select().from(schema.dnsManagedRecords).where(and(eq(schema.dnsManagedRecords.source, "mail"), eq(schema.dnsManagedRecords.adopted, false)))).toEqual([]);
    expect((await admin.api.mail.dns.get()).active).toBe(false);
    // Een wijziging aan het domein zet ze niet terug.
    await admin.api.mail.domains.setMtaSts({ id: klant, mode: "enforce" });
    expect(await vals(klantZone, "@", "MX")).toEqual([]);
  });

  it("weer aanzetten zet alles terug", async () => {
    await admin.api.mail.enable();
    expect(await vals(klantZone, "@", "MX")).toEqual(["10 mail.post.test"]);
    expect(await vals(hostZone, "mail", "A")).toEqual(["192.0.2.25"]);
  });

  it("zonder removeDns blijven de records staan", async () => {
    const r = await admin.api.mail.disable({ removeDns: false });
    expect(r.dnsRemoved).toBe(0);
    expect(await vals(klantZone, "@", "MX")).toEqual(["10 mail.post.test"]);
  });
});
