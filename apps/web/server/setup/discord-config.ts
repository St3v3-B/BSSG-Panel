/**
 * Discord-koppeling: client-id/secret (OAuth2-login) en bot-token. De instellingen (wizard of Admin > Instellingen)
 * gaan voor; panel.env (DISCORD_CLIENT_ID/SECRET/BOT_TOKEN) is de fallback. Alles staat in de setting `discord`
 * als `{ client_id, client_secret_enc, bot_token_enc }`; secret en token versleuteld, nooit terug naar de browser.
 */
import type { DiscordSettings, DiscordSettingsInput, DiscordTestResult } from "@panel/api";
import { TRPCError } from "@trpc/server";
import { getEnv } from "../env";
import { decrypt, encrypt } from "../lib/crypto";
import { deleteSettings, readSetting, writeSetting } from "./store";

export const DISCORD_SETTING = "discord";
interface Stored {
  client_id?: string | null;
  client_secret_enc?: string | null;
  bot_token_enc?: string | null;
}
const readStored = async (): Promise<Stored> => {
  const v = await readSetting<Stored>(DISCORD_SETTING);
  return v && typeof v === "object" ? v : {};
};
export const DISCORD_API_BASE = "https://discord.com/api/v10";

export interface DiscordConfig {
  clientId: string | null;
  clientSecret: string | null;
  botToken: string | null;
  source: "settings" | "env" | "none";
}

const dec = (v: unknown): string | null => {
  if (typeof v !== "string" || !v) return null;
  try {
    return decrypt(v);
  } catch {
    return null;
  }
};

export async function getDiscordConfig(): Promise<DiscordConfig> {
  const m = await readStored();
  const id = m.client_id;
  if (typeof id === "string" && id) {
    return { clientId: id, clientSecret: dec(m.client_secret_enc), botToken: dec(m.bot_token_enc), source: "settings" };
  }
  const env = getEnv();
  // Een bot-token zonder OAuth-app (alleen in de instellingen) telt ook.
  const botOnly = dec(m.bot_token_enc);
  if (env.DISCORD_CLIENT_ID || env.DISCORD_BOT_TOKEN) {
    return { clientId: env.DISCORD_CLIENT_ID ?? null, clientSecret: env.DISCORD_CLIENT_SECRET ?? null, botToken: botOnly ?? env.DISCORD_BOT_TOKEN ?? null, source: "env" };
  }
  return { clientId: null, clientSecret: null, botToken: botOnly, source: botOnly ? "settings" : "none" };
}

export const discordLoginConfigured = (c: DiscordConfig) => !!c.clientId && !!c.clientSecret;

export const redirectUri = () => `https://${getEnv().PANEL_DOMAIN}/api/auth/discord/callback`;

export async function discordSettingsView(): Promise<DiscordSettings> {
  const c = await getDiscordConfig();
  return { clientId: c.clientId, clientSecretSet: !!c.clientSecret, botTokenSet: !!c.botToken, source: c.source, redirectUri: redirectUri() };
}

/** Slaat op en herstart de bot als het token veranderde. */
export async function saveDiscordSettings(input: DiscordSettingsInput): Promise<{ view: DiscordSettings; botChanged: boolean }> {
  const before = await getDiscordConfig();
  if (input.clientId === null) {
    await deleteSettings([DISCORD_SETTING]);
  } else {
    const m = await readStored();
    const sameApp = m.client_id === input.clientId;
    const haveSecret = input.clientSecret ?? (sameApp ? dec(m.client_secret_enc) : null) ?? (before.source === "env" && before.clientId === input.clientId ? before.clientSecret : null);
    if (!haveSecret) throw new TRPCError({ code: "BAD_REQUEST", message: "DISCORD_SECRET_REQUIRED" });
    const bot = input.botToken === null ? null : input.botToken !== undefined ? input.botToken : before.botToken;
    await writeSetting(DISCORD_SETTING, { client_id: input.clientId, client_secret_enc: encrypt(haveSecret), bot_token_enc: bot ? encrypt(bot) : null } satisfies Stored);
  }
  const after = await getDiscordConfig();
  return { view: await discordSettingsView(), botChanged: after.botToken !== before.botToken };
}

type Fetch = typeof fetch;

/** Controleert client-id/secret met een client_credentials-token en het bot-token met /users/@me. */
export async function testDiscord(input: { clientId?: string; clientSecret?: string; botToken?: string }, f: Fetch = fetch): Promise<DiscordTestResult> {
  const cur = await getDiscordConfig();
  const clientId = input.clientId ?? cur.clientId;
  const secret = input.clientSecret ?? (input.clientId && input.clientId !== cur.clientId ? null : cur.clientSecret);
  const bot = input.botToken ?? cur.botToken;
  const out: DiscordTestResult = { oauth: "skipped", bot: "skipped", botName: null, error: null };
  const errs: string[] = [];
  if (clientId && secret) {
    try {
      const r = await f(`${DISCORD_API_BASE}/oauth2/token`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded", authorization: `Basic ${Buffer.from(`${clientId}:${secret}`).toString("base64")}` },
        body: new URLSearchParams({ grant_type: "client_credentials", scope: "identify" }),
        signal: AbortSignal.timeout(10_000),
      });
      out.oauth = r.ok ? "ok" : r.status === 400 || r.status === 401 ? "invalid" : "error";
      if (out.oauth === "error") errs.push(`oauth: HTTP ${r.status}`);
    } catch (e) {
      out.oauth = "error";
      errs.push(`oauth: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  if (bot) {
    try {
      const r = await f(`${DISCORD_API_BASE}/users/@me`, { headers: { authorization: `Bot ${bot}` }, signal: AbortSignal.timeout(10_000) });
      if (r.ok) {
        const u = (await r.json()) as { username?: string; global_name?: string | null };
        out.bot = "ok";
        out.botName = (u.global_name || u.username || null)?.slice(0, 100) ?? null;
      } else {
        out.bot = r.status === 401 ? "invalid" : "error";
        if (out.bot === "error") errs.push(`bot: HTTP ${r.status}`);
      }
    } catch (e) {
      out.bot = "error";
      errs.push(`bot: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  out.error = errs.length ? errs.join("; ").slice(0, 500) : null;
  return out;
}
