/**
 * Procedures van de installatiewizard (`setup.*`) en de instellingen die hij deelt met Admin > Instellingen
 * (`admin.settings.discord/setDiscord/testDiscord/features/setFeatures/panelEnv/setPanelEnv`).
 */
import { hash } from "@node-rs/argon2";
import type { Ctx, Implementation } from "@panel/api";
import { TRPCError } from "@trpc/server";
import { and, eq, sql } from "drizzle-orm";
import { logActivity } from "../activity";
import { startBot, stopBot } from "../bot/gateway";
import { requestCookie, secureFor } from "../context";
import { getDb, schema } from "../db";
import { encrypt, decrypt, randomToken, sha256 } from "../lib/crypto";
import { getLimiter } from "../lib/ratelimit";
import { generateTotpSecret, otpauthUrl, verifyTotp } from "../lib/totp";
import { replaceRecoveryCodes } from "../recovery";
import { OWNER_SETTING, setOwnerCache } from "../owner";
import { cookie, createSession, sessionCookie } from "../session";
import { getSettings } from "../settings";
import { discordLoginConfigured, discordSettingsView, getDiscordConfig, saveDiscordSettings, testDiscord } from "./discord-config";
import { getFeatures, setFeatures } from "./features";
import { currentPanelEnv, setPanelEnv } from "./panel-env";
import {
  SETUP_COOKIE,
  SETUP_TOKEN_TTL_MS,
  clearSetupSecrets,
  findSetupToken,
  getSetupState,
  markSetupCompleted,
  readSetupTokens,
  resetSetupCache,
  setupCodeMatches,
  writeSetupTokens,
} from "./state";

/** Foute setup-codes: per IP en voor het hele panel (tegen verspreid raden), binnen 15 minuten. */
export const SETUP_CODE_IP_MAX = 5;
export const SETUP_CODE_GLOBAL_MAX = 30;
export const SETUP_CODE_WINDOW_SECONDS = 900;
/** Foute TOTP-codes bij het aanmaken van de admin. */
export const SETUP_TOTP_MAX = 10;

const ok = { ok: true as const };
const forbidden = (m: string) => new TRPCError({ code: "FORBIDDEN", message: m });

const setupCookie = (value: string, secure: boolean, maxAgeSeconds: number) => cookie(SETUP_COOKIE, value, { secure, maxAgeSeconds, path: "/" });

async function needsAdmin(): Promise<void> {
  resetSetupCache(); // altijd vers: twee browsers tegelijk mogen niet allebei een admin maken
  if ((await getSetupState()) !== "needs_admin") throw forbidden("SETUP_COMPLETE");
}

async function setupToken(ctx: Ctx) {
  const t = await findSetupToken(requestCookie(ctx, SETUP_COOKIE));
  if (!t) throw forbidden("SETUP_CODE_REQUIRED");
  return t;
}

const isUniqueViolation = (e: unknown): boolean => {
  const x = e as { code?: string; cause?: { code?: string } } | null;
  return x?.code === "23505" || x?.cause?.code === "23505";
};

