/**
 * Automatische domeinverificatie (./auto-verify.ts): de taak verifieert webdomeinen, maildomeinen en zones op de eigen
 * DNS zodra de nep-DNS klopt en doet dan hetzelfde als de knop; backoff en stoppen na 14 dagen; rate limit per
 * eigenaar; geen dubbele verificatie als knop en taak tegelijk lopen. Nep-DNS en nep-PowerDNS; alleen .test-domeinen.
 */
import { and, eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { activationOf, AUTO_VERIFY, nextCheckAt, runAutoVerify } from "./auto-verify";
import { getDb, schema } from "./db";
import { domainVerifyValue } from "./domain-verify";
import { setDnsLookup, type DnsLookup } from "./lib/dns";
import { delivery, flushNotify, resetNotify } from "./notify";
import { setPdnsClient, type PdnsClient } from "./dns/pdns";
import { resetDnsCache, setDnsEnabled } from "./dns/state";
import { OWNER, useHarness, type TestUser } from "./test/harness";

const h = useHarness({
  env: {
    NODE_PUBLIC_IP: "203.0.113.10",
    MAIL_HOSTNAME: "mail.panel.test",
    MAIL_DB_PASSWORD: "mail-reader-test-pw-autoverify-1",
    MAIL_PUBLIC_IPV4: "203.0.113.10",
    PDNS_API_KEY: "test",
    PDNS_DB_PASSWORD: "pdnspdnspdnspdnspdns1234",
    DNS_PRIMARY_HOSTNAME: "ns1.panel.test",
    DNS_PRIMARY_IPV4: "192.0.2.53",
  },
});

const MIN = 60_000;
const HOUR = 3_600_000;
const DAY = 24 * HOUR;

/** TXT-records per naam, en hoe vaak elke naam is opgevraagd. */
const txt: Record<string, string[]> = {};
const lookups: string[] = [];
const fakeDns: DnsLookup = {
  a: async () => [],
  aaaa: async () => [],
  cname: async () => [],
  ns: async () => [],
  srv: async () => [],
  mx: async () => [],
  ptr: async () => [],
  txt: async (n) => (lookups.push(n), txt[n] ?? []),
};

/** Nep-PowerDNS die bijhoudt wat er aangeroepen werd. */
const pdnsCalls: Array<{ m: string; args: unknown[] }> = [];
const fakePdns = new Proxy({} as PdnsClient, {
  get: (_t, p) =>
    p === "then"
      ? undefined
      : async (...args: unknown[]) => {
          pdnsCalls.push({ m: String(p), args });
          return p === "getZone" ? null : p === "cryptokeys" || p === "listZones" ? [] : undefined;
        },
});

let admin: TestUser, alice: TestUser, bob: TestUser;
let site = "", bobSite = "";
const limits = { cpuPct: 100, ramMb: 256, swapMb: 0, diskMb: 1024 };
const add = (uuid: string, hostname: string) => ({ uuid, hostname, protocol: "http" as const, targetPort: null, redirectTo: null, wildcard: false, dnsProviderId: null });
const activity = (action: string) => getDb().select().from(schema.activityLog).where(eq(schema.activityLog.action, action));
const domainRow = async (id: number) => (await getDb().select().from(schema.domains).where(eq(schema.domains.id, id)))[0]!;

beforeAll(async () => {
  setDnsLookup(fakeDns);
  setPdnsClient(fakePdns);
  h.daemon.override = (r) => (r.path.startsWith("/api/mail/") || r.path.startsWith("/api/pdns/") ? { status: 204 } : undefined);
  admin = await h.user({ discordId: OWNER, name: "eigenaar", admin: true, totp: true });
  alice = await h.user({ discordId: "297000000000000001", name: "alice" });
  bob = await h.user({ discordId: "297000000000000002", name: "bob" });
  const mk = async (name: string, ownerId: number) =>
    (await admin.api.admin.servers.create({ name, ownerId, nodeId: h.localNodeId, templateId: await h.templateId("testweb"), limits, allocationIds: [], variables: {}, startOnInstall: false })).uuid;
  site = await mk("Site", alice.id);
  bobSite = await mk("Bob", bob.id);
}, 180_000);

afterAll(() => {
  setDnsLookup(null);
  setPdnsClient(null);
  resetDnsCache();
  delivery.inline = false;
});

beforeEach(() => {
  for (const k of Object.keys(txt)) delete txt[k];
  lookups.length = 0;
  delivery.inline = true;
  resetNotify();
});

describe("planning", () => {
  it("backoff: elke minuut tot 15 min, elke 5 min tot 24 uur, elk uur tot 14 dagen, dan stoppen", () => {
    const since = new Date("2026-11-01T10:00:00Z");
    const at = (ms: number) => new Date(since.getTime() + ms);
    expect(nextCheckAt(since, at(0))).toEqual(at(MIN));
    expect(nextCheckAt(since, at(14 * MIN))).toEqual(at(15 * MIN));
    expect(nextCheckAt(since, at(15 * MIN))).toEqual(at(20 * MIN));
    expect(nextCheckAt(since, at(23 * HOUR))).toEqual(at(23 * HOUR + 5 * MIN));
    expect(nextCheckAt(since, at(DAY))).toEqual(at(DAY + HOUR));
    expect(nextCheckAt(since, at(13 * DAY))).toEqual(at(13 * DAY + HOUR));
    expect(nextCheckAt(since, at(14 * DAY))).toBeNull();
  });

  it("activationOf: pending, active en expired", () => {
    const createdAt = new Date("2026-11-01T10:00:00Z");
    const base = { createdAt, verifiedAt: null, autoVerifySince: null, autoVerifyNextAt: null, autoVerifyLastAt: null };
    expect(activationOf(base, null, new Date(createdAt.getTime() + MIN))).toMatchObject({ state: "pending", lastResult: "unchecked", expiresAt: new Date(createdAt.getTime() + AUTO_VERIFY.stopMs) });
    expect(activationOf(base, "missing", new Date(createdAt.getTime() + 15 * DAY))).toMatchObject({ state: "expired", nextCheckAt: null, lastResult: "missing" });
    expect(activationOf({ ...base, verifiedAt: new Date() }, "ok")).toMatchObject({ state: "active", nextCheckAt: null, expiresAt: null });
  });
});

describe("webdomeinen", () => {
  it("verifieert vanzelf zodra het TXT-record klopt, en doet wat de knop doet (route, activiteit, melding)", async () => {
    const d = await alice.api.domains.add(add(site, "auto.test"));
    expect(d.verifiedAt).toBeNull();
    expect(d.activation).toMatchObject({ state: "pending", lastResult: "missing" });
    // Nog geen record: wel gecontroleerd, volgende controle over een minuut.
    const t0 = new Date();
    const r0 = await runAutoVerify(t0, { kinds: ["web"] });
    expect(r0.verified).toEqual([]);
    let row = await domainRow(d.id);
    expect(row.verifiedAt).toBeNull();
    expect(row.autoVerifyLastAt).toEqual(t0);
    expect(row.autoVerifyNextAt).toEqual(new Date(t0.getTime() + MIN));
    // Niet aan de beurt: niets.
    expect((await runAutoVerify(new Date(t0.getTime() + 30_000), { kinds: ["web"] })).checked).toBe(0);
    expect(h.daemon.routes.has("auto.test")).toBe(false);

    txt["_bssg-verify.auto.test"] = [domainVerifyValue(alice.id)];
    const r1 = await runAutoVerify(new Date(t0.getTime() + MIN), { kinds: ["web"] });
    expect(r1.verified).toEqual([{ kind: "web", id: d.id, name: "auto.test" }]);
    row = await domainRow(d.id);
    expect(row.verifiedAt).toBeInstanceOf(Date);
    expect(row.autoVerifyNextAt).toBeNull();
    expect(h.daemon.routes.get("auto.test")).toMatchObject({ host: "auto.test", server_uuid: site });
    const logs = (await activity("server.domain.verify")).filter((a) => (a.metadata as { hostname?: string }).hostname === "auto.test");
    expect(logs).toHaveLength(1);
    expect(logs[0]).toMatchObject({ userId: null, metadata: { status: "ok", auto: true } });
    await flushNotify();
    const inbox = await alice.api.inbox.list({ limit: 10 });
    expect(inbox.items.find((i) => i.event === "domain_active")).toMatchObject({ title: "Domain active", level: "success", link: `/servers/${site}/domains` });
    const listed = (await alice.api.domains.list({ uuid: site })).find((x) => x.id === d.id)!;
    expect(listed.activation).toMatchObject({ state: "active", nextCheckAt: null });
    // Record weer weg: blijft actief, de taak kijkt er niet meer naar.
    delete txt["_bssg-verify.auto.test"];
    expect((await runAutoVerify(new Date(t0.getTime() + 10 * MIN), { kinds: ["web"] })).checked).toBe(0);
    expect((await domainRow(d.id)).verifiedAt).toBeInstanceOf(Date);
  });

  it("na 14 dagen stopt het (verlopen); Nu controleren start een nieuw venster", async () => {
    const d = await alice.api.domains.add(add(site, "laat.test"));
    const old = new Date(Date.now() - 14 * DAY - MIN);
    await getDb().update(schema.domains).set({ autoVerifySince: old, autoVerifyNextAt: new Date(Date.now() - MIN) }).where(eq(schema.domains.id, d.id));
    lookups.length = 0;
    const r = await runAutoVerify(new Date(), { kinds: ["web"] });
    expect(r.expired).toBe(1);
    expect(lookups).not.toContain("_bssg-verify.laat.test");
    expect((await domainRow(d.id)).autoVerifyNextAt).toBeNull();
    expect((await alice.api.domains.list({ uuid: site })).find((x) => x.id === d.id)!.activation).toMatchObject({ state: "expired", nextCheckAt: null });
    // Niet meer aan de beurt.
    expect((await runAutoVerify(new Date(Date.now() + DAY), { kinds: ["web"] })).checked).toBe(0);
    // Handmatig: nieuw venster.
    const v = await alice.api.domains.verify({ id: d.id });
    expect(v.activation).toMatchObject({ state: "pending", lastResult: "missing" });
    expect(v.activation!.nextCheckAt!.getTime()).toBeGreaterThan(Date.now());
    expect(v.activation!.since!.getTime()).toBeGreaterThan(Date.now() - MIN);
  });

  it("rate limit per eigenaar: de rest schuift door naar de volgende ronde; andere eigenaren gaan gewoon door", async () => {
    for (let i = 0; i < 6; i++) await alice.api.domains.add(add(site, `veel${i}.alice.test`));
    await bob.api.domains.add(add(bobSite, "bob.test"));
    lookups.length = 0;
    const r = await runAutoVerify(new Date(Date.now() + 2 * MIN), { kinds: ["web"], perOwner: 3 });
    const aliceChecked = lookups.filter((n) => n.includes("alice.test")).length;
    expect(r.deferred).toBeGreaterThanOrEqual(3);
    expect(lookups).toContain("_bssg-verify.bob.test");
    // Drie controles van alice; ze delen het TXT-antwoord op de apex (cache).
    expect(lookups.filter((n) => n === "_bssg-verify.alice.test")).toHaveLength(1);
    expect(aliceChecked).toBeGreaterThan(0);
    const pending = await getDb()
      .select({ id: schema.domains.id, last: schema.domains.autoVerifyLastAt })
      .from(schema.domains)
      .where(and(sql`${schema.domains.hostname} like 'veel%'`));
    expect(pending.filter((p) => p.last && p.last.getTime() > Date.now()).length).toBe(3);
    // Volgende ronde: de rest.
    const r2 = await runAutoVerify(new Date(Date.now() + 2 * MIN + 1000), { kinds: ["web"], perOwner: 3 });
    expect(r2.checked).toBeGreaterThanOrEqual(3);
  });

  it("knop en taak tegelijk: één verificatie, één route, één logregel", async () => {
    const d = await alice.api.domains.add(add(site, "tegelijk.test"));
    txt["_bssg-verify.tegelijk.test"] = [domainVerifyValue(alice.id)];
    const puts = () => h.daemon.requests.filter((r) => r.method === "PUT" && r.path === "/api/routes/tegelijk.test").length;
    const [, , viaButton] = await Promise.all([runAutoVerify(new Date(Date.now() + MIN), { kinds: ["web"] }), runAutoVerify(new Date(Date.now() + MIN), { kinds: ["web"] }), alice.api.domains.verify({ id: d.id })]);
    expect(viaButton.verifiedAt).toBeInstanceOf(Date);
    expect(puts()).toBe(1);
    const ok = (await activity("server.domain.verify")).filter((a) => (a.metadata as { hostname?: string; status?: string }).hostname === "tegelijk.test" && (a.metadata as { status?: string }).status === "ok");
    expect(ok).toHaveLength(1);
  });

  it("Mijn servers: pendingDomains bij een website met een ongeverifieerd domein", async () => {
    const s = (await alice.api.servers.list()).find((x) => x.uuid === site)!;
    expect(s.pendingDomains).toEqual(expect.arrayContaining(["laat.test", "veel0.alice.test"]));
    expect(s.pendingDomains).not.toContain("auto.test");
  });
});

describe("maildomeinen", () => {
  it("verifieert vanzelf: verified_at, DKIM naar de daemon, activiteit met auto, melding", async () => {
    await admin.api.mail.quotas.set({ userId: bob.id, enabled: true, maxDomains: 2, maxMailboxes: 3, maxAliases: 2, maxStorageMb: 3072 });
    const d = await bob.api.myMail.domains.create({ domain: "bobmail.test" });
    expect((await bob.api.myMail.domains.list()).find((x) => x.id === d.id)!.activation).toMatchObject({ state: "pending" });
    await runAutoVerify(new Date(Date.now() + MIN), { kinds: ["mail"] });
    expect((await getDb().select().from(schema.mailDomains).where(eq(schema.mailDomains.id, d.id)))[0]!.verifiedAt).toBeNull();
    const v = (await bob.api.myMail.domains.dnsRecords({ id: d.id })).verification!;
    expect(v.status).toBe("missing");
    txt[v.name] = [v.value];
    const r = await runAutoVerify(new Date(Date.now() + 2 * MIN), { kinds: ["mail"] });
    expect(r.verified).toEqual([{ kind: "mail", id: d.id, name: "bobmail.test" }]);
    expect(h.daemon.requests.some((x) => x.method === "PUT" && x.path === "/api/mail/dkim/bobmail.test")).toBe(true);
    expect((await activity("mail.domain.verify")).find((a) => a.mailDomainId === d.id)).toMatchObject({ userId: null, metadata: { verified: true, auto: true } });
    expect((await bob.api.myMail.domains.list()).find((x) => x.id === d.id)!.activation).toMatchObject({ state: "active" });
    await flushNotify();
    expect((await bob.api.inbox.list({ limit: 10 })).items.find((i) => i.event === "domain_active")).toMatchObject({ link: `/mail/domains/${d.id}` });
  });
});

describe("zones op de eigen DNS", () => {
  it("verifieert vanzelf via de publieke resolvers; pas dan naar PowerDNS", async () => {
    await setDnsEnabled(true);
    await admin.api.admin.users.setDnsZones({ id: alice.id, maxZones: 5 });
    const z = await alice.api.dns.zones.create({ name: "zone.test", ownerUserId: null });
    expect(z.status).toBe("pending_verification");
    expect(z.activation).toMatchObject({ state: "pending" });
    pdnsCalls.length = 0;
    await runAutoVerify(new Date(Date.now() + MIN), { kinds: ["dns"] });
    expect(pdnsCalls.some((c) => c.m === "createZone")).toBe(false);
    txt["_bssg-verify.zone.test"] = [domainVerifyValue(alice.id)];
    const r = await runAutoVerify(new Date(Date.now() + 2 * MIN), { kinds: ["dns"] });
    expect(r.verified).toEqual([{ kind: "dns", id: z.id, name: "zone.test" }]);
    expect(pdnsCalls.some((c) => c.m === "createZone")).toBe(true);
    expect((await activity("dns.zone.verify")).find((a) => a.dnsZoneId === z.id && (a.metadata as { status?: string }).status === "ok")).toMatchObject({ userId: null, metadata: { auto: true } });
    const listed = (await alice.api.dns.zones.list()).find((x) => x.id === z.id)!;
    expect(listed.status).not.toBe("pending_verification");
    expect(listed.activation).toMatchObject({ state: "active" });
    await flushNotify();
    expect((await alice.api.inbox.list({ limit: 20 })).items.find((i) => i.event === "domain_active" && i.link === `/dns/${z.id}`)).toBeTruthy();
  });

  it("zonder toegang tot eigen DNS: niet verifiëren, wel later opnieuw", async () => {
    await admin.api.admin.users.setDnsZones({ id: alice.id, maxZones: 5 });
    const z = await alice.api.dns.zones.create({ name: "geen-toegang.test", ownerUserId: null });
    await admin.api.admin.users.setDnsZones({ id: alice.id, maxZones: 0 });
    txt["_bssg-verify.geen-toegang.test"] = [domainVerifyValue(alice.id)];
    const r = await runAutoVerify(new Date(Date.now() + MIN), { kinds: ["dns"] });
    expect(r.verified).toEqual([]);
    const [row] = await getDb().select().from(schema.dnsZones).where(eq(schema.dnsZones.id, z.id));
    expect(row!.verifiedAt).toBeNull();
    expect(row!.autoVerifyNextAt).not.toBeNull();
  });
});
