/**
 * Implementatie van webmail.* (packages/api/webmail-contract.ts). Elke procedure gebruikt uitsluitend het
 * mailboxadres uit de sessie (ctx.session.address); invoer bevat nooit een mailbox.
 */
import { davContacts, davEvents, davInfo } from "../mail/dav";
import {
  folderView,
  groupThreads,
  parseAuthResults,
  parseListUnsubscribe,
  senderAllowed,
  sortFolders,
  threadIdOf,
  WEBMAIL_MAX_ATTACHMENTS_BYTES,
  type WebmailAddressOut,
  type WebmailCtx,
  type WebmailFolder,
  type WebmailFolderRole,
  type WebmailIdentity,
  type WebmailImplementation,
  type WebmailMessage,
  type WebmailMessageSummary,
  type WebmailSettings,
  type WebmailSessionCtx,
} from "@panel/api/webmail";
import { TRPCError } from "@trpc/server";
import { eq } from "drizzle-orm";
import { logActivity } from "../activity";
import { DaemonUnreachableError } from "../daemon/client";
import { nodeHost } from "../daemon";
import { getDb, schema } from "../db";
import { getEnv } from "../env";
import { signJwt } from "../lib/jwt";
import { getLimiter } from "../lib/ratelimit";
import { hashMailPassword, verifyMailPassword } from "../mail/core";
import { createAppPassword, isIpBlocked, listAppPasswords, recordWebmailFailure, revokeAppPassword } from "../mail/security";
import { decrypt, encrypt, randomToken } from "../lib/crypto";
import { generateTotpSecret, otpauthUrl, verifyTotp } from "../lib/totp";
import { webmailDaemon, WebmailDaemonError, type DaemonWebmailAddress, type DaemonWebmailCompose, type DaemonWebmailSummary } from "./daemon";
import { clearWebmailCookie, createWebmailSession, deleteMailboxSessions, deleteWebmailSession, webmailCookie } from "./session";
import { deleteUpload, getUpload, removeUpload } from "./uploads";

/** Mislukte pogingen per IP / per adres binnen het venster, daarna TOO_MANY_ATTEMPTS. */
export const WEBMAIL_LOGIN_IP_MAX = 10;
export const WEBMAIL_LOGIN_ADDRESS_MAX = 5;
export const WEBMAIL_LOGIN_WINDOW_SECONDS = 900;
const ok = { ok: true as const };

const reqInfo = new WeakMap<Headers, { secure: boolean }>();
export function setWebmailReqInfo(resHeaders: Headers, secure: boolean): void {
  reqInfo.set(resHeaders, { secure });
}
const secureFor = (ctx: WebmailCtx) => reqInfo.get(ctx.resHeaders)?.secure ?? true;

const err = (code: TRPCError["code"], message: string, cause?: unknown) => new TRPCError({ code, message, cause });
const sess = (ctx: WebmailCtx): WebmailSessionCtx => {
  if (!ctx.session) throw err("UNAUTHORIZED", "UNAUTHORIZED");
  return ctx.session;
};

// Dummy-hash in Dovecot-formaat, zodat een onbekend adres even lang duurt als een bekend.
let dummy: Promise<string> | null = null;
const getDummy = () => (dummy ??= hashMailPassword(randomToken(24)));

/** Daemonfout → tRPC-fout (zie webmail-schemas.ts). */
export function mapDaemonError(e: unknown): never {
  if (e instanceof TRPCError) throw e;
  if (e instanceof DaemonUnreachableError) throw err("INTERNAL_SERVER_ERROR", "DAEMON_UNREACHABLE", e);
  if (e instanceof WebmailDaemonError) {
    if (e.code === "not_local" || e.code === "mail_not_configured") throw err("PRECONDITION_FAILED", "MAIL_NOT_CONFIGURED", e);
    if (e.code === "mail_not_running") throw err("PRECONDITION_FAILED", "MAIL_NOT_RUNNING", e);
    if (e.code === "folder_exists" || e.code === "already_exists") throw err("BAD_REQUEST", "WEBMAIL_FOLDER_EXISTS", e);
    if (e.status === 404) throw err("NOT_FOUND", "WEBMAIL_NOT_FOUND", e);
    if (e.status === 413) throw err("PAYLOAD_TOO_LARGE", "ATTACHMENTS_TOO_LARGE", e);
    if (e.code === "smtp_error") throw err("BAD_GATEWAY", `SMTP_ERROR: ${e.message.slice(0, 200)}`, e);
    if (e.status === 400 || e.status === 422) throw err("BAD_REQUEST", "WEBMAIL_INVALID", e);
    if (e.status === 409) throw err("CONFLICT", "WEBMAIL_CONFLICT", e);
    throw err("BAD_GATEWAY", "IMAP_ERROR", e);
  }
  throw e;
}

