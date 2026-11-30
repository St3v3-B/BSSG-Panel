import { buildRouter, createCallerFactory } from "@panel/api";
import { and, eq } from "drizzle-orm";
import { afterEach, describe, expect, it, vi } from "vitest";
import { GET as discordCallback } from "@/app/api/auth/discord/callback/route";
import { getDb, schema } from "./db";
import { implementation } from "./index";
import { sha256 } from "./lib/crypto";
import { LINK_COOKIE } from "./login-methods";
import { flushNotify } from "./notify";
import { createSession, SESSION_COOKIE } from "./session";
import { OWNER, useHarness } from "./test/harness";

const h = useHarness();
const caller = createCallerFactory(buildRouter(implementation));
const db = () => getDb();

let seq = 0;
const discordIdFor = () => `5${String(Date.now()).slice(-8)}${String(++seq).padStart(8, "0")}`;

/** Gebruiker zonder Discord, alleen gebruikersnaam + wachtwoord (hash maakt hier niet uit). */
async function passwordUser(o: { isAdmin?: boolean; blocked?: boolean } = {}) {
  const [u] = await db()
    .insert(schema.users)
    .values({ name: `pw${++seq}`, loginUsername: `pw-user-${seq}-${Date.now()}`, passwordHash: "$argon2id$dummy", isAdmin: !!o.isAdmin, blocked: !!o.blocked })
    .returning();
  return withSession(u!.id);
}

async function withSession(userId: number) {
  const { token, sessionId } = await createSession(userId, { ip: "127.0.0.1", userAgent: "vitest", totpVerified: false });
  const cookie = `${SESSION_COOKIE}=${token}`;
  const ctx = await h.ctxFor(cookie);
  return { id: userId, cookie, sessionId, ctx, api: caller(ctx) };
}

async function startLink(u: { cookie: string; api: ReturnType<typeof caller>; ctx: { resHeaders: Headers } }, code?: string) {
  const { url } = await u.api.account.discordLinkUrl(code ? { code } : {});
  const loc = new URL(url);
  const state = loc.searchParams.get("state")!;
  const setCookie = u.ctx.resHeaders.getSetCookie().find((c) => c.startsWith(`${LINK_COOKIE}=`))!;
  return { loc, state, linkCookie: setCookie.split(";")[0]!, setCookie };
}

function stubDiscord(id: string) {
  const real = globalThis.fetch;
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url.startsWith("https://discord.com/api/v10/oauth2/token")) return new Response(JSON.stringify({ access_token: "at" }));
    if (url.startsWith("https://discord.com/api/v10/users/@me")) return new Response(JSON.stringify({ id, username: "linker", global_name: "Linker", avatar: null }));
    return real(input, init);
  });
}

const callback = (state: string, cookies: string[], extra = "code=the-code") =>
  discordCallback(new Request(`http://panel.test/api/auth/discord/callback?${extra}&state=${encodeURIComponent(state)}`, { headers: { cookie: cookies.join("; ") } }));
const result = (res: Response) => res.headers.get("location");
const userRow = async (id: number) => (await db().select().from(schema.users).where(eq(schema.users.id, id)))[0]!;

afterEach(() => vi.unstubAllGlobals());

