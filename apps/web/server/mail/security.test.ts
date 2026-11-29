/**
 * Beveiliging van de mailserver (mail.security.*, mail.mailboxSecurity.*, mail.relay.*, myMail.mailboxSecurity.*) tegen
 * een echte Postgres en een nep-daemon: limieten naar de daemon, overschrijdingen en automatisch blokkeren uit de
 * gebeurtenissen, brute force per IP (oplopend, beschermde IP's), app-wachtwoorden (ook de SQL-functie die Dovecot
 * gebruikt), webmail-only, relay-host en eigendom (klant A vs B).
 */
import { eq, sql } from "drizzle-orm";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { getDb, schema } from "../db";
import { decrypt } from "../lib/crypto";
import type { RecordedRequest } from "../test/fake-daemon";
import { OWNER, useHarness, type TestUser } from "../test/harness";
import { verifyMailPassword } from "./core";
import { withRelay } from "./checks";
import { appPasswordLookup, blockMinutes, DEFAULT_SECURITY, generateAppPassword, isProtectedIp, normalizeIp, parseCidr, pushSecurity, rateLimitEntries, securitySettings } from "./security";
import { ingestEvents } from "./trace";

const h = useHarness({ env: { MAIL_HOSTNAME: "mail.panel.test", MAIL_PUBLIC_IPV4: "203.0.113.10" } });
let admin: TestUser, alice: TestUser, bob: TestUser;
let aliceDom = 0;
let aliceBox = 0;
let bobBox = 0;
let adminBox = 0;

const fake = {
  ratelimits: [] as Array<{ default: { hour: number; day: number }; mailboxes: Array<{ address: string; hour: number; day: number }> }>,
  postscreen: [] as Array<{ allow: string[]; deny: string[] }>,
  relay: [] as Array<Record<string, unknown>>,
  relayTests: [] as Array<Record<string, unknown>>,
  relayStatus: 204,
};

function override(r: RecordedRequest): { status: number; body?: unknown } | undefined {
  const path = new URL(r.path, "http://x").pathname;
  const b = (r.body ?? {}) as Record<string, unknown>;
  if (r.method === "PUT" && path === "/api/mail/ratelimits") return fake.ratelimits.push(b as never), { status: 204 };
  if (r.method === "PUT" && path === "/api/mail/postscreen") return fake.postscreen.push(b as never), { status: 204 };
  if (r.method === "PUT" && path === "/api/mail/relay") {
    fake.relay.push(b);
    return fake.relayStatus === 204 ? { status: 204 } : { status: fake.relayStatus, body: { error: "bad_request", message: "invalid input: relay host" } };
  }
  if (r.method === "POST" && path === "/api/mail/relay/test") {
    fake.relayTests.push(b);
    return { status: 200, body: b.password === "goed-wachtwoord" ? { ok: true, stage: "done" } : { ok: false, stage: "auth", error: "535 5.7.8 authentication failed" } };
  }
  if (path === "/api/mail/mailboxes/quota") return { status: 200, body: { items: [] } };
  if (r.method === "PUT" && path === "/api/mail/quarantine/allowlist") return { status: 204 };
  return undefined;
}

const iso = (msAgo: number) => new Date(Date.now() - msAgo).toISOString();
const rl = (user: string, o: { window?: "hour" | "day"; limit?: number; sent?: number; refused?: number; ms?: number } = {}) => ({
  time: iso(o.ms ?? 1000),
  source: "rspamd",
  kind: "ratelimit",
  authenticated: true,
  sender: user,
  nrcpt: 1,
  queue_id: "4XTR1zRL0001",
  window: o.window ?? "hour",
  limit: o.limit ?? 100,
  sent: o.sent ?? 100,
  refused: o.refused ?? 1,
});
const fail = (ip: string, o: { attempts?: number; service?: string; user?: string; ms?: number; source?: string } = {}) => ({
  time: iso(o.ms ?? 1000),
  source: o.source ?? "dovecot",
  kind: "auth_failed",
  service: o.service ?? "imap",
  ip,
  user: o.user ?? "info@klant.test",
  attempts: o.attempts ?? 1,
});