async function call<T>(fn: (d: Awaited<ReturnType<typeof webmailDaemon>>) => Promise<T>): Promise<T> {
  const d = await webmailDaemon();
  try {
    return await fn(d);
  } catch (e) {
    mapDaemonError(e);
  }
}

// ---------- mailbox, identiteiten, instellingen ----------

async function mailboxRow(id: number) {
  const [m] = await getDb()
    .select({ id: schema.mailMailboxes.id, address: schema.mailMailboxes.address, name: schema.mailMailboxes.name, quotaMb: schema.mailMailboxes.quotaMb, passwordHash: schema.mailMailboxes.passwordHash, domain: schema.mailDomains.domain })
    .from(schema.mailMailboxes)
    .innerJoin(schema.mailDomains, eq(schema.mailDomains.id, schema.mailMailboxes.domainId))
    .where(eq(schema.mailMailboxes.id, id));
  if (!m) throw err("UNAUTHORIZED", "UNAUTHORIZED");
  return m;
}

const DEFAULT_SETTINGS: WebmailSettings = { theme: "system", density: "comfortable", locale: null, conversationView: true, defaultIdentity: null, externalImagesAllowlist: [], signatures: {} };

export async function loadSettings(mailboxId: number): Promise<WebmailSettings> {
  const [r] = await getDb().select().from(schema.mailWebmailSettings).where(eq(schema.mailWebmailSettings.mailboxId, mailboxId));
  if (!r) return { ...DEFAULT_SETTINGS, signatures: {} };
  return {
    theme: (["system", "light", "dark"].includes(r.theme) ? r.theme : "system") as WebmailSettings["theme"],
    density: (r.density === "compact" ? "compact" : "comfortable") as WebmailSettings["density"],
    locale: r.locale === "nl" || r.locale === "en" ? r.locale : null,
    conversationView: r.conversationView,
    defaultIdentity: r.defaultIdentity,
    externalImagesAllowlist: r.externalImagesAllowlist ?? [],
    signatures: r.signatures ?? {},
  };
}

async function saveSettings(mailboxId: number, s: WebmailSettings): Promise<void> {
  const v = { theme: s.theme, density: s.density, locale: s.locale, conversationView: s.conversationView, defaultIdentity: s.defaultIdentity, externalImagesAllowlist: s.externalImagesAllowlist, signatures: s.signatures, updatedAt: new Date() };
  await getDb().insert(schema.mailWebmailSettings).values({ mailboxId, ...v }).onConflictDoUpdate({ target: schema.mailWebmailSettings.mailboxId, set: v });
}

/** Adressen waarmee deze mailbox mag versturen (mail.v_senders, login = eigen adres); eigen adres eerst. */
export async function senderAddresses(address: string): Promise<string[]> {
  const rows = await getDb().select({ sender: schema.mailVSenders.sender }).from(schema.mailVSenders).where(eq(schema.mailVSenders.login, address));
  const others = [...new Set(rows.map((r) => r.sender.toLowerCase()).filter((a) => a !== address))].sort();
  return rows.some((r) => r.sender.toLowerCase() === address) ? [address, ...others] : others;
}

async function identities(s: WebmailSessionCtx): Promise<WebmailIdentity[]> {
  const [m, settings, addrs] = await Promise.all([mailboxRow(s.mailboxId), loadSettings(s.mailboxId), senderAddresses(s.address)]);
  const def = settings.defaultIdentity && addrs.includes(settings.defaultIdentity) ? settings.defaultIdentity : s.address;
  return addrs.map((address) => ({ address, name: m.name, primary: address === s.address, isDefault: address === def, signatureHtml: settings.signatures[address] || null }));
}

async function requireIdentity(s: WebmailSessionCtx, address: string): Promise<WebmailIdentity> {
  const id = (await identities(s)).find((i) => i.address === address.toLowerCase());
  if (!id) throw err("FORBIDDEN", "FROM_NOT_ALLOWED");
  return id;
}

async function me(s: WebmailSessionCtx) {
  const m = await mailboxRow(s.mailboxId);
  let usedBytes: number | null = null;
  try {
    const q = await (await webmailDaemon()).quota([m.address]);
    usedBytes = q.items?.find((i) => i.address === m.address)?.used_bytes ?? null;
  } catch {
    usedBytes = null;
  }
  return { address: m.address, name: m.name, domain: m.domain, quotaMb: m.quotaMb, usedBytes, mailHostname: getEnv().MAIL_HOSTNAME ?? "", sessionExpiresAt: s.expiresAt };
}

// ---------- mappen ----------

