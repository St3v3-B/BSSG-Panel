/**
 * Inlogmethoden van de eigen gebruiker: Discord, gebruikersnaam + wachtwoord (backup-login) en passkeys.
 *
 * - Overzicht (`account.loginMethods`) met de vraag na het inloggen: wie geen Discord heeft gekoppeld krijgt
 *   "Koppel Discord" (alleen als Discord-login ingesteld is), wie wel Discord maar geen wachtwoord heeft krijgt "Maak een
 *   gebruikersnaam en wachtwoord aan". "Later" geldt voor deze sessie (`sessions.login_prompt_snoozed_at`), "Niet meer
 *   vragen" voor de gebruiker op elk apparaat (`users.login_prompt_dismissed_at`).
 * - Discord koppelen aan het ingelogde account: `account.discordLinkUrl` maakt een eenmalige state (`oauth_states`,
 *   `purpose = link`, 10 minuten, alleen de SHA-256) die gebonden is aan de sessie en de gebruiker, plus een cookie met
 *   dezelfde state. De gewone callback (/api/auth/discord/callback) herkent de state aan het voorvoegsel `link.` en roept
 *   `finishLink` aan: die verbruikt de state vóór alles (ook bij een fout), eist dezelfde sessie en gebruiker, en koppelt
 *   het Discord-ID in plaats van in te loggen. Nooit samenvoegen: hoort het ID al bij een ander account, dan
 *   `DISCORD_ALREADY_LINKED`.
 * - Adminrechten: een Discord-ID in `admin_discord_ids` maakt een account admin. Koppelen mag dat niet ongemerkt doen:
 *   staat het ID in die lijst, dan kan alleen een account dat al admin is (users.is_admin) het koppelen
 *   (`DISCORD_ADMIN_ID`). Ontkoppelen weigert als het admin-schap juist aan dit Discord-ID hangt
 *   (`DISCORD_GRANTS_ADMIN`) of als het de eigenaar is (`OWNER_DISCORD`). Zie docs/admin-guide.md.
 * - Er blijft altijd een inlogmethode over: ontkoppelen, de backup-login uitzetten en de laatste passkey verwijderen
 *   controleren dat onder een rij-slot op de gebruiker (`assertKeepsLoginMethod`).
 */
import type { Ctx, DiscordUnlinkBlock, Implementation, LoginMethods, LoginPrompt } from "@panel/api";
import { TRPCError } from "@trpc/server";
import { and, eq, isNull, lt, ne, or, sql } from "drizzle-orm";
import { logActivity } from "./activity";
import { forbidApiKey } from "./apikey";
import { secureFor } from "./context";
import { getDb, schema, type Db } from "./db";
import { DISCORD_AUTHORIZE, fetchProfile, redirect } from "./discord";
import { allowPerIp } from "./http-limits";
import { randomToken, safeEqual, sha256 } from "./lib/crypto";
import { clientIp, type DiscordProfile } from "./login";
import { notify } from "./notify";
import { getOwnerDiscordId } from "./owner";
import { checkCode, invalidCode } from "./routers/auth";
import { cookie, cookieSecure, loadSession, parseCookies, sessionTokenFrom } from "./session";
import { discordLoginConfigured, getDiscordConfig, redirectUri } from "./setup/discord-config";

type UserRow = typeof schema.users.$inferSelect;
type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

/** Cookie met de link-state (naast de rij in oauth_states); alleen voor de callback. */
export const LINK_COOKIE = "panel_oauth_link";
/** Voorvoegsel van de state in de Discord-URL: zo weet de callback dat het om koppelen gaat. */
export const LINK_STATE_PREFIX = "link.";
export const LINK_STATE_TTL_SECONDS = 600;
const COOKIE_PATH = "/api/auth/discord";
/** Waar de callback na het koppelen heen stuurt; `discordLink` = uitslag (`linked` of een foutcode). */
export const LINK_RESULT_PATH = "/account";

export type LinkResult =
  | "linked"
  | "DISCORD_ALREADY_LINKED"
  | "DISCORD_ADMIN_ID"
  | "DISCORD_LINK_EXISTS"
  | "BLOCKED"
  | "EMERGENCY_ACCOUNT"
  | "LINK_STATE"
  | "DISCORD_DENIED"
  | "DISCORD_ERROR"
  | "RATE_LIMITED";

const ok = { ok: true as const };
const forbidden = (message: string) => new TRPCError({ code: "FORBIDDEN", message });

// ---------- hulpjes ----------

