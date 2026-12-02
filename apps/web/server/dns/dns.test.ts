/**
 * Eigen DNS met een echte PowerDNS + dnsdist (test/docker-dns.ts): aanzetten, zones (verificatie, rechten), records,
 * panelrecords en conflicten, import/export, DNSSEC, de controle, ACME DNS-01 via het panel en het contract met de
 * secundaires (dns_nameservers, TSIG, ACL). Nep-publieke DNS (setDnsLookup) en alleen .test-namen / documentatie-IP's.
 */
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { getDb, schema } from "../db";
import { domainVerifyValue } from "../domain-verify";
import { setDnsLookup, type DnsLookup } from "../lib/dns";
import { axfr, query } from "../lib/dnswire";
import { relayHosts } from "../relay";
import { startDnsStack, type DnsStack } from "../test/docker-dns";
import { OWNER, useHarness, type TestUser } from "../test/harness";
import { acmeToken } from "./acme";
import { acmeDnsRoute } from "./acme-route";
import { setCheckOverrides } from "./check";
import { listNameservers, nameserversChanged, setTsigForNode, upsertNameserver } from "../dns-nameservers";
import { PdnsClient } from "./pdns";
import { resetDnsCache } from "./state";
import { dnsTouch } from "./zones";

let st: DnsStack;
const env: Record<string, string> = {};
beforeAll(async () => {
  st = await startDnsStack();
  Object.assign(env, {
    NODE_PUBLIC_IP: "192.0.2.10",
    PDNS_API_URL: st.apiUrl,
    PDNS_API_KEY: st.apiKey,
    PDNS_DB_PASSWORD: "pdnspdnspdnspdnspdns1234",
    DNS_PRIMARY_HOSTNAME: "ns1.panel.test",
    DNS_PRIMARY_IPV4: "192.0.2.53",
    ACME_DNS_URL_LOCAL: "http://panel-web:3000/api/remote/acme-dns",
  });
}, 180_000);
const h = useHarness({ env });
afterAll(async () => {
  setDnsLookup(null);
  setCheckOverrides(null);
  await st?.stop();
});

const txt: Record<string, string[]> = {};
const nsOf: Record<string, string[]> = {};
const fakeDns: DnsLookup = { a: async () => [], aaaa: async () => [], cname: async () => [], ns: async (n) => nsOf[n] ?? [], srv: async () => [], txt: async (n) => txt[n] ?? [] };
const ask = (name: string, type: string, o: { tcp?: boolean; dnssec?: boolean } = {}) => query("127.0.0.1", name, type, { port: st.udpPort, tcpPort: st.tcpPort, timeoutMs: 3000, ...o });
const limits = { cpuPct: 100, ramMb: 256, swapMb: 0, diskMb: 1024 };
const addDomain = (uuid: string, hostname: string, o: Record<string, unknown> = {}) => ({ uuid, hostname, protocol: "http" as const, targetPort: null, redirectTo: null, wildcard: false, dnsProviderId: null, ...o });

let admin: TestUser, alice: TestUser, bob: TestUser, sub: TestUser, mailer: TestUser;
let site = "";
let zoneId = 0;
const ZONE = "klant.test";

beforeAll(async () => {
  setDnsLookup(fakeDns);
  setCheckOverrides({ target: (ns) => (ns.hostname === "ns1.panel.test" ? { host: "127.0.0.1", port: st.udpPort, tcpPort: st.tcpPort } : null), dsAtParent: async () => [] });
  h.daemon.override = (r) => (r.path.startsWith("/api/pdns/") ? { status: 204 } : undefined);
  admin = await h.user({ discordId: OWNER, name: "eigenaar", admin: true, totp: true });
  alice = await h.user({ discordId: "296000000000000001", name: "alice" });
  bob = await h.user({ discordId: "296000000000000002", name: "bob" });
  sub = await h.user({ discordId: "296000000000000003", name: "beheerder" });
  mailer = await h.user({ discordId: "296000000000000004", name: "mailer" });
  site = (await admin.api.admin.servers.create({ name: "Site", ownerId: alice.id, nodeId: h.localNodeId, templateId: await h.templateId("testweb"), limits, allocationIds: [], variables: {}, startOnInstall: false })).uuid;
  await alice.api.subusers.invite({ uuid: site, who: sub.discordId, permissions: ["domain.manage"] });
  // Toegang tot eigen DNS (standaard: alleen met toestemming; zie access.test.ts).
  for (const u of [alice, bob]) await admin.api.admin.users.setDnsZones({ id: u.id, maxZones: 10 });
}, 180_000);

