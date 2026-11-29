/**
 * Installatiewizard: setup-modus, setup-code (fout/goed/rate limit), admin-aanmaak met verplichte TOTP, poort op
 * alle andere procedures, proxy-gedrag, en dat /setup na voltooien dicht is. Een nieuwe installatie: geen
 * OWNER_DISCORD_ID in de omgeving.
 */
import { buildRouter, createCallerFactory, type Ctx } from "@panel/api";
import { NextRequest } from "next/server";
import { describe, expect, it } from "vitest";
import { getDb, schema } from "../db";
import { resetEnv } from "../env";
import { implementation } from "../index";
import { totpNow } from "../lib/totp";
import { useHarness } from "../test/harness";
import { setupProxy } from "./proxy";
import { SETUP_CODE_IP_MAX } from "./router";
import { computeSetupState, formatSetupCode, generateSetupCode, initSetup, newSetupCode, normalizeSetupCode, SETUP_CODE_ALPHABET } from "./state";

const h = useHarness({ env: { OWNER_DISCORD_ID: "" } });
/** Discord-ID van de eigenaar dat de wizard verplicht vraagt. */
const OWNER = "300000000000000009";
const caller = createCallerFactory(buildRouter(implementation));

async function anon(ip: string, cookie: string | null = null): Promise<{ ctx: Ctx; api: ReturnType<typeof caller> }> {
  const ctx = { ...(await h.ctxFor(cookie)), ip };
  return { ctx, api: caller(ctx) };
}
const cookieOf = (ctx: Ctx, name: string) => ctx.resHeaders.getSetCookie().find((c) => c.startsWith(`${name}=`))?.split(";")[0] ?? null;
const proxyAt = (path: string) => setupProxy(new NextRequest(`http://panel.test${path}`));

describe("setup-code", () => {
  it("leesbaar: 12 tekens zonder 0/O/1/I/L, als XXXX-XXXX-XXXX", () => {
    const c = generateSetupCode();
    expect(c).toHaveLength(12);
    expect([...c].every((x) => SETUP_CODE_ALPHABET.includes(x))).toBe(true);
    expect(SETUP_CODE_ALPHABET).not.toMatch(/[01OIL]/);
    expect(formatSetupCode(c)).toMatch(/^[A-Z2-9]{4}-[A-Z2-9]{4}-[A-Z2-9]{4}$/);
    expect(normalizeSetupCode(" abcd-efgh jkmn ")).toBe("ABCDEFGHJKMN");
  });
});