/** Haalt de gebruiker op met een rij-slot (binnen een transactie). */
export async function lockUser(tx: Tx, userId: number): Promise<UserRow> {
  const [u] = await tx.select().from(schema.users).where(eq(schema.users.id, userId)).for("update");
  if (!u) throw new TRPCError({ code: "UNAUTHORIZED" });
  return u;
}

const hasPassword = (u: Pick<UserRow, "loginUsername" | "passwordHash" | "isEmergency">) => !u.isEmergency && !!u.loginUsername && !!u.passwordHash;

async function passkeyCount(db: Db | Tx, userId: number): Promise<number> {
  const [r] = await db.select({ n: sql<number>`count(*)::int` }).from(schema.passkeys).where(eq(schema.passkeys.userId, userId));
  return Number(r?.n ?? 0);
}

const isAdminDiscordId = async (db: Db | Tx, discordId: string): Promise<boolean> =>
  (await db.select({ d: schema.adminDiscordIds.discordId }).from(schema.adminDiscordIds).where(eq(schema.adminDiscordIds.discordId, discordId))).length > 0;

export const discordAvailable = async (): Promise<boolean> => discordLoginConfigured(await getDiscordConfig());

/**
 * Weigert (FORBIDDEN `LAST_LOGIN_METHOD`) als er na de wijziging geen werkende inlogmethode overblijft. Discord telt
 * alleen als het gekoppeld is én Discord-login ingesteld is. `after` beschrijft de toestand na de wijziging.
 */
export async function assertKeepsLoginMethod(after: { discord: boolean; password: boolean; passkeys: number }): Promise<void> {
  if (after.password || after.passkeys > 0) return;
  if (after.discord && (await discordAvailable())) return;
  throw forbidden("LAST_LOGIN_METHOD");
}

/** Waarom Discord ontkoppelen niet mag; null = het mag. */
async function unlinkBlock(db: Db | Tx, u: UserRow, passkeys: number): Promise<DiscordUnlinkBlock | null> {
  if (!u.discordId) return null;
  const owner = await getOwnerDiscordId();
  if (owner && u.discordId === owner) return "OWNER_DISCORD";
  if (!u.isAdmin && (await isAdminDiscordId(db, u.discordId))) return "DISCORD_GRANTS_ADMIN";
  if (!hasPassword(u) && passkeys === 0) return "LAST_LOGIN_METHOD";
  return null;
}

function promptFor(u: UserRow, available: boolean, snoozed: boolean): LoginPrompt | null {
  if (u.isEmergency || u.passwordChangeRequired || u.loginPromptDismissedAt || snoozed) return null;
  const discord = !!u.discordId;
  const password = hasPassword(u);
  if (discord && password) return null;
  if (!discord) return available ? "link_discord" : null;
  return "create_password";
}

async function methodsFor(ctx: Ctx, userId: number): Promise<LoginMethods> {
  const db = getDb();
  const [u] = await db.select().from(schema.users).where(eq(schema.users.id, userId));
  if (!u) throw new TRPCError({ code: "UNAUTHORIZED" });
  const passkeys = await passkeyCount(db, userId);
  const available = await discordAvailable();
  const [sess] = ctx.session ? await db.select({ snoozed: schema.sessions.loginPromptSnoozedAt }).from(schema.sessions).where(eq(schema.sessions.id, ctx.session.sessionId)) : [];
  return {
    discord: { available, linked: !!u.discordId, discordId: u.discordId, unlinkBlockedBy: await unlinkBlock(db, u, passkeys) },
    password: { enabled: hasPassword(u), username: hasPassword(u) ? u.loginUsername : null },
    passkeys,
    prompt: promptFor(u, available, !!sess?.snoozed),
  };
}

// ---------- Discord koppelen: state en callback ----------

/** Nieuwe link-state voor deze sessie; eerdere open states van de gebruiker vervallen. Geeft de ruwe state terug. */
export async function createLinkState(userId: number, sessionId: string): Promise<string> {
  const db = getDb();
  const token = LINK_STATE_PREFIX + randomToken(32);
  await db.delete(schema.oauthStates).where(or(eq(schema.oauthStates.userId, userId), lt(schema.oauthStates.expiresAt, new Date())));
  await db.insert(schema.oauthStates).values({ tokenHash: sha256(token), purpose: "link", userId, sessionId, expiresAt: new Date(Date.now() + LINK_STATE_TTL_SECONDS * 1000) });
  return token;
}