describe("aanzetten (admin.dnsServer)", () => {
  it("uit: dns.status zegt uit, de rest DNS_DISABLED; een gewone gebruiker kan niet aanzetten", async () => {
    expect(await alice.api.dns.status()).toEqual({ enabled: false, nameservers: [], access: null });
    await expect(alice.api.dns.zones.list()).rejects.toMatchObject({ code: "PRECONDITION_FAILED", message: "DNS_DISABLED" });
    await expect(alice.api.admin.dnsServer.setEnabled({ enabled: true })).rejects.toMatchObject({ code: "FORBIDDEN" });
  });

  it("aan: database pdns, daemon start het profiel, primaire in dns_nameservers, catalog zone", async () => {
    const s = await admin.api.admin.dnsServer.setEnabled({ enabled: true });
    expect(h.daemon.requests.some((r) => r.method === "POST" && r.path === "/api/pdns/enable")).toBe(true);
    expect(s).toMatchObject({ enabled: true, configured: true, reachable: true, primaryHostname: "ns1.panel.test", catalogZone: "catalog.invalid" });
    expect(s.version).toMatch(/^5\./);
    expect(s.nameservers).toEqual([expect.objectContaining({ hostname: "ns1.panel.test", ipv4: "192.0.2.53", role: "primary", enabled: true, nodeId: null })]);
    // De database pdns staat ook op de Postgres van het panel (eigen gebruiker).
    const r = (await getDb().execute(sql`select rolsuper from pg_roles where rolname = 'pdns'`)) as unknown as Array<{ rolsuper: boolean }>;
    expect(r[0]?.rolsuper).toBe(false);
    const api = new PdnsClient(st.apiUrl, st.apiKey);
    expect((await api.getZone("catalog.invalid", false))?.kind).toBe("Producer");
    expect((await alice.api.dns.status()).nameservers.map((n) => n.hostname)).toEqual(["ns1.panel.test"]);
  });
});

