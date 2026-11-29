/**
 * webmail: 2FA (TOTP), webmail-only, app-wachtwoorden en de koppeling met de brute-force-blokkade van de mailserver
 * (geblokkeerd IP komt er niet in; mislukte logins en foute codes tellen mee). Echte Postgres (harness).
 */
import { buildWebmailRouter, createWebmailCallerFactory, type WebmailCtx } from "@panel/api/webmail";
import { eq } from "drizzle-orm";
import { beforeAll, describe, expect, it } from "vitest";
import { getDb, schema } from "../db";
import { hashMailPassword, verifyMailPassword } from "../mail/core";
import { DEFAULT_SECURITY, saveSecuritySettings } from "../mail/security";
import { totpNow } from "../lib/totp";
import { useHarness } from "../test/harness";
import { createWebmailContext, webmailImplementation } from "./index";
import { WEBMAIL_COOKIE } from "./session";

const MAIL_HOST = "mail.panel.test";
const h = useHarness({ env: { MAIL_HOSTNAME: MAIL_HOST } });
const caller = createWebmailCallerFactory(buildWebmailRouter(webmailImplementation));
const A = "dirk@panel.test";
const PW = "dirk-wachtwoord-123";
let mailboxId = 0;

let ipSeq = 1;
const nextIp = () => `192.0.2.${ipSeq++}`;

async function ctxFor(cookie: string | null, ip: string): Promise<WebmailCtx> {
  const headers = new Headers({ host: MAIL_HOST, "x-panel-site": "webmail", "user-agent": "vitest", "x-forwarded-for": ip });
  if (cookie) headers.set("cookie", cookie);
  return createWebmailContext(new Request(`http://${MAIL_HOST}/api/webmail/trpc`, { headers }), new Headers());
}

async function login(input: { address: string; password: string; totp?: string }, ip = nextIp()) {
  const ctx = await ctxFor(null, ip);
  await caller(ctx).auth.login(input);
  const cookie = ctx.resHeaders.getSetCookie().find((c) => c.startsWith(`${WEBMAIL_COOKIE}=`))!.split(";")[0]!;
  return caller(await ctxFor(cookie, ip));
}
const anon = async (ip = nextIp()) => caller(await ctxFor(null, ip));

beforeAll(async () => {
  void h;
  const db = getDb();
  const [d] = await db.insert(schema.mailDomains).values({ domain: "panel.test", verifiedAt: new Date() }).returning();
  const [m] = await db.insert(schema.mailMailboxes).values({ domainId: d!.id, localPart: "dirk", address: A, passwordHash: await hashMailPassword(PW) }).returning();
  mailboxId = m!.id;
});

