/**
 * Accounts die een admin aanmaakt (Beheer › Gebruikers › Nieuwe gebruiker), uitnodigingslinks, tijdelijke
 * wachtwoorden en het admin-recht per gebruiker.
 *
 * - Uitnodiging: eenmalige link `/invite/<token>` (INVITE_TTL_HOURS geldig). Alleen de SHA-256 van het token staat in
 *   `user_invites`; de link komt één keer terug (en gaat optioneel per e-mail). Met de link kiest de gebruiker een
 *   wachtwoord (Argon2id, zelfde regels als de backup-login) en zet een admin TOTP aan. Elk ongeldig token (onbekend,
 *   verlopen, gebruikt, ingetrokken, geblokkeerde gebruiker) geeft dezelfde fout `INVALID_INVITE`.
 * - Tijdelijk wachtwoord: `users.password_change_required`; de builder laat dan alleen `pending`-procedures toe tot
 *   `auth.changeRequiredPassword`. Een admin moet daarna nog TOTP aanzetten voor Beheer (admin-niveau in de builder).
 * - Een nieuwe admin (aangemaakt of gepromoveerd) → melding `admin_created` naar alle admins + activiteitenlog.
 *
 * De openbare procedures (uitnodigingspagina, verplichte wijziging) staan in ./invite-auth.ts: die hebben ./context
 * nodig, en dat mag routers/admin (dat dit bestand importeert) niet meetrekken (importcirkel via boot → bot → index).
 */
import { hash } from "@node-rs/argon2";
import { INVITE_TTL_HOURS, type CreateAccountInput, type Ctx, type Implementation, type InviteInfo, type InviteLink } from "@panel/api";
import { InviteToken } from "@panel/api/schemas";
import { TRPCError } from "@trpc/server";
import { and, eq, inArray, isNull, ne, sql } from "drizzle-orm";
import { logActivity } from "./activity";
import { forbidApiKey } from "./apikey";
import { getDb, schema, type Db } from "./db";
import { renderMail } from "./email-render";
import { getEnv } from "./env";
import { randomToken, safeEqual, sha256 } from "./lib/crypto";
import { getLimiter } from "./lib/ratelimit";
import { getSmtpConfig, mailErrorText, sendMail } from "./mailer";
import { notify } from "./notify";
import { getOwnerDiscordId } from "./owner";
import { sendVerification } from "./routers/notify-center";
import { deleteUserSessions } from "./session";
import { getSettings } from "./settings";

type UserRow = typeof schema.users.$inferSelect;
type InviteRow = typeof schema.userInvites.$inferSelect;
type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

/** Accounts aanmaken: per admin per uur. */
export const ACCOUNT_CREATE_MAX = 20;
/** Uitnodigingen en tijdelijke wachtwoorden (ook opnieuw): per admin per uur. */
export const INVITE_SEND_MAX = 30;
export const ADMIN_LIMIT_WINDOW_SECONDS = 3600;
/** Ongeldige uitnodigingstokens per IP binnen het venster, daarna TOO_MANY_ATTEMPTS. */
export const INVITE_FAIL_IP_MAX = 20;
/** Foute TOTP-codes per uitnodiging binnen het venster. */
export const INVITE_TOTP_FAIL_MAX = 5;
/** Fout huidig wachtwoord bij de verplichte wijziging, per gebruiker. */
export const PASSWORD_CHANGE_FAIL_MAX = 5;
export const INVITE_FAIL_WINDOW_SECONDS = 900;
/** Bytes voor een tijdelijk wachtwoord (base64url: 24 tekens). */
const TEMP_PASSWORD_BYTES = 18;
const INVITE_TTL_MS = INVITE_TTL_HOURS * 3_600_000;