describe("zones", () => {
  it("zonder bewijs: pending_verification, niet op de nameservers; daarna verify met het TXT-record", async () => {
    const z = await alice.api.dns.zones.create({ name: "Klant.Test", ownerUserId: null });
    zoneId = z.id;
    expect(z).toMatchObject({ name: ZONE, status: "pending_verification", role: "owner", dnssec: true, defaultTtl: 60, rrsets: [], serial: null });
    expect(z.verification).toMatchObject({ name: `_bssg-verify.${ZONE}`, value: domainVerifyValue(alice.id), status: "missing" });
    expect((await ask(ZONE, "SOA")).rcode).toBe("REFUSED");
    // Een ander kan hem niet zien, en niet claimen zonder bewijs.
    await expect(bob.api.dns.zones.get({ id: z.id })).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(bob.api.dns.zones.create({ name: ZONE, ownerUserId: null })).rejects.toMatchObject({ code: "CONFLICT", message: "DNS_ZONE_TAKEN" });
    await expect(alice.api.dns.zones.verify({ id: z.id, force: true })).rejects.toMatchObject({ code: "FORBIDDEN", message: "ADMIN_ONLY" });
    txt[`_bssg-verify.${ZONE}`] = [domainVerifyValue(alice.id)];
    const v = await alice.api.dns.zones.verify({ id: z.id, force: false });
    expect(v.status).toBe("active");
    expect(v.serial).toBeGreaterThan(0);
    expect(v.nameservers.map((n) => n.hostname)).toEqual(["ns1.panel.test"]);
    expect(v.permissions).toEqual({ records: true, mailRecords: true, manage: true, delete: true, share: true, export: true });
  });

  it("panelrecords: NS, CAA, verificatie-TXT; SOA met negative TTL 60; beheerd en niet bewerkbaar", async () => {
    const z = await alice.api.dns.zones.get({ id: zoneId });
    const rr = (n: string, t: string) => z.rrsets.find((r) => r.name === n && r.type === t);
    expect(rr("@", "NS")!.values).toEqual([{ value: "ns1.panel.test", managed: { source: "ns", ref: "ns1.panel.test" } }]);
    expect(rr("@", "NS")!.editable).toBe(false);
    expect(rr("@", "CAA")!.values.map((v) => v.value).sort()).toEqual(['0 issue "letsencrypt.org"', '0 issuewild "letsencrypt.org"']);
    expect(rr("_bssg-verify", "TXT")!.values).toEqual([{ value: domainVerifyValue(alice.id), managed: { source: "verify", ref: null } }]);
    const soa = await ask(ZONE, "SOA");
    expect(soa.authoritative).toBe(true);
    expect(soa.answers[0]!.content).toMatch(/^ns1\.panel\.test\. hostmaster\.panel\.test\. \d+ 10800 3600 604800 60$/);
    expect(z.negativeTtl).toBe(60);
    // Zelfde zone in de catalog.
    const api = new PdnsClient(st.apiUrl, st.apiKey);
    expect((await api.getZone(ZONE, false))?.catalog).toBe("catalog.invalid.");
    expect((await api.getZone(ZONE, false))?.kind).toMatch(/^(Master|Primary)$/);
  });

  it("nieuw record (testing.<zone>): binnen seconden via de primaire te resolven, TTL 60, serial omhoog", async () => {
    const before = (await alice.api.dns.zones.get({ id: zoneId })).serial!;
    const nx = await ask(`testing.${ZONE}`, "A");
    expect(nx.rcode).toBe("NXDOMAIN");
    const t0 = Date.now();
    const z = await alice.api.dns.records.set({ zoneId, name: "testing", type: "A", ttl: 60, values: ["192.0.2.77"], previous: null });
    let a = await ask(`testing.${ZONE}`, "A");
    while (!a.answers.length && Date.now() - t0 < 5000) {
      await new Promise((r) => setTimeout(r, 200));
      a = await ask(`testing.${ZONE}`, "A");
    }
    expect(a.answers).toEqual([{ name: `testing.${ZONE}.`, type: "A", ttl: 60, content: "192.0.2.77" }]);
    expect(Date.now() - t0).toBeLessThan(5000);
    expect(z.serial!).toBeGreaterThan(before);
  });

  it("validatie: ongeldige waarden, CNAME op de apex, NS op de apex", async () => {
    await expect(alice.api.dns.records.set({ zoneId, name: "x", type: "A", ttl: 60, values: ["999.1.1.1"], previous: null })).rejects.toMatchObject({ code: "BAD_REQUEST", message: "DNS_RECORD_INVALID: invalid_ipv4@0" });
    await expect(alice.api.dns.records.set({ zoneId, name: "@", type: "CNAME", ttl: 60, values: ["x.test"], previous: null })).rejects.toMatchObject({ message: "DNS_RECORD_INVALID: cname_at_apex" });
    await expect(alice.api.dns.records.set({ zoneId, name: "@", type: "NS", ttl: 60, values: ["ns.other.test"], previous: null })).rejects.toMatchObject({ message: "DNS_RECORD_INVALID: ns_at_apex" });
    await expect(alice.api.dns.records.set({ zoneId, name: "x.other.test.", type: "A", ttl: 60, values: ["192.0.2.1"], previous: null })).rejects.toMatchObject({ message: "DNS_RECORD_INVALID: invalid_name" });
  });

  it("alle typen: MX, TXT, SRV, CAA (samengevoegd met die van het panel), NS-subdelegatie, ALIAS, AAAA; hernoemen", async () => {
    const set = (name: string, type: "A" | "AAAA" | "CNAME" | "MX" | "TXT" | "SRV" | "CAA" | "NS" | "ALIAS", values: string[], ttl = 300) => alice.api.dns.records.set({ zoneId, name, type, ttl, values, previous: null });
    await set("@", "MX", ["10 mx.other.test"]);
    await set("@", "TXT", ["google-site-verification=abc", "v=spf1 include:other.test -all"]);
    await set("_sip._tcp", "SRV", ["10 5 5060 sip.other.test"]);
    await set("@", "CAA", ['0 issue "sectigo.com"']);
    await set("sub", "NS", ["ns1.other.test", "ns2.other.test"], 3600);
    await set("@", "ALIAS", ["lb.other.test"]);
    await set("v6", "AAAA", ["2001:db8::5"]);
    await set("blog", "CNAME", ["host.other.test"]);
    const z = await alice.api.dns.records.set({ zoneId, name: "blog2", type: "CNAME", ttl: 300, values: ["host.other.test"], previous: { name: "blog", type: "CNAME" } });
    const rr = (n: string, t: string) => z.rrsets.find((r) => r.name === n && r.type === t);
    expect(rr("blog", "CNAME")).toBeUndefined();
    expect(rr("blog2", "CNAME")!.values[0]!.value).toBe("host.other.test");
    expect(rr("@", "CAA")!.values.map((v) => [v.value, v.managed?.source ?? null]).sort()).toEqual([['0 issue "letsencrypt.org"', "caa"], ['0 issue "sectigo.com"', null], ['0 issuewild "letsencrypt.org"', "caa"]]);
    expect((await ask(`sub.${ZONE}`, "NS")).authorities.map((a) => a.content).sort()).toEqual(["ns1.other.test.", "ns2.other.test."]);
    expect((await ask(`_sip._tcp.${ZONE}`, "SRV")).answers[0]!.content).toBe("10 5 5060 sip.other.test.");
    expect((await ask(ZONE, "MX")).answers[0]!.content).toBe("10 mx.other.test.");
    // Verwijderen haalt alleen de eigen waarden weg; panelwaarden blijven.
    const d = await alice.api.dns.records.delete({ zoneId, name: "@", type: "CAA" });
    expect(d.rrsets.find((r) => r.name === "@" && r.type === "CAA")!.values.every((v) => v.managed)).toBe(true);
    await alice.api.dns.records.delete({ zoneId, name: "@", type: "ALIAS" });
  });

  it("sites: A-record naar de node is beheerd; bewerken van dat A-record → DNS_RECORD_MANAGED; conflict met een eigen CNAME wordt gemeld", async () => {
    await alice.api.dns.records.set({ zoneId, name: "shop", type: "CNAME", ttl: 300, values: ["elders.other.test"], previous: null });
    txt[`_bssg-verify.www.${ZONE}`] = [];
    await alice.api.domains.add(addDomain(site, `www.${ZONE}`));
    await alice.api.domains.add(addDomain(site, `shop.${ZONE}`));
    const z = await alice.api.dns.zones.get({ id: zoneId });
    const www = z.rrsets.find((r) => r.name === "www" && r.type === "A")!;
    expect(www.values).toEqual([{ value: "192.0.2.10", managed: { source: "site", ref: `www.${ZONE}` } }]);
    expect((await ask(`www.${ZONE}`, "A")).answers[0]!.content).toBe("192.0.2.10");
    await expect(alice.api.dns.records.set({ zoneId, name: "www", type: "A", ttl: 60, values: ["192.0.2.99"], previous: null })).rejects.toMatchObject({ code: "CONFLICT", message: "DNS_RECORD_MANAGED: managed_single" });
    await expect(alice.api.dns.records.set({ zoneId, name: "www", type: "CNAME", ttl: 60, values: ["x.other.test"], previous: null })).rejects.toMatchObject({ code: "CONFLICT" });
    // De eigen CNAME op shop blijft staan; het conflict staat in de zone.
    expect(z.rrsets.find((r) => r.name === "shop" && r.type === "CNAME")!.values[0]!.managed).toBeNull();
    expect(z.rrsets.find((r) => r.name === "shop" && r.type === "A")).toBeUndefined();
    expect(z.conflictList).toEqual([{ name: `shop.${ZONE}`, type: "A", wanted: ["192.0.2.10"], found: [], source: "site" }]);
    expect(z.conflicts).toBe(1);
    // Domein weg → panelrecord weg.
    const doms = await alice.api.domains.list({ uuid: site });
    await alice.api.domains.remove({ id: doms.find((d) => d.hostname === `www.${ZONE}`)!.id });
    expect((await alice.api.dns.zones.get({ id: zoneId })).rrsets.find((r) => r.name === "www")).toBeUndefined();
  });

  it("een eigen waarde die het panel ook wil wordt overgenomen en blijft staan als het panel hem niet meer nodig heeft", async () => {
    await alice.api.dns.records.set({ zoneId, name: "app", type: "A", ttl: 300, values: ["192.0.2.10"], previous: null });
    const d = await alice.api.domains.add(addDomain(site, `app.${ZONE}`));
    let z = await alice.api.dns.zones.get({ id: zoneId });
    expect(z.rrsets.find((r) => r.name === "app" && r.type === "A")!.values).toEqual([{ value: "192.0.2.10", managed: { source: "site", ref: `app.${ZONE}` } }]);
    await alice.api.domains.remove({ id: d.id });
    z = await alice.api.dns.zones.get({ id: zoneId });
    expect(z.rrsets.find((r) => r.name === "app" && r.type === "A")!.values).toEqual([{ value: "192.0.2.10", managed: null }]);
  });

  it("rechten: subuser met domain.manage = manager (records ja, zone beheren nee); maildomeinbeheerder alleen mailrecords; vreemde: NOT_FOUND", async () => {
    const s = await sub.api.dns.zones.get({ id: zoneId });
    expect(s.role).toBe("manager");
    expect(s.permissions).toEqual({ records: true, mailRecords: true, manage: false, delete: false, share: false, export: true });
    await sub.api.dns.records.set({ zoneId, name: "sub-test", type: "TXT", ttl: 60, values: ["hallo"], previous: null });
    await expect(sub.api.dns.zones.delete({ id: zoneId })).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(sub.api.dns.zones.update({ id: zoneId, dnssec: false })).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(sub.api.dns.zones.activity({ id: zoneId, limit: 10 })).rejects.toMatchObject({ code: "FORBIDDEN" });
    // Maildomeinbeheerder met `dns`.
    const db = getDb();
    const [md] = await db.insert(schema.mailDomains).values({ domain: ZONE, ownerUserId: alice.id, verifiedAt: new Date() }).returning();
    await db.insert(schema.mailDomainAdmins).values({ domainId: md!.id, userId: mailer.id, permissions: ["dns"] });
    const m = await mailer.api.dns.zones.get({ id: zoneId });
    expect(m.role).toBe("mail");
    expect(m.rrsets.find((r) => r.name === "@" && r.type === "MX")!.editable).toBe(true);
    expect(m.rrsets.find((r) => r.name === "testing" && r.type === "A")!.editable).toBe(false);
    await mailer.api.dns.records.set({ zoneId, name: "_dmarc", type: "TXT", ttl: 300, values: ["v=DMARC1; p=none"], previous: null });
    await expect(mailer.api.dns.records.set({ zoneId, name: "testing", type: "A", ttl: 60, values: ["192.0.2.1"], previous: null })).rejects.toMatchObject({ code: "FORBIDDEN", message: "DNS_RECORD_NOT_ALLOWED" });
    await expect(mailer.api.dns.zones.export({ id: zoneId })).rejects.toMatchObject({ code: "FORBIDDEN" });
    await db.delete(schema.mailDomainAdmins).where(eq(schema.mailDomainAdmins.userId, mailer.id));
    await expect(mailer.api.dns.zones.get({ id: zoneId })).rejects.toMatchObject({ code: "NOT_FOUND" });
    await db.delete(schema.mailDomains).where(eq(schema.mailDomains.id, md!.id));
    await expect(bob.api.dns.records.set({ zoneId, name: "x", type: "A", ttl: 60, values: ["192.0.2.1"], previous: null })).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect((await bob.api.dns.zones.list()).map((z) => z.name)).not.toContain(ZONE);
    expect((await admin.api.dns.zones.list()).find((z) => z.name === ZONE)?.role).toBe("admin");
  });

  it("gereserveerde namen en subzones van een ander", async () => {
    await expect(bob.api.dns.zones.create({ name: "panel.test", ownerUserId: null })).rejects.toMatchObject({ code: "FORBIDDEN", message: "DNS_ZONE_RESERVED" });
    await expect(bob.api.dns.zones.create({ name: `deel.${ZONE}`, ownerUserId: null })).rejects.toMatchObject({ code: "CONFLICT", message: "DNS_ZONE_TAKEN" });
    await expect(bob.api.dns.zones.create({ name: "ander.test", ownerUserId: alice.id })).rejects.toMatchObject({ code: "FORBIDDEN", message: "ADMIN_ONLY" });
  });
});