beforeAll(async () => {
  h.daemon.override = override;
  admin = await h.user({ discordId: OWNER, name: "eigenaar", admin: true, totp: true });
  alice = await h.user({ discordId: "292000000000000001", name: "alice" });
  bob = await h.user({ discordId: "292000000000000002", name: "bob" });
  for (const u of [alice, bob]) await admin.api.mail.quotas.set({ userId: u.id, enabled: true, maxDomains: 2, maxMailboxes: 3, maxAliases: 2, maxStorageMb: 3072 });
  const db = getDb();
  const [a] = await db.insert(schema.mailDomains).values({ domain: "klant.test", ownerUserId: alice.id, verifiedAt: new Date() }).returning();
  const [b] = await db.insert(schema.mailDomains).values({ domain: "ander.test", ownerUserId: bob.id, verifiedAt: new Date() }).returning();
  const [p] = await db.insert(schema.mailDomains).values({ domain: "panel.test", verifiedAt: new Date() }).returning();
  aliceDom = a!.id;
  const mk = async (domainId: number, localPart: string, domain: string) => (await db.insert(schema.mailMailboxes).values({ domainId, localPart, address: `${localPart}@${domain}`, passwordHash: "{ARGON2ID}x" }).returning())[0]!.id;
  aliceBox = await mk(aliceDom, "info", "klant.test");
  bobBox = await mk(b!.id, "post", "ander.test");
  adminBox = await mk(p!.id, "beheer", "panel.test");
});

beforeEach(() => {
  fake.ratelimits = [];
  fake.postscreen = [];
  fake.relay = [];
  fake.relayTests = [];
  fake.relayStatus = 204;
});

describe("hulpfuncties", () => {
  it("IP's en CIDR's normaliseren en beschermde adressen herkennen", () => {
    expect(normalizeIp("::ffff:203.0.113.7")).toBe("203.0.113.7");
    expect(normalizeIp("2001:0db8:0000:0000:0000:0000:0000:0001")).toBe("2001:db8::1");
    expect(normalizeIp("geen ip")).toBeNull();
    expect(parseCidr("198.51.100.77/24")?.text).toBe("198.51.100.0/24");
    expect(parseCidr("2001:db8::/32")?.text).toBe("2001:db8::/32");
    expect(parseCidr("1.2.3.4/33")).toBeNull();
    const s = { neverBlock: ["198.51.100.0/28"] };
    for (const ip of ["127.0.0.1", "10.1.2.3", "172.20.0.1", "192.168.1.1", "::1", "fd00::5", "fe80::1", "203.0.113.10", "198.51.100.9"]) expect(isProtectedIp(ip, s), ip).toBe(true);
    for (const ip of ["198.51.100.99", "203.0.113.66", "2001:db8::66"]) expect(isProtectedIp(ip, s), ip).toBe(false);
  });

  it("blokkadeduur loopt op (×4) tot het maximum", () => {
    const bf = DEFAULT_SECURITY.bruteForce;
    expect([1, 2, 3, 4, 5, 6].map((l) => blockMinutes(l, bf))).toEqual([15, 60, 240, 960, 3840, 10_080]);
  });

  it("app-wachtwoorden: 4×4 tekens, sleutel zoals in Postgres", async () => {
    const pw = generateAppPassword();
    expect(pw).toMatch(/^[a-z2-9]{4}(-[a-z2-9]{4}){3}$/);
    const [r] = (await getDb().execute(sql`select left(encode(sha256(convert_to(${pw}::text, 'UTF8')), 'hex'), 16) as k`)) as unknown as Array<{ k: string }>;
    expect(r!.k).toBe(appPasswordLookup(pw));
  });

  it("relay-host maakt de poort-25-check optioneel", () => {
    const rep = { checkedAt: new Date(), ok: false, checks: [{ id: "outbound_25" as const, ok: false, required: true, detail: "blocked", hint: null, data: null }] };
    expect(withRelay(rep, false).ok).toBe(false);
    const w = withRelay(rep, true);
    expect(w.ok).toBe(true);
    expect(w.checks[0]).toMatchObject({ required: false });
  });
});

