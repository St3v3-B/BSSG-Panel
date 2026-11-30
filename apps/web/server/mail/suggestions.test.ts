/**
 * Maildomein uit een domein dat de gebruiker al heeft (mail/suggestions.ts, docs/mail.md "Domein uit je eigen DNS"),
 * met een echte PowerDNS (test/docker-dns.ts): de suggesties (bronnen, geverifieerd, eigen DNS, botsing, geen
 * mailrechten, gedeelde zone met en zonder beheerrol), één klik op een eigen-DNS-domein (maildomein actief, records in de
 * zone, geen TXT-stap) en botsende records vervangen. Nep-publieke DNS (setDnsLookup), alleen .test-namen.
 */
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { getDb, schema } from "../db";
import { setDnsLookup, type DnsLookup } from "../lib/dns";
import { startDnsStack, type DnsStack } from "../test/docker-dns";
import { OWNER, useHarness, type TestUser } from "../test/harness";

let st: DnsStack;
const env: Record<string, string> = {};
beforeAll(async () => {
  st = await startDnsStack();
  Object.assign(env, {
    NODE_PUBLIC_IP: "192.0.2.10",
    MAIL_HOSTNAME: "mail.panel.test",
    MAIL_PUBLIC_IPV4: "192.0.2.25",
    PDNS_API_URL: st.apiUrl,
    PDNS_API_KEY: st.apiKey,
    PDNS_DB_PASSWORD: "pdnspdnspdnspdnspdns1234",
    DNS_PRIMARY_HOSTNAME: "ns1.panel.test",
    DNS_PRIMARY_IPV4: "192.0.2.53",
  });
}, 180_000);
const h = useHarness({ env });
afterAll(async () => {
  setDnsLookup(null);
  await st?.stop();
});

const mx: Record<string, string[]> = { "site.test": ["10 mx.elders.test"] };
const fakeDns: DnsLookup = { a: async () => [], aaaa: async () => [], cname: async () => [], ns: async () => [], srv: async () => [], txt: async () => [], mx: async (n) => mx[n] ?? [] };
const limits = { cpuPct: 100, ramMb: 256, swapMb: 0, diskMb: 1024 };
const addDomain = (uuid: string, hostname: string) => ({ uuid, hostname, protocol: "http" as const, targetPort: null, redirectTo: null, wildcard: false, dnsProviderId: null });
const quota = (u: TestUser) => admin.api.mail.quotas.set({ userId: u.id, enabled: true, maxDomains: 5, maxMailboxes: 5, maxAliases: 5, maxStorageMb: 5000 });

let admin: TestUser, alice: TestUser, bob: TestUser, sub: TestUser, carol: TestUser;
let site = "";
let zoneId = 0;
let zone2Id = 0;

beforeAll(async () => {
  setDnsLookup(fakeDns);
  h.daemon.override = (r) => (r.path.startsWith("/api/pdns/") ? { status: 204 } : undefined);
  admin = await h.user({ discordId: OWNER, name: "eigenaar", admin: true, totp: true });
  alice = await h.user({ discordId: "298000000000000001", name: "alice" });
  bob = await h.user({ discordId: "298000000000000002", name: "bob" });
  sub = await h.user({ discordId: "298000000000000003", name: "beheerder" });
  carol = await h.user({ discordId: "298000000000000004", name: "carol" });
  await admin.api.admin.dnsServer.setEnabled({ enabled: true });
  await admin.api.admin.users.setDnsZones({ id: alice.id, maxZones: 5 });
  zoneId = (await admin.api.dns.zones.create({ name: "klant.test", ownerUserId: alice.id })).id;
  zone2Id = (await admin.api.dns.zones.create({ name: "tweede.test", ownerUserId: alice.id })).id;
  // Een eigen MX naar een andere provider in de tweede zone: botsing.
  await alice.api.dns.records.set({ zoneId: zone2Id, name: "@", type: "MX", ttl: 300, values: ["10 mx.elders.test."], previous: null });
  site = (await admin.api.admin.servers.create({ name: "Site", ownerId: alice.id, nodeId: h.localNodeId, templateId: await h.templateId("testweb"), limits, allocationIds: [], variables: {}, startOnInstall: false })).uuid;
  await alice.api.domains.add(addDomain(site, "www.site.test"));
  await alice.api.domains.add(addDomain(site, "www.klant.test"));
  // sub: subuser met domain.manage op een server van alice met een domein in klant.test → rol beheren op die zone.
  await alice.api.subusers.invite({ uuid: site, who: sub.discordId, permissions: ["domain.manage"] });
  // carol: subuser zonder domain.manage → geen rol op de zone.
  await alice.api.subusers.invite({ uuid: site, who: carol.discordId, permissions: ["console.read"] });
  for (const u of [alice, sub, carol]) await quota(u);
}, 180_000);