const ok = { ok: true as const };
export const hashPw = (pw: string) => hash(pw, { algorithm: 2 });
export const invalidInvite = () => new TRPCError({ code: "BAD_REQUEST", message: "INVALID_INVITE" });
export const tooMany = (message = "TOO_MANY_ATTEMPTS") => new TRPCError({ code: "TOO_MANY_REQUESTS", message });
export const forbidden = (message: string) => new TRPCError({ code: "FORBIDDEN", message });
const conflict = (message: string) => new TRPCError({ code: "CONFLICT", message });

const isUniqueViolation = (e: unknown): boolean => {
  const x = e as { code?: string; cause?: { code?: string; constraint_name?: string }; constraint_name?: string } | null;
  return x?.code === "23505" || x?.cause?.code === "23505";
};
const uniqueConstraint = (e: unknown): string => {
  const x = e as { constraint_name?: string; cause?: { constraint_name?: string } } | null;
  return x?.constraint_name ?? x?.cause?.constraint_name ?? "";
};

export const inviteUrl = (token: string) => `${getEnv().PANEL_PUBLIC_URL}/invite/${token}`;

// ---------- hulpjes ----------

export async function userById(id: number, tx: Db | Tx = getDb()): Promise<UserRow> {
  const [u] = await tx.select().from(schema.users).where(eq(schema.users.id, id));
  if (!u) throw new TRPCError({ code: "NOT_FOUND", message: "USER_NOT_FOUND" });
  return u;
}

/** Admin-schap zoals de sessie het ziet: users.is_admin of het Discord-ID in admin_discord_ids. */
export async function userIsAdmin(u: Pick<UserRow, "isAdmin" | "discordId">, tx: Db | Tx = getDb()): Promise<boolean> {
  if (u.isAdmin) return true;
  if (!u.discordId) return false;
  const [r] = await tx.select({ d: schema.adminDiscordIds.discordId }).from(schema.adminDiscordIds).where(eq(schema.adminDiscordIds.discordId, u.discordId));
  return !!r;
}

const nameOf = (u: Pick<UserRow, "name" | "loginUsername" | "discordId" | "id">) => u.name ?? u.loginUsername ?? u.discordId ?? `user ${u.id}`;

async function actorName(ctx: Ctx): Promise<string> {
  const [u] = await getDb().select().from(schema.users).where(eq(schema.users.id, ctx.session!.userId));
  return u ? nameOf(u) : `user ${ctx.session!.userId}`;
}

/** Telt de poging en weigert boven `max` per venster (per admin). */
async function limitAdmin(ctx: Ctx, bucket: "create" | "invite", max: number): Promise<void> {
  const n = await getLimiter().hit(`accounts:${bucket}:${ctx.session!.userId}`, ADMIN_LIMIT_WINDOW_SECONDS);
  if (n > max) {
    ctx.resHeaders.set("retry-after", String(ADMIN_LIMIT_WINDOW_SECONDS));
    await logActivity({ action: `admin.user.${bucket}.limited`, userId: ctx.session!.userId, ip: ctx.ip, ctx });
    throw tooMany("RATE_LIMITED");
  }
}

export const ipKey = (ctx: Ctx) => `invite:fail:ip:${ctx.ip ?? "unknown"}`;
export async function assertInviteIpOk(ctx: Ctx): Promise<void> {
  if ((await getLimiter().get(ipKey(ctx))) >= INVITE_FAIL_IP_MAX) {
    ctx.resHeaders.set("retry-after", String(INVITE_FAIL_WINDOW_SECONDS));
    throw tooMany();
  }
}
export async function failInvite(ctx: Ctx, reason: string): Promise<never> {
  await getLimiter().hit(ipKey(ctx), INVITE_FAIL_WINDOW_SECONDS);
  // Nooit het token zelf loggen.
  await logActivity({ action: "auth.invite.invalid", ip: ctx.ip, metadata: { reason } });
  throw invalidInvite();
}