describe("installatiewizard (nieuwe installatie)", () => {
  let code = "";
  let setupCookie = "";
  let adminCookie = "";
  let totpSecret = "";

  it("start in setup-modus; boot logt een code en bewaart alleen de hash", async () => {
    expect(await computeSetupState()).toBe("needs_admin");
    const logs: string[] = [];
    const r = await initSetup((m) => logs.push(m));
    expect(r.state).toBe("needs_admin");
    expect(logs.join("\n")).toContain(`Setup code: ${r.code}`);
    expect(logs.join("\n")).toContain("https://panel.test/setup");
    const [row] = await getDb().select().from(schema.settings).where((await import("drizzle-orm")).eq(schema.settings.key, "setup_code"));
    expect(JSON.stringify(row!.value)).not.toContain(normalizeSetupCode(r.code!));
    code = r.code!;
    const { api } = await anon("203.0.113.1");
    expect(await api.setup.status()).toMatchObject({ state: "needs_admin", codeVerified: false, features: { mail: true, games: true } });
  });

  it("alleen setup.* en auth.* in setup-modus; de proxy stuurt pagina's naar /setup", async () => {
    const u = await h.user({ discordId: "300000000000000001" });
    await expect(u.api.servers.list()).rejects.toMatchObject({ code: "FORBIDDEN", message: "SETUP_REQUIRED" });
    await expect(u.api.account.get()).rejects.toMatchObject({ message: "SETUP_REQUIRED" });
    expect(await u.api.auth.me()).not.toBeNull();
    expect((await proxyAt("/"))?.headers.get("location")).toBe("http://panel.test/setup");
    expect((await proxyAt("/admin/settings?x=1"))?.headers.get("location")).toBe("http://panel.test/setup");
    expect((await proxyAt("/login"))?.headers.get("location")).toBe("http://panel.test/setup");
    expect((await proxyAt("/setup"))?.headers.get("x-middleware-next")).toBe("1");
    expect(await proxyAt("/api/auth/discord/login")).toBeNull();
    expect(await proxyAt("/logo.png")).toBeNull();
    expect(await proxyAt("/_next/static/x.js")).toBeNull();
    // Uitnodigingslinks: geen omleiding naar /setup (de pagina meldt zelf "ongeldig").
    expect(await proxyAt("/invite/abcdefghijklmnopqrstuvwxyz")).toBeNull();
  });

  it("foute code → INVALID_SETUP_CODE; te vaak → TOO_MANY_REQUESTS (ook met de goede code)", async () => {
    const { api } = await anon("203.0.113.9");
    for (let i = 0; i < SETUP_CODE_IP_MAX; i++) await expect(api.setup.verifyCode({ code: "AAAA-AAAA-AAAA" })).rejects.toMatchObject({ code: "BAD_REQUEST", message: "INVALID_SETUP_CODE" });
    await expect(api.setup.verifyCode({ code })).rejects.toMatchObject({ code: "TOO_MANY_REQUESTS", message: "TOO_MANY_ATTEMPTS" });
  });

  it("zonder code geen TOTP-secret en geen admin", async () => {
    const { api } = await anon("203.0.113.2");
    await expect(api.setup.adminTotp()).rejects.toMatchObject({ code: "FORBIDDEN", message: "SETUP_CODE_REQUIRED" });
    await expect(api.setup.createAdmin({ username: "beheer", password: "een heel lang wachtwoord", code: "123456", ownerDiscordId: OWNER })).rejects.toMatchObject({ message: "SETUP_CODE_REQUIRED" });
  });

  it("goede code (kleine letters, zonder streepjes) → cookie panel_setup", async () => {
    // Een nieuwe code (zoals install.sh --reset-setup-code) maakt de vorige ongeldig.
    const fresh = await newSetupCode();
    const { api: a0 } = await anon("203.0.113.3");
    await expect(a0.setup.verifyCode({ code })).rejects.toMatchObject({ message: "INVALID_SETUP_CODE" });
    code = fresh;
    const { ctx, api } = await anon("203.0.113.3");
    await api.setup.verifyCode({ code: code.replace(/-/g, "").toLowerCase() });
    const c = ctx.resHeaders.getSetCookie().find((x) => x.startsWith("panel_setup="))!;
    expect(c).toMatch(/HttpOnly/);
    expect(c).toMatch(/Max-Age=7200/);
    setupCookie = c.split(";")[0]!;
    const { api: again } = await anon("203.0.113.3", setupCookie);
    expect((await again.setup.status()).codeVerified).toBe(true);
  });

  it("admin aanmaken: TOTP verplicht (eerst adminTotp, foute code geweigerd)", async () => {
    const { api } = await anon("203.0.113.3", setupCookie);
    await expect(api.setup.createAdmin({ username: "beheer", password: "een heel lang wachtwoord", code: "123456", ownerDiscordId: OWNER })).rejects.toMatchObject({ code: "PRECONDITION_FAILED", message: "TOTP_SETUP_FIRST" });
    const t = await api.setup.adminTotp();
    expect(t.otpauthUrl).toMatch(/^otpauth:\/\/totp\//);
    totpSecret = t.secret;
    const wrong = totpNow(totpSecret) === "000000" ? "111111" : "000000";
    await expect(api.setup.createAdmin({ username: "beheer", password: "een heel lang wachtwoord", code: wrong, ownerDiscordId: OWNER })).rejects.toMatchObject({ code: "BAD_REQUEST", message: "INVALID_CODE" });
    await expect(api.setup.createAdmin({ username: "beheer", password: "kort", code: totpNow(totpSecret), ownerDiscordId: OWNER })).rejects.toMatchObject({ code: "BAD_REQUEST" });
    const { ctx, api: a2 } = await anon("203.0.113.3", setupCookie);
    const r = await a2.setup.createAdmin({ username: "Beheer", password: "een heel lang wachtwoord", code: totpNow(totpSecret), ownerDiscordId: OWNER });
    expect(r.recoveryCodes).toHaveLength(10);
    adminCookie = cookieOf(ctx, "panel_session")!;
    expect(adminCookie).toBeTruthy();
    const [u] = await getDb().select().from(schema.users).where((await import("drizzle-orm")).eq(schema.users.loginUsername, "beheer"));
    expect(u).toMatchObject({ discordId: OWNER, isAdmin: true, totpEnabled: true });
    expect(u!.passwordHash).toMatch(/^\$argon2id\$/);
    // Eigenaar: in admin_discord_ids en als setting (OWNER_DISCORD_ID is leeg).
    const admins = await getDb().select().from(schema.adminDiscordIds);
    expect(admins.map((a) => a.discordId)).toEqual([OWNER]);
    const [st] = await getDb().select().from(schema.settings).where((await import("drizzle-orm")).eq(schema.settings.key, "owner_discord_id"));
    expect(st?.value).toEqual({ discordId: OWNER });
  });

  it("daarna: admin volledig ingelogd (admin-niveau werkt), wizard in_progress, code en tweede admin geweigerd", async () => {
    const ctx = await h.ctxFor(adminCookie);
    const api = caller(ctx);
    const me = await api.auth.me();
    expect(me).toMatchObject({ isAdmin: true, totpEnabled: true, totpVerified: true });
    // De eigenaar kan niet als admin verwijderd worden en is gemarkeerd in de lijst.
    expect((await api.admin.admins.list()).find((a) => a.discordId === OWNER)?.isOwner).toBe(true);
    await expect(api.admin.admins.remove({ discordId: OWNER })).rejects.toMatchObject({ message: "CANNOT_REMOVE_OWNER" });
    expect(await api.admin.nodes.list()).toHaveLength(1);
    expect((await api.setup.status()).state).toBe("in_progress");
    const { api: other } = await anon("203.0.113.4", setupCookie);
    await expect(other.setup.verifyCode({ code })).rejects.toMatchObject({ message: "SETUP_COMPLETE" });
    await expect(other.setup.createAdmin({ username: "tweede", password: "een heel lang wachtwoord", code: totpNow(totpSecret), ownerDiscordId: OWNER })).rejects.toMatchObject({ message: "SETUP_COMPLETE" });
    // Een gewone gebruiker kan nog steeds niets; /login is open zodat de admin opnieuw kan inloggen.
    const u = await h.user({ discordId: "300000000000000002" });
    await expect(u.api.servers.list()).rejects.toMatchObject({ message: "SETUP_REQUIRED" });
    expect(await proxyAt("/login")).toBeNull();
    expect((await proxyAt("/"))?.headers.get("location")).toBe("http://panel.test/setup");
    // Zonder ingestelde Discord-login is de backup-login de enige login: uitzetten geweigerd (ook met gekoppeld Discord-ID).
    const saved = { id: process.env.DISCORD_CLIENT_ID, secret: process.env.DISCORD_CLIENT_SECRET };
    delete process.env.DISCORD_CLIENT_ID;
    delete process.env.DISCORD_CLIENT_SECRET;
    resetEnv();
    try {
      await expect(api.account.disablePasswordLogin()).rejects.toMatchObject({ code: "FORBIDDEN", message: "LAST_LOGIN_METHOD" });
    } finally {
      process.env.DISCORD_CLIENT_ID = saved.id;
      process.env.DISCORD_CLIENT_SECRET = saved.secret;
      resetEnv();
    }
  });

  it("inloggen met gebruikersnaam + wachtwoord vraagt daarna de TOTP-code", async () => {
    const { ctx, api } = await anon("203.0.113.5");
    await api.auth.passwordLogin({ username: "beheer", password: "een heel lang wachtwoord" });
    const s = caller(await h.ctxFor(cookieOf(ctx, "panel_session")));
    expect(await s.auth.me()).toMatchObject({ isAdmin: true, totpVerified: false });
    await expect(s.admin.nodes.list()).rejects.toMatchObject({ message: "TOTP_PENDING" });
  });

  it("voltooien: alleen een admin; daarna is alles open en /setup een 404", async () => {
    const u = await h.user({ discordId: "300000000000000003" });
    await expect(u.api.setup.complete()).rejects.toMatchObject({ code: "FORBIDDEN" });
    const api = caller(await h.ctxFor(adminCookie));
    await api.setup.complete();
    expect((await api.setup.status()).state).toBe("complete");
    expect(await computeSetupState()).toBe("complete");
    expect(await u.api.servers.list()).toBeDefined();
    const r = await proxyAt("/setup");
    expect(r?.headers.get("x-middleware-rewrite")).toContain("/_setup-not-found");
    expect(await proxyAt("/")).toBeNull();
    const { api: a } = await anon("203.0.113.6");
    await expect(a.setup.verifyCode({ code })).rejects.toMatchObject({ message: "SETUP_COMPLETE" });
    // Opnieuw voltooien is onschuldig; een herstart blijft voltooid.
    await api.setup.complete();
    expect((await initSetup(() => {})).state).toBe("complete");
  });
});