describe("mail.security (admin)", () => {
  it("instellingen: standaard, opslaan (CIDR's genormaliseerd), naar de daemon; alleen admins", async () => {
    expect(await admin.api.mail.security.settings()).toEqual(DEFAULT_SECURITY);
    const s = await admin.api.mail.security.updateSettings({ ...DEFAULT_SECURITY, sendLimitHour: 50, neverBlock: ["198.51.100.7"], postscreenAllow: ["192.0.2.0/24"], postscreenDeny: ["2001:db8:bad::1"] });
    expect(s.neverBlock).toEqual(["198.51.100.7/32"]);
    expect(s.postscreenDeny).toEqual(["2001:db8:bad::1/128"]);
    expect(fake.ratelimits.at(-1)?.default).toEqual({ hour: 50, day: 500 });
    expect(fake.postscreen.at(-1)).toEqual({ allow: ["192.0.2.0/24"], deny: ["2001:db8:bad::1/128"] });
    await expect(admin.api.mail.security.updateSettings({ ...DEFAULT_SECURITY, neverBlock: ["geen-ip"] })).rejects.toMatchObject({ code: "BAD_REQUEST", message: "MAIL_INVALID_CIDR" });
    await expect(alice.api.mail.security.settings()).rejects.toMatchObject({ code: "FORBIDDEN" });
    await admin.api.mail.security.updateSettings(DEFAULT_SECURITY);
  });

  it("limiet per klant en per mailbox: in de map alleen wat afwijkt van de standaard", async () => {
    await admin.api.mail.security.setCustomerLimits({ userId: alice.id, sendLimitHour: 20, sendLimitDay: null });
    expect(await admin.api.mail.security.customerLimits({ userId: alice.id })).toEqual({ userId: alice.id, sendLimitHour: 20, sendLimitDay: null });
    expect(fake.ratelimits.at(-1)?.mailboxes).toEqual([{ address: "info@klant.test", hour: 20, day: 500 }]);
    const v = await admin.api.mail.mailboxSecurity.update({ id: aliceBox, sendLimitDay: 0 });
    expect(v.effective).toEqual({ hour: 20, day: 0, hourSource: "customer", daySource: "mailbox" });
    expect(await rateLimitEntries(await securitySettings())).toEqual([{ address: "info@klant.test", hour: 20, day: 0 }]);
    // Klant mag zijn limieten zien, niet wijzigen.
    expect((await alice.api.myMail.mailboxSecurity.get({ id: aliceBox })).effective.hour).toBe(20);
    await expect(alice.api.myMail.mailboxSecurity.update({ id: aliceBox, sendLimitHour: 5000 })).rejects.toMatchObject({ code: "FORBIDDEN", message: "MAIL_ADMIN_ONLY" });
    await admin.api.mail.mailboxSecurity.update({ id: aliceBox, sendLimitDay: null });
    await admin.api.mail.security.setCustomerLimits({ userId: alice.id, sendLimitHour: null, sendLimitDay: null });
    expect(await rateLimitEntries(await securitySettings())).toEqual([]);
  });

  it("limiet uit het pakket: mailbox > klant > pakket > standaard; meerdere pakketten = het ruimste; alleen lopende abonnementen", async () => {
    const db = getDb();
    const [tpl] = await db.select().from(schema.templates).where(eq(schema.templates.type, "web"));
    const base = { description: "", type: "web" as const, templateIds: [tpl!.id], ramMb: 256, cpuPct: 50, diskMb: 1024, allocations: 0, mailDomains: 1, mailMailboxes: 5, mailAliases: 5, mailStorageMb: 1024 };
    const [p1] = await db.insert(schema.plans).values({ ...base, name: "Mail S", mailSendLimitHour: 30, mailSendLimitDay: null }).returning();
    const [p2] = await db.insert(schema.plans).values({ ...base, name: "Mail L", mailSendLimitHour: 60, mailSendLimitDay: 0 }).returning();
    const [s1] = await db.insert(schema.subscriptions).values({ userId: alice.id, planId: p1!.id, status: "active", free: true }).returning();
    try {
      // Pakket: uur uit het pakket, dag de standaard.
      expect(await rateLimitEntries(await securitySettings())).toEqual([{ address: "info@klant.test", hour: 30, day: 500 }]);
      expect((await admin.api.mail.mailboxSecurity.get({ id: aliceBox })).effective).toEqual({ hour: 30, day: 500, hourSource: "plan", daySource: "default" });
      // Twee lopende pakketten: het ruimste per venster (0 = geen limiet wint).
      const [s2] = await db.insert(schema.subscriptions).values({ userId: alice.id, planId: p2!.id, status: "past_due", free: true }).returning();
      expect(await rateLimitEntries(await securitySettings())).toEqual([{ address: "info@klant.test", hour: 60, day: 0 }]);
      // Een opgezegd of opgeschort abonnement telt niet.
      await db.update(schema.subscriptions).set({ status: "canceled" }).where(eq(schema.subscriptions.id, s2!.id));
      expect(await rateLimitEntries(await securitySettings())).toEqual([{ address: "info@klant.test", hour: 30, day: 500 }]);
      // Klant gaat voor het pakket, de mailbox voor de klant.
      await admin.api.mail.security.setCustomerLimits({ userId: alice.id, sendLimitHour: 20, sendLimitDay: null });
      expect((await admin.api.mail.mailboxSecurity.get({ id: aliceBox })).effective).toEqual({ hour: 20, day: 500, hourSource: "customer", daySource: "default" });
      const v = await admin.api.mail.mailboxSecurity.update({ id: aliceBox, sendLimitHour: 7 });
      expect(v.effective).toMatchObject({ hour: 7, hourSource: "mailbox" });
      await admin.api.mail.mailboxSecurity.update({ id: aliceBox, sendLimitHour: null });
      await admin.api.mail.security.setCustomerLimits({ userId: alice.id, sendLimitHour: null, sendLimitDay: null });
      // Een pakketwijziging gaat meteen naar de daemon (lopende abonnementen).
      fake.ratelimits.length = 0;
      const plan = (await admin.api.admin.plans.list()).find((p) => p.id === p1!.id)!;
      expect(plan).toMatchObject({ mailSendLimitHour: 30, mailSendLimitDay: null });
      const { id: _id, templates: _t, activeSubscriptions: _a, ...input } = plan;
      await admin.api.admin.plans.update({ ...input, id: p1!.id, mailSendLimitDay: 250 });
      expect(fake.ratelimits.at(-1)?.mailboxes).toEqual([{ address: "info@klant.test", hour: 30, day: 250 }]);
      await expect(admin.api.admin.plans.update({ ...input, id: p1!.id, mailSendLimitHour: -1 })).rejects.toMatchObject({ code: "BAD_REQUEST" });
    } finally {
      await db.delete(schema.subscriptions).where(eq(schema.subscriptions.userId, alice.id));
      await db.delete(schema.plans).where(eq(schema.plans.id, p1!.id));
      await db.delete(schema.plans).where(eq(schema.plans.id, p2!.id));
    }
    expect(await rateLimitEntries(await securitySettings())).toEqual([]);
    expect(s1!.id).toBeGreaterThan(0);
  });

  it("overschrijdingen uit de gebeurtenissen; automatisch blokkeren bij 3× de limiet; deblokkeren", async () => {
    await ingestEvents([rl("info@klant.test", { sent: 100, refused: 5 }) as never], null);
    let hits = await admin.api.mail.security.sendHits();
    expect(hits[0]).toMatchObject({ address: "info@klant.test", mailboxId: aliceBox, window: "hour", sent: 100, limit: 100, refused: 5 });
    expect(await admin.api.mail.security.blockedSenders()).toEqual([]);
    await ingestEvents([rl("info@klant.test", { sent: 100, refused: 200 }) as never], null);
    const blocked = await admin.api.mail.security.blockedSenders();
    expect(blocked).toEqual([expect.objectContaining({ mailboxId: aliceBox, address: "info@klant.test", reason: "auto: 300 recipients in one hour (limit 100)" })]);
    // Postfix leest de view.
    const view = await getDb().select().from(schema.mailVSendBlocked);
    expect(view.map((r) => r.address)).toEqual(["info@klant.test"]);
    // Klant ziet de blokkade, kan hem niet opheffen (geen procedure); admin wel.
    expect((await alice.api.myMail.mailboxSecurity.get({ id: aliceBox })).sendBlockedAt).not.toBeNull();
    const v = await admin.api.mail.mailboxSecurity.unblockSending({ id: aliceBox });
    expect(v.sendBlockedAt).toBeNull();
    expect(v.recentHits.length).toBe(2);
    expect(await getDb().select().from(schema.mailVSendBlocked)).toEqual([]);
    // Factor 0: alleen melden.
    await admin.api.mail.security.updateSettings({ ...DEFAULT_SECURITY, autoBlockFactor: 0 });
    await ingestEvents([rl("info@klant.test", { sent: 100, refused: 900 }) as never], null);
    expect(await admin.api.mail.security.blockedSenders()).toEqual([]);
    await admin.api.mail.security.updateSettings(DEFAULT_SECURITY);
    // Met de hand blokkeren.
    expect((await admin.api.mail.mailboxSecurity.blockSending({ id: bobBox, reason: "spam gemeld" })).sendBlockedReason).toBe("manual: spam gemeld");
    await admin.api.mail.mailboxSecurity.unblockSending({ id: bobBox });
    // Notificatie voor admins in het panel.
    const n = await getDb().select().from(schema.notifications).where(eq(schema.notifications.userId, admin.id));
    expect(n.some((x) => /Mailbox blocked for sending/.test(JSON.stringify(x)))).toBe(true);
    hits = await admin.api.mail.security.sendHits({ limit: 2 });
    expect(hits.length).toBe(2);
  });

  it("brute force: drempel, oplopende blokkade, beschermde IP's tellen niet, opheffen", async () => {
    const ip = "203.0.113.66";
    await ingestEvents([fail(ip, { attempts: 4 }), fail(ip, { attempts: 5, source: "postfix", service: "submission", user: undefined })] as never, null);
    expect(await admin.api.mail.security.ipBlocks.list()).toEqual([]);
    await ingestEvents([fail(ip, { user: "admin@klant.test" }), fail("127.0.0.1", { attempts: 50 }), fail("172.20.0.1", { attempts: 50 }), fail("203.0.113.10", { attempts: 50 })] as never, null);
    let blocks = await admin.api.mail.security.ipBlocks.list();
    expect(blocks).toEqual([expect.objectContaining({ ip, reason: "bruteforce", level: 1, failures: 10, active: true, services: ["imap", "submission"] })]);
    expect(blocks[0]!.usernames).toEqual(expect.arrayContaining(["info@klant.test", "admin@klant.test"]));
    expect(blocks[0]!.expiresAt.getTime() - blocks[0]!.createdAt.getTime()).toBe(15 * 60_000);
    expect((await getDb().select().from(schema.mailVIpBlocks)).map((r) => r.ip)).toEqual([ip]);
    // Tijdens de blokkade telt niets mee.
    await ingestEvents([fail(ip, { attempts: 100 })] as never, null);
    expect((await admin.api.mail.security.ipBlocks.list({ status: "all", limit: 100 })).length).toBe(1);
    const summary = await admin.api.mail.security.authFailures();
    expect(summary.find((s) => s.ip === ip)).toMatchObject({ failures: 10, blocked: true, protected: false });
    expect(summary.some((s) => s.ip === "127.0.0.1")).toBe(false);
    // Opheffen; daarna opnieuw tien: tweede blokkade duurt 4× zo lang.
    await admin.api.mail.security.ipBlocks.lift({ id: blocks[0]!.id });
    expect(await getDb().select().from(schema.mailVIpBlocks)).toEqual([]);
    await new Promise((r) => setTimeout(r, 30));
    await ingestEvents([fail(ip, { attempts: 10, ms: 1 })] as never, null);
    blocks = await admin.api.mail.security.ipBlocks.list();
    expect(blocks[0]).toMatchObject({ ip, level: 2, failures: 10 });
    expect(blocks[0]!.expiresAt.getTime() - blocks[0]!.createdAt.getTime()).toBe(60 * 60_000);
    await admin.api.mail.security.ipBlocks.lift({ id: blocks[0]!.id });
    await expect(admin.api.mail.security.ipBlocks.lift({ id: 999_999 })).rejects.toMatchObject({ code: "NOT_FOUND", message: "MAIL_IP_BLOCK_NOT_FOUND" });
  });

  it("met de hand blokkeren; nooit loopback, privé of de eigen IP's", async () => {
    const b = await admin.api.mail.security.ipBlocks.add({ ip: "2001:DB8::99", minutes: 60, note: "scanner" });
    expect(b).toMatchObject({ ip: "2001:db8::99", reason: "manual", active: true, note: "scanner" });
    for (const ip of ["127.0.0.1", "10.0.0.5", "203.0.113.10", "::1"]) await expect(admin.api.mail.security.ipBlocks.add({ ip, minutes: 5, note: null })).rejects.toMatchObject({ code: "BAD_REQUEST", message: "MAIL_IP_PROTECTED" });
    await expect(admin.api.mail.security.ipBlocks.add({ ip: "geen-ip", minutes: 5, note: null })).rejects.toMatchObject({ message: "MAIL_INVALID_CIDR" });
    await admin.api.mail.security.ipBlocks.lift({ id: b.id });
    await expect(alice.api.mail.security.ipBlocks.add({ ip: "198.51.100.200", minutes: 5, note: null })).rejects.toMatchObject({ code: "FORBIDDEN" });
  });
});