/** Loginnaam zetten of reserveren (uniek). */
async function setLoginUsername(tx: Db | Tx, u: UserRow, username: string | undefined): Promise<string> {
  const name = username ?? u.loginUsername;
  if (!name) throw new TRPCError({ code: "BAD_REQUEST", message: "USERNAME_REQUIRED" });
  if (name === u.loginUsername) return name;
  const [other] = await tx.select({ id: schema.users.id }).from(schema.users).where(and(eq(schema.users.loginUsername, name), ne(schema.users.id, u.id)));
  if (other) throw conflict("USERNAME_TAKEN");
  try {
    await tx.update(schema.users).set({ loginUsername: name }).where(eq(schema.users.id, u.id));
  } catch (e) {
    if (isUniqueViolation(e)) throw conflict("USERNAME_TAKEN");
    throw e;
  }
  return name;
}

/** Nieuwe link; eerdere open links van deze gebruiker vervallen. Het token komt alleen hier terug. */
async function issueInvite(tx: Db | Tx, userId: number, createdBy: number): Promise<{ token: string; id: number; expiresAt: Date }> {
  const now = new Date();
  await tx
    .update(schema.userInvites)
    .set({ revokedAt: now })
    .where(and(eq(schema.userInvites.userId, userId), isNull(schema.userInvites.usedAt), isNull(schema.userInvites.revokedAt)));
  const token = randomToken(32);
  const expiresAt = new Date(now.getTime() + INVITE_TTL_MS);
  const [row] = await tx.insert(schema.userInvites).values({ userId, tokenHash: sha256(token), createdBy, expiresAt }).returning({ id: schema.userInvites.id });
  return { token, id: row!.id, expiresAt };
}

/** Mailt de link; bij succes wordt het adres vastgelegd (na accepteren geverifieerd). */
async function mailInvite(inviteId: number, to: string, url: string, u: { name: string; isAdmin: boolean; expiresAt: Date; by: string }): Promise<InviteLink["emailError"]> {
  const cfg = await getSmtpConfig().catch(() => null);
  if (!cfg) return "SMTP_NOT_CONFIGURED";
  const s = await getSettings();
  const b = { panelName: s.panelName, logoUrl: s.logoUrl, accentColor: s.accentColor };
  const mail = renderMail(
    {
      subject: `You have been invited to ${b.panelName}`,
      title: `Welcome, ${u.name}`,
      level: "info",
      paragraphs: [
        `${u.by} created ${u.isAdmin ? "an admin account" : "an account"} for you on ${b.panelName}. Click the button to choose your password${u.isAdmin ? " and set up two-factor authentication" : ""}.`,
        `The link works once and expires on ${u.expiresAt.toUTCString()}.`,
        "Did you not expect this? Then you can ignore this e-mail.",
      ],
      button: { label: "Accept invitation", url },
    },
    b,
    getEnv().PANEL_PUBLIC_URL,
  );
  try {
    await sendMail({ to, ...mail }, cfg);
  } catch (e) {
    console.warn("[accounts] invite mail failed:", mailErrorText(e));
    return "EMAIL_FAILED";
  }
  await getDb().update(schema.userInvites).set({ emailedTo: to }).where(eq(schema.userInvites.id, inviteId));
  return null;
}

/** Verificatiemail voor een adres dat de admin invulde (best effort: zonder SMTP gebeurt er niets). */
async function verifyEmailLater(userId: number, email: string): Promise<void> {
  try {
    await sendVerification(userId, email);
  } catch (e) {
    console.warn("[accounts] verification mail not sent:", e instanceof Error ? e.message : e);
  }
}

async function notifyNewAdmin(ctx: Ctx, u: UserRow, promoted: boolean): Promise<void> {
  await notify({ kind: "admin_created", userId: u.id, name: nameOf(u), username: u.loginUsername, by: await actorName(ctx), promoted }, { server: null, hooks: [], admin: true });
}