/** Discord-autorisatie-URL voor koppelen. `prompt=consent`: de gebruiker ziet altijd welk Discord-account hij koppelt. */
export async function linkAuthorizeUrl(state: string): Promise<string> {
  const cfg = await getDiscordConfig();
  const u = new URL(DISCORD_AUTHORIZE);
  u.search = new URLSearchParams({ client_id: cfg.clientId!, redirect_uri: redirectUri(), response_type: "code", scope: "identify", state, prompt: "consent" }).toString();
  return u.toString();
}

/** Verbruikt een state (eenmalig) en geeft de rij terug als hij geldig was. */
async function consumeLinkState(state: string): Promise<typeof schema.oauthStates.$inferSelect | null> {
  const [row] = await getDb()
    .update(schema.oauthStates)
    .set({ usedAt: new Date() })
    .where(and(eq(schema.oauthStates.tokenHash, sha256(state)), eq(schema.oauthStates.purpose, "link"), isNull(schema.oauthStates.usedAt)))
    .returning();
  if (!row || row.expiresAt.getTime() <= Date.now()) return null;
  return row;
}

export const isLinkCallback = (req: Request): boolean => (new URL(req.url).searchParams.get("state") ?? "").startsWith(LINK_STATE_PREFIX);

/**
 * Koppelt een (door Discord bevestigd) Discord-ID aan een bestaande gebruiker. Nooit samenvoegen, geen admin-escalatie.
 */
export async function linkDiscord(userId: number, p: DiscordProfile, ip: string | null): Promise<LinkResult> {
  const db = getDb();
  const result = await db.transaction(async (tx): Promise<{ r: LinkResult; reason?: string }> => {
    const u = await lockUser(tx, userId);
    if (u.blocked) return { r: "BLOCKED" };
    if (u.isEmergency) return { r: "EMERGENCY_ACCOUNT" };
    if (u.discordId === p.discordId) return { r: "linked", reason: "same" };
    if (u.discordId) return { r: "DISCORD_LINK_EXISTS" };
    const [other] = await tx.select({ id: schema.users.id }).from(schema.users).where(and(eq(schema.users.discordId, p.discordId), ne(schema.users.id, u.id)));
    if (other) return { r: "DISCORD_ALREADY_LINKED" };
    // Een Discord-ID uit admin_discord_ids zou dit account admin maken: alleen als het dat al was.
    // Ook het Discord-ID van de eigenaar (uit de installatiewizard staat het niet altijd in admin_discord_ids).
    if (!u.isAdmin && ((await isAdminDiscordId(tx, p.discordId)) || p.discordId === (await getOwnerDiscordId()))) return { r: "DISCORD_ADMIN_ID" };
    await tx
      .update(schema.users)
      .set({ discordId: p.discordId, name: u.name ?? p.name, avatarUrl: u.avatarUrl ?? p.avatarUrl })
      .where(eq(schema.users.id, u.id));
    return { r: "linked" };
  }).catch((e: unknown) => {
    const x = e as { code?: string; cause?: { code?: string } } | null;
    // Gelijktijdig door een ander account gekoppeld (unique op discord_id).
    if (x?.code === "23505" || x?.cause?.code === "23505") return { r: "DISCORD_ALREADY_LINKED" as LinkResult, reason: undefined as string | undefined };
    throw e;
  });
  if (result.r === "linked") {
    if (result.reason !== "same") {
      await logActivity({ action: "account.discord.link", userId, ip, metadata: { discordId: p.discordId } });
      await notify({ kind: "login_method", change: "discord_linked", discordId: p.discordId }, { server: null, hooks: [], admin: false, users: [userId] });
    }
  } else {
    await logActivity({ action: "account.discord.link.refused", userId, ip, metadata: { reason: result.r, discordId: p.discordId } });
  }
  return result.r;
}