describe("app-wachtwoorden en webmail-only", () => {
  it("aanmaken (hash + sleutel), Dovecot-functie, laatst gebruikt, intrekken; andermans mailbox → NOT_FOUND", async () => {
    const r = await alice.api.myMail.mailboxSecurity.createAppPassword({ mailboxId: aliceBox, name: "Thunderbird" });
    expect(r.password).toMatch(/^[a-z2-9]{4}(-[a-z2-9]{4}){3}$/);
    const [row] = await getDb().select().from(schema.mailAppPasswords).where(eq(schema.mailAppPasswords.id, r.appPassword.id));
    expect(row!.passwordHash.startsWith("{ARGON2ID}$argon2id$")).toBe(true);
    expect(await verifyMailPassword(row!.passwordHash, r.password)).toBe(true);
    expect(row!.lookup).toBe(appPasswordLookup(r.password));
    // Wat Dovecot (passdb 2) doet: de juiste hash terug, en last_used bijgewerkt; fout wachtwoord → geen rij.
    const good = (await getDb().execute(sql`select "user", password from mail.app_password_auth('INFO@klant.test', ${r.password}, '198.51.100.23')`)) as unknown as Array<{ user: string; password: string }>;
    expect(good).toEqual([{ user: "info@klant.test", password: row!.passwordHash }]);
    expect((await getDb().execute(sql`select * from mail.app_password_auth('info@klant.test', 'fout-fout-fout', '')`)).length).toBe(0);
    expect((await getDb().execute(sql`select * from mail.app_password_auth('post@ander.test', ${r.password}, '')`)).length).toBe(0);
    const v = await alice.api.myMail.mailboxSecurity.get({ id: aliceBox });
    expect(v.appPasswords).toEqual([expect.objectContaining({ id: r.appPassword.id, name: "Thunderbird", lastUsedIp: "198.51.100.23" })]);
    expect(v.appPasswords[0]!.lastUsedAt).not.toBeNull();
    // Inactieve mailbox: Dovecot vindt niets.
    await getDb().update(schema.mailMailboxes).set({ active: false }).where(eq(schema.mailMailboxes.id, aliceBox));
    expect((await getDb().execute(sql`select * from mail.app_password_auth('info@klant.test', ${r.password}, '')`)).length).toBe(0);
    await getDb().update(schema.mailMailboxes).set({ active: true }).where(eq(schema.mailMailboxes.id, aliceBox));

    await expect(bob.api.myMail.mailboxSecurity.get({ id: aliceBox })).rejects.toMatchObject({ code: "NOT_FOUND", message: "MAIL_MAILBOX_NOT_FOUND" });
    await expect(bob.api.myMail.mailboxSecurity.createAppPassword({ mailboxId: aliceBox, name: "x" })).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(bob.api.myMail.mailboxSecurity.revokeAppPassword({ id: r.appPassword.id })).rejects.toMatchObject({ code: "NOT_FOUND", message: "MAIL_APP_PASSWORD_NOT_FOUND" });
    await expect(alice.api.myMail.mailboxSecurity.get({ id: adminBox })).rejects.toMatchObject({ code: "NOT_FOUND" });
    await alice.api.myMail.mailboxSecurity.revokeAppPassword({ id: r.appPassword.id });
    expect((await alice.api.myMail.mailboxSecurity.get({ id: aliceBox })).appPasswords).toEqual([]);
  });

  it("max. 20 per mailbox (admin)", async () => {
    for (let i = 0; i < 20; i++) await getDb().insert(schema.mailAppPasswords).values({ mailboxId: adminBox, name: `app ${i}`, passwordHash: "x", lookup: `k${i}` });
    await expect(admin.api.mail.mailboxSecurity.createAppPassword({ mailboxId: adminBox, name: "te veel" })).rejects.toMatchObject({ code: "PRECONDITION_FAILED", message: "MAIL_APP_PASSWORD_LIMIT" });
    const one = (await admin.api.mail.mailboxSecurity.get({ id: adminBox })).appPasswords[0]!;
    await admin.api.mail.mailboxSecurity.revokeAppPassword({ id: one.id });
    expect((await admin.api.mail.mailboxSecurity.createAppPassword({ mailboxId: adminBox, name: "nu wel" })).appPassword.name).toBe("nu wel");
    await getDb().delete(schema.mailAppPasswords).where(eq(schema.mailAppPasswords.mailboxId, adminBox));
  });

  it("webmail-only staat in de view voor Dovecot; 2FA resetten", async () => {
    await alice.api.myMail.mailboxSecurity.update({ id: aliceBox, webmailOnly: true });
    const [v] = await getDb().select().from(schema.mailVMailboxes).where(eq(schema.mailVMailboxes.address, "info@klant.test"));
    expect(v!.webmailOnly).toBe(true);
    await getDb().update(schema.mailMailboxes).set({ totpSecretEnc: "x", totpEnabledAt: new Date() }).where(eq(schema.mailMailboxes.id, aliceBox));
    expect((await alice.api.myMail.mailboxSecurity.get({ id: aliceBox })).totpEnabled).toBe(true);
    expect((await alice.api.myMail.mailboxSecurity.resetTotp({ id: aliceBox })).totpEnabled).toBe(false);
    expect((await admin.api.mail.mailboxSecurity.update({ id: aliceBox, webmailOnly: false })).webmailOnly).toBe(false);
  });
});

