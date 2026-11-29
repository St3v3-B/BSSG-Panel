/**
 * Domeinverificatie (security-review 1/12): TXT `_bssg-verify.<naam>` vóór route, certificaat, relay en applyDns.
 * Nep-DNS (geen echte lookups); alleen .test-domeinen.
 */
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { getDb, schema } from "./db";
import { domainVerifyToken, domainVerifyValue, verifyNames } from "./domain-verify";
import { setDnsLookup, type DnsLookup } from "./lib/dns";
import { relayHosts } from "./relay";
import { OWNER, useHarness, type TestUser } from "./test/harness";

const h = useHarness({ env: { NODE_PUBLIC_IP: "203.0.113.10" } });
let admin: TestUser, alice: TestUser, bob: TestUser, sub: TestUser;
let site = "", site2 = "", bobSite = "";

/** TXT-records per naam. */
const txt: Record<string, string[]> = {};
const fakeDns: DnsLookup = { a: async () => [], aaaa: async () => [], cname: async () => [], ns: async () => [], srv: async () => [], txt: async (n) => txt[n] ?? [] };
const add = (uuid: string, hostname: string, o: Record<string, unknown> = {}) => ({ uuid, hostname, protocol: "http" as const, targetPort: null, redirectTo: null, wildcard: false, dnsProviderId: null, ...o });
const limits = { cpuPct: 100, ramMb: 256, swapMb: 0, diskMb: 1024 };

beforeAll(async () => {
  setDnsLookup(fakeDns);
  admin = await h.user({ discordId: OWNER, name: "eigenaar", admin: true, totp: true });
  alice = await h.user({ discordId: "295000000000000001", name: "alice" });
  bob = await h.user({ discordId: "295000000000000002", name: "bob" });
  sub = await h.user({ discordId: "295000000000000003", name: "kijker" });
  const mk = async (name: string, ownerId: number) =>
    (await admin.api.admin.servers.create({ name, ownerId, nodeId: h.localNodeId, templateId: await h.templateId("testweb"), limits, allocationIds: [], variables: {}, startOnInstall: false })).uuid;
  site = await mk("Site", alice.id);
  site2 = await mk("Site twee", alice.id);
  bobSite = await mk("Bob", bob.id);
  await alice.api.subusers.invite({ uuid: site, who: sub.discordId, permissions: ["files.read"] });
}, 180_000);

afterAll(() => setDnsLookup(null));

describe("helpers", () => {
  it("verifyNames: hostnaam en elk niveau tot de apex; token per gebruiker", () => {
    expect(verifyNames("a.b.klant.test")).toEqual(["_bssg-verify.a.b.klant.test", "_bssg-verify.b.klant.test", "_bssg-verify.klant.test"]);
    expect(verifyNames("*.klant.test")).toEqual(["_bssg-verify.klant.test"]);
    expect(verifyNames("shop.klant.co.uk").at(-1)).toBe("_bssg-verify.klant.co.uk");
    expect(domainVerifyToken(alice.id)).not.toBe(domainVerifyToken(bob.id));
    expect(domainVerifyValue(alice.id)).toMatch(/^bssg-verify=[A-Za-z0-9_-]{24}$/);
  });
});