/** Callback van Discord met een link-state (zie isLinkCallback). Stuurt altijd door naar /account (of /login). */
export async function finishLink(req: Request): Promise<Response> {
  const url = new URL(req.url);
  const secure = cookieSecure(req);
  const ip = clientIp(req);
  const clear = cookie(LINK_COOKIE, "", { secure, maxAgeSeconds: 0, path: COOKIE_PATH });
  const done = (r: LinkResult) => redirect(`${LINK_RESULT_PATH}?discordLink=${r}`, [clear]);
  if (!(await allowPerIp(req, "discord-callback"))) return done("RATE_LIMITED");

  const state = url.searchParams.get("state") ?? "";
  const stored = parseCookies(req.headers.get("cookie")).get(LINK_COOKIE) ?? "";
  // Eerst verbruiken: ook een mislukte of geweigerde poging maakt de state ongeldig.
  const row = state ? await consumeLinkState(state) : null;
  const token = sessionTokenFrom(req);
  const session = token ? await loadSession(token) : null;
  if (!session) return redirect("/login?error=state", [clear]);
  if (!row || !stored || !safeEqual(stored, state) || row.sessionId !== session.sessionId || row.userId !== session.userId) {
    await logActivity({ action: "account.discord.link.refused", userId: session.userId, ip, metadata: { reason: "LINK_STATE" } });
    return done("LINK_STATE");
  }
  // Zelfde eisen als het niveau `user`: TOTP afgerond, geen verplichte wachtwoordwijziging.
  if (session.blocked) return done("BLOCKED");
  if (!session.totpVerified || session.passwordChangeRequired) return done("LINK_STATE");
  if (url.searchParams.get("error")) return done("DISCORD_DENIED");
  const code = url.searchParams.get("code");
  if (!code) return done("LINK_STATE");

  let profile: DiscordProfile;
  try {
    profile = await fetchProfile(code);
  } catch (e) {
    console.error("[auth] discord link failed:", e);
    return done("DISCORD_ERROR");
  }
  return done(await linkDiscord(session.userId, profile, ip));
}

// ---------- procedures ----------

export const loginMethodsAccount: Pick<Implementation["account"], "loginMethods" | "discordLinkUrl" | "unlinkDiscord" | "dismissLoginPrompt"> = {
  loginMethods: async ({ ctx }) => methodsFor(ctx, ctx.session!.userId),

  discordLinkUrl: async ({ input, ctx }) => {
    forbidApiKey(ctx);
    const s = ctx.session!;
    const [u] = await getDb().select().from(schema.users).where(eq(schema.users.id, s.userId));
    if (!u) throw new TRPCError({ code: "UNAUTHORIZED" });
    if (u.isEmergency) throw forbidden("EMERGENCY_ACCOUNT");
    if (u.blocked) throw forbidden("BLOCKED");
    if (u.discordId) throw new TRPCError({ code: "CONFLICT", message: "DISCORD_LINK_EXISTS" });
    if (!(await discordAvailable())) throw new TRPCError({ code: "PRECONDITION_FAILED", message: "DISCORD_NOT_CONFIGURED" });
    // Een extra inlogmethode toevoegen is gevoelig (wie de sessie steelt, zou zijn eigen Discord kunnen koppelen): met TOTP aan een code.
    if (u.totpEnabled && !(input.code && (await checkCode(ctx, u.id, u.totpSecretEnc, input.code)))) throw invalidCode();
    const state = await createLinkState(u.id, s.sessionId);
    ctx.resHeaders.append("set-cookie", cookie(LINK_COOKIE, state, { secure: secureFor(ctx), maxAgeSeconds: LINK_STATE_TTL_SECONDS, path: COOKIE_PATH }));
    await logActivity({ action: "account.discord.link.start", userId: u.id, ip: ctx.ip, ctx });
    return { url: await linkAuthorizeUrl(state) };
  },

  unlinkDiscord: async ({ ctx }) => {
    forbidApiKey(ctx);
    const userId = ctx.session!.userId;
    const discordId = await getDb().transaction(async (tx) => {
      const u = await lockUser(tx, userId);
      if (u.isEmergency) throw forbidden("EMERGENCY_ACCOUNT");
      if (!u.discordId) throw new TRPCError({ code: "BAD_REQUEST", message: "NOT_LINKED" });
      const block = await unlinkBlock(tx, u, await passkeyCount(tx, u.id));
      if (block) throw forbidden(block);
      // De avatar komt van Discord; de naam blijft.
      await tx.update(schema.users).set({ discordId: null, avatarUrl: null }).where(eq(schema.users.id, u.id));
      return u.discordId;
    });
    await logActivity({ action: "account.discord.unlink", userId, ip: ctx.ip, metadata: { discordId }, ctx });
    await notify({ kind: "login_method", change: "discord_unlinked", discordId }, { server: null, hooks: [], admin: false, users: [userId] });
    return methodsFor(ctx, userId);
  },

  dismissLoginPrompt: async ({ input, ctx }) => {
    forbidApiKey(ctx);
    const s = ctx.session!;
    const db = getDb();
    if (input.forever) await db.update(schema.users).set({ loginPromptDismissedAt: new Date() }).where(eq(schema.users.id, s.userId));
    else await db.update(schema.sessions).set({ loginPromptSnoozedAt: new Date() }).where(and(eq(schema.sessions.id, s.sessionId), eq(schema.sessions.userId, s.userId)));
    return ok;
  },
};