describe("account.loginMethods en de vraag na het inloggen", () => {
  it("alleen wachtwoord → link_discord; alleen Discord → create_password; beide → geen vraag", async () => {
    const pw = await passwordUser();
    const m = await pw.api.account.loginMethods();
    expect(m).toMatchObject({ discord: { available: true, linked: false, discordId: null }, password: { enabled: true }, passkeys: 0, prompt: "link_discord" });

    const dc = await h.user({ discordId: discordIdFor() });
    const d = await dc.api.account.loginMethods();
    expect(d).toMatchObject({ discord: { linked: true, discordId: dc.discordId, unlinkBlockedBy: "LAST_LOGIN_METHOD" }, password: { enabled: false }, prompt: "create_password" });

    await dc.api.account.setPasswordLogin({ username: `beide${seq}`, password: "een lang wachtwoord!" });
    expect((await dc.api.account.loginMethods()).prompt).toBeNull();
  });

  it("geen vraag om Discord te koppelen als Discord-login niet ingesteld is", async () => {
    const pw = await passwordUser();
    const env = { id: process.env.DISCORD_CLIENT_ID, secret: process.env.DISCORD_CLIENT_SECRET };
    delete process.env.DISCORD_CLIENT_ID;
    delete process.env.DISCORD_CLIENT_SECRET;
    const { resetEnv } = await import("./env");
    resetEnv();
    try {
      const m = await pw.api.account.loginMethods();
      expect(m.discord.available).toBe(false);
      expect(m.prompt).toBeNull();
      await expect(pw.api.account.discordLinkUrl({})).rejects.toMatchObject({ code: "PRECONDITION_FAILED", message: "DISCORD_NOT_CONFIGURED" });
    } finally {
      process.env.DISCORD_CLIENT_ID = env.id;
      process.env.DISCORD_CLIENT_SECRET = env.secret;
      resetEnv();
    }
  });

  it("Later geldt voor deze sessie; Niet meer vragen voor alle sessies", async () => {
    const pw = await passwordUser();
    await pw.api.account.dismissLoginPrompt({ forever: false });
    expect((await pw.api.account.loginMethods()).prompt).toBeNull();
    // Volgende login (nieuwe sessie): weer vragen.
    const next = await withSession(pw.id);
    expect((await next.api.account.loginMethods()).prompt).toBe("link_discord");

    await next.api.account.dismissLoginPrompt({ forever: true });
    expect((await userRow(pw.id)).loginPromptDismissedAt).toBeInstanceOf(Date);
    const other = await withSession(pw.id);
    expect((await other.api.account.loginMethods()).prompt).toBeNull();
  });
});