export const setup: Implementation["setup"] = {
  status: async ({ ctx }) => {
    const state = await getSetupState();
    const codeVerified = state === "needs_admin" ? !!(await findSetupToken(requestCookie(ctx, SETUP_COOKIE))) : false;
    return { state, codeVerified, discordConfigured: discordLoginConfigured(await getDiscordConfig()), features: await getFeatures() };
  },

  verifyCode: async ({ input, ctx }) => {
    await needsAdmin();
    const l = getLimiter();
    const ipKey = `setup:fail:ip:${ctx.ip ?? "unknown"}`;
    const globalKey = "setup:fail:all";
    if ((await l.get(ipKey)) >= SETUP_CODE_IP_MAX || (await l.get(globalKey)) >= SETUP_CODE_GLOBAL_MAX) {
      await logActivity({ action: "setup.code.limited", ip: ctx.ip });
      throw new TRPCError({ code: "TOO_MANY_REQUESTS", message: "TOO_MANY_ATTEMPTS" });
    }
    if (!(await setupCodeMatches(input.code))) {
      await l.hit(ipKey, SETUP_CODE_WINDOW_SECONDS);
      await l.hit(globalKey, SETUP_CODE_WINDOW_SECONDS);
      await logActivity({ action: "setup.code.failed", ip: ctx.ip });
      throw new TRPCError({ code: "BAD_REQUEST", message: "INVALID_SETUP_CODE" });
    }
    await l.reset(ipKey);
    const token = randomToken(32);
    await writeSetupTokens([...(await readSetupTokens()), { hash: sha256(token), expiresAt: Date.now() + SETUP_TOKEN_TTL_MS }]);
    ctx.resHeaders.append("set-cookie", setupCookie(token, secureFor(ctx), SETUP_TOKEN_TTL_MS / 1000));
    await logActivity({ action: "setup.code.verified", ip: ctx.ip });
    return ok;
  },

  adminTotp: async ({ ctx }) => {
    await needsAdmin();
    const t = await setupToken(ctx);
    const secret = generateTotpSecret();
    const list = await readSetupTokens();
    await writeSetupTokens(list.map((x) => (x.hash === t.hash ? { ...x, totpSecretEnc: encrypt(secret) } : x)));
    const { panelName } = await getSettings();
    return { secret, otpauthUrl: otpauthUrl(secret, "admin", panelName) };
  },

  createAdmin: async ({ input, ctx }) => {
    await needsAdmin();
    const t = await setupToken(ctx);
    if (!t.totpSecretEnc) throw new TRPCError({ code: "PRECONDITION_FAILED", message: "TOTP_SETUP_FIRST" });
    const l = getLimiter();
    const failKey = `setup:totp:${t.hash}`;
    if ((await l.get(failKey)) >= SETUP_TOTP_MAX) throw new TRPCError({ code: "TOO_MANY_REQUESTS", message: "TOO_MANY_ATTEMPTS" });
    const secret = decrypt(t.totpSecretEnc);
    if (!verifyTotp(secret, input.code)) {
      await l.hit(failKey, SETUP_CODE_WINDOW_SECONDS);
      throw new TRPCError({ code: "BAD_REQUEST", message: "INVALID_CODE" });
    }
    const passwordHash = await hash(input.password, { algorithm: 2 });
    const db = getDb();
    let userId = 0;
    let recoveryCodes: string[] = [];
    try {
      await db.transaction(async (tx) => {
        await tx.execute(sql`select pg_advisory_xact_lock(4242003)`);
        // Opnieuw binnen het slot: is er intussen al een admin (andere browser), dan niet nog een.
        const [has] = (await tx.execute(
          sql`select (exists(select 1 from ${schema.adminDiscordIds}) or exists(select 1 from ${schema.users} where ${schema.users.isAdmin})) as x`,
        )) as unknown as Array<{ x: boolean }>;
        if (has?.x) throw forbidden("SETUP_COMPLETE");
        const [taken] = await tx.select({ id: schema.users.id }).from(schema.users).where(and(eq(schema.users.loginUsername, input.username)));
        if (taken) throw new TRPCError({ code: "CONFLICT", message: "USERNAME_TAKEN" });
        const [discordTaken] = await tx.select({ id: schema.users.id }).from(schema.users).where(eq(schema.users.discordId, input.ownerDiscordId));
        if (discordTaken) throw new TRPCError({ code: "CONFLICT", message: "DISCORD_ID_TAKEN" });
        const [u] = await tx
          .insert(schema.users)
          .values({
            discordId: input.ownerDiscordId,
            name: input.username,
            loginUsername: input.username,
            passwordHash,
            passwordSetAt: new Date(),
            totpSecretEnc: encrypt(secret),
            totpEnabled: true,
            isAdmin: true,
            lastLoginAt: new Date(),
          })
          .returning({ id: schema.users.id });
        userId = u!.id;
        recoveryCodes = await replaceRecoveryCodes(userId, tx);
        await tx.insert(schema.settings).values({ key: "setup_started", value: true }).onConflictDoUpdate({ target: schema.settings.key, set: { value: true } });
        // Eigenaar: admin via Discord-ID (niet te blokkeren of te verwijderen), ook als OWNER_DISCORD_ID leeg is.
        await tx.insert(schema.settings).values({ key: OWNER_SETTING, value: { discordId: input.ownerDiscordId } }).onConflictDoUpdate({ target: schema.settings.key, set: { value: { discordId: input.ownerDiscordId } } });
        await tx.insert(schema.adminDiscordIds).values({ discordId: input.ownerDiscordId, addedBy: userId }).onConflictDoNothing();
      });
      setOwnerCache(input.ownerDiscordId);
    } catch (e) {
      if (isUniqueViolation(e)) throw new TRPCError({ code: "CONFLICT", message: "USERNAME_TAKEN" });
      throw e;
    }
    await clearSetupSecrets();
    resetSetupCache();
    const { token } = await createSession(userId, { ip: ctx.ip, userAgent: ctx.userAgent, totpVerified: true });
    ctx.resHeaders.append("set-cookie", sessionCookie(token, secureFor(ctx)));
    ctx.resHeaders.append("set-cookie", setupCookie("", secureFor(ctx), 0));
    await logActivity({ action: "setup.admin.create", userId, ip: ctx.ip, metadata: { username: input.username, ownerDiscordId: input.ownerDiscordId } });
    await logActivity({ action: "auth.login", userId, ip: ctx.ip, metadata: { via: "setup" } });
    return { recoveryCodes };
  },

  complete: async ({ ctx }) => {
    if ((await getSetupState()) === "complete") return ok;
    await markSetupCompleted();
    await logActivity({ action: "setup.complete", userId: ctx.session!.userId, ip: ctx.ip, ctx });
    return ok;
  },
};

type SettingsExtra = Pick<Implementation["admin"]["settings"], "discord" | "setDiscord" | "testDiscord" | "features" | "setFeatures" | "panelEnv" | "setPanelEnv">;

export const setupSettings: SettingsExtra = {
  discord: () => discordSettingsView(),
  setDiscord: async ({ input, ctx }) => {
    const { view, botChanged } = await saveDiscordSettings(input);
    if (botChanged && !process.env.VITEST) {
      stopBot();
      startBot((await getDiscordConfig()).botToken ?? undefined);
    }
    await logActivity({ action: "admin.settings.discord", userId: ctx.session!.userId, ip: ctx.ip, metadata: { clientId: view.clientId, bot: view.botTokenSet, secretChanged: !!input.clientSecret }, ctx });
    return view;
  },
  testDiscord: ({ input }) => testDiscord(input),
  features: () => getFeatures(),
  setFeatures: async ({ input, ctx }) => {
    const f = await setFeatures(input);
    await logActivity({ action: "admin.settings.features", userId: ctx.session!.userId, ip: ctx.ip, metadata: input, ctx });
    return f;
  },
  panelEnv: () => currentPanelEnv(),
  setPanelEnv: async ({ input, ctx }) => {
    const r = await setPanelEnv(input);
    await logActivity({ action: "admin.settings.panel_env", userId: ctx.session!.userId, ip: ctx.ip, metadata: { changed: r.changed }, ctx });
    return r;
  },
};