async function folderList(s: WebmailSessionCtx): Promise<WebmailFolder[]> {
  const r = await call((d) => d.folders(s.address));
  return sortFolders((r.folders ?? []).map((f) => folderView(f.name, f.delimiter ?? null, f.special_use ?? null, f.unseen ?? 0, f.total ?? 0)));
}

const ROLE_DEFAULT_NAME: Partial<Record<WebmailFolderRole, string>> = { archive: "Archive", junk: "Junk", trash: "Trash", drafts: "Drafts", sent: "Sent" };

/** Map met deze rol; ontbreekt hij, dan een gelijknamige map of (aangemaakt) de standaardnaam. */
async function folderFor(s: WebmailSessionCtx, role: WebmailFolderRole, list?: WebmailFolder[]): Promise<string> {
  const folders = list ?? (await folderList(s));
  const hit = folders.find((f) => f.role === role);
  if (hit) return hit.name;
  if (role === "inbox") return "INBOX";
  const name = ROLE_DEFAULT_NAME[role]!;
  if (!folders.some((f) => f.name === name)) await call((d) => d.createFolder(s.address, name));
  return name;
}

const PROTECTED_ROLES: Array<WebmailFolderRole | null> = ["inbox", "drafts", "sent", "junk", "trash", "archive", "flagged", "all"];

async function requireCustomFolder(s: WebmailSessionCtx, name: string): Promise<void> {
  const f = (await folderList(s)).find((x) => x.name === name);
  if (!f) throw err("NOT_FOUND", "WEBMAIL_NOT_FOUND");
  if (name.toUpperCase() === "INBOX" || PROTECTED_ROLES.includes(f.role)) throw err("BAD_REQUEST", "WEBMAIL_FOLDER_PROTECTED");
}

// ---------- berichten ----------

const addr = (a: DaemonWebmailAddress | null | undefined): WebmailAddressOut | null => (a?.address ? { name: a.name?.trim() || null, address: a.address.toLowerCase() } : null);
const addrs = (l: DaemonWebmailAddress[] | null | undefined): WebmailAddressOut[] => (l ?? []).map(addr).filter((x): x is WebmailAddressOut => !!x);

function toSummary(m: DaemonWebmailSummary, folder: string): WebmailMessageSummary {
  const flags = m.flags ?? [];
  const base = {
    uid: m.uid,
    folder,
    messageId: m.message_id || null,
    inReplyTo: m.in_reply_to || null,
    references: m.references ?? [],
    subject: m.subject ?? "",
    from: addr(m.from),
    to: addrs(m.to),
    cc: addrs(m.cc),
    date: new Date(m.date),
    size: m.size ?? 0,
    flags,
    seen: flags.includes("\\Seen"),
    flagged: flags.includes("\\Flagged"),
    answered: flags.includes("\\Answered"),
    forwarded: flags.includes("$Forwarded"),
    draft: flags.includes("\\Draft"),
    hasAttachments: !!m.has_attachments,
    preview: (m.preview ?? "").slice(0, 200),
  };
  return { ...base, threadId: threadIdOf(base) };
}

export const attachmentUrl = (folder: string, uid: number, part: string) => `/api/webmail/attachments/download?folder=${encodeURIComponent(folder)}&uid=${uid}&part=${encodeURIComponent(part)}`;

function parseReplyTo(v: string | DaemonWebmailAddress[] | null | undefined): WebmailAddressOut[] {
  if (!v) return [];
  if (Array.isArray(v)) return addrs(v);
  return v
    .split(",")
    .map((p) => {
      const m = /^\s*(?:"?([^"<]*)"?\s*)?<([^>]+)>\s*$/.exec(p) ?? [null, null, p.trim()];
      return m[2] ? { name: m[1]?.trim() || null, address: m[2].trim().toLowerCase() } : null;
    })
    .filter((x): x is WebmailAddressOut => !!x && x.address.includes("@"));
}

// ---------- versturen ----------

type ComposeIn = {
  from: string;
  to: Array<{ name: string | null; address: string }>;
  cc: Array<{ name: string | null; address: string }>;
  bcc: Array<{ name: string | null; address: string }>;
  subject: string;
  html: string;
  text: string;
  inReplyTo: string | null;
  references: string[];
  attachmentIds: string[];
  forwardAttachments: Array<{ folder: string; uid: number; part: string }>;
};