describe("import en export", () => {
  it("zonebestand: SOA/NS van de apex en DNSSEC overgeslagen, bestaande RRsets alleen met overwrite, dry run", async () => {
    const zone = `$ORIGIN ${ZONE}.
$TTL 300
@ IN SOA ns.old.test. h.old.test. 1 2 3 4 5
@ IN NS ns.old.test.
imp IN A 192.0.2.21
imp IN A 192.0.2.22
testing IN A 192.0.2.99
mail IN MX 10 mx.old.test.
@ IN DNSKEY 257 3 13 abc
`;
    const dry = await alice.api.dns.zones.import({ id: zoneId, source: { kind: "zonefile", text: zone }, overwrite: false, dryRun: true });
    expect(dry).toMatchObject({ added: 2, replaced: 0, dryRun: true });
    expect((await ask(`imp.${ZONE}`, "A")).answers).toEqual([]);
    const r = await alice.api.dns.zones.import({ id: zoneId, source: { kind: "zonefile", text: zone }, overwrite: false, dryRun: false });
    expect(r.added).toBe(2);
    expect(r.skipped.map((s) => `${s.name} ${s.type} ${s.reason}`).sort()).toEqual([`${ZONE} DNSKEY system_type`, `${ZONE} NS apex_ns`, `${ZONE} SOA system_type`, `testing.${ZONE} A exists`]);
    expect((await ask(`imp.${ZONE}`, "A")).answers.map((a) => a.content).sort()).toEqual(["192.0.2.21", "192.0.2.22"]);
    const o = await alice.api.dns.zones.import({ id: zoneId, source: { kind: "zonefile", text: "testing 60 IN A 192.0.2.98\n" }, overwrite: true, dryRun: false });
    expect(o.replaced).toBe(1);
    expect((await ask(`testing.${ZONE}`, "A")).answers.map((a) => a.content)).toEqual(["192.0.2.98"]);
  });

  it("AXFR van de oude provider (een PowerDNS die AXFR toestaat); geweigerd → DNS_AXFR_REFUSED", async () => {
    // "Oude provider": dezelfde PowerDNS, een eigen zone die AXFR van iedereen toestaat; geïmporteerd in een panelzone
    // met dezelfde naam kan niet op één server, dus importeren we de records van old.test in een eigen zone eronder.
    const api = new PdnsClient(st.apiUrl, st.apiKey);
    await api.createZone({ name: "old-provider.test", kind: "Native", nameservers: ["ns.old.test."] });
    await api.patchRrsets("old-provider.test", [{ name: "old-provider.test.", type: "A", ttl: 120, changetype: "REPLACE", records: [{ content: "192.0.2.123", disabled: false }] }]);
    await expect(axfr("127.0.0.1", "old-provider.test", { port: st.tcpPort, timeoutMs: 5000 })).rejects.toThrow();
    const z = await admin.api.dns.zones.create({ name: "old-provider.test", ownerUserId: alice.id }).catch((e) => e);
    // Bestond al in PowerDNS (buiten het panel): het panel neemt hem over als zijn zone.
    expect(z).toMatchObject({ status: "active" });
    await expect(alice.api.dns.zones.import({ id: z.id, source: { kind: "axfr", server: `127.0.0.1:${st.tcpPort}` }, overwrite: false, dryRun: false })).rejects.toMatchObject({ message: "DNS_AXFR_REFUSED" });
    await api.setMetadata("old-provider.test", "ALLOW-AXFR-FROM", ["0.0.0.0/0"]);
    const r = await alice.api.dns.zones.import({ id: z.id, source: { kind: "axfr", server: `127.0.0.1:${st.tcpPort}` }, overwrite: true, dryRun: true });
    expect(r.replaced + r.added).toBeGreaterThan(0);
    expect(r.skipped.some((s) => s.type === "SOA")).toBe(true);
    await admin.api.dns.zones.delete({ id: z.id });
    expect(await api.getZone("old-provider.test", false)).toBeNull();
  });

  it("export: zonebestand zonder DNSSEC-records", async () => {
    const e = await alice.api.dns.zones.export({ id: zoneId });
    expect(e.filename).toBe(`${ZONE}.zone`);
    expect(e.text).toContain(`imp.${ZONE}.`);
    expect(e.text).not.toMatch(/\sRRSIG\s|\sDNSKEY\s/);
  });
});

