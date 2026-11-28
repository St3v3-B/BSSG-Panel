/**
 * Gedeelde instellingen van wizard en Admin > Instellingen: Discord (instellingen boven panel.env), functies aan/uit
 * (server-side afgedwongen) en panel.env via de daemon. Bestaande installatie: OWNER_DISCORD_ID gezet → setup voltooid.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { startLogin } from "../discord";
import { getEnv } from "../env";
import { OWNER, useHarness } from "../test/harness";
import { FEATURE_PATHS, featureOfPath } from "./features";

const h = useHarness();
const admin = () => h.user({ discordId: OWNER, admin: true, totp: true });

afterEach(() => {
  vi.unstubAllGlobals();
  h.daemon.override = null;
});

describe("bestaande installatie", () => {
  it("met OWNER_DISCORD_ID is de setup meteen voltooid en alles bereikbaar", async () => {
    const a = await admin();
    expect(await (await h.anon()).setup.status()).toMatchObject({ state: "complete", codeVerified: false, discordConfigured: true });
    expect(await a.api.admin.nodes.list()).toHaveLength(1);
    await expect((await h.anon()).setup.verifyCode({ code: "ABCD-EFGH-JKMN" })).rejects.toMatchObject({ message: "SETUP_COMPLETE" });
  });
});

describe("Discord-instellingen", () => {
  it("panel.env als fallback, de instellingen gaan voor; secret nooit terug", async () => {
    const a = await admin();
    expect(await a.api.admin.settings.discord()).toEqual({ clientId: "test-client", clientSecretSet: true, botTokenSet: false, source: "env", redirectUri: "https://panel.test/api/auth/discord/callback" });
    await expect(a.api.admin.settings.setDiscord({ clientId: "123456789012345678" })).rejects.toMatchObject({ code: "BAD_REQUEST", message: "DISCORD_SECRET_REQUIRED" });
    const v = await a.api.admin.settings.setDiscord({ clientId: "123456789012345678", clientSecret: "geheim-van-de-app", botToken: "MTIz.bot-token-value-x" });
    expect(v).toMatchObject({ clientId: "123456789012345678", clientSecretSet: true, botTokenSet: true, source: "settings" });
    expect(JSON.stringify(v)).not.toContain("geheim");
    const loc = new URL((await startLogin(new Request("http://panel.test/api/auth/discord/login"))).headers.get("location")!);
    expect(loc.searchParams.get("client_id")).toBe("123456789012345678");
    // Alleen client-id hetzelfde laten en zonder secret opslaan houdt het secret.
    expect(await a.api.admin.settings.setDiscord({ clientId: "123456789012345678", botToken: null })).toMatchObject({ clientSecretSet: true, botTokenSet: false });
    // Wissen: terug naar panel.env.
    expect((await a.api.admin.settings.setDiscord({ clientId: null })).source).toBe("env");
    const loc2 = new URL((await startLogin(new Request("http://panel.test/api/auth/discord/login"))).headers.get("location")!);
    expect(loc2.searchParams.get("client_id")).toBe("test-client");
    const u = await h.user({ discordId: "300000000000000010" });
    await expect(u.api.admin.settings.discord()).rejects.toMatchObject({ code: "FORBIDDEN" });
  });

  it("test-knop: client_credentials en bot-token bij Discord", async () => {
    const a = await admin();
    const calls: string[] = [];
    vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
      calls.push(`${init?.method ?? "GET"} ${url}`);
      const auth = new Headers(init?.headers).get("authorization") ?? "";
      if (url.endsWith("/oauth2/token")) return new Response("{}", { status: auth === `Basic ${Buffer.from("123456789012345678:goed-secret").toString("base64")}` ? 200 : 401 });
      if (url.endsWith("/users/@me")) return auth === "Bot goed.bot.token.1234567890" ? Response.json({ username: "panelbot", global_name: "Panel Bot" }) : new Response("{}", { status: 401 });
      return new Response("", { status: 404 });
    });
    expect(await a.api.admin.settings.testDiscord({ clientId: "123456789012345678", clientSecret: "goed-secret", botToken: "goed.bot.token.1234567890" })).toEqual({ oauth: "ok", bot: "ok", botName: "Panel Bot", error: null });
    expect(await a.api.admin.settings.testDiscord({ clientId: "123456789012345678", clientSecret: "fout-secret", botToken: "fout.bot.token.1234567890" })).toMatchObject({ oauth: "invalid", bot: "invalid", botName: null });
    expect(calls.every((c) => c.includes("https://discord.com/api/v10/"))).toBe(true);
  });

  it("Discord niet gekoppeld: login-route stuurt terug naar /login, status zegt het", async () => {
    // Zonder env-waarden en zonder instellingen.
    const saved = { id: process.env.DISCORD_CLIENT_ID, secret: process.env.DISCORD_CLIENT_SECRET };
    delete process.env.DISCORD_CLIENT_ID;
    delete process.env.DISCORD_CLIENT_SECRET;
    (await import("../env")).resetEnv();
    try {
      expect((await (await h.anon()).setup.status()).discordConfigured).toBe(false);
      const r = await startLogin(new Request("http://panel.test/api/auth/discord/login"));
      expect(r.headers.get("location")).toBe("/login?error=discord_off");
      await expect((await admin()).api.admin.settings.setDiscord({ clientId: "123456789012345678", clientSecret: "x".repeat(10) })).resolves.toMatchObject({ source: "settings" });
      expect((await (await h.anon()).setup.status()).discordConfigured).toBe(true);
      await (await admin()).api.admin.settings.setDiscord({ clientId: null });
    } finally {
      process.env.DISCORD_CLIENT_ID = saved.id!;
      process.env.DISCORD_CLIENT_SECRET = saved.secret!;
      (await import("../env")).resetEnv();
    }
  });
});

describe("functies aan/uit", () => {
  it("de padtabel dekt elke functie, en elke prefix bestaat in het contract", async () => {
    const { procedurePaths } = await import("@panel/api");
    const paths = procedurePaths().map((p) => p.path);
    for (const prefixes of Object.values(FEATURE_PATHS)) for (const p of prefixes) expect(paths.some((x) => x.startsWith(p)), p).toBe(true);
    expect(featureOfPath("backups.list")).toBe("backups");
    expect(featureOfPath("admin.databaseHosts.list")).toBe("databases");
    expect(featureOfPath("servers.list")).toBeNull();
  });

  it("standaard alles aan; uit = FORBIDDEN FEATURE_DISABLED voor elke procedure van die functie", async () => {
    const a = await admin();
    expect(await a.api.admin.settings.features()).toEqual({ games: true, websites: true, databases: true, backups: true, gitDeploy: true, statusPages: true, mail: true });
    expect(await a.api.statusPages.list()).toEqual([]);
    const f = await a.api.admin.settings.setFeatures({ statusPages: false, databases: false, games: false });
    expect(f).toMatchObject({ statusPages: false, databases: false, games: false, backups: true });
    await expect(a.api.statusPages.list()).rejects.toMatchObject({ code: "FORBIDDEN", message: "FEATURE_DISABLED: statusPages" });
    await expect(a.api.admin.databaseHosts.list()).rejects.toMatchObject({ message: "FEATURE_DISABLED: databases" });
    await expect(a.api.databases.phpMyAdminInfo()).rejects.toMatchObject({ message: "FEATURE_DISABLED: databases" });
    expect((await (await h.anon()).setup.status()).features.statusPages).toBe(false);
    // Game-servers aanmaken kan niet meer (soort server, niet aan het pad te zien).
    const templateId = await h.templateId("testgame");
    const alloc = await h.allocation(25600);
    await expect(a.api.admin.servers.create({ name: "x", ownerId: a.id, nodeId: h.localNodeId, templateId, allocationIds: [alloc], variables: {}, limits: { cpuPct: 100, ramMb: 1024, swapMb: 0, diskMb: 1024 } } as never)).rejects.toMatchObject({ message: "FEATURE_DISABLED: games" });
    // Admin-instellingen zelf blijven altijd bereikbaar.
    await a.api.admin.settings.setFeatures({ statusPages: true, databases: true, games: true });
    expect(await a.api.statusPages.list()).toEqual([]);
  });
});

describe("panel.env via de daemon", () => {
  it("schrijft via PUT /api/panel-env en ziet de nieuwe waarden meteen", async () => {
    const a = await admin();
    expect(await a.api.admin.settings.panelEnv()).toMatchObject({ mailHostname: null, acmeEmail: null });
    h.daemon.override = (r) =>
      r.path === "/api/panel-env" && r.method === "PUT"
        ? { status: 200, body: { changed: ["MAIL_HOSTNAME"], values: { ...(r.body as { values: Record<string, string> }).values, ACME_EMAIL: "a@panel.test", MAIL_PUBLIC_IPV4: "", MAIL_PUBLIC_IPV6: "" }, applying: true } }
        : undefined;
    const r = await a.api.admin.settings.setPanelEnv({ mailHostname: "mail.panel.test" });
    expect(r).toEqual({ values: { mailHostname: "mail.panel.test", mailPublicIpv4: null, mailPublicIpv6: null, acmeEmail: "a@panel.test" }, changed: ["mailHostname"], restarting: true });
    const put = h.daemon.requests.filter((x) => x.path === "/api/panel-env").pop()!;
    expect(put.body).toEqual({ values: { MAIL_HOSTNAME: "mail.panel.test" } });
    expect(put.auth).toBe(`Bearer ${h.env.NODE_TOKEN}`);
    expect(getEnv().MAIL_HOSTNAME).toBe("mail.panel.test");
    expect((await a.api.mail.status()).mailHostname).toBe("mail.panel.test");
    // Leegmaken stuurt een lege waarde.
    h.daemon.override = (x) => (x.path === "/api/panel-env" ? { status: 200, body: { changed: ["MAIL_HOSTNAME"], values: { MAIL_HOSTNAME: "" }, applying: true } } : undefined);
    await a.api.admin.settings.setPanelEnv({ mailHostname: null });
    expect(h.daemon.requests.filter((x) => x.path === "/api/panel-env").pop()!.body).toEqual({ values: { MAIL_HOSTNAME: "" } });
    expect(getEnv().MAIL_HOSTNAME).toBeUndefined();
  });

  it("fouten van de daemon: 400 → INVALID_PANEL_ENV, 404 not_local → PANEL_ENV_NOT_LOCAL; invoer gevalideerd", async () => {
    const a = await admin();
    h.daemon.override = (r) => (r.path === "/api/panel-env" ? { status: 400, body: { error: "bad_request", message: "MAIL_HOSTNAME: must differ from PANEL_DOMAIN" } } : undefined);
    await expect(a.api.admin.settings.setPanelEnv({ mailHostname: "panel.test" })).rejects.toMatchObject({ code: "BAD_REQUEST", message: expect.stringMatching(/^INVALID_PANEL_ENV: MAIL_HOSTNAME/) });
    h.daemon.override = (r) => (r.path === "/api/panel-env" ? { status: 404, body: { error: "not_local", message: "x" } } : undefined);
    await expect(a.api.admin.settings.setPanelEnv({ acmeEmail: "b@panel.test" })).rejects.toMatchObject({ code: "PRECONDITION_FAILED", message: "PANEL_ENV_NOT_LOCAL" });
    await expect(a.api.admin.settings.setPanelEnv({ mailHostname: "not a host" })).rejects.toMatchObject({ code: "BAD_REQUEST" });
    await expect(a.api.admin.settings.setPanelEnv({ mailPublicIpv4: "2001:db8::1" })).rejects.toMatchObject({ code: "BAD_REQUEST" });
    expect(await a.api.admin.settings.setPanelEnv({})).toMatchObject({ changed: [], restarting: false });
  });
});