async function buildCompose(s: WebmailSessionCtx, input: ComposeIn): Promise<DaemonWebmailCompose> {
  const id = await requireIdentity(s, input.from);
  const atts: DaemonWebmailCompose["attachments"] = [];
  let total = 0;
  const add = (filename: string, contentType: string, data: Buffer) => {
    total += data.byteLength;
    if (total > WEBMAIL_MAX_ATTACHMENTS_BYTES) throw err("PAYLOAD_TOO_LARGE", "ATTACHMENTS_TOO_LARGE");
    atts.push({ filename, content_type: contentType, data_base64: data.toString("base64") });
  };
  for (const uid of [...new Set(input.attachmentIds)]) {
    const u = await getUpload(s.sessionId, uid);
    if (!u) throw err("BAD_REQUEST", "ATTACHMENT_NOT_FOUND");
    add(u.filename, u.contentType, u.data);
  }
  for (const ref of input.forwardAttachments) {
    const d = await webmailDaemon();
    let res: Response;
    try {
      res = await d.attachment(s.address, ref.folder, ref.uid, ref.part);
    } catch (e) {
      mapDaemonError(e);
    }
    const cl = Number(res.headers.get("content-length") ?? 0);
    if (total + cl > WEBMAIL_MAX_ATTACHMENTS_BYTES) {
      await res.body?.cancel().catch(() => {});
      throw err("PAYLOAD_TOO_LARGE", "ATTACHMENTS_TOO_LARGE");
    }
    const buf = Buffer.from(await res.arrayBuffer());
    const fn = /filename\*?=(?:UTF-8'')?"?([^";]+)"?/i.exec(res.headers.get("content-disposition") ?? "")?.[1];
    add(fn ? decodeURIComponent(fn) : "bijlage", res.headers.get("content-type")?.split(";")[0]?.trim() || "application/octet-stream", buf);
  }
  const rcpt = (l: ComposeIn["to"]) => l.map((r) => ({ ...(r.name ? { name: r.name } : {}), address: r.address }));
  return {
    mailbox: s.address,
    from: { ...(id.name ? { name: id.name } : {}), address: id.address },
    to: rcpt(input.to),
    cc: rcpt(input.cc),
    bcc: rcpt(input.bcc),
    subject: input.subject,
    html: input.html,
    text: input.text,
    ...(input.inReplyTo ? { in_reply_to: input.inReplyTo } : {}),
    references: input.references,
    attachments: atts,
  };
}

// ---------- auth ----------

export interface WebmailLoginCtx {
  ip: string | null;
  userAgent: string | null;
}

/** TOTP-geheim van een mailbox ontsleutelen (null als er geen is of het niet te lezen is). */
function totpSecretOf(enc: string | null): string | null {
  if (!enc) return null;
  try {
    return decrypt(enc);
  } catch {
    return null;
  }
}

/**
 * Adres + wachtwoord (+ 2FA-code) → sessie. Elke poging wordt gelogd (nooit het wachtwoord). Een IP met een blokkade
 * van de mailserver (brute force) komt er niet in; elke mislukte poging telt mee voor die blokkade.
 */
