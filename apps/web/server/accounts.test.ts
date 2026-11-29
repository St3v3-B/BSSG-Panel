import { buildRouter, createCallerFactory, type Ctx } from "@panel/api";
import { and, eq } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
// Eerst de implementatie: ./accounts direct als eerste laden geeft een importcirkel (via bot/commands → index).
import { implementation } from "./index";
import { ACCOUNT_CREATE_MAX, INVITE_FAIL_IP_MAX } from "./accounts";
import { getDb, schema } from "./db";
import { sha256 } from "./lib/crypto";
import { resetLimiter } from "./lib/ratelimit";
import { totpNow } from "./lib/totp";
import { flushNotify, resetNotify } from "./notify";
import { OWNER, useHarness } from "./test/harness";

const h = useHarness();
const caller = createCallerFactory(buildRouter(implementation));
const PW = "een lang eigen wachtwoord";

let ipSeq = 10;
const freshIp = () => `203.0.113.${ipSeq++ % 250}`;
const anonCtx = async (ip = freshIp()): Promise<Ctx> => ({ ...(await h.ctxFor(null)), ip });
const anon = async (ip?: string) => caller(await anonCtx(ip));
const tokenOf = (url: string) => url.split("/invite/")[1]!;
const cookieFrom = (ctx: Ctx) => ctx.resHeaders.getSetCookie().filter((c) => c.startsWith("panel_session=")).pop()!.split(";")[0]!;

async function sessionApi(cookie: string) {
  const ctx = await h.ctxFor(cookie);
  return { ctx, api: caller(ctx) };
}

async function passwordLogin(username: string, password: string) {
  const ctx = await anonCtx();
  await caller(ctx).auth.passwordLogin({ username, password });
  return sessionApi(cookieFrom(ctx));
}

async function acceptInvite(token: string, password = PW, code?: string) {
  const ctx = await anonCtx();
  const r = await caller(ctx).auth.acceptInvite({ token, password, code });
  return { r, ...(await sessionApi(cookieFrom(ctx))) };
}

let seq = 0;
const uname = (p = "nieuw") => `${p}.${++seq}`;

async function owner() {
  return h.user({ discordId: OWNER, name: "Eigenaar", admin: true, totp: true });
}

beforeEach(async () => {
  await resetLimiter();
  resetNotify();
});

describe("rechten", () => {
  it("alleen een volledige admin (TOTP aan en geverifieerd) mag accounts aanmaken", async () => {
    const input = { username: uname(), displayName: "X", role: "user" as const, access: "invite" as const };
    const user = await h.user({ discordId: "410000000000000001" });
    await expect(user.api.admin.users.createAccount(input)).rejects.toMatchObject({ code: "FORBIDDEN", message: "NOT_ADMIN" });
    const noTotp = await h.user({ discordId: "410000000000000002", admin: true });
    await expect(noTotp.api.admin.users.createAccount(input)).rejects.toMatchObject({ code: "FORBIDDEN", message: "TOTP_REQUIRED" });
    const pending = await h.user({ discordId: "410000000000000003", admin: true, totp: true, verified: false });
    await expect(pending.api.admin.users.createAccount(input)).rejects.toMatchObject({ code: "FORBIDDEN", message: "TOTP_PENDING" });
    await expect((await h.anon()).admin.users.createAccount(input)).rejects.toMatchObject({ code: "UNAUTHORIZED" });
    for (const api of [user.api, noTotp.api, pending.api]) {
      await expect(api.admin.users.setAdmin({ id: user.id, admin: true })).rejects.toMatchObject({ code: "FORBIDDEN" });
      await expect(api.admin.users.invite({ id: user.id, username: uname() })).rejects.toMatchObject({ code: "FORBIDDEN" });
      await expect(api.admin.users.temporaryPassword({ id: user.id, username: uname() })).rejects.toMatchObject({ code: "FORBIDDEN" });
    }
    const [row] = await getDb().select().from(schema.users).where(eq(schema.users.loginUsername, input.username));
    expect(row).toBeUndefined();
  });

  it("gebruikersnaam en Discord-ID zijn uniek", async () => {
    const o = await owner();
    const username = uname();
    await o.api.admin.users.createAccount({ username, displayName: "Een", access: "invite", role: "user" });
    await expect(o.api.admin.users.createAccount({ username: username.toUpperCase(), displayName: "Twee", access: "invite", role: "user" })).rejects.toMatchObject({ code: "CONFLICT", message: "USERNAME_TAKEN" });
    const d = await h.user({ discordId: "410000000000000010" });
    await expect(o.api.admin.users.createAccount({ username: uname(), displayName: "Drie", discordId: d.discordId, access: "invite", role: "user" })).rejects.toMatchObject({ code: "CONFLICT", message: "DISCORD_ID_TAKEN" });
  });

  it("rate limit op aanmaken per admin", async () => {
    const a = await h.user({ discordId: "410000000000000020", admin: true, totp: true });
    for (let i = 0; i < ACCOUNT_CREATE_MAX; i++) await a.api.admin.users.createAccount({ username: uname("rl"), displayName: "RL", access: "invite", role: "user" });
    await expect(a.api.admin.users.createAccount({ username: uname("rl"), displayName: "RL", access: "invite", role: "user" })).rejects.toMatchObject({ code: "TOO_MANY_REQUESTS", message: "RATE_LIMITED" });
    expect(a.ctx.resHeaders.get("retry-after")).toBe("3600");
  });
});

