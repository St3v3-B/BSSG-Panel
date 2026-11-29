/**
 * Openbare procedures voor uitnodigingslinks (/invite/<token>) en de verplichte wijziging van een tijdelijk
 * wachtwoord. Zie ./accounts.ts voor het ontwerp.
 */
import { verify } from "@node-rs/argon2";
import type { Implementation } from "@panel/api";
import { TRPCError } from "@trpc/server";
import { and, eq, gt, isNull } from "drizzle-orm";
import { INVITE_FAIL_WINDOW_SECONDS, INVITE_TOTP_FAIL_MAX, PASSWORD_CHANGE_FAIL_MAX, forbidden, hashPw, invalidInvite, ipKey, openInvite, tooMany, userById } from "./accounts";
import { logActivity } from "./activity";
import { forbidApiKey } from "./apikey";
import { secureFor } from "./context";
import { getDb, schema } from "./db";
import { decrypt, encrypt } from "./lib/crypto";
import { getLimiter } from "./lib/ratelimit";
import { generateTotpSecret, otpauthUrl, verifyTotp } from "./lib/totp";
import { replaceRecoveryCodes } from "./recovery";
import { checkCode } from "./routers/auth";
import { createSession, deleteUserSessions, rotateSession, sessionCookie } from "./session";
import { getSettings } from "./settings";

const ok = { ok: true as const };