export async function webmailLogin(c: WebmailLoginCtx, input: { address: string; password: string; totp?: string }): Promise<{ token: string; session: WebmailSessionCtx }> {
  if (!getEnv().MAIL_HOSTNAME) throw err("PRECONDITION_FAILED", "MAIL_NOT_CONFIGURED");
  const address = input.address.trim().toLowerCase();
  const l = getLimiter();
  const ipKey = `webmail:fail:ip:${c.ip ?? "unknown"}`;
  const addrKey = `webmail:fail:a:${address}`;
  if (await isIpBlocked(c.ip)) {
    await logActivity({ action: "webmail.login.blocked_ip", ip: c.ip, metadata: { address } });
    throw err("TOO_MANY_REQUESTS", "TOO_MANY_ATTEMPTS");
  }
  if ((await l.get(ipKey)) >= WEBMAIL_LOGIN_IP_MAX || (await l.get(addrKey)) >= WEBMAIL_LOGIN_ADDRESS_MAX) {
    await logActivity({ action: "webmail.login.limited", ip: c.ip, metadata: { address } });
    throw err("TOO_MANY_REQUESTS", "TOO_MANY_ATTEMPTS");
  }
  const db = getDb();
  const [m] = await db
    .select({ id: schema.mailMailboxes.id, address: schema.mailMailboxes.address, passwordHash: schema.mailMailboxes.passwordHash, active: schema.mailMailboxes.active, totpSecretEnc: schema.mailMailboxes.totpSecretEnc, totpEnabledAt: schema.mailMailboxes.totpEnabledAt, domainId: schema.mailDomains.id, domainActive: schema.mailDomains.active, domainVerifiedAt: schema.mailDomains.verifiedAt })
    .from(schema.mailMailboxes)
    .innerJoin(schema.mailDomains, eq(schema.mailDomains.id, schema.mailMailboxes.domainId))
    .where(eq(schema.mailMailboxes.address, address));
  // De hash-controle loopt altijd, ook bij een onbekend adres (gelijke doorlooptijd).
  const pwOk = await verifyMailPassword(m?.passwordHash ?? (await getDummy()), input.password);
  if (!m || !pwOk) {
    await l.hit(ipKey, WEBMAIL_LOGIN_WINDOW_SECONDS);
    await l.hit(addrKey, WEBMAIL_LOGIN_WINDOW_SECONDS);
    await logActivity({ action: "webmail.login.failed", ip: c.ip, metadata: { address, userAgent: c.userAgent?.slice(0, 200) ?? null } });
    await recordWebmailFailure(c.ip, address);
    throw err("UNAUTHORIZED", "INVALID_CREDENTIALS");
  }
  // Pas na een juist wachtwoord, zodat het geen adres-orakel is.
  // Ongeverifieerde klantdomeinen staan niet in de mail-views; ook geen webmail (extra slot naast de views).
  if (!m.active || !m.domainActive || !m.domainVerifiedAt) {
    await logActivity({ action: "webmail.login.disabled", ip: c.ip, metadata: { address } });
    throw err("FORBIDDEN", "MAILBOX_DISABLED");
  }
  // 2FA: pas na een juist wachtwoord vragen (zonder code telt het niet als mislukt; een foute code wel).
  if (m.totpEnabledAt) {
    const secret = totpSecretOf(m.totpSecretEnc);
    if (!input.totp) throw err("UNAUTHORIZED", "TOTP_REQUIRED");
    if (!secret || !verifyTotp(secret, input.totp)) {
      await l.hit(ipKey, WEBMAIL_LOGIN_WINDOW_SECONDS);
      await l.hit(addrKey, WEBMAIL_LOGIN_WINDOW_SECONDS);
      await logActivity({ action: "webmail.login.totp_failed", ip: c.ip, metadata: { address } });
      await recordWebmailFailure(c.ip, address);
      throw err("UNAUTHORIZED", "INVALID_TOTP");
    }
  }
  await l.reset(addrKey);
  await db.update(schema.mailMailboxes).set({ lastLogin: new Date() }).where(eq(schema.mailMailboxes.id, m.id));
  const { token, sessionId, expiresAt } = await createWebmailSession(m.id, { ip: c.ip, userAgent: c.userAgent });
  await logActivity({ action: "webmail.login", ip: c.ip, metadata: { address } });
  return { token, session: { sessionId, mailboxId: m.id, address: m.address, domainId: m.domainId, expiresAt } };
}

// ---------- beveiliging van de eigen mailbox ----------

async function mailboxSecRow(id: number) {
  const [m] = await getDb()
    .select({ passwordHash: schema.mailMailboxes.passwordHash, webmailOnly: schema.mailMailboxes.webmailOnly, totpSecretEnc: schema.mailMailboxes.totpSecretEnc, totpEnabledAt: schema.mailMailboxes.totpEnabledAt })
    .from(schema.mailMailboxes)
    .where(eq(schema.mailMailboxes.id, id));
  if (!m) throw err("UNAUTHORIZED", "UNAUTHORIZED");
  return m;
}

async function securityOf(mailboxId: number) {
  const m = await mailboxSecRow(mailboxId);
  return { webmailOnly: m.webmailOnly, totpEnabled: !!m.totpEnabledAt, appPasswords: await listAppPasswords(mailboxId) };
}

/** Huidig wachtwoord controleren (zelfde teller als changePassword); FORBIDDEN `INVALID_PASSWORD`. */
async function requirePassword(s: WebmailSessionCtx, password: string) {
  const l = getLimiter();
  const key = `webmail:pwchange:${s.mailboxId}`;
  if ((await l.get(key)) >= PW_CHANGE_MAX) throw err("TOO_MANY_REQUESTS", "TOO_MANY_ATTEMPTS");
  const m = await mailboxSecRow(s.mailboxId);
  if (!(await verifyMailPassword(m.passwordHash, password))) {
    await l.hit(key, WEBMAIL_LOGIN_WINDOW_SECONDS);
    throw err("FORBIDDEN", "INVALID_PASSWORD");
  }
  await l.reset(key);
  return m;
}

// ---------- procedures ----------

const PW_CHANGE_MAX = 5;