describe("myMail.domainSuggestions", () => {
  it("bronnen, geverifieerd, eigen DNS en botsingen", async () => {
    const r = await alice.api.myMail.domainSuggestions();
    expect(r.canAdd).toBe(true);
    const by = new Map(r.suggestions.map((x) => [x.domain, x]));
    expect(by.get("klant.test")).toEqual({ domain: "klant.test", sources: expect.arrayContaining(["zone", "web"]), owner: null, verified: true, ownDns: true, zoneId, conflicts: [] });
    expect(by.get("tweede.test")).toMatchObject({ sources: ["zone"], verified: true, ownDns: true, zoneId: zone2Id, conflicts: [{ kind: "mx", name: "tweede.test", found: ["10 mx.elders.test."] }] });
    // Apex van een website buiten eigen DNS: records zelf zetten, en een MX bij een andere provider.
    expect(by.get("site.test")).toMatchObject({ sources: ["web"], verified: false, ownDns: false, zoneId: null, conflicts: [{ kind: "mx", name: "site.test", found: ["10 mx.elders.test"] }] });
    // Eigen DNS eerst.
    expect(r.suggestions.findIndex((x) => x.domain === "site.test")).toBeGreaterThan(r.suggestions.findIndex((x) => x.domain === "klant.test"));
  });

  it("geen mailrechten: lege lijst, canAdd false (gooit niet)", async () => {
    expect(await bob.api.myMail.domainSuggestions()).toEqual({ canAdd: false, suggestions: [], mailDomains: [] });
  });

  it("gedeelde zone: met de rol beheren wel (geverifieerd, eigen DNS), zonder niet", async () => {
    const s = await sub.api.myMail.domainSuggestions();
    expect(s.suggestions.find((x) => x.domain === "klant.test")).toMatchObject({ sources: ["zone_shared"], verified: true, ownDns: true, zoneId });
    // tweede.test: geen domein van de server in die zone → geen rol.
    expect(s.suggestions.some((x) => x.domain === "tweede.test")).toBe(false);
    const c = await carol.api.myMail.domainSuggestions();
    expect(c.suggestions.some((x) => x.domain === "klant.test" || x.domain === "tweede.test")).toBe(false);
  });

  it("admin: alle domeinen met eigenaar, of gefilterd op een gebruiker", async () => {
    const all = await admin.api.mail.domainSuggestions({ userId: null });
    expect(all.suggestions.find((x) => x.domain === "klant.test")).toMatchObject({ owner: { id: alice.id, name: "alice" }, verified: true, ownDns: true });
    expect((await admin.api.mail.domainSuggestions({ userId: bob.id })).suggestions).toEqual([]);
    await expect(alice.api.mail.domainSuggestions({ userId: null })).rejects.toMatchObject({ code: "FORBIDDEN" });
  });
});

