/**
 * Delen (sharing.ts, dns/members.ts): uitnodigen per e-mail voor een gameserver en een website (bestaand en nieuw
 * account), eenmalig, verlopen, intrekken, opnieuw versturen, rechten wijzigen vóór acceptatie, rate limits, rechten van
 * de uitnodiger, geen lek over het bestaan van een account; en een DNS-zone delen (rollen afgedwongen, ook via een
 * API-sleutel; leden verwijderen/delen niet; alleen-lezen als de eigenaar zijn toegang verliest; menu; zelf vertrekken).
 * Mail via een nep-SMTP-server, PowerDNS via een nep-client.
 */
import { buildRouter, createCallerFactory, type Ctx } from "@panel/api";
import { and, desc, eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { implementation } from "./index";
import { createContext } from "./context";
import { getDb, schema } from "./db";
import { setPdnsClient, type PdnsClient } from "./dns/pdns";
import { resetDnsCache, setDnsEnabled } from "./dns/state";
import { setDnsLookup } from "./lib/dns";
import { resetLimiter } from "./lib/ratelimit";
import { FakeSmtp } from "./test/fake-smtp";
import { OWNER, useHarness, type TestUser } from "./test/harness";

const h = useHarness({ env: { PDNS_API_KEY: "test", PDNS_DB_PASSWORD: "pdnspdnspdnspdnspdns1234", DNS_PRIMARY_HOSTNAME: "ns1.panel.test", DNS_PRIMARY_IPV4: "192.0.2.53" } });
const caller = createCallerFactory(buildRouter(implementation));
const smtp = new FakeSmtp();
const PW = "een lang eigen wachtwoord";

const fakePdns = new Proxy({} as PdnsClient, {
  get: (_t, p) => (p === "then" ? undefined : async () => (p === "getZone" ? null : p === "cryptokeys" || p === "listZones" ? [] : p === "exportZone" ? "" : undefined)),
});

let ipSeq = 10;
const anonCtx = async (): Promise<Ctx> => ({ ...(await h.ctxFor(null)), ip: `198.51.100.${ipSeq++ % 250}` });
const cookieFrom = (ctx: Ctx) => ctx.resHeaders.getSetCookie().filter((c) => c.startsWith("panel_session=")).pop()!.split(";")[0]!;
const withKey = async (key: string) => caller(await createContext(new Request("http://panel.test/api/trpc", { headers: { authorization: `Bearer ${key}` } }), new Headers()));
const lastToken = () => /\/invite\/r\/([A-Za-z0-9_-]+)/.exec(FakeSmtp.decoded(smtp.mails.at(-1)!))![1]!;
const mailText = () => FakeSmtp.decoded(smtp.mails.at(-1)!);

let admin: TestUser, alice: TestUser, bob: TestUser, existing: TestUser, sub: TestUser;
let game = "", site = "";
let seq = 0;
const uname = () => `gast.${++seq}`;

async function acceptNew(token: string, username = uname()) {
  const ctx = await anonCtx();
  const r = await caller(ctx).invites.acceptNew({ token, username, password: PW });
  const cookie = cookieFrom(ctx);
  const uctx = await h.ctxFor(cookie);
  const [u] = await getDb().select().from(schema.users).where(eq(schema.users.loginUsername, username));
  return { r, api: caller(uctx), user: u! };
}

const subuserOf = async (uuid: string, userId: number) => {
  const [s] = await getDb().select({ p: schema.subusers.permissions }).from(schema.subusers).innerJoin(schema.servers, eq(schema.servers.id, schema.subusers.serverId)).where(and(eq(schema.servers.uuid, uuid), eq(schema.subusers.userId, userId)));
  return s?.p ?? null;
};

beforeAll(async () => {
  setPdnsClient(fakePdns);
  setDnsLookup({ a: async () => [], aaaa: async () => [], cname: async () => [], ns: async () => [], srv: async () => [], txt: async () => [] });
  await setDnsEnabled(true);
  await smtp.start();
  admin = await h.user({ discordId: OWNER, name: "eigenaar", admin: true, totp: true });
  alice = await h.user({ discordId: "297000000000000001", name: "alice" });
  bob = await h.user({ discordId: "297000000000000002", name: "bob" });
  existing = await h.user({ discordId: "297000000000000003", name: "bestaand" });
  sub = await h.user({ discordId: "297000000000000004", name: "helper" });
  await getDb().update(schema.users).set({ email: "bestaand@example.test", emailVerifiedAt: new Date() }).where(eq(schema.users.id, existing.id));
  await admin.api.admin.smtp.set({ host: "127.0.0.1", port: smtp.port, security: "none", username: null, password: null, from: "panel@panel.test", fromName: "Test Panel" });
  const limits = { cpuPct: 100, ramMb: 256, swapMb: 0, diskMb: 1024 };
  game = (await admin.api.admin.servers.create({ name: "SMP", ownerId: alice.id, nodeId: h.localNodeId, templateId: await h.templateId("testgame"), limits, allocationIds: [await h.allocation(25671)], variables: {}, startOnInstall: false })).uuid;
  site = (await admin.api.admin.servers.create({ name: "Site", ownerId: alice.id, nodeId: h.localNodeId, templateId: await h.templateId("testweb"), limits, allocationIds: [], variables: {}, startOnInstall: false })).uuid;
  await alice.api.subusers.invite({ uuid: game, who: sub.discordId, permissions: ["console.read"] });
}, 180_000);
afterAll(async () => {
  await smtp.stop();
  setPdnsClient(null);
  setDnsLookup(null);
  resetDnsCache();
});
beforeEach(async () => {
  smtp.mails.length = 0;
  await resetLimiter();
});

describe("uitnodigen per e-mail: server", () => {
  it("gameserver, nieuw account: mail met eenmalige link, account zonder quotum of DNS, subuser met de gekozen rechten", async () => {
    const sent = await alice.api.invites.create({ resource: { kind: "server", uuid: game }, email: "  Nieuw.Speler@Example.TEST ", permissions: ["console.read", "files.read"] });
    expect(sent).toMatchObject({ ok: true, email: "nieuw.speler@example.test" });
    expect(smtp.mails).toHaveLength(1);
    expect(smtp.mails[0]!.to).toEqual(["nieuw.speler@example.test"]);
    // De geldigheid staat in de mail.
    expect(mailText()).toContain(sent.expiresAt.toUTCString());
    expect(mailText()).toContain("game server SMP");
    const list = await alice.api.invites.list({ resource: { kind: "server", uuid: game } });
    expect(list).toEqual([expect.objectContaining({ email: "nieuw.speler@example.test", permissions: ["console.read", "files.read"], dnsRole: null, invitedBy: "alice", expired: false })]);
    const token = lastToken();
    // Alleen de hash staat in de database.
    const rows = await getDb().select().from(schema.resourceInvites);
    expect(JSON.stringify(rows)).not.toContain(token);
    const info = await caller(await anonCtx()).invites.info({ token });
    expect(info).toMatchObject({ kind: "server", resourceName: "SMP", serverType: "game", invitedBy: "alice", email: "nieuw.speler@example.test" });

    const { r, api, user } = await acceptNew(token);
    expect(r).toEqual({ ok: true, kind: "server", href: `/servers/${game}` });
    expect(await subuserOf(game, user.id)).toEqual(["console.read", "files.read"]);
    expect(user).toMatchObject({ email: "nieuw.speler@example.test", maxDnsZones: 0, discordId: null });
    expect(user.emailVerifiedAt).not.toBeNull();
    const [quota] = await getDb().select().from(schema.userQuotas).where(eq(schema.userQuotas.userId, user.id));
    expect(quota).toBeUndefined();
    // Ook als iedereen standaard eigen DNS heeft: dit account niet.
    await admin.api.admin.dnsServer.setAccess({ mode: "everyone", defaultLimit: 3 });
    expect((await api.dns.status()).access).toMatchObject({ allowed: false, hasZones: false });
    await admin.api.admin.dnsServer.setAccess({ mode: "granted", defaultLimit: 5 });
    // De nieuwe sessie werkt en ziet de server.
    expect((await api.servers.get({ uuid: game })).permissions).toEqual(["console.read", "files.read"]);
    expect(await api.invites.list({ resource: { kind: "server", uuid: game } }).catch((e) => e.message)).toBe("OWNER_ONLY");
    // Eenmalig.
    await expect(caller(await anonCtx()).invites.info({ token })).rejects.toMatchObject({ code: "BAD_REQUEST", message: "INVALID_INVITE" });
    await expect(acceptNew(token)).rejects.toMatchObject({ message: "INVALID_INVITE" });
    expect(await alice.api.invites.list({ resource: { kind: "server", uuid: game } })).toEqual([]);
    // In het activiteitenlog van de server.
    const act = await alice.api.servers.activity({ uuid: game, limit: 20 });
    expect(act.items.map((a) => a.action)).toEqual(expect.arrayContaining(["server.subuser.invite_email", "server.subuser.invite_accepted"]));
    expect(act.items.find((a) => a.action === "server.subuser.invite_accepted")!.metadata).toMatchObject({ newAccount: true, acceptedBy: user.id });
    // Inloggen met de gekozen naam en wachtwoord werkt.
    await caller(await anonCtx()).auth.passwordLogin({ username: user.loginUsername!, password: PW });
  });

  it("website, bestaand account: zelfde antwoord en lijst als zonder account; accepteren ingelogd", async () => {
    const a = await alice.api.invites.create({ resource: { kind: "server", uuid: site }, email: "bestaand@example.test", permissions: ["files.read"] });
    const mailExisting = smtp.mails.at(-1)!;
    const tokenExisting = lastToken();
    const b = await alice.api.invites.create({ resource: { kind: "server", uuid: site }, email: "niemand@example.test", permissions: ["files.read"] });
    const mailNobody = smtp.mails.at(-1)!;
    // Geen lek: zelfde vorm van antwoord, zelfde onderwerp, en beide staan als open uitnodiging in de lijst.
    expect(Object.keys(a).sort()).toEqual(Object.keys(b).sort());
    expect(mailExisting.subject).toBe(mailNobody.subject);
    expect(FakeSmtp.decoded(mailExisting)).toContain("website Site");
    const list = await alice.api.invites.list({ resource: { kind: "server", uuid: site } });
    expect(list.map((i) => i.email).sort()).toEqual(["bestaand@example.test", "niemand@example.test"]);
    expect(list.every((i) => Object.keys(i).length === Object.keys(list[0]!).length)).toBe(true);
    expect(await subuserOf(site, existing.id)).toBeNull();
    const r = await existing.api.invites.accept({ token: tokenExisting });
    expect(r.href).toBe(`/servers/${site}`);
    expect(await subuserOf(site, existing.id)).toEqual(["files.read"]);
    expect((await existing.api.servers.list()).some((s) => s.uuid === site)).toBe(true);
    const act = await alice.api.servers.activity({ uuid: site, limit: 10 });
    expect(act.items.find((x) => x.action === "server.subuser.invite_accepted")!.metadata).toMatchObject({ newAccount: false, acceptedBy: existing.id });
  });

  it("verlopen, intrekken, opnieuw versturen (oude link vervalt) en rechten wijzigen vóór acceptatie", async () => {
    await alice.api.invites.create({ resource: { kind: "server", uuid: game }, email: "later@example.test", permissions: ["console.read"] });
    const first = lastToken();
    const [inv] = await alice.api.invites.list({ resource: { kind: "server", uuid: game } });
    await alice.api.invites.update({ id: inv!.id, permissions: ["console.read", "power"] });
    await alice.api.invites.resend({ id: inv!.id });
    const second = lastToken();
    expect(second).not.toBe(first);
    await expect(caller(await anonCtx()).invites.info({ token: first })).rejects.toMatchObject({ message: "INVALID_INVITE" });
    // Verlopen.
    await getDb().update(schema.resourceInvites).set({ expiresAt: new Date(Date.now() - 1000) }).where(eq(schema.resourceInvites.id, inv!.id));
    await expect(caller(await anonCtx()).invites.info({ token: second })).rejects.toMatchObject({ message: "INVALID_INVITE" });
    expect((await alice.api.invites.list({ resource: { kind: "server", uuid: game } }))[0]).toMatchObject({ expired: true });
    // Opnieuw versturen maakt hem weer geldig, met de gewijzigde rechten.
    await alice.api.invites.resend({ id: inv!.id });
    const third = lastToken();
    const { user } = await acceptNew(third);
    expect(await subuserOf(game, user.id)).toEqual(["console.read", "power"]);

    await alice.api.invites.create({ resource: { kind: "server", uuid: game }, email: "ingetrokken@example.test", permissions: [] });
    const t = lastToken();
    const [inv2] = (await alice.api.invites.list({ resource: { kind: "server", uuid: game } })).filter((i) => i.email === "ingetrokken@example.test");
    await alice.api.invites.revoke({ id: inv2!.id });
    await expect(acceptNew(t)).rejects.toMatchObject({ message: "INVALID_INVITE" });
    expect(await alice.api.invites.list({ resource: { kind: "server", uuid: game } })).toEqual([]);
    const act = await alice.api.servers.activity({ uuid: game, limit: 30 });
    expect(act.items.map((a) => a.action)).toEqual(expect.arrayContaining(["server.subuser.invite_update", "server.subuser.invite_resend", "server.subuser.invite_revoke"]));
  });

  it("adressen genormaliseerd: hetzelfde adres in andere schrijfwijze is al uitgenodigd", async () => {
    await alice.api.invites.create({ resource: { kind: "server", uuid: site }, email: "Dubbel@Example.test", permissions: [] });
    await expect(alice.api.invites.create({ resource: { kind: "server", uuid: site }, email: "dubbel@EXAMPLE.TEST", permissions: [] })).rejects.toMatchObject({ code: "CONFLICT", message: "ALREADY_INVITED" });
  });

  it("alleen wie de gebruikers beheert: geen subuser, vreemde, API-sleutel of anoniem; ids raden helpt niet", async () => {
    const input = { resource: { kind: "server" as const, uuid: game }, email: "x@example.test", permissions: [] };
    await expect(sub.api.invites.create(input)).rejects.toMatchObject({ code: "FORBIDDEN", message: "OWNER_ONLY" });
    await expect(bob.api.invites.create(input)).rejects.toMatchObject({ code: "FORBIDDEN", message: "NO_ACCESS" });
    await expect(bob.api.invites.list({ resource: input.resource })).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect((await h.anon()).invites.create(input)).rejects.toMatchObject({ code: "UNAUTHORIZED" });
    const { key } = await alice.api.account.createApiKey({ name: "k", permissions: ["console.read"], expiresAt: null });
    await expect((await withKey(key)).invites.create(input)).rejects.toMatchObject({ code: "FORBIDDEN", message: "NOT_WITH_API_KEY" });
    await alice.api.invites.create({ resource: { kind: "server", uuid: game }, email: "raden@example.test", permissions: [] });
    const [inv] = await alice.api.invites.list({ resource: { kind: "server", uuid: game } });
    for (const u of [bob, sub]) {
      await expect(u.api.invites.revoke({ id: inv!.id })).rejects.toMatchObject({ code: "NOT_FOUND", message: "INVITE_NOT_FOUND" });
      await expect(u.api.invites.update({ id: inv!.id, permissions: ["power"] })).rejects.toMatchObject({ code: "NOT_FOUND" });
      await expect(u.api.invites.resend({ id: inv!.id })).rejects.toMatchObject({ code: "NOT_FOUND" });
    }
    // Een admin mag wel.
    await admin.api.invites.revoke({ id: inv!.id });
  });

  it("geen rechten-escalatie: de uitnodiging werkt niet meer als de uitnodiger geen eigenaar meer is", async () => {
    await alice.api.invites.create({ resource: { kind: "server", uuid: site }, email: "escalatie@example.test", permissions: ["files.write", "database.manage"] });
    const token = lastToken();
    await admin.api.admin.servers.updateOwner({ uuid: site, ownerId: bob.id });
    await expect(caller(await anonCtx()).invites.info({ token })).rejects.toMatchObject({ message: "INVALID_INVITE" });
    await expect(acceptNew(token)).rejects.toMatchObject({ message: "INVALID_INVITE" });
    await admin.api.admin.servers.updateOwner({ uuid: site, ownerId: alice.id });
    // De eigenaar kan zichzelf niet als subuser toevoegen via een uitnodiging.
    const t2 = lastToken();
    await expect(alice.api.invites.accept({ token: t2 })).rejects.toMatchObject({ code: "BAD_REQUEST", message: "IS_OWNER" });
  });

  it("rate limits per server, per uitnodiger en per adres; zonder SMTP geen uitnodiging", async () => {
    const lastBucket = async () => {
      const [a] = await getDb().select().from(schema.activityLog).where(eq(schema.activityLog.action, "server.subuser.invite_limited")).orderBy(desc(schema.activityLog.id)).limit(1);
      return a?.metadata.bucket;
    };
    const r = { kind: "server" as const, uuid: game };
    for (let i = 0; i < 10; i++) await alice.api.invites.create({ resource: r, email: `rl${i}@example.test`, permissions: [] });
    await expect(alice.api.invites.create({ resource: r, email: "rl-extra@example.test", permissions: [] })).rejects.toMatchObject({ code: "TOO_MANY_REQUESTS", message: "RATE_LIMITED" });
    expect(await lastBucket()).toBe("res");
    await resetLimiter();
    // Per adres: vijf mails per dag (over alle resources en uitnodigers heen), ook via opnieuw versturen.
    const [inv] = (await alice.api.invites.list({ resource: r })).filter((i) => i.email === "rl0@example.test");
    for (let i = 0; i < 5; i++) await alice.api.invites.resend({ id: inv!.id });
    await expect(alice.api.invites.resend({ id: inv!.id })).rejects.toMatchObject({ code: "TOO_MANY_REQUESTS" });
    expect(await lastBucket()).toBe("email");
    await resetLimiter();
    // Per uitnodiger: 20 per uur over servers heen (de uitnodiger wordt als eerste gecontroleerd).
    for (let i = 0; i < 10; i++) await alice.api.invites.create({ resource: { kind: "server", uuid: site }, email: `rs${i}@example.test`, permissions: [] });
    for (let i = 0; i < 10; i++) await alice.api.invites.resend({ id: (await alice.api.invites.list({ resource: r }))[i]!.id });
    await expect(alice.api.invites.create({ resource: { kind: "server", uuid: site }, email: "rs-extra@example.test", permissions: [] })).rejects.toMatchObject({ code: "TOO_MANY_REQUESTS" });
    expect(await lastBucket()).toBe("inviter");
    // Ongeldige tokens per IP.
    const ctx = await anonCtx();
    const api = caller(ctx);
    for (let i = 0; i < 20; i++) await expect(api.invites.info({ token: `onzin-token-${i}-aaaaaaaaaaaaaa` })).rejects.toMatchObject({ message: "INVALID_INVITE" });
    await expect(api.invites.info({ token: "onzin-token-x-aaaaaaaaaaaaaa" })).rejects.toMatchObject({ code: "TOO_MANY_REQUESTS" });
    // Zonder SMTP.
    await resetLimiter();
    await admin.api.admin.smtp.set({ host: null, port: 587, security: "starttls", username: null, from: null, fromName: null });
    await expect(alice.api.invites.create({ resource: { kind: "server", uuid: site }, email: "geen-smtp@example.test", permissions: [] })).rejects.toMatchObject({ code: "PRECONDITION_FAILED", message: "SMTP_NOT_CONFIGURED" });
    await admin.api.admin.smtp.set({ host: "127.0.0.1", port: smtp.port, security: "none", username: null, password: null, from: "panel@panel.test", fromName: "Test Panel" });
    // Opruimen voor de volgende tests.
    for (const uuid of [game, site]) for (const i of await alice.api.invites.list({ resource: { kind: "server", uuid } })) await alice.api.invites.revoke({ id: i.id });
  });

  it("gebruikersnaam bezet bij een nieuw account; de uitnodiging blijft dan geldig", async () => {
    await alice.api.invites.create({ resource: { kind: "server", uuid: game }, email: "naam@example.test", permissions: [] });
    const token = lastToken();
    const taken = uname();
    await acceptNew(await (async () => {
      await alice.api.invites.create({ resource: { kind: "server", uuid: site }, email: "naam@example.test", permissions: [] });
      return lastToken();
    })(), taken);
    await expect(acceptNew(token, taken)).rejects.toMatchObject({ code: "CONFLICT", message: "USERNAME_TAKEN" });
    await acceptNew(token);
  });
});

describe("een DNS-zone delen", () => {
  let zoneId = 0;
  let manager: TestUser, reader: TestUser, mailer: TestUser;
  const rec = (name = "www", type: "A" | "MX" = "A", values = ["192.0.2.80"]) => ({ zoneId, name, type, ttl: 60, values, previous: null });

  beforeAll(async () => {
    await admin.api.admin.users.setDnsZones({ id: alice.id, maxZones: 2 });
    zoneId = (await getDb().insert(schema.dnsZones).values({ name: "gedeeld.test", ownerUserId: alice.id, verifiedAt: new Date() }).returning())[0]!.id;
    manager = await h.user({ discordId: "297000000000000011", name: "beheerder" });
    reader = await h.user({ discordId: "297000000000000012", name: "lezer" });
    mailer = await h.user({ discordId: "297000000000000013", name: "postbode" });
  });

  it("delen op naam met drie rollen; leden hebben geen eigen DNS nodig; menu en lijst", async () => {
    expect((await reader.api.dns.status()).access).toMatchObject({ allowed: false, hasZones: false });
    expect(await alice.api.dns.members.add({ id: zoneId, who: "beheerder", role: "manage" })).toMatchObject({ role: "manage", addedBy: "alice", user: { id: manager.id } });
    await alice.api.dns.members.add({ id: zoneId, who: reader.discordId, role: "read" });
    await alice.api.dns.members.add({ id: zoneId, who: "Postbode", role: "mail" });
    await expect(alice.api.dns.members.add({ id: zoneId, who: "lezer", role: "manage" })).rejects.toMatchObject({ code: "CONFLICT", message: "ALREADY_MEMBER" });
    await expect(alice.api.dns.members.add({ id: zoneId, who: "alice", role: "read" })).rejects.toMatchObject({ code: "BAD_REQUEST", message: "IS_OWNER" });
    await expect(alice.api.dns.members.add({ id: zoneId, who: "niemand-hier", role: "read" })).rejects.toMatchObject({ code: "NOT_FOUND", message: "USER_NOT_FOUND" });
    // Een e-mailadres zoekt nooit een account op.
    await expect(alice.api.dns.members.add({ id: zoneId, who: "bestaand@example.test", role: "read" })).rejects.toMatchObject({ message: "USE_EMAIL_INVITE" });
    expect((await alice.api.dns.members.list({ id: zoneId })).map((m) => [m.user.id, m.role])).toEqual([[manager.id, "manage"], [reader.id, "read"], [mailer.id, "mail"]]);
    const s = await reader.api.dns.status();
    expect(s.access).toMatchObject({ allowed: false, hasZones: true });
    expect(await reader.api.dns.zones.list()).toEqual([expect.objectContaining({ id: zoneId, role: "viewer", shared: true })]);
    expect((await manager.api.dns.zones.list())[0]).toMatchObject({ role: "manager", shared: true });
    expect((await alice.api.dns.zones.get({ id: zoneId })).permissions).toMatchObject({ share: true, delete: true });
    const act = await alice.api.dns.zones.activity({ id: zoneId, limit: 10 });
    expect(act.items.filter((a) => a.action === "dns.member.add")).toHaveLength(3);
  });

  it("rollen afgedwongen: beheren, alleen lezen, alleen mailrecords; leden verwijderen en delen niet", async () => {
    // Beheren.
    await manager.api.dns.records.set(rec());
    await manager.api.dns.zones.import({ id: zoneId, source: { kind: "zonefile", text: "www2 60 IN A 192.0.2.81" }, overwrite: false, dryRun: true });
    await manager.api.dns.zones.check({ id: zoneId });
    expect((await manager.api.dns.zones.get({ id: zoneId })).permissions).toMatchObject({ records: true, manage: false, delete: false, share: false });
    // Alleen lezen.
    const rz = await reader.api.dns.zones.get({ id: zoneId });
    expect(rz.permissions).toMatchObject({ records: false, mailRecords: false, manage: false, delete: false, share: false, export: true });
    await reader.api.dns.zones.export({ id: zoneId });
    await reader.api.dns.zones.lastCheck({ id: zoneId });
    await expect(reader.api.dns.records.set(rec())).rejects.toMatchObject({ code: "FORBIDDEN", message: "DNS_READ_ONLY_ROLE" });
    await expect(reader.api.dns.records.delete({ zoneId, name: "www", type: "A" })).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(reader.api.dns.zones.import({ id: zoneId, source: { kind: "zonefile", text: "x 60 IN A 192.0.2.1" }, overwrite: false, dryRun: true })).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(reader.api.dns.zones.check({ id: zoneId })).rejects.toMatchObject({ code: "FORBIDDEN", message: "DNS_READ_ONLY_ROLE" });
    // Alleen mailrecords.
    await mailer.api.dns.records.set(rec("@", "MX", ["10 mail.gedeeld.test."]));
    await expect(mailer.api.dns.records.set(rec())).rejects.toMatchObject({ code: "FORBIDDEN", message: "DNS_RECORD_NOT_ALLOWED" });
    await expect(mailer.api.dns.zones.export({ id: zoneId })).rejects.toMatchObject({ code: "FORBIDDEN" });
    // Niemand van de leden mag verwijderen, DNSSEC uitzetten of delen.
    for (const u of [manager, reader, mailer]) {
      await expect(u.api.dns.zones.delete({ id: zoneId })).rejects.toMatchObject({ code: "FORBIDDEN", message: "OWNER_ONLY" });
      await expect(u.api.dns.zones.update({ id: zoneId, dnssec: false })).rejects.toMatchObject({ code: "FORBIDDEN", message: "OWNER_ONLY" });
      await expect(u.api.dns.members.add({ id: zoneId, who: "bob", role: "read" })).rejects.toMatchObject({ code: "FORBIDDEN", message: "OWNER_ONLY" });
      await expect(u.api.dns.members.list({ id: zoneId })).rejects.toMatchObject({ code: "FORBIDDEN" });
      await expect(u.api.dns.members.remove({ id: zoneId, userId: reader.id })).rejects.toMatchObject({ code: "FORBIDDEN" });
      await expect(u.api.invites.create({ resource: { kind: "dns_zone", zoneId }, email: "verder@example.test", dnsRole: "read" })).rejects.toMatchObject({ code: "FORBIDDEN", message: "OWNER_ONLY" });
    }
    // Een vreemde ziet de zone niet.
    await expect(bob.api.dns.zones.get({ id: zoneId })).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(bob.api.dns.members.list({ id: zoneId })).rejects.toMatchObject({ code: "NOT_FOUND" });
  });

  it("via een API-sleutel telt een lidmaatschap niet; de eigenaar wel (maar delen niet met een sleutel)", async () => {
    const { key } = await manager.api.account.createApiKey({ name: "dns", permissions: ["domain.manage"], expiresAt: null });
    const k = await withKey(key);
    await expect(k.dns.zones.get({ id: zoneId })).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(k.dns.records.set(rec())).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(k.dns.members.leave({ id: zoneId })).rejects.toMatchObject({ code: "FORBIDDEN", message: "NOT_WITH_API_KEY" });
    const { key: ownerKey } = await alice.api.account.createApiKey({ name: "dns", permissions: [], expiresAt: null });
    const ok = await withKey(ownerKey);
    expect((await ok.dns.zones.get({ id: zoneId })).role).toBe("owner");
    await expect(ok.dns.members.add({ id: zoneId, who: "bob", role: "read" })).rejects.toMatchObject({ code: "FORBIDDEN", message: "NOT_WITH_API_KEY" });
    await expect(ok.invites.create({ resource: { kind: "dns_zone", zoneId }, email: "sleutel@example.test", dnsRole: "read" })).rejects.toMatchObject({ code: "FORBIDDEN", message: "NOT_WITH_API_KEY" });
  });

  it("verliest de eigenaar zijn DNS-toegang, dan zijn de leden ook alleen-lezen", async () => {
    await admin.api.admin.users.setDnsZones({ id: alice.id, maxZones: 0 });
    expect(await manager.api.dns.zones.get({ id: zoneId })).toMatchObject({ readOnly: true, permissions: { records: false } });
    await expect(manager.api.dns.records.set(rec())).rejects.toMatchObject({ code: "FORBIDDEN", message: "DNS_NOT_ALLOWED" });
    await expect(mailer.api.dns.records.set(rec("@", "MX", ["20 mx2.gedeeld.test."]))).rejects.toMatchObject({ message: "DNS_NOT_ALLOWED" });
    // Delen kan dan niet, stoppen met delen wel.
    await expect(alice.api.dns.members.add({ id: zoneId, who: "bob", role: "read" })).rejects.toMatchObject({ message: "DNS_NOT_ALLOWED" });
    await admin.api.admin.users.setDnsZones({ id: alice.id, maxZones: 2 });
    await manager.api.dns.records.set(rec());
  });

  it("rol wijzigen, lid verwijderen en zelf vertrekken (activiteitenlog)", async () => {
    await alice.api.dns.members.update({ id: zoneId, userId: reader.id, role: "manage" });
    expect((await reader.api.dns.zones.get({ id: zoneId })).role).toBe("manager");
    await alice.api.dns.members.update({ id: zoneId, userId: reader.id, role: "read" });
    await reader.api.dns.members.leave({ id: zoneId });
    await expect(reader.api.dns.zones.get({ id: zoneId })).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect((await reader.api.dns.status()).access).toMatchObject({ hasZones: false });
    await expect(reader.api.dns.members.leave({ id: zoneId })).rejects.toMatchObject({ code: "NOT_FOUND", message: "NOT_A_MEMBER" });
    // De eigenaar is geen lid.
    await expect(alice.api.dns.members.leave({ id: zoneId })).rejects.toMatchObject({ message: "NOT_A_MEMBER" });
    await alice.api.dns.members.remove({ id: zoneId, userId: mailer.id });
    await expect(mailer.api.dns.zones.get({ id: zoneId })).rejects.toMatchObject({ code: "NOT_FOUND" });
    const act = (await alice.api.dns.zones.activity({ id: zoneId, limit: 30 })).items.map((a) => a.action);
    expect(act).toEqual(expect.arrayContaining(["dns.member.update", "dns.member.leave", "dns.member.remove"]));
  });

  it("per e-mail delen: nieuw account wordt lid met de rol, zonder eigen DNS; admin mag ook delen", async () => {
    await expect(alice.api.invites.create({ resource: { kind: "dns_zone", zoneId }, email: "zone@example.test" })).rejects.toMatchObject({ code: "BAD_REQUEST", message: "DNS_ROLE_REQUIRED" });
    await alice.api.invites.create({ resource: { kind: "dns_zone", zoneId }, email: "zone@example.test", dnsRole: "mail" });
    expect(mailText()).toContain("DNS zone gedeeld.test");
    const [inv] = await alice.api.invites.list({ resource: { kind: "dns_zone", zoneId } });
    expect(inv).toMatchObject({ dnsRole: "mail", permissions: [] });
    await alice.api.invites.update({ id: inv!.id, dnsRole: "read" });
    expect(await caller(await anonCtx()).invites.info({ token: lastToken() })).toMatchObject({ kind: "dns_zone", resourceName: "gedeeld.test", dnsRole: "read", serverType: null });
    const { r, api, user } = await acceptNew(lastToken());
    expect(r).toEqual({ ok: true, kind: "dns_zone", href: `/dns/${zoneId}` });
    expect(await api.dns.zones.get({ id: zoneId })).toMatchObject({ role: "viewer", shared: true });
    expect((await api.dns.status()).access).toMatchObject({ allowed: false, hasZones: true });
    await expect(api.dns.zones.create({ name: "eigen.test", ownerUserId: null })).rejects.toMatchObject({ message: "DNS_NOT_ALLOWED" });
    const act = await alice.api.dns.zones.activity({ id: zoneId, limit: 10 });
    expect(act.items.find((a) => a.action === "dns.member.invite_accepted")!.metadata).toMatchObject({ role: "read", acceptedBy: user.id, newAccount: true });
    // Admin deelt een zone van een ander.
    expect(await admin.api.dns.members.add({ id: zoneId, who: "bob", role: "read" })).toMatchObject({ role: "read" });
    await admin.api.dns.members.remove({ id: zoneId, userId: bob.id });
    // Zone weg → leden en uitnodigingen weg.
    await alice.api.invites.create({ resource: { kind: "dns_zone", zoneId }, email: "weg@example.test", dnsRole: "read" });
    const t = lastToken();
    await alice.api.dns.zones.delete({ id: zoneId });
    await expect(caller(await anonCtx()).invites.info({ token: t })).rejects.toMatchObject({ message: "INVALID_INVITE" });
    expect(await getDb().select().from(schema.dnsZoneMembers).where(eq(schema.dnsZoneMembers.zoneId, zoneId))).toEqual([]);
  });
});