/** Valideert template- en node-ID's van een quotum (zoals admin.users.setQuota). */
async function checkQuotaRefs(q: NonNullable<CreateAccountInput["quota"]>): Promise<void> {
  const db = getDb();
  for (const [ids, table, label] of [[q.templateIds, schema.templates, "TEMPLATE"], [q.nodeIds, schema.nodes, "NODE"]] as const) {
    if (!ids?.length) continue;
    const found = await db.select({ id: table.id }).from(table).where(inArray(table.id, ids));
    if (found.length !== new Set(ids).size) throw new TRPCError({ code: "BAD_REQUEST", message: `${label}_NOT_FOUND` });
  }
}

// ---------- uitnodiging openen ----------

export interface OpenInvite {
  invite: InviteRow;
  user: UserRow;
  isAdmin: boolean;
  totp: InviteInfo["totp"];
}

/** Zoekt een geldige uitnodiging; null bij elk ongeldig geval (de oorzaak gaat alleen naar het log). */
async function findInvite(token: string): Promise<{ open: OpenInvite | null; reason: string }> {
  if (!InviteToken.safeParse(token).success) return { open: null, reason: "format" };
  const h = sha256(token);
  const [row] = await getDb()
    .select({ invite: schema.userInvites, user: schema.users })
    .from(schema.userInvites)
    .innerJoin(schema.users, eq(schema.users.id, schema.userInvites.userId))
    .where(eq(schema.userInvites.tokenHash, h));
  // Vergelijking in constante tijd (de opzoeking gaat op de hash, niet op het token).
  if (!row || !safeEqual(row.invite.tokenHash, h)) return { open: null, reason: "unknown" };
  const { invite, user } = row;
  if (invite.usedAt) return { open: null, reason: "used" };
  if (invite.revokedAt) return { open: null, reason: "revoked" };
  if (invite.expiresAt.getTime() <= Date.now()) return { open: null, reason: "expired" };
  if (user.blocked) return { open: null, reason: "blocked" };
  if (user.isEmergency || !user.loginUsername) return { open: null, reason: "account" };
  const isAdmin = await userIsAdmin(user);
  return { open: { invite, user, isAdmin, totp: user.totpEnabled ? "verify" : isAdmin ? "setup" : "none" }, reason: "" };
}

export async function openInvite(ctx: Ctx, token: string): Promise<OpenInvite> {
  await assertInviteIpOk(ctx);
  const { open, reason } = await findInvite(token);
  if (!open) return failInvite(ctx, reason);
  return open;
}

// ---------- procedures: admin ----------

type Users = Implementation["admin"]["users"];