describe("Discord koppelen (state met purpose=link)", () => {
  it("koppelt aan de ingelogde gebruiker, logt en meldt; de state werkt maar één keer", async () => {
    const pw = await passwordUser();
    const { loc, state, linkCookie, setCookie } = await startLink(pw);
    expect(loc.origin + loc.pathname).toBe("https://discord.com/oauth2/authorize");
    expect(loc.searchParams.get("redirect_uri")).toBe("https://panel.test/api/auth/discord/callback");
    expect(state.startsWith("link.")).toBe(true);
    expect(setCookie).toMatch(/HttpOnly/);
    expect(setCookie).toMatch(/Path=\/api\/auth\/discord/);
    const [row] = await db().select().from(schema.oauthStates).where(eq(schema.oauthStates.tokenHash, sha256(state)));
    expect(row).toMatchObject({ purpose: "link", userId: pw.id, sessionId: pw.sessionId, usedAt: null });

    const did = discordIdFor();
    stubDiscord(did);
    const res = await callback(state, [pw.cookie, linkCookie]);
    expect(result(res)).toBe("/account?discordLink=linked");
    // Geen nieuwe sessie: koppelen logt niet in.
    expect(res.headers.getSetCookie().some((c) => c.startsWith(`${SESSION_COOKIE}=`))).toBe(false);
    expect((await userRow(pw.id)).discordId).toBe(did);
    const log = await db().select().from(schema.activityLog).where(and(eq(schema.activityLog.userId, pw.id), eq(schema.activityLog.action, "account.discord.link")));
    expect(log).toHaveLength(1);
    await flushNotify();
    const notes = await db().select().from(schema.notifications).where(and(eq(schema.notifications.userId, pw.id), eq(schema.notifications.event, "login_new_ip")));
    expect(notes.some((n) => /Discord linked/.test(n.title))).toBe(true);

    // Opnieuw dezelfde state: verbruikt.
    const again = await callback(state, [pw.cookie, linkCookie]);
    expect(result(again)).toBe("/account?discordLink=LINK_STATE");
    // Al gekoppeld: geen nieuwe URL.
    await expect(pw.api.account.discordLinkUrl({})).rejects.toMatchObject({ code: "CONFLICT", message: "DISCORD_LINK_EXISTS" });
  });

  it("verlopen state → LINK_STATE", async () => {
    const pw = await passwordUser();
    const { state, linkCookie } = await startLink(pw);
    await db().update(schema.oauthStates).set({ expiresAt: new Date(Date.now() - 1000) }).where(eq(schema.oauthStates.tokenHash, sha256(state)));
    stubDiscord(discordIdFor());
    expect(result(await callback(state, [pw.cookie, linkCookie]))).toBe("/account?discordLink=LINK_STATE");
    expect((await userRow(pw.id)).discordId).toBeNull();
  });

  it("andere sessie (ook van dezelfde gebruiker), geen sessie of geen cookie → geweigerd", async () => {
    const pw = await passwordUser();
    const other = await withSession(pw.id);
    stubDiscord(discordIdFor());

    const a = await startLink(pw);
    expect(result(await callback(a.state, [other.cookie, a.linkCookie]))).toBe("/account?discordLink=LINK_STATE");

    const b = await startLink(pw);
    expect(result(await callback(b.state, [b.linkCookie]))).toBe("/login?error=state");

    const c = await startLink(pw);
    expect(result(await callback(c.state, [pw.cookie]))).toBe("/account?discordLink=LINK_STATE");
    // Een geraden/vervalste state met het juiste cookie helpt ook niet.
    expect(result(await callback("link.vervalst", [pw.cookie, `${LINK_COOKIE}=link.vervalst`]))).toBe("/account?discordLink=LINK_STATE");
    expect((await userRow(pw.id)).discordId).toBeNull();
  });

  it("een nieuwe link-URL maakt de vorige ongeldig", async () => {
    const pw = await passwordUser();
    const first = await startLink(pw);
    await startLink(pw);
    stubDiscord(discordIdFor());
    expect(result(await callback(first.state, [pw.cookie, first.linkCookie]))).toBe("/account?discordLink=LINK_STATE");
  });

  it("Discord-ID van een ander account → DISCORD_ALREADY_LINKED, niets samengevoegd", async () => {
    const owner = await h.user({ discordId: discordIdFor() });
    const pw = await passwordUser();
    const { state, linkCookie } = await startLink(pw);
    stubDiscord(owner.discordId);
    expect(result(await callback(state, [pw.cookie, linkCookie]))).toBe("/account?discordLink=DISCORD_ALREADY_LINKED");
    expect((await userRow(pw.id)).discordId).toBeNull();
    expect((await userRow(owner.id)).discordId).toBe(owner.discordId);
    const refused = await db().select().from(schema.activityLog).where(and(eq(schema.activityLog.userId, pw.id), eq(schema.activityLog.action, "account.discord.link.refused")));
    expect(refused.map((r) => (r.metadata as { reason: string }).reason)).toContain("DISCORD_ALREADY_LINKED");
  });

  it("geblokkeerd: geen URL, en blokkeren na het starten → BLOCKED", async () => {
    const blocked = await passwordUser({ blocked: true });
    await expect(blocked.api.account.discordLinkUrl({})).rejects.toMatchObject({ code: "FORBIDDEN", message: "BLOCKED" });

    const pw = await passwordUser();
    const { state, linkCookie } = await startLink(pw);
    await db().update(schema.users).set({ blocked: true }).where(eq(schema.users.id, pw.id));
    stubDiscord(discordIdFor());
    expect(result(await callback(state, [pw.cookie, linkCookie]))).toBe("/account?discordLink=BLOCKED");
    expect((await userRow(pw.id)).discordId).toBeNull();
  });

  it("met TOTP aan is een code nodig", async () => {
    const u = await h.user({ discordId: discordIdFor(), totp: true });
    // Discord weghalen zodat er gekoppeld kan worden (account met wachtwoord).
    await db().update(schema.users).set({ discordId: null, loginUsername: `totp${seq}x${Date.now()}`, passwordHash: "$argon2id$dummy" }).where(eq(schema.users.id, u.id));
    await expect(u.api.account.discordLinkUrl({})).rejects.toMatchObject({ code: "BAD_REQUEST", message: "INVALID_CODE" });
    await expect(u.api.account.discordLinkUrl({ code: "000000" })).rejects.toMatchObject({ message: "INVALID_CODE" });
    const r = await u.api.account.discordLinkUrl({ code: h.totp(u) });
    expect(new URL(r.url).searchParams.get("state")).toMatch(/^link\./);
  });

  it("admin-regel: een Discord-ID uit admin_discord_ids alleen op een account dat al admin is", async () => {
    const adminId = discordIdFor();
    await db().insert(schema.adminDiscordIds).values({ discordId: adminId });

    const plain = await passwordUser();
    const a = await startLink(plain);
    stubDiscord(adminId);
    expect(result(await callback(a.state, [plain.cookie, a.linkCookie]))).toBe("/account?discordLink=DISCORD_ADMIN_ID");
    expect((await userRow(plain.id)).discordId).toBeNull();
    expect((await h.ctxFor(plain.cookie)).session!.isAdmin).toBe(false);

    const wizardAdmin = await passwordUser({ isAdmin: true });
    const b = await startLink(wizardAdmin);
    expect(result(await callback(b.state, [wizardAdmin.cookie, b.linkCookie]))).toBe("/account?discordLink=linked");
    expect((await userRow(wizardAdmin.id)).discordId).toBe(adminId);
    expect((await h.ctxFor(wizardAdmin.cookie)).session!.isAdmin).toBe(true);
  });
});

