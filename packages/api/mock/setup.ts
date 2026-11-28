/**
 * Mock van de installatiewizard (`setup.*`) en de gedeelde instellingen (Discord, functies, panel.env).
 * Standaard is de setup voltooid; met PANEL_MOCK_SETUP=1 begint de mock in setup-modus (zonder admin), zodat
 * /setup te bekijken is (dan ook zonder Discord-koppeling). Setup-code in de mock: ABCD-EFGH-JKMN; TOTP-code: 123456.
 */
import { TRPCError } from "@trpc/server";
import type * as s from "../schemas";
import type { Implementation } from "../trpc-builder";

export const MOCK_SETUP_CODE = "ABCDEFGHJKMN";

export function createSetupMock(o: { recoveryCodes: () => string[] }) {
  const st = {
    state: (process.env.PANEL_MOCK_SETUP === "1" ? "needs_admin" : "complete") as s.SetupState,
    codeVerified: false,
    failures: 0,
    features: { games: true, websites: true, databases: true, backups: true, gitDeploy: true, statusPages: true, mail: false } as s.FeatureFlags,
    // Gewone mock: Discord gekoppeld (loginknop zichtbaar); in setup-modus nog niet.
    discord: process.env.PANEL_MOCK_SETUP === "1" ? { clientId: null as string | null, secret: false, bot: false } : { clientId: "123456789012345678" as string | null, secret: true, bot: false },
    env: { mailHostname: null, mailPublicIpv4: null, mailPublicIpv6: null, acmeEmail: "admin@panel.test" } as s.PanelEnvValues,
  };
  const ok = { ok: true as const };
  const discordView = (): s.DiscordSettings => ({
    clientId: st.discord.clientId,
    clientSecretSet: st.discord.secret,
    botTokenSet: st.discord.bot,
    source: st.discord.clientId ? "settings" : "none",
    redirectUri: "https://panel.test/api/auth/discord/callback",
  });
  const needCode = () => {
    if (st.state !== "needs_admin") throw new TRPCError({ code: "FORBIDDEN", message: "SETUP_COMPLETE" });
    if (!st.codeVerified) throw new TRPCError({ code: "FORBIDDEN", message: "SETUP_CODE_REQUIRED" });
  };

  const setup: Implementation["setup"] = {
    status: () => ({ state: st.state, codeVerified: st.codeVerified, discordConfigured: !!st.discord.clientId && st.discord.secret, features: { ...st.features } }),
    verifyCode: ({ input }) => {
      if (st.state !== "needs_admin") throw new TRPCError({ code: "FORBIDDEN", message: "SETUP_COMPLETE" });
      if (st.failures >= 5) throw new TRPCError({ code: "TOO_MANY_REQUESTS", message: "TOO_MANY_ATTEMPTS" });
      if (input.code !== MOCK_SETUP_CODE) {
        st.failures++;
        throw new TRPCError({ code: "BAD_REQUEST", message: "INVALID_SETUP_CODE (mock: ABCD-EFGH-JKMN)" });
      }
      st.codeVerified = true;
      return ok;
    },
    adminTotp: () => {
      needCode();
      return { secret: "JBSWY3DPEHPK3PXP", otpauthUrl: "otpauth://totp/Panel:admin?secret=JBSWY3DPEHPK3PXP&issuer=Panel" };
    },
    createAdmin: ({ input }) => {
      needCode();
      if (input.code !== "123456") throw new TRPCError({ code: "BAD_REQUEST", message: "INVALID_CODE (mock: use 123456)" });
      st.state = "in_progress";
      return { recoveryCodes: o.recoveryCodes() };
    },
    complete: () => {
      st.state = "complete";
      return ok;
    },
  };

  const settings: Pick<Implementation["admin"]["settings"], "discord" | "setDiscord" | "testDiscord" | "features" | "setFeatures" | "panelEnv" | "setPanelEnv"> = {
    discord: () => discordView(),
    setDiscord: ({ input }) => {
      if (input.clientId === null) {
        st.discord = { clientId: null, secret: false, bot: false };
        return discordView();
      }
      if (!input.clientSecret && !st.discord.secret) throw new TRPCError({ code: "BAD_REQUEST", message: "DISCORD_SECRET_REQUIRED" });
      st.discord = { clientId: input.clientId, secret: true, bot: input.botToken === undefined ? st.discord.bot : input.botToken !== null };
      return discordView();
    },
    testDiscord: ({ input }) => ({
      oauth: input.clientId || st.discord.clientId ? (input.clientSecret === "wrong-secret" ? "invalid" : "ok") : "skipped",
      bot: input.botToken || st.discord.bot ? "ok" : "skipped",
      botName: input.botToken || st.discord.bot ? "Panel Bot" : null,
      error: null,
    }),
    features: () => ({ ...st.features }),
    setFeatures: ({ input }) => Object.assign(st.features, input),
    panelEnv: () => ({ ...st.env }),
    setPanelEnv: ({ input }) => {
      const changed: string[] = [];
      for (const [k, v] of Object.entries(input) as Array<[keyof s.PanelEnvValues, string | null]>) {
        if (st.env[k] !== v) changed.push(k);
        st.env[k] = v;
      }
      return { values: { ...st.env }, changed, restarting: changed.length > 0 };
    },
  };
  return { setup, settings };
}