describe("DNSSEC en de controle", () => {
  it("standaard aan: DS (SHA-256, algoritme 13) en DNSKEY; ondertekende antwoorden", async () => {
    const z = await alice.api.dns.zones.get({ id: zoneId });
    expect(z.ds.length).toBe(1);
    expect(z.ds[0]).toMatchObject({ algorithm: 13, digestType: 2 });
    expect(z.ds[0]!.text).toMatch(new RegExp(`^${ZONE.replace(".", "\\.")}\\. IN DS \\d+ 13 2 [0-9A-F]{64}$`));
    expect(z.dnskey).toMatch(/ IN DNSKEY 257 3 13 /);
    expect((await ask(`testing.${ZONE}`, "A", { dnssec: true, tcp: true })).answers.some((a) => a.type === "RRSIG")).toBe(true);
  });

  it("check: delegatie, serial per nameserver, DS bij de parent (ontbreekt → waarschuwing, klopt → ok, fout → fout)", async () => {
    let c = await alice.api.dns.zones.check({ id: zoneId });
    expect(c.delegation).toEqual({ status: "missing", expected: ["ns1.panel.test"], actual: [] });
    expect(c.serials).toEqual([{ hostname: "ns1.panel.test", ip: "192.0.2.53", role: "primary", serial: c.primarySerial, status: "ok" }]);
    expect(c.dnssec.status).toBe("missing");
    expect(c.status).toBe("warning");
    nsOf[ZONE] = ["ns1.panel.test"];
    const z = await alice.api.dns.zones.get({ id: zoneId });
    const ds = `${z.ds[0]!.keyTag} 13 2 ${z.ds[0]!.digest}`;
    setCheckOverrides({ target: (ns) => (ns.hostname === "ns1.panel.test" ? { host: "127.0.0.1", port: st.udpPort } : null), dsAtParent: async () => [ds] });
    c = await alice.api.dns.zones.check({ id: zoneId });
    expect(c).toMatchObject({ delegation: { status: "ok" }, dnssec: { status: "ok", actual: [ds], stage: "published" }, status: "ok" });
    // Alleen bij de parent-nameservers (resolvers cachen nog "geen DS") en de resolvers valideren: actief.
    setCheckOverrides({
      target: (ns) => (ns.hostname === "ns1.panel.test" ? { host: "127.0.0.1", port: st.udpPort } : null),
      dsAtParent: async () => [],
      dsAtParentNs: async () => [{ server: "a.nic.test", ds: [ds], error: null }],
      validates: async () => true,
    });
    c = await alice.api.dns.zones.check({ id: zoneId });
    expect(c.dnssec).toMatchObject({ status: "ok", stage: "validating", parent: [{ server: "a.nic.test", ds: [ds] }] });
    setCheckOverrides({ target: (ns) => (ns.hostname === "ns1.panel.test" ? { host: "127.0.0.1", port: st.udpPort } : null), dsAtParent: async () => ["11111 13 2 " + "AB".repeat(32)] });
    c = await alice.api.dns.zones.check({ id: zoneId });
    expect(c.dnssec.status).toBe("wrong");
    expect(c.dnssec.stage).toBe("keytag_mismatch");
    expect(c.status).toBe("error");
    expect((await alice.api.dns.zones.lastCheck({ id: zoneId }))!.status).toBe("error");
    nsOf[ZONE] = ["ns1.old.test"];
    expect((await alice.api.dns.zones.check({ id: zoneId })).delegation.status).toBe("wrong");
  });

  it("DNSSEC uit en weer aan; standaard-TTL wijzigen", async () => {
    let z = await alice.api.dns.zones.update({ id: zoneId, dnssec: false });
    expect(z.dnssec).toBe(false);
    expect(z.ds).toEqual([]);
    expect((await alice.api.dns.zones.check({ id: zoneId })).dnssec.status).toBe("off");
    z = await alice.api.dns.zones.update({ id: zoneId, dnssec: true, defaultTtl: 300 });
    expect(z.ds.length).toBe(1);
    expect(z.defaultTtl).toBe(300);
  });

  it("de domeincheck herkent eigen DNS (ownDns)", async () => {
    const d = await alice.api.domains.add(addDomain(site, `own.${ZONE}`));
    const c = await alice.api.domains.check({ id: d.id });
    expect(c.ownDns).toMatchObject({ zone: ZONE, zoneId, serials: [expect.objectContaining({ hostname: "ns1.panel.test" })] });
    await alice.api.domains.remove({ id: d.id });
  });
});