describe("webmail-beveiliging", () => {
  it("2FA: instellen, aanzetten, inloggen met code, foute code, uitzetten", async () => {
    const api = await login({ address: A, password: PW });
    expect(await api.account.security()).toEqual({ webmailOnly: false, totpEnabled: false, appPasswords: [] });
    await expect(api.account.totpSetup({ currentPassword: "fout-fout-fout" })).rejects.toMatchObject({ code: "FORBIDDEN", message: "INVALID_PASSWORD" });
    await expect(api.account.totpEnable({ code: "123456" })).rejects.toMatchObject({ code: "PRECONDITION_FAILED", message: "TOTP_NOT_SET_UP" });
    const setup = await api.account.totpSetup({ currentPassword: PW });
    expect(setup.otpauthUrl).toContain("otpauth://totp/");
    const wrong = totpNow(setup.secret) === "000000" ? "111111" : "000000";
    await expect(api.account.totpEnable({ code: wrong })).rejects.toMatchObject({ code: "UNAUTHORIZED", message: "INVALID_TOTP" });
    expect((await api.account.totpEnable({ code: totpNow(setup.secret) })).totpEnabled).toBe(true);

    await expect((await anon()).auth.login({ address: A, password: PW })).rejects.toMatchObject({ code: "UNAUTHORIZED", message: "TOTP_REQUIRED" });
    await expect((await anon()).auth.login({ address: A, password: PW, totp: wrong })).rejects.toMatchObject({ code: "UNAUTHORIZED", message: "INVALID_TOTP" });
    // Fout wachtwoord met een code: nog steeds INVALID_CREDENTIALS (geen hint over de 2FA).
    await expect((await anon()).auth.login({ address: A, password: "fout-fout-fout", totp: totpNow(setup.secret) })).rejects.toMatchObject({ message: "INVALID_CREDENTIALS" });
    const api2 = await login({ address: A, password: PW, totp: totpNow(setup.secret) });
    await expect(api2.account.totpDisable({ currentPassword: PW, code: wrong })).rejects.toMatchObject({ message: "INVALID_TOTP" });
    expect((await api2.account.totpDisable({ currentPassword: PW, code: totpNow(setup.secret) })).totpEnabled).toBe(false);
    await login({ address: A, password: PW });
  });

  it("webmail-only en app-wachtwoorden (alleen de eigen mailbox)", async () => {
    const api = await login({ address: A, password: PW });
    await expect(api.account.setWebmailOnly({ enabled: true, currentPassword: "fout-fout-fout" })).rejects.toMatchObject({ message: "INVALID_PASSWORD" });
    expect((await api.account.setWebmailOnly({ enabled: true, currentPassword: PW })).webmailOnly).toBe(true);
    // De webmail zelf blijft werken met het hoofdwachtwoord.
    await login({ address: A, password: PW });
    const r = await api.account.createAppPassword({ name: "Telefoon", currentPassword: PW });
    expect(r.password).toMatch(/^[a-z2-9]{4}(-[a-z2-9]{4}){3}$/);
    const [row] = await getDb().select().from(schema.mailAppPasswords).where(eq(schema.mailAppPasswords.id, r.appPassword.id));
    expect(row!.mailboxId).toBe(mailboxId);
    expect(await verifyMailPassword(row!.passwordHash, r.password)).toBe(true);
    // Een app-wachtwoord opent de webmail niet.
    await expect((await anon()).auth.login({ address: A, password: r.password })).rejects.toMatchObject({ message: "INVALID_CREDENTIALS" });
    expect((await api.account.security()).appPasswords.map((a) => a.name)).toEqual(["Telefoon"]);
    // Andermans app-wachtwoord intrekken kan niet.
    const [other] = await getDb().insert(schema.mailMailboxes).values({ domainId: (await getDb().select().from(schema.mailDomains))[0]!.id, localPart: "eva", address: "eva@panel.test", passwordHash: await hashMailPassword("eva-wachtwoord-123") }).returning();
    const [foreign] = await getDb().insert(schema.mailAppPasswords).values({ mailboxId: other!.id, name: "van eva", passwordHash: "x", lookup: "0000000000000000" }).returning();
    await expect(api.account.revokeAppPassword({ id: foreign!.id })).rejects.toMatchObject({ code: "NOT_FOUND", message: "MAIL_APP_PASSWORD_NOT_FOUND" });
    expect((await api.account.revokeAppPassword({ id: r.appPassword.id })).ok).toBe(true);
    expect((await api.account.security()).appPasswords).toEqual([]);
    await api.account.setWebmailOnly({ enabled: false, currentPassword: PW });
  });

  it("brute force: mislukte webmail-logins blokkeren het IP, ook voor IMAP/SMTP (view); geblokkeerd IP komt er niet in", async () => {
    await saveSecuritySettings({ ...DEFAULT_SECURITY, bruteForce: { ...DEFAULT_SECURITY.bruteForce, maxFailures: 3 } });
    const ip = "192.0.2.200";
    // Verschillende adressen, zodat de adresteller van de webmail niet eerst afgaat.
    for (const a of ["x1@panel.test", "x2@panel.test", "x3@panel.test"]) await expect((await anon(ip)).auth.login({ address: a, password: "fout-fout-fout" })).rejects.toMatchObject({ message: "INVALID_CREDENTIALS" });
    const blocks = await getDb().select().from(schema.mailIpBlocks).where(eq(schema.mailIpBlocks.ip, ip));
    expect(blocks).toEqual([expect.objectContaining({ reason: "bruteforce", failures: 3, services: ["webmail"] })]);
    expect((await getDb().select().from(schema.mailVIpBlocks)).map((r) => r.ip)).toContain(ip);
    await expect((await anon(ip)).auth.login({ address: A, password: PW })).rejects.toMatchObject({ code: "TOO_MANY_REQUESTS", message: "TOO_MANY_ATTEMPTS" });
    // Loopback wordt nooit geblokkeerd.
    for (let i = 0; i < 4; i++) await expect((await anon("127.0.0.1")).auth.login({ address: `y${i}@panel.test`, password: "fout-fout-fout" })).rejects.toMatchObject({ message: "INVALID_CREDENTIALS" });
    expect(await getDb().select().from(schema.mailIpBlocks).where(eq(schema.mailIpBlocks.ip, "127.0.0.1"))).toEqual([]);
    await saveSecuritySettings(DEFAULT_SECURITY);
  });
});
