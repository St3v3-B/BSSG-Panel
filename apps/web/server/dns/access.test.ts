/**
 * Wie mag eigen DNS gebruiken (dns/quota.ts, docs/dns.md): geen toegang, limiet, admin, de globale instelling (drie
 * standen), pakketten, toegang verliezen (alleen-lezen, verwijderen mag), subuser en domeinbeheerder, API-sleutel, en
 * de migratie 0060 voor bestaande zone-eigenaren. Zonder echte PowerDNS: een nep-client (setPdnsClient) en nep-DNS.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { buildRouter, createCallerFactory } from "@panel/api";
import { eq, inArray, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createContext } from "../context";
import { getDb, schema } from "../db";
import { implementation } from "../index";
import { setDnsLookup } from "../lib/dns";
import { OWNER, useHarness, type TestUser } from "../test/harness";
import { setPdnsClient, type PdnsClient } from "./pdns";
import { resetDnsCache, setDnsEnabled } from "./state";

const h = useHarness({ env: { PDNS_API_KEY: "test", PDNS_DB_PASSWORD: "pdnspdnspdnspdnspdns1234", DNS_PRIMARY_HOSTNAME: "ns1.panel.test", DNS_PRIMARY_IPV4: "192.0.2.53" } });
const caller = createCallerFactory(buildRouter(implementation));
const withKey = async (key: string) => caller(await createContext(new Request("http://panel.test/api/trpc", { headers: { authorization: `Bearer ${key}` } }), new Headers()));

// Nep-PowerDNS: elke aanroep slaagt, zones bestaan er (nog) niet.
const fakePdns = new Proxy({} as PdnsClient, {
  get: (_t, p) => (p === "then" ? undefined : async () => (p === "getZone" ? null : p === "cryptokeys" || p === "listZones" ? [] : undefined)),
});

let admin: TestUser, alice: TestUser, bob: TestUser, carol: TestUser, sub: TestUser, mailer: TestUser;
let site = "";
const NOT_ALLOWED = { code: "FORBIDDEN", message: "DNS_NOT_ALLOWED" };
const limit = (u: TestUser, maxZones: number | null) => admin.api.admin.users.setDnsZones({ id: u.id, maxZones });
const verifiedZone = async (name: string, ownerUserId: number) => (await getDb().insert(schema.dnsZones).values({ name, ownerUserId, verifiedAt: new Date() }).returning())[0]!.id;
const rec = (zoneId: number) => ({ zoneId, name: "www", type: "A" as const, ttl: 60, values: ["192.0.2.80"], previous: null });

beforeAll(async () => {
  setPdnsClient(fakePdns);
  setDnsLookup({ a: async () => [], aaaa: async () => [], cname: async () => [], ns: async () => [], srv: async () => [], txt: async () => [] });
  await setDnsEnabled(true);
  admin = await h.user({ discordId: OWNER, name: "eigenaar", admin: true, totp: true });
  alice = await h.user({ discordId: "298000000000000001", name: "alice" });
  bob = await h.user({ discordId: "298000000000000002", name: "bob" });
  carol = await h.user({ discordId: "298000000000000003", name: "carol" });
  sub = await h.user({ discordId: "298000000000000004", name: "beheerder" });
  mailer = await h.user({ discordId: "298000000000000005", name: "mailer" });
  site = (await admin.api.admin.servers.create({ name: "Site", ownerId: alice.id, nodeId: h.localNodeId, templateId: await h.templateId("testweb"), limits: { cpuPct: 100, ramMb: 256, swapMb: 0, diskMb: 1024 }, allocationIds: [], variables: {}, startOnInstall: false })).uuid;
  await alice.api.subusers.invite({ uuid: site, who: sub.discordId, permissions: ["domain.manage"] });
}, 180_000);
afterAll(() => {
  setPdnsClient(null);
  setDnsLookup(null);
  resetDnsCache();
});

describe("toegang tot eigen DNS", () => {
  it("standaard geen toegang: create geeft DNS_NOT_ALLOWED, status zegt het (geen menu-item)", async () => {
    await expect(alice.api.dns.zones.create({ name: "alice.test", ownerUserId: null })).rejects.toMatchObject(NOT_ALLOWED);
    const s = await alice.api.dns.status();
    expect(s.access).toEqual({ allowed: false, limit: 0, zones: 0, source: "none", hasZones: false });
    expect((await admin.api.admin.dnsServer.status()).access).toEqual({ mode: "granted", defaultLimit: 5 });
    expect(await admin.api.admin.users.getDnsAccess({ id: alice.id })).toMatchObject({ override: null, plan: 0, isAdmin: false, effective: { allowed: false, limit: 0 } });
  });

  it("eigen limiet: tot de limiet aanmaken, daarna DNS_ZONE_LIMIT; zichtbaar in de gebruikerslijst", async () => {
    await limit(alice, 1);
    const z = await alice.api.dns.zones.create({ name: "alice.test", ownerUserId: null });
    expect(z).toMatchObject({ status: "pending_verification", readOnly: false, permissions: { records: true, manage: true, delete: true } });
    await expect(alice.api.dns.zones.create({ name: "alice2.test", ownerUserId: null })).rejects.toMatchObject({ code: "PRECONDITION_FAILED", message: "DNS_ZONE_LIMIT" });
    expect((await alice.api.dns.status()).access).toEqual({ allowed: true, limit: 1, zones: 1, source: "override", hasZones: true });
    const list = await admin.api.admin.users.list({ limit: 100 });
    expect(list.items.find((u) => u.id === alice.id)!.dns).toEqual({ allowed: true, limit: 1, zones: 1 });
    expect(list.items.find((u) => u.id === bob.id)!.dns).toEqual({ allowed: false, limit: 0, zones: 0 });
    // Alleen admins wijzigen de limiet.
    await expect(alice.api.admin.users.setDnsZones({ id: alice.id, maxZones: 50 })).rejects.toMatchObject({ code: "FORBIDDEN" });
    const act = await admin.api.admin.activity.search({ limit: 5, action: "admin.user.dns_zones.set" });
    expect(act.items[0]?.metadata).toMatchObject({ targetUserId: alice.id, from: null, to: 1 });
  });

  it("admin: altijd, zonder limiet, ook voor een gebruiker zonder toegang", async () => {
    expect((await admin.api.dns.status()).access).toMatchObject({ allowed: true, limit: null, source: "admin" });
    for (const n of ["a1.test", "a2.test", "a3.test"]) expect((await admin.api.dns.zones.create({ name: n, ownerUserId: null })).status).not.toBe("pending_verification");
    const z = await admin.api.dns.zones.create({ name: "voorbob.test", ownerUserId: bob.id });
    // Bob heeft zelf geen toegang: hij ziet de zone, maar alleen-lezen; de admin niet.
    expect(await bob.api.dns.zones.get({ id: z.id })).toMatchObject({ readOnly: true, permissions: { records: false, mailRecords: false, manage: false, delete: true } });
    expect((await admin.api.dns.zones.get({ id: z.id })).readOnly).toBe(false);
    expect((await bob.api.dns.zones.list()).find((x) => x.id === z.id)!.readOnly).toBe(true);
    expect((await bob.api.dns.status()).access).toMatchObject({ allowed: false, zones: 1, hasZones: true });
    await admin.api.dns.records.set(rec(z.id)).catch((e) => expect(e.message).not.toBe("DNS_NOT_ALLOWED"));
  });

  it("globale instelling: iedereen (standaardlimiet), met toestemming, alleen admins", async () => {
    const st = await admin.api.admin.dnsServer.setAccess({ mode: "everyone", defaultLimit: 2 });
    expect(st.access).toEqual({ mode: "everyone", defaultLimit: 2 });
    await expect(carol.api.admin.dnsServer.setAccess({ mode: "everyone", defaultLimit: 2 })).rejects.toMatchObject({ code: "FORBIDDEN" });
    // Iedereen: zonder eigen limiet de standaard; bob heeft er al één (van de admin), dus nog één.
    expect((await carol.api.dns.status()).access).toMatchObject({ allowed: true, limit: 2, source: "default" });
    await carol.api.dns.zones.create({ name: "carol1.test", ownerUserId: null });
    await carol.api.dns.zones.create({ name: "carol2.test", ownerUserId: null });
    await expect(carol.api.dns.zones.create({ name: "carol3.test", ownerUserId: null })).rejects.toMatchObject({ code: "PRECONDITION_FAILED", message: "DNS_ZONE_LIMIT" });
    // Een eigen limiet gaat voor, ook 0 (geen toegang).
    await limit(carol, 0);
    await expect(carol.api.dns.zones.create({ name: "carol3.test", ownerUserId: null })).rejects.toMatchObject(NOT_ALLOWED);
    await limit(carol, null);
    // Alleen admins: ook een gebruiker met een eigen limiet niet; zijn zones worden alleen-lezen.
    await admin.api.admin.dnsServer.setAccess({ mode: "admins", defaultLimit: 2 });
    await expect(alice.api.dns.zones.create({ name: "alice2.test", ownerUserId: null })).rejects.toMatchObject(NOT_ALLOWED);
    expect((await alice.api.dns.status()).access).toMatchObject({ allowed: false, limit: 0, source: "admins_only" });
    expect((await alice.api.dns.zones.list())[0]!.readOnly).toBe(true);
    await admin.api.dns.zones.create({ name: "a4.test", ownerUserId: null });
    // Met toestemming (standaard): carol zonder eigen limiet heeft geen toegang meer.
    await admin.api.admin.dnsServer.setAccess({ mode: "granted", defaultLimit: 2 });
    expect((await carol.api.dns.status()).access).toMatchObject({ allowed: false, zones: 2, source: "none" });
    expect((await alice.api.dns.status()).access).toMatchObject({ allowed: true, source: "override" });
  });

  it("pakket: de som van max_dns_zones over de lopende abonnementen", async () => {
    const db = getDb();
    const [p] = await db.insert(schema.plans).values({ name: "DNS", type: "web", templateIds: [await h.templateId("testweb")], ramMb: 256, cpuPct: 50, diskMb: 512, maxDnsZones: 2 }).returning();
    const [s1] = await db.insert(schema.subscriptions).values({ userId: carol.id, planId: p!.id, status: "active" }).returning();
    expect((await carol.api.dns.status()).access).toMatchObject({ allowed: true, limit: 2, source: "plan" });
    await db.insert(schema.subscriptions).values({ userId: carol.id, planId: p!.id, status: "active" });
    expect((await carol.api.dns.status()).access).toMatchObject({ limit: 4 });
    await db.update(schema.subscriptions).set({ status: "canceled" }).where(eq(schema.subscriptions.userId, carol.id));
    expect((await carol.api.dns.status()).access).toMatchObject({ allowed: false });
    expect(s1).toBeTruthy();
    // Het pakket via de API: veld maxDnsZones.
    const plan = (await admin.api.admin.plans.list()).find((x) => x.id === p!.id);
    expect(plan?.maxDnsZones).toBe(2);
  });

  it("toegang verliezen: zone blijft, alleen-lezen (geen records, import, TTL, verify), wel bekijken, export-pad, activiteit, sync en verwijderen", async () => {
    await limit(alice, 5);
    const id = await verifiedZone("verlies.test", alice.id);
    expect((await alice.api.dns.zones.get({ id })).readOnly).toBe(false);
    await limit(alice, 0);
    const z = await alice.api.dns.zones.get({ id });
    expect(z).toMatchObject({ readOnly: true, status: "active", permissions: { records: false, mailRecords: false, manage: false, delete: true } });
    await expect(alice.api.dns.records.set(rec(id))).rejects.toMatchObject(NOT_ALLOWED);
    await expect(alice.api.dns.records.delete({ zoneId: id, name: "www", type: "A" })).rejects.toMatchObject(NOT_ALLOWED);
    await expect(alice.api.dns.zones.update({ id, defaultTtl: 300 })).rejects.toMatchObject(NOT_ALLOWED);
    await expect(alice.api.dns.zones.import({ id, source: { kind: "zonefile", text: "www 60 IN A 192.0.2.1" }, overwrite: false, dryRun: true })).rejects.toMatchObject(NOT_ALLOWED);
    const pending = (await getDb().insert(schema.dnsZones).values({ name: "verlies2.test", ownerUserId: alice.id }).returning())[0]!.id;
    await expect(alice.api.dns.zones.verify({ id: pending, force: false })).rejects.toMatchObject(NOT_ALLOWED);
    await alice.api.dns.zones.activity({ id, limit: 10 });
    await alice.api.dns.zones.lastCheck({ id });
    await alice.api.dns.zones.sync({ id }).catch((e) => expect(e.message).not.toBe("DNS_NOT_ALLOWED"));
    // De admin kan de zone wel nog bewerken.
    await admin.api.dns.zones.update({ id, defaultTtl: 300 });
    expect(await alice.api.dns.zones.delete({ id })).toEqual({ ok: true });
    expect(await alice.api.dns.zones.delete({ id: pending })).toEqual({ ok: true });
    expect((await getDb().select().from(schema.dnsZones).where(inArray(schema.dnsZones.id, [id, pending]))).length).toBe(0);
  });

  it("subuser en domeinbeheerder: hun rechten zolang de eigenaar toegang heeft, daarna alleen-lezen", async () => {
    await limit(alice, 5);
    const id = await verifiedZone("klant.test", alice.id);
    const [srv] = await getDb().select({ id: schema.servers.id }).from(schema.servers).where(eq(schema.servers.uuid, site));
    await getDb().insert(schema.domains).values({ serverId: srv!.id, hostname: "www.klant.test" });
    const [md] = await getDb().insert(schema.mailDomains).values({ domain: "klant.test", ownerUserId: alice.id, verifiedAt: new Date() }).returning();
    await getDb().insert(schema.mailDomainAdmins).values({ domainId: md!.id, userId: mailer.id, permissions: ["dns"] });
    expect(await sub.api.dns.zones.get({ id })).toMatchObject({ role: "manager", readOnly: false, permissions: { records: true, manage: false, delete: false } });
    expect(await mailer.api.dns.zones.get({ id })).toMatchObject({ role: "mail", readOnly: false, permissions: { records: false, mailRecords: true } });
    // Het menu-item: zelf geen toegang, wel een zone via de eigenaar.
    expect((await sub.api.dns.status()).access).toMatchObject({ allowed: false, hasZones: true });
    expect((await mailer.api.dns.status()).access).toMatchObject({ allowed: false, hasZones: true });
    // Zelf maken mogen ze niet.
    await expect(sub.api.dns.zones.create({ name: "sub.test", ownerUserId: null })).rejects.toMatchObject(NOT_ALLOWED);

    await limit(alice, 0);
    expect(await sub.api.dns.zones.get({ id })).toMatchObject({ readOnly: true, permissions: { records: false, delete: false } });
    expect((await mailer.api.dns.zones.get({ id })).permissions.mailRecords).toBe(false);
    await expect(sub.api.dns.records.set(rec(id))).rejects.toMatchObject(NOT_ALLOWED);
    await expect(mailer.api.dns.records.set({ zoneId: id, name: "_dmarc", type: "TXT", ttl: 60, values: ["v=DMARC1; p=none"], previous: null })).rejects.toMatchObject(NOT_ALLOWED);
    await expect(sub.api.dns.zones.import({ id, source: { kind: "zonefile", text: "www 60 IN A 192.0.2.1" }, overwrite: false, dryRun: true })).rejects.toMatchObject(NOT_ALLOWED);
    // Verwijderen blijft voor de eigenaar en de admin.
    await expect(sub.api.dns.zones.delete({ id })).rejects.toMatchObject({ code: "FORBIDDEN", message: "OWNER_ONLY" });
    await limit(alice, 5);
  });

  it("API-sleutel: dezelfde regels als de gebruiker", async () => {
    const { key } = await bob.api.account.createApiKey({ name: "dns", permissions: [], expiresAt: null });
    const k = await withKey(key);
    await expect(k.dns.zones.create({ name: "sleutel.test", ownerUserId: null })).rejects.toMatchObject(NOT_ALLOWED);
    const bobs = (await bob.api.dns.zones.list()).find((z) => z.name === "voorbob.test")!;
    await expect(k.dns.records.set(rec(bobs.id))).rejects.toMatchObject(NOT_ALLOWED);
    expect((await k.dns.status()).access).toMatchObject({ allowed: false, hasZones: true });
    await limit(bob, 3);
    expect((await k.dns.zones.create({ name: "sleutel.test", ownerUserId: null })).readOnly).toBe(false);
    await limit(bob, 2);
    await expect(k.dns.zones.create({ name: "sleutel2.test", ownerUserId: null })).rejects.toMatchObject({ code: "PRECONDITION_FAILED", message: "DNS_ZONE_LIMIT" });
  });

  it("migratie 0060: bestaande zone-eigenaren krijgen een limiet gelijk aan hun aantal zones, de rest blijft zonder", async () => {
    const db = getDb();
    await db.update(schema.users).set({ maxDnsZones: null });
    const file = readFileSync(join(__dirname, "../../../../packages/db/migrations/0060_dns_access.sql"), "utf8");
    const update = file.split("--> statement-breakpoint").map((x) => x.trim()).find((x) => x.startsWith("UPDATE"))!;
    await db.execute(sql.raw(update));
    const rows = await db.select({ id: schema.users.id, max: schema.users.maxDnsZones }).from(schema.users).where(inArray(schema.users.id, [alice.id, bob.id, carol.id, sub.id, mailer.id]));
    const m = new Map(rows.map((r) => [r.id, r.max]));
    const count = async (u: TestUser) => (await db.select().from(schema.dnsZones).where(eq(schema.dnsZones.ownerUserId, u.id))).length;
    expect(m.get(alice.id)).toBe(await count(alice));
    expect(m.get(bob.id)).toBe(2);
    expect(m.get(carol.id)).toBe(2);
    expect(m.get(sub.id)).toBeNull();
    expect(m.get(mailer.id)).toBeNull();
    // Daarmee houden ze toegang, maar geen ruimte voor meer.
    await expect(carol.api.dns.zones.create({ name: "carol3.test", ownerUserId: null })).rejects.toMatchObject({ code: "PRECONDITION_FAILED", message: "DNS_ZONE_LIMIT" });
    expect((await carol.api.dns.zones.list())[0]!.readOnly).toBe(false);
  });
});