describe("ACME DNS-01 via het panel (wildcards)", () => {
  const call = (method: string, path: string, token: string | null, body?: unknown) =>
    acmeDnsRoute(new Request(`http://panel.test/api/remote/acme-dns${path}`, { method, headers: { ...(token ? { "x-api-key": token } : {}), "content-type": "application/json" }, body: body ? JSON.stringify(body) : undefined }));

  it("wildcard op eigen DNS: route met dns_challenge powerdns (token per domein, URL van het panel), geen PowerDNS-sleutel", async () => {
    txt[`_bssg-verify.${ZONE}`] = [domainVerifyValue(alice.id)];
    const d = await alice.api.domains.add(addDomain(site, `*.wild.${ZONE}`));
    expect(d.wildcard).toBe(true);
    const route = h.daemon.routes.get(`*.wild.${ZONE}`) as { dns_challenge: { provider: string; api_token: string; server_url: string } };
    expect(route.dns_challenge).toEqual({ provider: "powerdns", api_token: acmeToken(`wild.${ZONE}`), server_url: "http://panel-web:3000/api/remote/acme-dns" });
    expect(JSON.stringify(route)).not.toContain(st.apiKey);
    expect((await relayHosts(h.localNodeId)).find((x) => x.host === `*.wild.${ZONE}`)?.dns_challenge?.provider).toBe("powerdns");
  });

  it("de calls van caddy-dns/powerdns (libdns → go-powerdns): zone zoeken, lezen, TXT zetten en weghalen", async () => {
    const tok = acmeToken(`wild.${ZONE}`);
    expect((await call("GET", "/servers/localhost/zones?zone=klant.test.", null)).status).toBe(401);
    expect((await call("GET", "/servers/localhost/zones?zone=klant.test.", "acme-" + "x".repeat(40))).status).toBe(401);
    const list = await call("GET", `/servers/localhost/zones?zone=${ZONE}.`, tok);
    expect(await list.json()).toEqual([expect.objectContaining({ id: `${ZONE}.`, name: `${ZONE}.` })]);
    expect(await (await call("GET", "/servers/localhost/zones?zone=other.test.", tok)).json()).toEqual([]);
    const name = `_acme-challenge.wild.${ZONE}.`;
    const value = '"' + "a".repeat(43) + '"';
    const p = await call("PATCH", `/servers/localhost/zones/${ZONE}.`, tok, { rrsets: [{ name, type: "TXT", ttl: 120, changetype: "REPLACE", records: [{ content: value, disabled: false }] }] });
    expect(p.status).toBe(204);
    expect((await ask(name, "TXT")).answers.map((a) => a.content)).toEqual([value]);
    const g = (await (await call("GET", `/servers/localhost/zones/${ZONE}.`, tok)).json()) as { rrsets: Array<{ name: string }> };
    expect(g.rrsets.map((r) => r.name)).toEqual([name]);
    // Andere namen, typen of waarden: geweigerd.
    expect((await call("PATCH", `/servers/localhost/zones/${ZONE}.`, tok, { rrsets: [{ name: `www.${ZONE}.`, type: "A", changetype: "REPLACE", records: [{ content: "192.0.2.66" }] }] })).status).toBe(403);
    expect((await call("PATCH", `/servers/localhost/zones/${ZONE}.`, tok, { rrsets: [{ name: `_acme-challenge.${ZONE}.`, type: "TXT", changetype: "REPLACE", records: [{ content: value }] }] })).status).toBe(403);
    expect((await call("PATCH", `/servers/localhost/zones/${ZONE}.`, tok, { rrsets: [{ name, type: "TXT", changetype: "REPLACE", records: [{ content: '"bad value"' }] }] })).status).toBe(422);
    expect((await call("PATCH", "/servers/localhost/zones/other.test.", tok, { rrsets: [] })).status).toBe(404);
    expect((await call("PATCH", `/servers/localhost/zones/${ZONE}.`, tok, { rrsets: [{ name, type: "TXT", changetype: "DELETE" }] })).status).toBe(204);
    expect((await ask(name, "TXT")).answers).toEqual([]);
  });
});