/** `adminUser` komt uit routers/admin (de lijstweergave); doorgegeven om een importcirkel te vermijden. */
export function accountsAdmin(adminUser: (id: number) => ReturnType<Users["get"]>): Pick<Users, "createAccount" | "setAdmin" | "invite" | "revokeInvite" | "temporaryPassword"> {
  return {
    createAccount: async ({ input, ctx }) => {
      forbidApiKey(ctx);
      await limitAdmin(ctx, "create", ACCOUNT_CREATE_MAX);
      if (input.quota) await checkQuotaRefs(input.quota);
      const adminId = ctx.session!.userId;
      const tempPassword = input.access === "password" ? randomToken(TEMP_PASSWORD_BYTES) : null;
      const passwordHash = tempPassword ? await hashPw(tempPassword) : null;
      const db = getDb();
      let created: UserRow | undefined;
      let invite: { token: string; id: number; expiresAt: Date } | null = null;
      try {
        await db.transaction(async (tx) => {
          const [taken] = await tx.select({ id: schema.users.id }).from(schema.users).where(eq(schema.users.loginUsername, input.username));
          if (taken) throw conflict("USERNAME_TAKEN");
          if (input.discordId) {
            const [d] = await tx.select({ id: schema.users.id }).from(schema.users).where(eq(schema.users.discordId, input.discordId));
            if (d) throw conflict("DISCORD_ID_TAKEN");
          }
          const now = new Date();
          [created] = await tx
            .insert(schema.users)
            .values({
              discordId: input.discordId ?? null,
              name: input.displayName,
              loginUsername: input.username,
              isAdmin: input.role === "admin",
              passwordHash,
              passwordSetAt: passwordHash ? now : null,
              passwordSetByAdmin: !!passwordHash,
              passwordChangeRequired: !!passwordHash,
            })
            .returning();
          if (input.quota) await tx.insert(schema.userQuotas).values({ userId: created!.id, ...input.quota });
          if (input.access === "invite") invite = await issueInvite(tx, created!.id, adminId);
        });
      } catch (e) {
        if (isUniqueViolation(e)) throw conflict(uniqueConstraint(e).includes("discord") ? "DISCORD_ID_TAKEN" : "USERNAME_TAKEN");
        throw e;
      }
      const u = created!;
      const isAdmin = input.role === "admin";
      let link: InviteLink | null = null;
      if (invite) {
        const inv = invite as { token: string; id: number; expiresAt: Date };
        const url = inviteUrl(inv.token);
        let emailError: InviteLink["emailError"] = null;
        if (input.sendEmail) {
          emailError = input.email ? await mailInvite(inv.id, input.email, url, { name: input.displayName, isAdmin, expiresAt: inv.expiresAt, by: await actorName(ctx) }) : "NO_EMAIL";
        }
        link = { url, expiresAt: inv.expiresAt, emailed: input.sendEmail && emailError === null, emailError };
      }
      // Een adres zonder gemailde uitnodiging: verificatielink (pas na de klik gebruikt voor meldingen).
      if (input.email && !link?.emailed) await verifyEmailLater(u.id, input.email);
      await logActivity({
        action: "admin.user.create",
        userId: adminId,
        ip: ctx.ip,
        ctx,
        metadata: { targetUserId: u.id, username: input.username, role: input.role, access: input.access, discordId: input.discordId ?? null, quota: !!input.quota, emailed: !!link?.emailed },
      });
      if (isAdmin) {
        await logActivity({ action: "admin.user.admin_grant", userId: adminId, ip: ctx.ip, ctx, metadata: { targetUserId: u.id, username: input.username, created: true } });
        await notifyNewAdmin(ctx, u, false);
      }
      return { user: await adminUser(u.id), invite: link, temporaryPassword: tempPassword ? { username: input.username, password: tempPassword } : null };
    },

    setAdmin: async ({ input, ctx }) => {
      forbidApiKey(ctx);
      const db = getDb();
      const u = await userById(input.id);
      if (u.isEmergency) throw forbidden("EMERGENCY_ACCOUNT");
      if (input.admin) {
        // Ook als hij al admin is via admin_discord_ids: zet is_admin, zodat de rechten niet aan dat Discord-ID hangen
        // (anders kan hij Discord nooit ontkoppelen). Geen melding als er niets verandert.
        if (u.isAdmin) return ok;
        const already = await userIsAdmin(u);
        await db.update(schema.users).set({ isAdmin: true }).where(eq(schema.users.id, u.id));
        if (already) return ok;
        await logActivity({ action: "admin.user.admin_grant", userId: ctx.session!.userId, ip: ctx.ip, ctx, metadata: { targetUserId: u.id } });
        await notifyNewAdmin(ctx, u, true);
        return ok;
      }
      const owner = await getOwnerDiscordId();
      if (owner && u.discordId === owner) throw forbidden("CANNOT_DEMOTE_OWNER");
      if (!(await userIsAdmin(u))) return ok;
      await db.transaction(async (tx) => {
        // Eén tegelijk: twee admins die elkaar tegelijk degraderen mogen samen niet de laatste weghalen.
        await tx.execute(sql`select pg_advisory_xact_lock(4242011)`);
        const [r] = (await tx.execute(sql`
          select count(*)::int as n from ${schema.users} u
          where u.id <> ${u.id} and not u.blocked and not u.is_emergency
            and (u.is_admin or exists (select 1 from ${schema.adminDiscordIds} a where a.discord_id = u.discord_id))
        `)) as unknown as Array<{ n: number }>;
        if (!r || Number(r.n) === 0) throw forbidden("LAST_ADMIN");
        await tx.update(schema.users).set({ isAdmin: false }).where(eq(schema.users.id, u.id));
        if (u.discordId) await tx.delete(schema.adminDiscordIds).where(eq(schema.adminDiscordIds.discordId, u.discordId));
      });
      await logActivity({ action: "admin.user.admin_revoke", userId: ctx.session!.userId, ip: ctx.ip, ctx, metadata: { targetUserId: u.id, self: u.id === ctx.session!.userId } });
      return ok;
    },

    invite: async ({ input, ctx }) => {
      forbidApiKey(ctx);
      await limitAdmin(ctx, "invite", INVITE_SEND_MAX);
      const u = await userById(input.id);
      if (u.isEmergency) throw forbidden("EMERGENCY_ACCOUNT");
      if (u.blocked) throw forbidden("BLOCKED");
      const db = getDb();
      const inv = await db.transaction(async (tx) => {
        await setLoginUsername(tx, u, input.username);
        return issueInvite(tx, u.id, ctx.session!.userId);
      });
      const url = inviteUrl(inv.token);
      let emailError: InviteLink["emailError"] = null;
      const to = u.email && u.emailVerifiedAt ? u.email : null;
      if (input.sendEmail) emailError = to ? await mailInvite(inv.id, to, url, { name: nameOf(u), isAdmin: await userIsAdmin(u), expiresAt: inv.expiresAt, by: await actorName(ctx) }) : "NO_EMAIL";
      await logActivity({ action: "admin.user.invite", userId: ctx.session!.userId, ip: ctx.ip, ctx, metadata: { targetUserId: u.id, emailed: input.sendEmail && !emailError } });
      return { url, expiresAt: inv.expiresAt, emailed: input.sendEmail && emailError === null, emailError };
    },

    revokeInvite: async ({ input, ctx }) => {
      await userById(input.id);
      const rows = await getDb()
        .update(schema.userInvites)
        .set({ revokedAt: new Date() })
        .where(and(eq(schema.userInvites.userId, input.id), isNull(schema.userInvites.usedAt), isNull(schema.userInvites.revokedAt)))
        .returning({ id: schema.userInvites.id });
      if (rows.length) await logActivity({ action: "admin.user.invite_revoke", userId: ctx.session!.userId, ip: ctx.ip, ctx, metadata: { targetUserId: input.id, revoked: rows.length } });
      return { revoked: rows.length };
    },

    temporaryPassword: async ({ input, ctx }) => {
      forbidApiKey(ctx);
      await limitAdmin(ctx, "invite", INVITE_SEND_MAX);
      const u = await userById(input.id);
      if (u.isEmergency) throw forbidden("EMERGENCY_ACCOUNT");
      const password = randomToken(TEMP_PASSWORD_BYTES);
      const passwordHash = await hashPw(password);
      const now = new Date();
      const username = await getDb().transaction(async (tx) => {
        const name = await setLoginUsername(tx, u, input.username);
        await tx.update(schema.users).set({ passwordHash, passwordSetAt: now, passwordSetByAdmin: true, passwordChangeRequired: true }).where(eq(schema.users.id, u.id));
        await tx
          .update(schema.userInvites)
          .set({ revokedAt: now })
          .where(and(eq(schema.userInvites.userId, u.id), isNull(schema.userInvites.usedAt), isNull(schema.userInvites.revokedAt)));
        return name;
      });
      const revoked = await deleteUserSessions(u.id);
      await logActivity({ action: "admin.user.temporary_password", userId: ctx.session!.userId, ip: ctx.ip, ctx, metadata: { targetUserId: u.id, username, revokedSessions: revoked } });
      return { username, password };
    },
  };
}