describe("uitnodiging", () => {
  it("aanmaken, gebruiken en eenmalig; alleen de hash staat in de database", async () => {
    const o = await owner();
    const username = uname();
    const r = await o.api.admin.users.createAccount({ username, displayName: "Nieuwe Gebruiker", discordId: "410000000000000030", role: "user", access: "invite", quota: { maxRamMb: 2048, maxDiskMb: 10_000, maxCpuPct: 100, maxServers: 1, maxDatabases: 1, templateIds: null, nodeIds: null, maxPortsPerServer: null } });
    expect(r.temporaryPassword).toBeNull();
    expect(r.invite!.url).toMatch(/^http:\/\/127\.0\.0\.1:3999\/invite\/[A-Za-z0-9_-]{40,}$/);
    expect(r.invite!.emailed).toBe(false);
    expect(r.invite!.expiresAt.getTime() - Date.now()).toBeGreaterThan(71 * 3_600_000);
    expect(r.user).toMatchObject({ loginUsername: username, name: "Nieuwe Gebruiker", hasDiscord: true, isAdmin: false, passwordLogin: false, passwordChangeRequired: false });
    expect(r.user.inviteExpiresAt).toBeInstanceOf(Date);
    expect(await o.api.admin.users.getQuota({ id: r.user.id })).toMatchObject({ maxRamMb: 2048, maxServers: 1 });

    const token = tokenOf(r.invite!.url);
    const [inv] = await getDb().select().from(schema.userInvites).where(eq(schema.userInvites.userId, r.user.id));
    expect(inv!.tokenHash).toBe(sha256(token));
    const dump = JSON.stringify(await getDb().select().from(schema.userInvites)) + JSON.stringify(await getDb().select().from(schema.activityLog));
    expect(dump).not.toContain(token);

    // Een wachtwoordlogin werkt nog niet (geen wachtwoord).
    await expect((await anon()).auth.passwordLogin({ username, password: PW })).rejects.toMatchObject({ code: "UNAUTHORIZED" });

    const info = await (await anon()).auth.inviteInfo({ token });
    expect(info).toMatchObject({ username, displayName: "Nieuwe Gebruiker", isAdmin: false, totp: "none" });
    await expect((await anon()).auth.acceptInvite({ token, password: "kort" })).rejects.toMatchObject({ code: "BAD_REQUEST" });

    const a = await acceptInvite(token);
    expect(a.r).toEqual({ ok: true, recoveryCodes: null });
    expect((await a.api.account.get()).user.id).toBe(r.user.id);
    const [row] = await getDb().select().from(schema.users).where(eq(schema.users.id, r.user.id));
    expect(row!.passwordHash).toMatch(/^\$argon2id\$/);
    expect(row!.passwordChangeRequired).toBe(false);

    // Eenmalig
    await expect((await anon()).auth.inviteInfo({ token })).rejects.toMatchObject({ code: "BAD_REQUEST", message: "INVALID_INVITE" });
    await expect((await anon()).auth.acceptInvite({ token, password: "nog een ander wachtwoord" })).rejects.toMatchObject({ code: "BAD_REQUEST", message: "INVALID_INVITE" });
    // Het gekozen wachtwoord werkt.
    const s = await passwordLogin(username, PW);
    expect(s.ctx.session?.userId).toBe(r.user.id);
    expect((await o.api.admin.users.get({ id: r.user.id })).inviteExpiresAt).toBeNull();
    const log = await getDb().select().from(schema.activityLog).where(and(eq(schema.activityLog.userId, r.user.id), eq(schema.activityLog.action, "auth.invite.accepted")));
    expect(log).toHaveLength(1);
  });

  it("verlopen, ingetrokken, vervangen en geblokkeerd: allemaal dezelfde fout", async () => {
    const o = await owner();
    const mk = async () => o.api.admin.users.createAccount({ username: uname(), displayName: "X", role: "user", access: "invite" });
    const bad = { code: "BAD_REQUEST", message: "INVALID_INVITE" };

    const expired = await mk();
    await getDb().update(schema.userInvites).set({ expiresAt: new Date(Date.now() - 1000) }).where(eq(schema.userInvites.userId, expired.user.id));
    await expect((await anon()).auth.inviteInfo({ token: tokenOf(expired.invite!.url) })).rejects.toMatchObject(bad);
    await expect((await anon()).auth.acceptInvite({ token: tokenOf(expired.invite!.url), password: PW })).rejects.toMatchObject(bad);
    expect((await o.api.admin.users.get({ id: expired.user.id })).inviteExpiresAt).toBeNull();

    const revoked = await mk();
    expect(await o.api.admin.users.revokeInvite({ id: revoked.user.id })).toEqual({ revoked: 1 });
    await expect((await anon()).auth.acceptInvite({ token: tokenOf(revoked.invite!.url), password: PW })).rejects.toMatchObject(bad);

    const replaced = await mk();
    const again = await o.api.admin.users.invite({ id: replaced.user.id });
    await expect((await anon()).auth.inviteInfo({ token: tokenOf(replaced.invite!.url) })).rejects.toMatchObject(bad);
    expect((await (await anon()).auth.inviteInfo({ token: tokenOf(again.url) })).username).toBe(replaced.user.loginUsername);

    const blocked = await mk();
    await o.api.admin.users.setBlocked({ id: blocked.user.id, blocked: true });
    await expect((await anon()).auth.inviteInfo({ token: tokenOf(blocked.invite!.url) })).rejects.toMatchObject(bad);
    await expect((await anon()).auth.acceptInvite({ token: tokenOf(blocked.invite!.url), password: PW })).rejects.toMatchObject(bad);
    await expect(o.api.admin.users.invite({ id: blocked.user.id })).rejects.toMatchObject({ code: "FORBIDDEN", message: "BLOCKED" });

    await expect((await anon()).auth.inviteInfo({ token: "a".repeat(43) })).rejects.toMatchObject(bad);
    // De redenen staan alleen in het log.
    const reasons = (await getDb().select().from(schema.activityLog).where(eq(schema.activityLog.action, "auth.invite.invalid"))).map((l) => (l.metadata as { reason: string }).reason);
    for (const r of ["expired", "revoked", "blocked", "unknown"]) expect(reasons).toContain(r);
  });

  it("te veel ongeldige tokens per IP → TOO_MANY_ATTEMPTS", async () => {
    const ip = "198.18.0.1";
    for (let i = 0; i < INVITE_FAIL_IP_MAX; i++) await expect((await anon(ip)).auth.inviteInfo({ token: `x${i}`.padEnd(43, "y") })).rejects.toMatchObject({ message: "INVALID_INVITE" });
    await expect((await anon(ip)).auth.inviteInfo({ token: "z".repeat(43) })).rejects.toMatchObject({ code: "TOO_MANY_REQUESTS" });
  });

  it("admin-uitnodiging: TOTP instellen is verplicht en de sessie mag daarna in Beheer", async () => {
    const o = await owner();
    const r = await o.api.admin.users.createAccount({ username: uname("admin"), displayName: "Nieuwe Admin", role: "admin", access: "invite" });
    expect(r.user.isAdmin).toBe(true);
    const token = tokenOf(r.invite!.url);
    expect((await (await anon()).auth.inviteInfo({ token })).totp).toBe("setup");
    await expect((await anon()).auth.acceptInvite({ token, password: PW, code: "123456" })).rejects.toMatchObject({ code: "PRECONDITION_FAILED", message: "TOTP_SETUP_FIRST" });
    const { secret } = await (await anon()).auth.inviteTotpSetup({ token });
    await expect((await anon()).auth.acceptInvite({ token, password: PW, code: "000000" === totpNow(secret) ? "111111" : "000000" })).rejects.toMatchObject({ code: "BAD_REQUEST", message: "INVALID_CODE" });
    await expect((await anon()).auth.acceptInvite({ token, password: PW })).rejects.toMatchObject({ message: "INVALID_CODE" });
    const a = await acceptInvite(token, PW, totpNow(secret));
    expect(a.r.recoveryCodes).toHaveLength(10);
    expect(a.ctx.session).toMatchObject({ isAdmin: true, totpEnabled: true, totpVerified: true });
    expect(await a.api.admin.users.list({ limit: 5 })).toBeTruthy();
  });

  it("opnieuw uitnodigen van een account met TOTP vraagt de bestaande code", async () => {
    const o = await owner();
    const u = await h.user({ discordId: "410000000000000040", totp: true });
    const inv = await o.api.admin.users.invite({ id: u.id, username: uname("reset") });
    const token = tokenOf(inv.url);
    expect((await (await anon()).auth.inviteInfo({ token })).totp).toBe("verify");
    await expect((await anon()).auth.acceptInvite({ token, password: PW })).rejects.toMatchObject({ message: "INVALID_CODE" });
    const a = await acceptInvite(token, PW, h.totp(u));
    expect(a.r.recoveryCodes).toBeNull();
    // Oude sessies zijn beëindigd.
    expect((await h.ctxFor(u.cookie)).session).toBeNull();
  });

  it("username is verplicht voor een account zonder loginnaam", async () => {
    const o = await owner();
    const u = await h.user({ discordId: "410000000000000041" });
    await expect(o.api.admin.users.invite({ id: u.id })).rejects.toMatchObject({ code: "BAD_REQUEST", message: "USERNAME_REQUIRED" });
  });
});

