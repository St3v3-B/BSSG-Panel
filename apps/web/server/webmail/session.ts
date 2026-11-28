/**
 * Webmail-sessies (mail.webmail_sessions, alleen de SHA-256 van het token) en het cookie `webmail_session`
 * (HttpOnly, SameSite=Strict, host-only, Path=/, Secure behalve bij .test over http). Idle 14 dagen, max. 30.
 * Een sessie telt alleen zolang mailbox én domein actief zijn.
 */
import type { WebmailSessionCtx } from "@panel/api/webmail";
import { and, eq, gt, isNotNull, lt, ne, or } from "drizzle-orm";
import { getDb, schema } from "../db";
import { randomToken, sha256 } from "../lib/crypto";
import { parseCookies } from "../session";

export const WEBMAIL_COOKIE = "webmail_session";
const DAY_MS = 24 * 3600_000;
export const WEBMAIL_IDLE_MS = 14 * DAY_MS;
export const WEBMAIL_MAX_MS = 30 * DAY_MS;
const TOUCH_INTERVAL_MS = 60_000;

export function webmailCookie(token: string, secure: boolean, maxAgeSeconds = WEBMAIL_MAX_MS / 1000): string {
  return [
    `${WEBMAIL_COOKIE}=${encodeURIComponent(token)}`,
    "Path=/",
    "HttpOnly",
    "SameSite=Strict",
    `Max-Age=${Math.max(0, Math.floor(maxAgeSeconds))}`,
    ...(maxAgeSeconds <= 0 ? ["Expires=Thu, 01 Jan 1970 00:00:00 GMT"] : []),
    ...(secure ? ["Secure"] : []),
  ].join("; ");
}
export const clearWebmailCookie = (secure: boolean) => webmailCookie("", secure, 0);

export function webmailTokenFrom(req: Request): string | null {
  return parseCookies(req.headers.get("cookie")).get(WEBMAIL_COOKIE) ?? null;
}

/** Secure behalve bij een .test-host over http (tests/dev). */
export function webmailCookieSecure(req: Request): boolean {
  const host = (req.headers.get("host") ?? new URL(req.url).host).toLowerCase().replace(/:\d+$/, "");
  const proto = req.headers.get("x-forwarded-proto")?.split(",")[0]?.trim() ?? new URL(req.url).protocol.replace(":", "");
  if (proto === "https") return true;
  return !(host.endsWith(".test") || host === "localhost" || host === "127.0.0.1");
}

export async function purgeExpiredWebmailSessions(): Promise<void> {
  const s = schema.mailWebmailSessions;
  await getDb()
    .delete(s)
    .where(or(lt(s.expiresAt, new Date()), lt(s.lastSeenAt, new Date(Date.now() - WEBMAIL_IDLE_MS))));
}

export async function createWebmailSession(mailboxId: number, o: { ip: string | null; userAgent: string | null }): Promise<{ token: string; sessionId: string; expiresAt: Date }> {
  const token = randomToken(32);
  await purgeExpiredWebmailSessions().catch(() => {});
  const expiresAt = new Date(Date.now() + WEBMAIL_MAX_MS);
  const [row] = await getDb()
    .insert(schema.mailWebmailSessions)
    .values({ mailboxId, tokenHash: sha256(token), ip: o.ip, userAgent: o.userAgent?.slice(0, 500) ?? null, expiresAt })
    .returning({ id: schema.mailWebmailSessions.id });
  return { token, sessionId: row!.id, expiresAt };
}

export async function loadWebmailSession(token: string): Promise<WebmailSessionCtx | null> {
  const db = getDb();
  const s = schema.mailWebmailSessions;
  const [row] = await db
    .select({ id: s.id, lastSeenAt: s.lastSeenAt, expiresAt: s.expiresAt, mailboxId: schema.mailMailboxes.id, address: schema.mailMailboxes.address, domainId: schema.mailDomains.id })
    .from(s)
    .innerJoin(schema.mailMailboxes, eq(schema.mailMailboxes.id, s.mailboxId))
    .innerJoin(schema.mailDomains, eq(schema.mailDomains.id, schema.mailMailboxes.domainId))
    .where(
      and(
        eq(s.tokenHash, sha256(token)),
        gt(s.expiresAt, new Date()),
        gt(s.lastSeenAt, new Date(Date.now() - WEBMAIL_IDLE_MS)),
        eq(schema.mailMailboxes.active, true),
        eq(schema.mailDomains.active, true),
        isNotNull(schema.mailDomains.verifiedAt),
      ),
    );
  if (!row) return null;
  if (Date.now() - row.lastSeenAt.getTime() > TOUCH_INTERVAL_MS) await db.update(s).set({ lastSeenAt: new Date() }).where(eq(s.id, row.id));
  return { sessionId: row.id, mailboxId: row.mailboxId, address: row.address, domainId: row.domainId, expiresAt: row.expiresAt };
}

export async function deleteWebmailSession(sessionId: string): Promise<void> {
  await getDb().delete(schema.mailWebmailSessions).where(eq(schema.mailWebmailSessions.id, sessionId));
}

/** Alle sessies van een mailbox weg, optioneel behalve één; geeft het aantal. */
export async function deleteMailboxSessions(mailboxId: number, exceptSessionId?: string): Promise<number> {
  const s = schema.mailWebmailSessions;
  const rows = await getDb()
    .delete(s)
    .where(and(eq(s.mailboxId, mailboxId), exceptSessionId ? ne(s.id, exceptSessionId) : undefined))
    .returning({ id: s.id });
  return rows.length;
}