describe("één klik", () => {
  it("eigen DNS: maildomein meteen actief, mailrecords in de zone, geen TXT-stap; daarna geen suggestie meer", async () => {
    const d = await alice.api.myMail.domains.create({ domain: "klant.test", description: null });
    expect(d.verifiedAt).not.toBeNull();
    const recs = await alice.api.myMail.domains.dnsRecords({ id: d.id });
    expect(recs.verification).toBeNull();
    const z = await alice.api.dns.zones.get({ id: zoneId });
    const vals = (n: string, t: string) => z.rrsets.find((r) => r.name === n && r.type === t)?.values ?? [];
    expect(vals("@", "MX")).toEqual([{ value: "10 mail.panel.test", managed: { source: "mail", ref: "klant.test:mx" } }]);
    expect(vals("@", "TXT").map((v) => v.value)).toContain("v=spf1 mx -all");
    expect(vals("dkim._domainkey", "TXT")[0]!.value).toMatch(/^v=DKIM1;/);
    expect(vals("_dmarc", "TXT")[0]!.value).toMatch(/^v=DMARC1;/);
    expect(vals("_mta-sts", "TXT")[0]!.value).toMatch(/^v=STSv1;/);
    expect(vals("_smtp._tls", "TXT")[0]!.value).toMatch(/^v=TLSRPTv1;/);
    expect(vals("autoconfig", "CNAME")[0]!.value).toBe("mail.panel.test");
    const r = await alice.api.myMail.domainSuggestions();
    expect(r.suggestions.some((x) => x.domain === "klant.test")).toBe(false);
    expect(r.mailDomains).toContainEqual({ id: d.id, domain: "klant.test" });
  });

  it("niet gedekt (website buiten eigen DNS): gewoon ongeverifieerd, met de TXT-stap", async () => {
    const d = await alice.api.myMail.domains.create({ domain: "site.test", description: null });
    expect(d.verifiedAt).toBeNull();
    expect((await alice.api.myMail.domains.dnsRecords({ id: d.id })).verification).toMatchObject({ name: "_bssg-verify.site.test" });
    await alice.api.myMail.domains.delete({ id: d.id });
  });

  it("subdomein onder een eigen geverifieerd maildomein wordt voorgesteld en is gedekt", async () => {
    await alice.api.domains.add(addDomain(site, "shop.klant.test"));
    const r = await alice.api.myMail.domainSuggestions();
    expect(r.suggestions.find((x) => x.domain === "shop.klant.test")).toMatchObject({ sources: ["mail"], verified: true, ownDns: true, zoneId });
  });

  it("botsing: toevoegen houdt de eigen MX (conflict), vervangen zet die van het panel", async () => {
    const d = await alice.api.myMail.domains.create({ domain: "tweede.test", description: null });
    expect(d.verifiedAt).not.toBeNull();
    let z = await alice.api.dns.zones.get({ id: zone2Id });
    expect(z.conflictList).toContainEqual(expect.objectContaining({ name: "tweede.test", type: "MX", source: "mail", found: ["10 mx.elders.test."] }));
    // Andermans maildomein-id: NOT_FOUND.
    await expect(sub.api.myMail.domains.replaceDnsConflicts({ id: d.id })).rejects.toMatchObject({ code: "NOT_FOUND" });
    await alice.api.myMail.domains.replaceDnsConflicts({ id: d.id });
    z = await alice.api.dns.zones.get({ id: zone2Id });
    expect(z.rrsets.find((r) => r.name === "@" && r.type === "MX")!.values).toEqual([{ value: "10 mail.panel.test", managed: { source: "mail", ref: "tweede.test:mx" } }]);
    expect(z.conflictList.filter((c) => c.source === "mail")).toEqual([]);
    const [log] = await getDb().select().from(schema.activityLog).where(eq(schema.activityLog.action, "mail.domain.dns_replace"));
    expect(log?.metadata).toMatchObject({ domain: "tweede.test", removed: [{ name: "tweede.test", type: "MX", values: ["10 mx.elders.test."] }] });
  });

  it("buiten eigen DNS: replaceDnsConflicts geeft MAIL_NOT_ON_OWN_DNS", async () => {
    const [d] = await getDb().insert(schema.mailDomains).values({ domain: "elders.test", ownerUserId: alice.id, verifiedAt: new Date() }).returning();
    await expect(alice.api.myMail.domains.replaceDnsConflicts({ id: d!.id })).rejects.toMatchObject({ code: "PRECONDITION_FAILED", message: "MAIL_NOT_ON_OWN_DNS" });
    await getDb().delete(schema.mailDomains).where(eq(schema.mailDomains.id, d!.id));
  });

  it("gedeelde zone met de rol beheren: gedekt, en het panel zet de records voor zijn maildomein", async () => {
    await getDb().delete(schema.mailDomains).where(eq(schema.mailDomains.domain, "shop.klant.test"));
    const d = await sub.api.myMail.domains.create({ domain: "shop.klant.test", description: null });
    expect(d.verifiedAt).not.toBeNull();
    const z = await alice.api.dns.zones.get({ id: zoneId });
    expect(z.rrsets.find((r) => r.name === "shop" && r.type === "MX")?.values).toEqual([{ value: "10 mail.panel.test", managed: { source: "mail", ref: "shop.klant.test:mx" } }]);
  });

  it("de server controleert opnieuw: zonder mailrechten FORBIDDEN, zonder rol niet gedekt", async () => {
    await expect(bob.api.myMail.domains.create({ domain: "nieuw.tweede.test", description: null })).rejects.toMatchObject({ code: "FORBIDDEN", message: "MAIL_NOT_ENABLED" });
    const d = await carol.api.myMail.domains.create({ domain: "x.tweede.test", description: null });
    expect(d.verifiedAt).toBeNull();
  });
});