describe("tijdelijk wachtwoord", () => {
  it("moet bij de eerste login gewijzigd worden; daarna werkt het panel", async () => {
    const o = await owner();
    const username = uname("tmp");
    const r = await o.api.admin.users.createAccount({ username, displayName: "Tijdelijk", role: "user", access: "password" });
    expect(r.invite).toBeNull();
    const tmp = r.temporaryPassword!;
    expect(tmp.username).toBe(username);
    expect(tmp.password.length).toBeGreaterThanOrEqual(12);
    expect(r.user.passwordChangeRequired).toBe(true);
    expect(JSON.stringify(await getDb().select().from(schema.activityLog))).not.toContain(tmp.password);

    const s = await passwordLogin(username, tmp.password);
    expect(await s.api.auth.me()).toMatchObject({ passwordChangeRequired: true });
    await expect(s.api.account.get()).rejects.toMatchObject({ code: "FORBIDDEN", message: "PASSWORD_CHANGE_REQUIRED" });
    await expect(s.api.servers.list({})).rejects.toMatchObject({ message: "PASSWORD_CHANGE_REQUIRED" });
    await expect(s.api.auth.changeRequiredPassword({ currentPassword: "fout wachtwoord", newPassword: PW })).rejects.toMatchObject({ code: "UNAUTHORIZED", message: "INVALID_CREDENTIALS" });
    await expect(s.api.auth.changeRequiredPassword({ currentPassword: tmp.password, newPassword: tmp.password })).rejects.toMatchObject({ code: "BAD_REQUEST", message: "PASSWORD_UNCHANGED" });
    await expect(s.api.auth.changeRequiredPassword({ currentPassword: tmp.password, newPassword: "kort" })).rejects.toMatchObject({ code: "BAD_REQUEST" });
    await s.api.auth.changeRequiredPassword({ currentPassword: tmp.password, newPassword: PW });
    const after = await sessionApi(cookieFrom(s.ctx));
    expect((await after.api.account.get()).user.id).toBe(r.user.id);
    expect((await after.api.auth.me())?.passwordChangeRequired).toBe(false);
    // Het tijdelijke wachtwoord werkt niet meer.
    await expect((await anon()).auth.passwordLogin({ username, password: tmp.password })).rejects.toMatchObject({ code: "UNAUTHORIZED" });
    await passwordLogin(username, PW);
    await expect(after.api.auth.changeRequiredPassword({ currentPassword: PW, newPassword: "nog een ander lang wachtwoord" })).rejects.toMatchObject({ message: "PASSWORD_CHANGE_NOT_REQUIRED" });
  });

  it("een nieuw admin-account komt pas in Beheer na het wijzigen én TOTP", async () => {
    const o = await owner();
    const username = uname("tmpadmin");
    const r = await o.api.admin.users.createAccount({ username, displayName: "Tijdelijke Admin", role: "admin", access: "password" });
    let s = await passwordLogin(username, r.temporaryPassword!.password);
    await expect(s.api.admin.users.list({ limit: 1 })).rejects.toMatchObject({ code: "FORBIDDEN", message: "PASSWORD_CHANGE_REQUIRED" });
    await s.api.auth.changeRequiredPassword({ currentPassword: r.temporaryPassword!.password, newPassword: PW });
    s = await sessionApi(cookieFrom(s.ctx));
    await expect(s.api.admin.users.list({ limit: 1 })).rejects.toMatchObject({ code: "FORBIDDEN", message: "TOTP_REQUIRED" });
    const { secret } = await s.api.account.totpSetup();
    await s.api.account.totpEnable({ code: totpNow(secret) });
    s = await sessionApi(cookieFrom(s.ctx));
    expect((await s.api.admin.users.list({ limit: 1 })).items.length).toBe(1);
  });

  it("reset van een bestaand account beëindigt zijn sessies en eist een wijziging", async () => {
    const o = await owner();
    const u = await h.user({ discordId: "410000000000000050" });
    const t = await o.api.admin.users.temporaryPassword({ id: u.id, username: uname("bestaand") });
    expect((await h.ctxFor(u.cookie)).session).toBeNull();
    const s = await passwordLogin(t.username, t.password);
    await expect(s.api.account.get()).rejects.toMatchObject({ message: "PASSWORD_CHANGE_REQUIRED" });
    expect((await o.api.admin.users.get({ id: u.id })).passwordChangeRequired).toBe(true);
  });
});