export const accountsAuth: Pick<Implementation["auth"], "inviteInfo" | "inviteTotpSetup" | "acceptInvite" | "changeRequiredPassword"> = {
  inviteInfo: async ({ input, ctx }) => {
    const o = await openInvite(ctx, input.token);
    return { username: o.user.loginUsername!, displayName: o.user.name, isAdmin: o.isAdmin, totp: o.totp, expiresAt: o.invite.expiresAt };
  },

  inviteTotpSetup: async ({ input, ctx }) => {
    const o = await openInvite(ctx, input.token);
    if (o.totp !== "setup") throw new TRPCError({ code: "BAD_REQUEST", message: "TOTP_NOT_NEEDED" });
    const secret = generateTotpSecret();
    await getDb().update(schema.userInvites).set({ totpSecretEnc: encrypt(secret) }).where(eq(schema.userInvites.id, o.invite.id));
    const { panelName } = await getSettings();
    return { secret, otpauthUrl: otpauthUrl(secret, o.user.loginUsername!, panelName) };
  },

  acceptInvite: async ({ input, ctx }) => {
    const o = await openInvite(ctx, input.token);
    const { user, invite } = o;
    const l = getLimiter();
    if (o.totp === "setup") {
      if (!invite.totpSecretEnc) throw new TRPCError({ code: "PRECONDITION_FAILED", message: "TOTP_SETUP_FIRST" });
      const key = `invite:totp:${invite.id}`;
      if ((await l.get(key)) >= INVITE_TOTP_FAIL_MAX) throw tooMany();
      const good = !!input.code && verifyTotp(decrypt(invite.totpSecretEnc), input.code);
      // Dezelfde code werkt maar één keer (zoals checkCode).
      if (!good || (await l.hit(`totp:used:${user.id}:${input.code}`, 90)) > 1) {
        await l.hit(key, INVITE_FAIL_WINDOW_SECONDS);
        await l.hit(ipKey(ctx), INVITE_FAIL_WINDOW_SECONDS);
        await logActivity({ action: "auth.invite.totp_failed", userId: user.id, ip: ctx.ip });
        throw new TRPCError({ code: "BAD_REQUEST", message: "INVALID_CODE" });
      }
    } else if (o.totp === "verify") {
      // Account met TOTP (bv. opnieuw uitnodigen na een vergeten wachtwoord): de link alleen is niet genoeg.
      if (!input.code || !(await checkCode(ctx, user.id, user.totpSecretEnc, input.code))) {
        await logActivity({ action: "auth.invite.totp_failed", userId: user.id, ip: ctx.ip });
        throw new TRPCError({ code: "BAD_REQUEST", message: "INVALID_CODE" });
      }
    }
    const passwordHash = await hashPw(input.password);
    const now = new Date();
    let recoveryCodes: string[] | null = null;
    await getDb().transaction(async (tx) => {
      // Atomair claimen: de link werkt maar één keer, ook bij twee gelijktijdige pogingen.
      const claimed = await tx
        .update(schema.userInvites)
        .set({ usedAt: now })
        .where(and(eq(schema.userInvites.id, invite.id), isNull(schema.userInvites.usedAt), isNull(schema.userInvites.revokedAt), gt(schema.userInvites.expiresAt, now)))
        .returning({ id: schema.userInvites.id });
      if (!claimed.length) throw invalidInvite();
      const [fresh] = await tx.select().from(schema.users).where(eq(schema.users.id, user.id)).for("update");
      if (!fresh || fresh.blocked) throw invalidInvite();
      const set: Partial<typeof schema.users.$inferInsert> = { passwordHash, passwordSetAt: now, passwordSetByAdmin: false, passwordChangeRequired: false, lastLoginAt: now };
      if (o.totp === "setup") Object.assign(set, { totpSecretEnc: invite.totpSecretEnc, totpEnabled: true });
      if (invite.emailedTo) Object.assign(set, { email: invite.emailedTo, emailVerifiedAt: now });
      await tx.update(schema.users).set(set).where(eq(schema.users.id, user.id));
      if (o.totp === "setup") recoveryCodes = await replaceRecoveryCodes(user.id, tx);
      await tx
        .update(schema.userInvites)
        .set({ revokedAt: now })
        .where(and(eq(schema.userInvites.userId, user.id), isNull(schema.userInvites.usedAt), isNull(schema.userInvites.revokedAt)));
      // Oude sessies (bv. van iemand die het oude wachtwoord kende) vervallen.
      await tx.delete(schema.sessions).where(eq(schema.sessions.userId, user.id));
    });
    await l.reset(ipKey(ctx));
    const { token } = await createSession(user.id, { ip: ctx.ip, userAgent: ctx.userAgent, totpVerified: o.totp !== "none" });
    ctx.resHeaders.append("set-cookie", sessionCookie(token, secureFor(ctx)));
    await logActivity({ action: "auth.invite.accepted", userId: user.id, ip: ctx.ip, metadata: { inviteId: invite.id, totp: o.totp, emailVerified: !!invite.emailedTo } });
    await logActivity({ action: "auth.login", userId: user.id, ip: ctx.ip, metadata: { via: "invite" } });
    return { ok: true as const, recoveryCodes };
  },

  changeRequiredPassword: async ({ input, ctx }) => {
    forbidApiKey(ctx);
    const s = ctx.session!;
    if (s.totpEnabled && !s.totpVerified) throw forbidden("TOTP_PENDING");
    const u = await userById(s.userId);
    if (!u.passwordChangeRequired) throw new TRPCError({ code: "BAD_REQUEST", message: "PASSWORD_CHANGE_NOT_REQUIRED" });
    const l = getLimiter();
    const key = `pwchange:fail:${u.id}`;
    if ((await l.get(key)) >= PASSWORD_CHANGE_FAIL_MAX) throw tooMany();
    const good = !!u.passwordHash && (await verify(u.passwordHash, input.currentPassword).catch(() => false));
    if (!good) {
      await l.hit(key, INVITE_FAIL_WINDOW_SECONDS);
      await logActivity({ action: "account.password.change_failed", userId: u.id, ip: ctx.ip, ctx });
      throw new TRPCError({ code: "UNAUTHORIZED", message: "INVALID_CREDENTIALS" });
    }
    if (input.newPassword === input.currentPassword) throw new TRPCError({ code: "BAD_REQUEST", message: "PASSWORD_UNCHANGED" });
    await getDb()
      .update(schema.users)
      .set({ passwordHash: await hashPw(input.newPassword), passwordSetAt: new Date(), passwordSetByAdmin: false, passwordChangeRequired: false })
      .where(eq(schema.users.id, u.id));
    await l.reset(key);
    await deleteUserSessions(u.id, s.sessionId);
    ctx.resHeaders.append("set-cookie", await rotateSession(s.sessionId, secureFor(ctx)));
    await logActivity({ action: "account.password.changed_required", userId: u.id, ip: ctx.ip, ctx });
    return ok;
  },
};