describe("Discord ontkoppelen", () => {
  it("alleen met een andere inlogmethode (wachtwoord of passkey)", async () => {
    const u = await h.user({ discordId: discordIdFor() });
    await expect(u.api.account.unlinkDiscord()).rejects.toMatchObject({ code: "FORBIDDEN", message: "LAST_LOGIN_METHOD" });

    // Met een passkey mag het.
    await db().insert(schema.passkeys).values({ userId: u.id, credentialId: `cred-${u.id}`, publicKey: "x", userHandle: "h", name: "Sleutel" });
    const after = await u.api.account.unlinkDiscord();
    expect(after.discord).toMatchObject({ linked: false, discordId: null });
    expect((await userRow(u.id)).discordId).toBeNull();
    const log = await db().select().from(schema.activityLog).where(and(eq(schema.activityLog.userId, u.id), eq(schema.activityLog.action, "account.discord.unlink")));
    expect(log).toHaveLength(1);
    // Nu is de passkey de laatste inlogmethode: verwijderen mag niet.
    const [pk] = await db().select().from(schema.passkeys).where(eq(schema.passkeys.userId, u.id));
    await expect(u.api.account.passkeys.delete({ id: pk!.id })).rejects.toMatchObject({ code: "FORBIDDEN", message: "LAST_LOGIN_METHOD" });
    expect(await db().select().from(schema.passkeys).where(eq(schema.passkeys.userId, u.id))).toHaveLength(1);
    await expect(u.api.account.unlinkDiscord()).rejects.toMatchObject({ code: "BAD_REQUEST", message: "NOT_LINKED" });
  });

  it("met een wachtwoord mag het; daarna kan de backup-login niet meer uit", async () => {
    const u = await h.user({ discordId: discordIdFor() });
    await u.api.account.setPasswordLogin({ username: `ontkoppel${seq}`, password: "een lang wachtwoord!" });
    await u.api.account.unlinkDiscord();
    await expect(u.api.account.disablePasswordLogin()).rejects.toMatchObject({ code: "FORBIDDEN", message: "LAST_LOGIN_METHOD" });
  });

  it("backup-login uitzetten mag met alleen een passkey", async () => {
    const pw = await passwordUser();
    await db().insert(schema.passkeys).values({ userId: pw.id, credentialId: `cred-pw-${pw.id}`, publicKey: "x", userHandle: "h", name: "Sleutel" });
    await expect(pw.api.account.disablePasswordLogin()).resolves.toMatchObject({ enabled: false });
  });

  it("eigenaar en admin via admin_discord_ids kunnen niet ontkoppelen", async () => {
    const owner = await h.user({ discordId: OWNER, admin: true, totp: true });
    await owner.api.account.setPasswordLogin({ username: `eigenaar${seq}`, password: "een lang wachtwoord!", code: h.totp(owner) });
    expect((await owner.api.account.loginMethods()).discord.unlinkBlockedBy).toBe("OWNER_DISCORD");
    await expect(owner.api.account.unlinkDiscord()).rejects.toMatchObject({ code: "FORBIDDEN", message: "OWNER_DISCORD" });

    const admin = await h.user({ discordId: discordIdFor(), admin: true });
    await admin.api.account.setPasswordLogin({ username: `admin${seq}`, password: "een lang wachtwoord!" });
    await expect(admin.api.account.unlinkDiscord()).rejects.toMatchObject({ code: "FORBIDDEN", message: "DISCORD_GRANTS_ADMIN" });
  });

  it("API-sleutels mogen niet koppelen, ontkoppelen of de vraag wegklikken", async () => {
    const u = await h.user({ discordId: discordIdFor() });
    const { key } = await u.api.account.createApiKey({ name: "k", permissions: [], expiresAt: null });
    const { createContext } = await import("./context");
    const keyCtx = await createContext(new Request("http://panel.test/api/trpc", { headers: { authorization: `Bearer ${key}` } }), new Headers());
    const api = caller(keyCtx);
    await expect(api.account.unlinkDiscord()).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(api.account.dismissLoginPrompt({ forever: true })).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(api.account.discordLinkUrl({})).rejects.toMatchObject({ code: "FORBIDDEN" });
  });
});