export const webmailProcedures: WebmailImplementation = {
  auth: {
    me: async ({ ctx }) => (ctx.session ? me(ctx.session) : null),
    login: async ({ input, ctx }) => {
      const r = await webmailLogin({ ip: ctx.ip, userAgent: ctx.userAgent }, input);
      ctx.resHeaders.append("set-cookie", webmailCookie(r.token, secureFor(ctx)));
      return { ok: true as const, me: await me(r.session) };
    },
    logout: async ({ ctx }) => {
      const s = sess(ctx);
      await deleteWebmailSession(s.sessionId);
      ctx.resHeaders.append("set-cookie", clearWebmailCookie(secureFor(ctx)));
      return ok;
    },
  },

  account: {
    changePassword: async ({ input, ctx }) => {
      const s = sess(ctx);
      const l = getLimiter();
      const key = `webmail:pwchange:${s.mailboxId}`;
      if ((await l.get(key)) >= PW_CHANGE_MAX) throw err("TOO_MANY_REQUESTS", "TOO_MANY_ATTEMPTS");
      const m = await mailboxRow(s.mailboxId);
      if (!(await verifyMailPassword(m.passwordHash, input.currentPassword))) {
        await l.hit(key, WEBMAIL_LOGIN_WINDOW_SECONDS);
        throw err("FORBIDDEN", "INVALID_PASSWORD");
      }
      await l.reset(key);
      const passwordHash = await hashMailPassword(input.newPassword);
      await getDb().update(schema.mailMailboxes).set({ passwordHash }).where(eq(schema.mailMailboxes.id, s.mailboxId));
      const n = await deleteMailboxSessions(s.mailboxId, s.sessionId);
      await logActivity({ action: "webmail.password.change", ip: ctx.ip, metadata: { address: s.address, revokedSessions: n } });
      return { ok: true as const, otherSessionsRevoked: n };
    },
    security: async ({ ctx }) => securityOf(sess(ctx).mailboxId),
    totpSetup: async ({ input, ctx }) => {
      const s = sess(ctx);
      const m = await requirePassword(s, input.currentPassword);
      if (m.totpEnabledAt) throw err("PRECONDITION_FAILED", "TOTP_ALREADY_ENABLED");
      const secret = generateTotpSecret();
      await getDb().update(schema.mailMailboxes).set({ totpSecretEnc: encrypt(secret), totpEnabledAt: null }).where(eq(schema.mailMailboxes.id, s.mailboxId));
      return { secret, otpauthUrl: otpauthUrl(secret, s.address, getEnv().MAIL_HOSTNAME ?? "Webmail") };
    },
    totpEnable: async ({ input, ctx }) => {
      const s = sess(ctx);
      const m = await mailboxSecRow(s.mailboxId);
      const secret = totpSecretOf(m.totpSecretEnc);
      if (!secret || m.totpEnabledAt) throw err("PRECONDITION_FAILED", "TOTP_NOT_SET_UP");
      if (!verifyTotp(secret, input.code)) throw err("UNAUTHORIZED", "INVALID_TOTP");
      await getDb().update(schema.mailMailboxes).set({ totpEnabledAt: new Date() }).where(eq(schema.mailMailboxes.id, s.mailboxId));
      await logActivity({ action: "webmail.totp.enable", ip: ctx.ip, metadata: { address: s.address } });
      return securityOf(s.mailboxId);
    },
    totpDisable: async ({ input, ctx }) => {
      const s = sess(ctx);
      const m = await requirePassword(s, input.currentPassword);
      const secret = totpSecretOf(m.totpSecretEnc);
      if (m.totpEnabledAt && (!secret || !verifyTotp(secret, input.code))) throw err("UNAUTHORIZED", "INVALID_TOTP");
      await getDb().update(schema.mailMailboxes).set({ totpSecretEnc: null, totpEnabledAt: null }).where(eq(schema.mailMailboxes.id, s.mailboxId));
      await logActivity({ action: "webmail.totp.disable", ip: ctx.ip, metadata: { address: s.address } });
      return securityOf(s.mailboxId);
    },
    setWebmailOnly: async ({ input, ctx }) => {
      const s = sess(ctx);
      await requirePassword(s, input.currentPassword);
      await getDb().update(schema.mailMailboxes).set({ webmailOnly: input.enabled }).where(eq(schema.mailMailboxes.id, s.mailboxId));
      await logActivity({ action: "webmail.webmail_only", ip: ctx.ip, metadata: { address: s.address, enabled: input.enabled } });
      return securityOf(s.mailboxId);
    },
    createAppPassword: async ({ input, ctx }) => {
      const s = sess(ctx);
      await requirePassword(s, input.currentPassword);
      const r = await createAppPassword(s.mailboxId, input.name);
      await logActivity({ action: "webmail.app_password.create", ip: ctx.ip, metadata: { address: s.address, appPasswordId: r.appPassword.id, name: input.name } });
      return r;
    },
    revokeAppPassword: async ({ input, ctx }) => {
      const s = sess(ctx);
      const r = await revokeAppPassword(input.id, async (mid) => mid === s.mailboxId);
      await logActivity({ action: "webmail.app_password.revoke", ip: ctx.ip, metadata: { address: s.address, appPasswordId: input.id, name: r.name } });
      return ok;
    },
  },

  identities: {
    list: async ({ ctx }) => identities(sess(ctx)),
    setSignature: async ({ input, ctx }) => {
      const s = sess(ctx);
      await requireIdentity(s, input.address);
      const st = await loadSettings(s.mailboxId);
      const signatures = { ...st.signatures };
      if (input.html && input.html.trim()) signatures[input.address] = input.html;
      else delete signatures[input.address];
      await saveSettings(s.mailboxId, { ...st, signatures });
      return ok;
    },
  },

  folders: {
    list: async ({ ctx }) => folderList(sess(ctx)),
    create: async ({ input, ctx }) => {
      const s = sess(ctx);
      if ((await folderList(s)).some((f) => f.name === input.name)) throw err("BAD_REQUEST", "WEBMAIL_FOLDER_EXISTS");
      await call((d) => d.createFolder(s.address, input.name));
      return ok;
    },
    rename: async ({ input, ctx }) => {
      const s = sess(ctx);
      await requireCustomFolder(s, input.from);
      await call((d) => d.renameFolder(s.address, input.from, input.to));
      return ok;
    },
    delete: async ({ input, ctx }) => {
      const s = sess(ctx);
      await requireCustomFolder(s, input.name);
      await call((d) => d.deleteFolder(s.address, input.name));
      return ok;
    },
  },

  messages: {
    list: async ({ input, ctx }) => {
      const s = sess(ctx);
      const r = await call((d) => d.messages(s.address, { folder: input.folder, cursor: input.cursor, limit: input.limit, search: input.search || null }));
      const items = (r.items ?? []).map((m) => toSummary(m, input.folder)).sort((a, b) => b.date.getTime() - a.date.getTime());
      return { items, threads: groupThreads(items), nextCursor: r.next_cursor != null && r.next_cursor !== "" ? String(r.next_cursor) : null };
    },
    get: async ({ input, ctx }) => {
      const s = sess(ctx);
      const [m, settings] = await Promise.all([call((d) => d.message(s.address, input.folder, input.uid)), loadSettings(s.mailboxId)]);
      if (input.markSeen && !(m.flags ?? []).includes("\\Seen")) {
        await call((d) => d.flags(s.address, input.folder, [input.uid], ["\\Seen"], []));
        m.flags = [...(m.flags ?? []), "\\Seen"];
      }
      const sum = toSummary(m, input.folder);
      const h = m.headers ?? {};
      const out: WebmailMessage = {
        ...sum,
        html: m.html ?? null,
        text: m.text ?? null,
        attachments: (m.attachments ?? []).map((a) => ({ part: a.part, filename: a.filename || "bijlage", contentType: a.content_type || "application/octet-stream", size: a.size ?? 0, contentId: a.content_id?.replace(/^<|>$/g, "") || null, downloadUrl: attachmentUrl(input.folder, input.uid, a.part) })),
        replyTo: parseReplyTo(h.reply_to),
        auth: parseAuthResults(h.auth_results),
        unsubscribe: parseListUnsubscribe(h.list_unsubscribe, h.list_unsubscribe_post),
        externalImagesAllowed: senderAllowed(sum.from?.address, settings.externalImagesAllowlist),
      };
      return out;
    },
    flags: async ({ input, ctx }) => {
      const s = sess(ctx);
      if (!input.add.length && !input.remove.length) return ok;
      await call((d) => d.flags(s.address, input.folder, input.uids, input.add, input.remove));
      return ok;
    },
    move: async ({ input, ctx }) => {
      const s = sess(ctx);
      if (input.to === input.folder) return ok;
      await call((d) => d.move(s.address, input.folder, input.uids, input.to));
      return ok;
    },
    delete: async ({ input, ctx }) => {
      const s = sess(ctx);
      const list = await folderList(s);
      const role = list.find((f) => f.name === input.folder)?.role ?? null;
      if (role === "trash" || role === "junk") {
        await call((d) => d.expunge(s.address, input.folder, input.uids));
        return { ok: true as const, permanent: true };
      }
      const trash = await folderFor(s, "trash", list);
      await call((d) => d.move(s.address, input.folder, input.uids, trash));
      return { ok: true as const, permanent: false };
    },
    archive: async ({ input, ctx }) => {
      const s = sess(ctx);
      const to = await folderFor(s, "archive");
      if (to !== input.folder) await call((d) => d.move(s.address, input.folder, input.uids, to));
      return ok;
    },
    markSpam: async ({ input, ctx }) => {
      const s = sess(ctx);
      await call((d) => d.learn(s.address, input.folder, input.uids, "spam"));
      const to = await folderFor(s, "junk");
      if (to !== input.folder) await call((d) => d.move(s.address, input.folder, input.uids, to));
      return ok;
    },
    markHam: async ({ input, ctx }) => {
      const s = sess(ctx);
      await call((d) => d.learn(s.address, input.folder, input.uids, "ham"));
      if (input.folder !== "INBOX") await call((d) => d.move(s.address, input.folder, input.uids, "INBOX"));
      return ok;
    },
  },

  compose: {
    send: async ({ input, ctx }) => {
      const s = sess(ctx);
      const body = await buildCompose(s, input);
      const r = await call((d) => d.send(body));
      for (const id of input.attachmentIds) await removeUpload(id).catch(() => {});
      // Nazorg mag het versturen niet laten mislukken.
      if (input.draftUid) {
        await (async () => {
          const drafts = await folderFor(s, "drafts");
          await call((d) => d.expunge(s.address, drafts, [input.draftUid!]));
        })().catch(() => {});
      }
      if (input.replyTo) await call((d) => d.flags(s.address, input.replyTo!.folder, [input.replyTo!.uid], [input.replyTo!.kind === "reply" ? "\\Answered" : "$Forwarded"], [])).catch(() => {});
      await logActivity({ action: "webmail.send", ip: ctx.ip, metadata: { address: s.address, from: body.from.address, recipients: body.to.length + body.cc.length + body.bcc.length } });
      return { ok: true as const, messageId: r.message_id };
    },
    saveDraft: async ({ input, ctx }) => {
      const s = sess(ctx);
      const body = await buildCompose(s, input);
      const r = await call((d) => d.draft({ ...body, ...(input.replaceUid ? { replace_uid: input.replaceUid } : {}) }));
      return { ok: true as const, uid: r.uid };
    },
  },

  attachments: {
    remove: async ({ input, ctx }) => {
      const s = sess(ctx);
      if (!(await deleteUpload(s.sessionId, input.id))) throw err("NOT_FOUND", "ATTACHMENT_NOT_FOUND");
      return ok;
    },
  },

  vacation: {
    get: async ({ ctx }) => {
      const s = sess(ctx);
      const d = await webmailDaemon();
      try {
        const v = await d.getVacation(s.address);
        return { enabled: !!v.enabled, subject: (v.subject ?? "").slice(0, 200), body: (v.body ?? "").slice(0, 10_000), fromDate: v.from_date || null, toDate: v.to_date || null };
      } catch (e) {
        if (e instanceof WebmailDaemonError && e.status === 404 && e.code !== "not_local") return { enabled: false, subject: "", body: "", fromDate: null, toDate: null };
        mapDaemonError(e);
      }
    },
    set: async ({ input, ctx }) => {
      const s = sess(ctx);
      await call((d) => d.putVacation(s.address, { enabled: input.enabled, subject: input.subject, body: input.body, from_date: input.fromDate ?? undefined, to_date: input.toDate ?? undefined }));
      await logActivity({ action: "webmail.vacation.set", ip: ctx.ip, metadata: { address: s.address, enabled: input.enabled } });
      return ok;
    },
  },

  settings: {
    get: async ({ ctx }) => loadSettings(sess(ctx).mailboxId),
    update: async ({ input, ctx }) => {
      const s = sess(ctx);
      if (input.defaultIdentity) await requireIdentity(s, input.defaultIdentity);
      const cur = await loadSettings(s.mailboxId);
      const next: WebmailSettings = {
        ...cur,
        ...(input.theme !== undefined ? { theme: input.theme } : {}),
        ...(input.density !== undefined ? { density: input.density } : {}),
        ...(input.locale !== undefined ? { locale: input.locale } : {}),
        ...(input.conversationView !== undefined ? { conversationView: input.conversationView } : {}),
        ...(input.defaultIdentity !== undefined ? { defaultIdentity: input.defaultIdentity } : {}),
        ...(input.externalImagesAllowlist !== undefined ? { externalImagesAllowlist: [...new Set(input.externalImagesAllowlist)] } : {}),
      };
      await saveSettings(s.mailboxId, next);
      return next;
    },
  },

  liveToken: async ({ ctx }) => {
    const s = sess(ctx);
    const env = getEnv();
    const [node] = await getDb().select().from(schema.nodes).where(eq(schema.nodes.isLocal, true));
    const { token, claims } = await signJwt({ iss: env.PANEL_URL, aud: env.NODE_DOMAIN, sub: `mailbox:${s.mailboxId}`, purpose: "webmail", mailbox: s.address });
    const host = node ? nodeHost(node) : env.NODE_DOMAIN;
    return { token, socketUrl: `wss://${host}/api/webmail/ws`, expiresAt: new Date(claims.exp * 1000) };
  },
  // Agenda en contacten (alleen lezen, zie server/mail/dav.ts); het adres komt uit de sessie.
  dav: {
    info: async ({ ctx }) => davInfo(sess(ctx).address),
    events: async ({ input, ctx }) => davEvents(sess(ctx).address, input.days),
    contacts: async ({ input, ctx }) => davContacts(sess(ctx).address, input.search),
  },
};