describe("domains.* met verificatie", () => {
  let apexId = 0, wwwId = 0;

  it("verificationValue: de waarde van de eigenaar; subuser zonder domain.manage → FORBIDDEN", async () => {
    expect(await alice.api.domains.verificationValue({ uuid: site })).toEqual({ value: domainVerifyValue(alice.id) });
    expect(await admin.api.domains.verificationValue({ uuid: site })).toEqual({ value: domainVerifyValue(alice.id) });
    await expect(sub.api.domains.verificationValue({ uuid: site })).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(bob.api.domains.verificationValue({ uuid: site })).rejects.toMatchObject({ code: "FORBIDDEN" });
  });

  it("zonder record: ongeverifieerd, geen route, geen relay-host, update zonder daemon", async () => {
    const puts = h.daemon.requests.filter((r) => r.method === "PUT" && r.path.startsWith("/api/routes/")).length;
    const d = await alice.api.domains.add(add(site, "klant.test"));
    const w = await alice.api.domains.add(add(site, "www.klant.test", { redirectTo: "klant.test" }));
    apexId = d.id;
    wwwId = w.id;
    expect(d.verifiedAt).toBeNull();
    expect(d.verification).toEqual({ name: "_bssg-verify.klant.test", value: domainVerifyValue(alice.id), status: "missing", actual: [], checkedAt: expect.any(Date) });
    expect(w.verification).toMatchObject({ name: "_bssg-verify.klant.test" });
    expect(h.daemon.routes.has("klant.test")).toBe(false);
    expect(h.daemon.routes.has("www.klant.test")).toBe(false);
    expect((await relayHosts(h.localNodeId)).map((x) => x.host)).not.toContain("klant.test");
    await alice.api.domains.update({ id: d.id, targetPort: 8081, redirectTo: null });
    expect(h.daemon.requests.filter((r) => r.method === "PUT" && r.path.startsWith("/api/routes/")).length).toBe(puts);
    expect((await alice.api.domains.list({ uuid: site })).find((x) => x.id === d.id)!.verification!.status).toBe("missing");
  });

  it("applyDns op een ongeverifieerd domein → DOMAIN_UNVERIFIED", async () => {
    const [p] = await getDb().insert(schema.dnsProviders).values({ name: "cf", type: "cloudflare", apiTokenEnc: "x", zones: [] }).returning();
    await getDb().update(schema.domains).set({ dnsProviderId: p!.id }).where(eq(schema.domains.id, apexId));
    await expect(alice.api.domains.applyDns({ id: apexId })).rejects.toMatchObject({ code: "PRECONDITION_FAILED", message: "DOMAIN_UNVERIFIED" });
    await getDb().update(schema.domains).set({ dnsProviderId: null }).where(eq(schema.domains.id, apexId));
    await getDb().delete(schema.dnsProviders).where(eq(schema.dnsProviders.id, p!.id));
  });

  it("verify: verkeerd record → wrong; force alleen voor admin; juist record op de apex → route, ook voor www", async () => {
    txt["_bssg-verify.klant.test"] = ["bssg-verify=iets-anders", "v=spf1 -all"];
    const r1 = await alice.api.domains.verify({ id: apexId });
    expect(r1.verifiedAt).toBeNull();
    expect(r1.verification).toMatchObject({ status: "wrong", actual: ["bssg-verify=iets-anders"] });
    await expect(alice.api.domains.verify({ id: apexId, force: true })).rejects.toMatchObject({ code: "FORBIDDEN", message: "ADMIN_ONLY" });
    await expect(sub.api.domains.verify({ id: apexId })).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(bob.api.domains.verify({ id: apexId })).rejects.toMatchObject({ code: "FORBIDDEN" });

    txt["_bssg-verify.klant.test"] = ["bssg-verify=iets-anders", domainVerifyValue(alice.id)];
    const r2 = await alice.api.domains.verify({ id: apexId });
    expect(r2.verifiedAt).toBeInstanceOf(Date);
    expect(r2.verification).toBeNull();
    expect(h.daemon.routes.get("klant.test")).toMatchObject({ host: "klant.test", server_uuid: site, port: 8081 });
    // www (zelfde server, onder de apex) gaat mee
    expect(h.daemon.routes.get("www.klant.test")).toMatchObject({ redirect_to: "klant.test" });
    expect((await alice.api.domains.list({ uuid: site })).find((x) => x.id === wwwId)!.verifiedAt).toBeInstanceOf(Date);
    expect((await relayHosts(h.localNodeId)).map((x) => x.host)).toEqual(expect.arrayContaining(["klant.test", "www.klant.test"]));
    // nog een keer: ongewijzigd
    expect((await alice.api.domains.verify({ id: apexId })).verifiedAt).toEqual(r2.verifiedAt);
    delete txt["_bssg-verify.klant.test"];
  });

  it("subdomein van een geverifieerd domein van dezelfde eigenaar: meteen geverifieerd, ook op een andere server", async () => {
    const d = await alice.api.domains.add(add(site2, "shop.klant.test"));
    expect(d.verifiedAt).toBeInstanceOf(Date);
    expect(h.daemon.routes.get("shop.klant.test")).toMatchObject({ server_uuid: site2 });
    // Een bovenliggende naam is niet gedekt.
    const sibling = await alice.api.domains.add(add(site2, "anders.test"));
    expect(sibling.verifiedAt).toBeNull();
  });

  it("andere klant: geverifieerd domein → DOMAIN_TAKEN; subdomein ervan zonder eigen record blijft ongeverifieerd", async () => {
    await expect(bob.api.domains.add(add(bobSite, "klant.test"))).rejects.toMatchObject({ code: "CONFLICT", message: "DOMAIN_TAKEN" });
    const d = await bob.api.domains.add(add(bobSite, "blog.klant.test"));
    expect(d.verifiedAt).toBeNull();
    expect(d.verification!.value).toBe(domainVerifyValue(bob.id));
    expect(h.daemon.routes.has("blog.klant.test")).toBe(false);
    // Alice's record bewijst niets voor Bob.
    txt["_bssg-verify.klant.test"] = [domainVerifyValue(alice.id)];
    expect((await bob.api.domains.verify({ id: d.id })).verification!.status).toBe("wrong");
    delete txt["_bssg-verify.klant.test"];
    await bob.api.domains.remove({ id: d.id });
  });

  it("squatting: een ongeverifieerde claim van een ander wijkt alleen voor wie het record heeft", async () => {
    const squat = await bob.api.domains.add(add(bobSite, "gekaapt.test"));
    expect(squat.verifiedAt).toBeNull();
    await expect(alice.api.domains.add(add(site, "gekaapt.test"))).rejects.toMatchObject({ code: "CONFLICT", message: "DOMAIN_TAKEN" });
    // Een eigen ongeverifieerde rij is gewoon bezet.
    await expect(bob.api.domains.add(add(bobSite, "gekaapt.test"))).rejects.toMatchObject({ code: "CONFLICT", message: "DOMAIN_TAKEN" });
    txt["_bssg-verify.gekaapt.test"] = [domainVerifyValue(alice.id)];
    const mine = await alice.api.domains.add(add(site, "gekaapt.test"));
    expect(mine.verifiedAt).toBeInstanceOf(Date);
    expect(h.daemon.routes.get("gekaapt.test")).toMatchObject({ server_uuid: site });
    expect(await bob.api.domains.list({ uuid: bobSite })).toEqual([]);
    // Nu geverifieerd: Bob kan hem niet meer terugpakken.
    txt["_bssg-verify.gekaapt.test"] = [domainVerifyValue(bob.id)];
    await expect(bob.api.domains.add(add(bobSite, "gekaapt.test"))).rejects.toMatchObject({ code: "CONFLICT", message: "DOMAIN_TAKEN" });
    delete txt["_bssg-verify.gekaapt.test"];
  });

  it("record vooraf gezet (op een tussenliggend niveau): add is meteen geverifieerd", async () => {
    txt["_bssg-verify.b.vooraf.test"] = [domainVerifyValue(bob.id)];
    const d = await bob.api.domains.add(add(bobSite, "a.b.vooraf.test"));
    expect(d.verifiedAt).toBeInstanceOf(Date);
    expect(h.daemon.routes.has("a.b.vooraf.test")).toBe(true);
    delete txt["_bssg-verify.b.vooraf.test"];
  });

  it("admin slaat over: add als admin en verify met force", async () => {
    const d = await admin.api.domains.add(add(bobSite, "admin.test"));
    expect(d.verifiedAt).toBeInstanceOf(Date);
    expect(h.daemon.routes.has("admin.test")).toBe(true);
    const p = await bob.api.domains.add(add(bobSite, "handmatig.test"));
    expect(p.verifiedAt).toBeNull();
    const f = await admin.api.domains.verify({ id: p.id, force: true });
    expect(f.verifiedAt).toBeInstanceOf(Date);
    expect(h.daemon.routes.has("handmatig.test")).toBe(true);
  });

  it("een geverifieerd maildomein van dezelfde eigenaar dekt webhostnamen eronder", async () => {
    await getDb().insert(schema.mailDomains).values({ domain: "post.test", ownerUserId: bob.id, verifiedAt: new Date() });
    expect((await bob.api.domains.add(add(bobSite, "www.post.test"))).verifiedAt).toBeInstanceOf(Date);
    // van een ander: niet
    expect((await alice.api.domains.add(add(site, "web.post.test"))).verifiedAt).toBeNull();
    // Een ongeverifieerd maildomein dekt niets.
    await getDb().insert(schema.mailDomains).values({ domain: "nogniet.test", ownerUserId: bob.id, verifiedAt: null });
    expect((await bob.api.domains.add(add(bobSite, "www.nogniet.test"))).verifiedAt).toBeNull();
  });

  it("verwijderen van een ongeverifieerd domein raakt de daemon niet", async () => {
    const d = (await alice.api.domains.list({ uuid: site2 })).find((x) => x.hostname === "anders.test")!;
    const dels = h.daemon.requests.filter((r) => r.method === "DELETE").length;
    await alice.api.domains.remove({ id: d.id });
    expect(h.daemon.requests.filter((r) => r.method === "DELETE").length).toBe(dels);
  });
});