describe("admin-rol", () => {
  it("melding naar alle admins en een regel in het activiteitenlog bij een nieuw admin-account", async () => {
    const o = await owner();
    const other = await h.user({ discordId: "410000000000000060", name: "Andere Admin", admin: true, totp: true });
    const plain = await h.user({ discordId: "410000000000000061" });
    const r = await o.api.admin.users.createAccount({ username: uname("melding"), displayName: "Gemelde Admin", role: "admin", access: "invite" });
    await flushNotify();
    const rows = await getDb().select().from(schema.notifications).where(eq(schema.notifications.event, "admin_security"));
    const forNew = rows.filter((n) => n.link === `/admin/users/${r.user.id}`);
    const to = new Set(forNew.map((n) => n.userId));
    expect(to.has(o.id)).toBe(true);
    expect(to.has(other.id)).toBe(true);
    expect(to.has(plain.id)).toBe(false);
    expect(forNew[0]!.title).toBe("New admin account created");
    expect(forNew[0]!.body).toContain("Gemelde Admin");
    expect(forNew[0]!.body).toContain("Eigenaar");
    const log = await getDb().select().from(schema.activityLog).where(eq(schema.activityLog.action, "admin.user.admin_grant"));
    expect(log.some((l) => (l.metadata as { targetUserId: number }).targetUserId === r.user.id && l.userId === o.id)).toBe(true);
    // Ook als een admin de melding in zijn voorkeuren uitzet, komt hij in de inbox.
    await getDb().update(schema.users).set({ notificationPrefs: { admin_security: { panel: false, discord: false, email: false } } }).where(eq(schema.users.id, other.id));
    resetNotify();
    await o.api.admin.users.setAdmin({ id: plain.id, admin: true });
    await flushNotify();
    const promoted = await getDb().select().from(schema.notifications).where(and(eq(schema.notifications.userId, other.id), eq(schema.notifications.link, `/admin/users/${plain.id}`)));
    expect(promoted[0]?.title).toBe("User made admin");
  });

  it("admin maken en afnemen; niet bij de eigenaar en niet als laatste admin", async () => {
    const o = await owner();
    await expect(o.api.admin.users.setAdmin({ id: o.id, admin: false })).rejects.toMatchObject({ code: "FORBIDDEN", message: "CANNOT_DEMOTE_OWNER" });
    const u = await h.user({ discordId: "410000000000000070" });
    await o.api.admin.users.setAdmin({ id: u.id, admin: true });
    expect((await o.api.admin.users.get({ id: u.id })).isAdmin).toBe(true);
    await o.api.admin.users.setAdmin({ id: u.id, admin: false });
    expect((await o.api.admin.users.get({ id: u.id })).isAdmin).toBe(false);

    // Admin via admin_discord_ids: afnemen haalt hem daar ook weg.
    const viaId = await h.user({ discordId: "410000000000000071", admin: true, totp: true });
    await o.api.admin.users.setAdmin({ id: viaId.id, admin: false });
    expect((await h.refresh(viaId)).ctx.session?.isAdmin).toBe(false);
  });

  it("laatste admin kan zijn eigen recht niet afnemen", async () => {
    // Alleen deze admin over: alle andere admins tijdelijk geblokkeerd/weg.
    const db = getDb();
    const self = await h.user({ discordId: "410000000000000080", name: "Enige", admin: true, totp: true });
    const others = await db.select().from(schema.users).where(eq(schema.users.blocked, false));
    const toBlock = others.filter((x) => x.id !== self.id).map((x) => x.id);
    for (const id of toBlock) await db.update(schema.users).set({ blocked: true }).where(eq(schema.users.id, id));
    try {
      await expect(self.api.admin.users.setAdmin({ id: self.id, admin: false })).rejects.toMatchObject({ code: "FORBIDDEN", message: "LAST_ADMIN" });
      // Met een tweede actieve admin mag het wel.
      const second = await h.user({ discordId: "410000000000000081", admin: true, totp: true });
      await self.api.admin.users.setAdmin({ id: self.id, admin: false });
      expect((await h.refresh(self)).ctx.session?.isAdmin).toBe(false);
      await expect(second.api.admin.users.setAdmin({ id: second.id, admin: false })).rejects.toMatchObject({ message: "LAST_ADMIN" });
    } finally {
      for (const id of toBlock) await db.update(schema.users).set({ blocked: false }).where(eq(schema.users.id, id));
    }
  });

  it("gebruikerslijst toont inlogmethodes en open uitnodigingen", async () => {
    const o = await owner();
    const r = await o.api.admin.users.createAccount({ username: uname("lijst"), displayName: "Lijst", role: "user", access: "invite" });
    const page = await o.api.admin.users.list({ limit: 100, search: r.user.loginUsername! });
    const row = page.items.find((x) => x.id === r.user.id)!;
    expect(row).toMatchObject({ hasDiscord: false, passwordLogin: false, passkeyCount: 0, loginUsername: r.user.loginUsername });
    expect(row.inviteExpiresAt).toBeInstanceOf(Date);
    const me = (await o.api.admin.users.list({ limit: 100 })).items.find((x) => x.id === o.id)!;
    expect(me).toMatchObject({ isOwner: true, hasDiscord: true });
  });
});