describe("contract met de secundaires (dns_nameservers)", () => {
  let nsId = 0;
  it("een secundaire erbij (zoals dns-secondary): TSIG-sleutel in PowerDNS, NS in alle zones, TSIG-ALLOW-AXFR en ALSO-NOTIFY per zone en op de catalog zone", async () => {
    const [node] = await getDb().insert(schema.nodes).values({ name: "ns-node", fqdn: "node2.test", tokenHash: "h".repeat(64) }).returning();
    const row = await upsertNameserver({ nodeId: node!.id, role: "secondary", hostname: "ns2.panel.test", ipv4: "198.51.100.7", ipv6: "2001:db8::7" });
    nsId = row.id;
    const k = await setTsigForNode(node!.id);
    expect(k.name).toBe(`panel-ns-node${node!.id}-g1.`);
    expect(await nameserversChanged()).toEqual([]);
    const api = new PdnsClient(st.apiUrl, st.apiKey);
    const keyName = k.name.replace(/\.$/, "");
    expect((await api.getTsigKey(keyName))?.key).toBe(k.secret);
    for (const zone of [ZONE, "catalog.invalid"]) {
      expect(await api.getMetadata(zone, "TSIG-ALLOW-AXFR")).toEqual([keyName]);
      expect(await api.getMetadata(zone, "ALLOW-AXFR-FROM")).toEqual([]);
      expect((await api.getMetadata(zone, "ALSO-NOTIFY")).sort()).toEqual(["198.51.100.7:53", "[2001:db8::7]:53"].sort());
    }
    const z = await alice.api.dns.zones.get({ id: zoneId });
    expect(z.nameservers.map((n) => n.hostname)).toEqual(["ns1.panel.test", "ns2.panel.test"]);
    expect(z.rrsets.find((x) => x.name === "@" && x.type === "NS")!.values.map((v) => v.value).sort()).toEqual(["ns1.panel.test", "ns2.panel.test"]);
    expect((await listNameservers({ enabledOnly: true })).length).toBe(2);
    // Roteren: nieuwe sleutel in PowerDNS, de oude weg.
    const k2 = await setTsigForNode(node!.id);
    await nameserversChanged();
    expect(await api.getTsigKey(keyName)).toBeNull();
    expect(await api.getMetadata(ZONE, "TSIG-ALLOW-AXFR")).toEqual([k2.name.replace(/\.$/, "")]);
  });

  it("uitgezet: geen NS meer en geen AXFR-recht", async () => {
    await getDb().update(schema.dnsNameservers).set({ enabled: false }).where(eq(schema.dnsNameservers.id, nsId));
    await nameserversChanged();
    const api = new PdnsClient(st.apiUrl, st.apiKey);
    expect(await api.getMetadata(ZONE, "TSIG-ALLOW-AXFR")).toEqual([]);
    expect((await alice.api.dns.zones.get({ id: zoneId })).rrsets.find((x) => x.name === "@" && x.type === "NS")!.values.map((v) => v.value)).toEqual(["ns1.panel.test"]);
  });
});

describe("opruimen", () => {
  it("activiteitenlog per zone; zone verwijderen haalt hem van de nameservers; uitzetten", async () => {
    const a = await alice.api.dns.zones.activity({ id: zoneId, limit: 100 });
    const actions = a.items.map((i) => i.action);
    for (const x of ["dns.zone.create", "dns.zone.verify", "dns.record.set", "dns.record.delete", "dns.zone.import", "dns.zone.update"]) expect(actions).toContain(x);
    await dnsTouch(`x.${ZONE}`); // geen fout
    await alice.api.dns.zones.delete({ id: zoneId });
    expect((await ask(ZONE, "SOA")).rcode).toBe("REFUSED");
    await admin.api.admin.dnsServer.setEnabled({ enabled: false });
    resetDnsCache();
    expect((await alice.api.dns.status()).enabled).toBe(false);
  });
});