describe("mail.relay", () => {
  it("instellen (wachtwoord versleuteld, nooit terug), naar de daemon, testen met het opgeslagen wachtwoord, uitzetten", async () => {
    expect(await admin.api.mail.relay.get()).toMatchObject({ enabled: false, hasPassword: false });
    const base = { enabled: true, host: "smtp.relay.test", port: 587, security: "starttls" as const, username: "relay-user" };
    await expect(admin.api.mail.relay.update({ ...base, password: null })).rejects.toMatchObject({ code: "PRECONDITION_FAILED", message: "MAIL_RELAY_PASSWORD_REQUIRED" });
    const r = await admin.api.mail.relay.update({ ...base, password: "goed-wachtwoord" });
    expect(r).toMatchObject({ enabled: true, host: "smtp.relay.test", hasPassword: true, applyError: null });
    expect(r.appliedAt).not.toBeNull();
    expect(JSON.stringify(r)).not.toContain("goed-wachtwoord");
    expect(fake.relay.at(-1)).toEqual({ ...base, password: "goed-wachtwoord" });
    const [stored] = await getDb().select().from(schema.settings).where(eq(schema.settings.key, "mail.relay"));
    expect(JSON.stringify(stored!.value)).not.toContain("goed-wachtwoord");
    expect(decrypt((stored!.value as { passwordEnc: string }).passwordEnc)).toBe("goed-wachtwoord");
    // Testen met het opgeslagen wachtwoord, en met een ander.
    expect(await admin.api.mail.relay.test({ host: "smtp.relay.test", port: 587, security: "starttls", username: "relay-user", password: null })).toEqual({ ok: true, stage: "done", error: null });
    expect(await admin.api.mail.relay.test({ host: "smtp.relay.test", port: 587, security: "starttls", username: "relay-user", password: "fout" })).toMatchObject({ ok: false, stage: "auth" });
    // Daemon weigert de gegevens.
    fake.relayStatus = 400;
    await expect(admin.api.mail.relay.update({ ...base, password: null })).rejects.toMatchObject({ code: "BAD_REQUEST", message: "MAIL_RELAY_INVALID" });
    fake.relayStatus = 204;
    // Het uur-tick zet alles opnieuw.
    const n = fake.relay.length;
    await pushSecurity();
    expect(fake.relay.length).toBe(n + 1);
    expect(fake.ratelimits.length).toBe(1);
    expect(fake.postscreen.length).toBe(1);
    const off = await admin.api.mail.relay.update({ ...base, enabled: false, password: null });
    expect(off.enabled).toBe(false);
    expect(fake.relay.at(-1)).toEqual({ enabled: false });
    await expect(alice.api.mail.relay.get()).rejects.toMatchObject({ code: "FORBIDDEN" });
  });
});
