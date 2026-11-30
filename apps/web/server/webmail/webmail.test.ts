/**
 * webmail.*: login/sessies/wachtwoord, elke procedure tegen een nep-daemon voor /api/webmail/*, isolatie tussen
 * mailboxen, From-controle, liveToken, en de route handlers (upload/download/afbeeldingsproxy). Echte Postgres (harness).
 */
import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import { buildWebmailRouter, createWebmailCallerFactory, webmailProcedurePaths, type WebmailCtx } from "@panel/api/webmail";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { getDb, schema } from "../db";
import { resetEnv } from "../env";
import { getSigningKey, verifyJwt } from "../lib/jwt";
import { hashMailPassword, verifyMailPassword } from "../mail/core";
import type { RecordedRequest } from "../test/fake-daemon";
import { useHarness } from "../test/harness";
import { createWebmailContext, webmailImplementation } from "./index";
import { fetchImage, imageProxyHooks, ImageProxyError, isPrivateAddress } from "./image-proxy";
import { WEBMAIL_COOKIE } from "./session";

const MAIL_HOST = "mail.panel.test";
const h = useHarness({ env: { MAIL_HOSTNAME: MAIL_HOST } });
const caller = createWebmailCallerFactory(buildWebmailRouter(webmailImplementation));
type Api = ReturnType<typeof caller>;

const PW_A = "anna-wachtwoord-123";
const PW_B = "bram-wachtwoord-456";
const A = "anna@panel.test";
const B = "bram@other.test";
const C = "carla@panel.test";
const PW_C = "carla-wachtwoord-789";
let uploadDir = "";
let domainA = 0;
let domainB = 0;
let mailboxA = 0;
let mailboxB = 0;

// ---------- nep-daemon /api/webmail/* ----------

type Msg = { uid: number; folder: string; subject: string; flags: string[]; from: { name?: string; address: string }; date: string; message_id: string; html?: string; attachments?: Array<{ part: string; filename: string; content_type: string; size: number }>; headers?: Record<string, string> };
type Box = { folders: Array<{ name: string; delimiter: string; special_use?: string }>; msgs: Msg[]; vacation: { enabled: boolean; subject: string; body: string; from_date?: string | null; to_date?: string | null } | null };
const boxes = new Map<string, Box>();
const sent: Array<Record<string, unknown>> = [];
const learned: Array<Record<string, unknown>> = [];
const fake = { fail: null as null | { status: number; body: unknown } };

function resetBoxes() {
  boxes.set(A, {
    folders: [
      { name: "INBOX", delimiter: "/" },
      { name: "Sent", delimiter: "/", special_use: "\\Sent" },
      { name: "Drafts", delimiter: "/", special_use: "\\Drafts" },
      { name: "Trash", delimiter: "/", special_use: "\\Trash" },
      { name: "Junk", delimiter: "/", special_use: "\\Junk" },
      { name: "Projecten", delimiter: "/" },
    ],
    msgs: [
      { uid: 1, folder: "INBOX", subject: "Hallo Anna", flags: [], from: { name: "Bram", address: "bram@example.org" }, date: "2026-11-20T10:00:00Z", message_id: "<a1@x>", html: "<p>hoi</p>", attachments: [{ part: "2", filename: "offerte.pdf", content_type: "application/pdf", size: 9 }], headers: { auth_results: "mx; dkim=fail; spf=pass; dmarc=fail", list_unsubscribe: "<https://news.example/u>", list_unsubscribe_post: "List-Unsubscribe=One-Click" } },
      { uid: 2, folder: "INBOX", subject: "Re: Hallo Anna", flags: ["\\Seen"], from: { address: "bram@example.org" }, date: "2026-11-21T10:00:00Z", message_id: "<a2@x>" },
      { uid: 5, folder: "Drafts", subject: "concept", flags: ["\\Draft", "\\Seen"], from: { address: A }, date: "2026-11-21T11:00:00Z", message_id: "<d5@x>" },
    ],
    vacation: null,
  });
  boxes.set(B, { folders: [{ name: "INBOX", delimiter: "/" }], msgs: [{ uid: 1, folder: "INBOX", subject: "GEHEIM van Bram", flags: [], from: { address: "x@example.org" }, date: "2026-11-20T10:00:00Z", message_id: "<b1@x>" }], vacation: null });
}

const summary = (m: Msg) => ({ uid: m.uid, folder: m.folder, message_id: m.message_id, in_reply_to: null, references: m.uid === 2 ? ["<a1@x>"] : [], subject: m.subject, from: m.from, to: [{ address: A }], cc: [], date: m.date, size: 100, flags: m.flags, has_attachments: !!m.attachments?.length, preview: "voorbeeld" });

function webmailOverride(r: RecordedRequest): { status: number; body?: unknown; raw?: Buffer; headers?: Record<string, string> } | undefined {
  const [path, qs] = r.path.split("?") as [string, string | undefined];
  if (!path.startsWith("/api/webmail/") && path !== "/api/mail/mailboxes/quota") return undefined;
  if (fake.fail) return fake.fail;
  const q = new URLSearchParams(qs ?? "");
  const b = (r.body ?? {}) as Record<string, unknown>;
  const mailbox = (q.get("mailbox") ?? b.mailbox) as string;
  if (path === "/api/mail/mailboxes/quota") return { status: 200, body: { items: [{ address: A, used_bytes: 4242, limit_bytes: 1 }] } };
  const box = boxes.get(mailbox);
  if (!box) return { status: 404, body: { error: "not_found", message: "no mailbox" } };
  const key = `${r.method} ${path}`;
  const find = (folder: string, uid: number) => box.msgs.find((m) => m.folder === folder && m.uid === uid);
  switch (key) {
    case "GET /api/webmail/folders":
      return { status: 200, body: { folders: box.folders.map((f) => ({ ...f, unseen: box.msgs.filter((m) => m.folder === f.name && !m.flags.includes("\\Seen")).length, total: box.msgs.filter((m) => m.folder === f.name).length })) } };
    case "POST /api/webmail/folders":
      if (box.folders.some((f) => f.name === b.name)) return { status: 409, body: { error: "folder_exists" } };
      box.folders.push({ name: String(b.name), delimiter: "/" });
      return { status: 204 };
    case "POST /api/webmail/folders/rename":
      box.folders.find((f) => f.name === b.name)!.name = String(b.new_name);
      return { status: 204 };
    case "DELETE /api/webmail/folders":
      box.folders = box.folders.filter((f) => f.name !== q.get("name"));
      return { status: 204 };
    case "GET /api/webmail/messages": {
      const items = box.msgs.filter((m) => m.folder === q.get("folder") && (!q.get("search") || m.subject.includes(q.get("search")!)));
      return { status: 200, body: { items: items.map(summary), next_cursor: q.get("cursor") ? null : 195 } };
    }
    case "GET /api/webmail/message": {
      const m = find(q.get("folder")!, Number(q.get("uid")));
      if (!m) return { status: 404, body: { error: "not_found" } };
      return { status: 200, body: { ...summary(m), html: m.html ?? null, text: "tekst", attachments: m.attachments ?? [], headers: m.headers ?? {} } };
    }
    case "GET /api/webmail/attachment": {
      const m = find(q.get("folder")!, Number(q.get("uid")));
      const a = m?.attachments?.find((x) => x.part === q.get("part"));
      if (!a) return { status: 404, body: { error: "not_found" } };
      return { status: 200, raw: Buffer.from("%PDF-1.4\n"), headers: { "content-type": a.content_type, "content-disposition": `attachment; filename="${a.filename}"` } };
    }
    case "POST /api/webmail/flags":
      for (const m of box.msgs.filter((x) => x.folder === b.folder && (b.uids as number[]).includes(x.uid))) m.flags = [...new Set([...m.flags.filter((f) => !(b.remove as string[]).includes(f)), ...(b.add as string[])])];
      return { status: 204 };
    case "POST /api/webmail/move":
      for (const m of box.msgs.filter((x) => x.folder === b.folder && (b.uids as number[]).includes(x.uid))) m.folder = String(b.to);
      return { status: 204 };
    case "POST /api/webmail/delete":
      box.msgs = box.msgs.filter((x) => !(x.folder === b.folder && (b.uids as number[]).includes(x.uid)));
      return { status: 204 };
    case "POST /api/webmail/learn":
      learned.push(b);
      return { status: 204 };
    case "POST /api/webmail/send":
      sent.push(b);
      return { status: 200, body: { message_id: "<new@panel.test>" } };
    case "POST /api/webmail/draft":
      sent.push({ ...b, draft: true });
      return { status: 200, body: { uid: 77 } };
    case "GET /api/webmail/vacation":
      return box.vacation ? { status: 200, body: box.vacation } : { status: 404, body: { error: "not_found" } };
    case "PUT /api/webmail/vacation":
      box.vacation = { enabled: !!b.enabled, subject: String(b.subject), body: String(b.body), from_date: (b.from_date as string) ?? null, to_date: (b.to_date as string) ?? null };
      return { status: 204 };
  }
  return { status: 404, body: { error: "not_found", message: `unknown ${key}` } };
}

/** Alle webmail-verzoeken aan de daemon sinds index `from`, met hun mailbox. */
const webmailCalls = (from: number) =>
  h.daemon.requests.slice(from).filter((r) => r.path.startsWith("/api/webmail/")).map((r) => ({ method: r.method, path: r.path.split("?")[0], mailbox: new URLSearchParams(r.path.split("?")[1] ?? "").get("mailbox") ?? (r.body as { mailbox?: string } | null)?.mailbox }));

// ---------- helpers ----------

let ipSeq = 1;
const nextIp = () => `198.51.100.${ipSeq++}`;

function mailReq(path: string, init: RequestInit & { cookie?: string | null; site?: boolean; host?: string } = {}): Request {
  const headers = new Headers(init.headers);
  headers.set("host", init.host ?? MAIL_HOST);
  if (init.site !== false) headers.set("x-panel-site", "webmail");
  if (init.cookie) headers.set("cookie", init.cookie);
  headers.set("user-agent", "vitest");
  return new Request(`http://${init.host ?? MAIL_HOST}${path}`, { ...init, headers });
}

async function ctxFor(cookie: string | null, ip = "127.0.0.1"): Promise<WebmailCtx> {
  return createWebmailContext(mailReq("/api/webmail/trpc", { cookie, headers: { "x-forwarded-for": ip } }), new Headers());
}
const anon = async (ip = nextIp()) => {
  const ctx = await ctxFor(null, ip);
  return { ctx, api: caller(ctx) };
};

async function login(address: string, password: string, ip = nextIp()): Promise<{ cookie: string; setCookie: string; api: Api }> {
  const a = await anon(ip);
  await a.api.auth.login({ address, password });
  const setCookie = a.ctx.resHeaders.getSetCookie().find((c) => c.startsWith(`${WEBMAIL_COOKIE}=`))!;
  const cookie = setCookie.split(";")[0]!;
  return { cookie, setCookie, api: caller(await ctxFor(cookie)) };
}
const apiFor = async (cookie: string) => caller(await ctxFor(cookie));

beforeAll(async () => {
  uploadDir = mkdtempSync(join(tmpdir(), "webmail-uploads-"));
  process.env.WEBMAIL_UPLOAD_DIR = uploadDir;
  process.env.MAIL_HOSTNAME = MAIL_HOST;
  h.daemon.override = webmailOverride;
  const db = getDb();
  const [da] = await db.insert(schema.mailDomains).values({ domain: "panel.test", verifiedAt: new Date() }).returning();
  const [db2] = await db.insert(schema.mailDomains).values({ domain: "other.test", verifiedAt: new Date() }).returning();
  domainA = da!.id;
  domainB = db2!.id;
  const [ma] = await db.insert(schema.mailMailboxes).values({ domainId: domainA, localPart: "anna", address: A, name: "Anna Jansen", passwordHash: await hashMailPassword(PW_A) }).returning();
  const [mb] = await db.insert(schema.mailMailboxes).values({ domainId: domainB, localPart: "bram", address: B, name: "Bram", passwordHash: await hashMailPassword(PW_B) }).returning();
  mailboxA = ma!.id;
  mailboxB = mb!.id;
  await db.insert(schema.mailMailboxes).values({ domainId: domainA, localPart: "carla", address: C, passwordHash: await hashMailPassword(PW_C) });
  await db.insert(schema.mailAliases).values([
    { domainId: domainA, address: "info@panel.test", goto: A },
    { domainId: domainA, address: "@panel.test", goto: A },
    { domainId: domainA, address: "sales@panel.test", goto: `${B}, ${A}` },
  ]);
});

afterAll(() => {
  if (uploadDir) rmSync(uploadDir, { recursive: true, force: true });
  delete process.env.WEBMAIL_UPLOAD_DIR;
});

beforeEach(() => {
  resetBoxes();
  fake.fail = null;
  sent.length = 0;
  learned.length = 0;
});

// ---------- login en sessies ----------

describe("login", () => {
  it("goed wachtwoord: cookie (HttpOnly, SameSite=Strict, host-only), me, last_login", async () => {
    const r = await login(A, PW_A);
    expect(r.setCookie).toMatch(/HttpOnly/);
    expect(r.setCookie).toMatch(/SameSite=Strict/);
    expect(r.setCookie).toMatch(/Path=\//);
    expect(r.setCookie).not.toMatch(/Domain=/i);
    expect(r.setCookie).not.toMatch(/Secure/); // .test over http
    const me = await r.api.auth.me();
    expect(me).toMatchObject({ address: A, name: "Anna Jansen", domain: "panel.test", usedBytes: 4242, mailHostname: MAIL_HOST });
    const [row] = await getDb().select().from(schema.mailMailboxes).where(eq(schema.mailMailboxes.id, mailboxA));
    expect(row!.lastLogin).not.toBeNull();
    const [s] = await getDb().select().from(schema.mailWebmailSessions).where(eq(schema.mailWebmailSessions.mailboxId, mailboxA));
    expect(s!.tokenHash).toMatch(/^[0-9a-f]{64}$/);
    expect(s!.expiresAt.getTime() - Date.now()).toBeGreaterThan(29 * 86400_000);
  });

  it("https: Secure", async () => {
    const ctx = await createWebmailContext(mailReq("/api/webmail/trpc", { headers: { "x-forwarded-proto": "https", "x-forwarded-for": nextIp() } }), new Headers());
    await caller(ctx).auth.login({ address: A, password: PW_A });
    expect(ctx.resHeaders.getSetCookie()[0]).toMatch(/Secure/);
  });

  it("fout wachtwoord en onbekend adres: INVALID_CREDENTIALS", async () => {
    await expect((await anon()).api.auth.login({ address: A, password: "verkeerd-wachtwoord" })).rejects.toMatchObject({ code: "UNAUTHORIZED", message: "INVALID_CREDENTIALS" });
    await expect((await anon()).api.auth.login({ address: "niemand@panel.test", password: PW_A })).rejects.toMatchObject({ code: "UNAUTHORIZED", message: "INVALID_CREDENTIALS" });
    expect(await (await anon()).api.auth.me()).toBeNull();
  });

  it("rate limit per adres en per IP", async () => {
    for (let i = 0; i < 5; i++) await expect((await anon()).api.auth.login({ address: C, password: "fout-fout-fout" })).rejects.toMatchObject({ message: "INVALID_CREDENTIALS" });
    // Ook het juiste wachtwoord wordt nu geweigerd (andere IP's).
    await expect((await anon()).api.auth.login({ address: C, password: PW_C })).rejects.toMatchObject({ code: "TOO_MANY_REQUESTS", message: "TOO_MANY_ATTEMPTS" });
    const ip = nextIp();
    for (let i = 0; i < 10; i++) await expect((await anon(ip)).api.auth.login({ address: `x${i}@panel.test`, password: "fout-fout-fout" })).rejects.toMatchObject({ message: "INVALID_CREDENTIALS" });
    await expect((await anon(ip)).api.auth.login({ address: A, password: PW_A })).rejects.toMatchObject({ message: "TOO_MANY_ATTEMPTS" });
    // Een geslaagde login van een ander IP werkt gewoon.
    await login(A, PW_A);
  });

  it("inactieve mailbox of domein: MAILBOX_DISABLED (alleen na een juist wachtwoord) en bestaande sessies vervallen", async () => {
    const r = await login(A, PW_A);
    const db = getDb();
    await db.update(schema.mailMailboxes).set({ active: false }).where(eq(schema.mailMailboxes.id, mailboxA));
    await expect((await anon()).api.auth.login({ address: A, password: PW_A })).rejects.toMatchObject({ code: "FORBIDDEN", message: "MAILBOX_DISABLED" });
    await expect((await anon()).api.auth.login({ address: A, password: "fout-fout-fout" })).rejects.toMatchObject({ message: "INVALID_CREDENTIALS" });
    expect(await (await apiFor(r.cookie)).auth.me()).toBeNull();
    await db.update(schema.mailMailboxes).set({ active: true }).where(eq(schema.mailMailboxes.id, mailboxA));
    await db.update(schema.mailDomains).set({ active: false }).where(eq(schema.mailDomains.id, domainA));
    await expect((await anon()).api.auth.login({ address: A, password: PW_A })).rejects.toMatchObject({ code: "FORBIDDEN", message: "MAILBOX_DISABLED" });
    await expect((await apiFor(r.cookie)).folders.list()).rejects.toMatchObject({ code: "UNAUTHORIZED" });
    await db.update(schema.mailDomains).set({ active: true }).where(eq(schema.mailDomains.id, domainA));
    expect((await (await apiFor(r.cookie)).auth.me())?.address).toBe(A);
  });

  it("zonder MAIL_HOSTNAME: MAIL_NOT_CONFIGURED", async () => {
    delete process.env.MAIL_HOSTNAME;
    resetEnv();
    try {
      await expect((await anon()).api.auth.login({ address: A, password: PW_A })).rejects.toMatchObject({ code: "PRECONDITION_FAILED", message: "MAIL_NOT_CONFIGURED" });
    } finally {
      process.env.MAIL_HOSTNAME = MAIL_HOST;
      resetEnv();
    }
  });

  it("logout wist de sessie en het cookie", async () => {
    const r = await login(A, PW_A);
    const ctx = await ctxFor(r.cookie);
    await caller(ctx).auth.logout();
    expect(ctx.resHeaders.getSetCookie()[0]).toMatch(/Max-Age=0/);
    expect(await (await apiFor(r.cookie)).auth.me()).toBeNull();
  });

  it("sessieverloop: idle 14 dagen, absoluut 30 dagen", async () => {
    const s = schema.mailWebmailSessions;
    const r1 = await login(A, PW_A);
    await getDb().update(s).set({ lastSeenAt: new Date(Date.now() - 15 * 86400_000) }).where(eq(s.mailboxId, mailboxA));
    expect(await (await apiFor(r1.cookie)).auth.me()).toBeNull();
    const r2 = await login(A, PW_A);
    await getDb().update(s).set({ expiresAt: new Date(Date.now() - 1000) }).where(eq(s.mailboxId, mailboxA));
    expect(await (await apiFor(r2.cookie)).auth.me()).toBeNull();
    // Een nieuwe login ruimt de verlopen sessies op.
    await login(A, PW_A);
    const rows = await getDb().select().from(s).where(eq(s.mailboxId, mailboxA));
    expect(rows.every((x) => x.expiresAt > new Date())).toBe(true);
  });

  it("zonder sessie: elke mailbox-procedure UNAUTHORIZED", async () => {
    const { api } = await anon();
    for (const p of webmailProcedurePaths().filter((x) => x.def.access === "mailbox")) {
      const fn = p.path.split(".").reduce<unknown>((o, k) => (o as Record<string, unknown>)[k], api) as (i?: unknown) => Promise<unknown>;
      await expect(fn(undefined), p.path).rejects.toMatchObject({ code: "UNAUTHORIZED" });
    }
  });
});

describe("wachtwoord wijzigen", () => {
  it("oud + nieuw; andere sessies weg, deze blijft; nieuw wachtwoord werkt", async () => {
    const s1 = await login(B, PW_B);
    const s2 = await login(B, PW_B);
    await expect(s1.api.account.changePassword({ currentPassword: "verkeerd-ww", newPassword: "nieuw-wachtwoord-bram" })).rejects.toMatchObject({ code: "FORBIDDEN", message: "INVALID_PASSWORD" });
    await expect(s1.api.account.changePassword({ currentPassword: PW_B, newPassword: "kort" })).rejects.toMatchObject({ code: "BAD_REQUEST" });
    const r = await s1.api.account.changePassword({ currentPassword: PW_B, newPassword: "nieuw-wachtwoord-bram" });
    expect(r.otherSessionsRevoked).toBeGreaterThanOrEqual(1);
    expect(await (await apiFor(s2.cookie)).auth.me()).toBeNull();
    expect((await (await apiFor(s1.cookie)).auth.me())?.address).toBe(B);
    const [row] = await getDb().select().from(schema.mailMailboxes).where(eq(schema.mailMailboxes.id, mailboxB));
    expect(row!.passwordHash.startsWith("{ARGON2ID}")).toBe(true);
    expect(await verifyMailPassword(row!.passwordHash, "nieuw-wachtwoord-bram")).toBe(true);
    await login(B, "nieuw-wachtwoord-bram");
    await getDb().update(schema.mailMailboxes).set({ passwordHash: await hashMailPassword(PW_B) }).where(eq(schema.mailMailboxes.id, mailboxB));
  });
});

// ---------- procedures ----------

describe("procedures tegen de nep-daemon", () => {
  let api: Api;
  let cookie: string;
  beforeAll(async () => {
    ({ api, cookie } = await login(A, PW_A));
  });

  it("identiteiten: eigen adres + aliassen (geen catch-all), handtekening", async () => {
    const ids = await api.identities.list();
    expect(ids.map((i) => i.address)).toEqual([A, "info@panel.test", "sales@panel.test"]);
    expect(ids[0]).toMatchObject({ primary: true, isDefault: true, name: "Anna Jansen", signatureHtml: null });
    await api.identities.setSignature({ address: "info@panel.test", html: "<p>Info-team</p>" });
    expect((await api.identities.list()).find((i) => i.address === "info@panel.test")!.signatureHtml).toBe("<p>Info-team</p>");
    await expect(api.identities.setSignature({ address: B, html: "x" })).rejects.toMatchObject({ code: "FORBIDDEN", message: "FROM_NOT_ALLOWED" });
    await api.identities.setSignature({ address: "info@panel.test", html: null });
    expect((await api.identities.list()).find((i) => i.address === "info@panel.test")!.signatureHtml).toBeNull();
  });

  it("mappen: lijst met rollen, aanmaken, hernoemen, verwijderen, beschermd", async () => {
    const f = await api.folders.list();
    expect(f.map((x) => x.name)).toEqual(["INBOX", "Drafts", "Sent", "Junk", "Trash", "Projecten"]);
    expect(f[0]).toMatchObject({ role: "inbox", unseen: 1, total: 2 });
    await api.folders.create({ name: "Projecten/Klant" });
    expect((await api.folders.list()).find((x) => x.name === "Projecten/Klant")).toMatchObject({ displayName: "Klant", parent: "Projecten" });
    await expect(api.folders.create({ name: "Projecten" })).rejects.toMatchObject({ message: "WEBMAIL_FOLDER_EXISTS" });
    await expect(api.folders.create({ name: "inbox" })).rejects.toMatchObject({ code: "BAD_REQUEST" });
    await expect(api.folders.create({ name: "a*b" })).rejects.toMatchObject({ code: "BAD_REQUEST" });
    await api.folders.rename({ from: "Projecten", to: "Werk" });
    await expect(api.folders.rename({ from: "Sent", to: "Verzonden" })).rejects.toMatchObject({ message: "WEBMAIL_FOLDER_PROTECTED" });
    await expect(api.folders.delete({ name: "INBOX" })).rejects.toMatchObject({ message: "WEBMAIL_FOLDER_PROTECTED" });
    await expect(api.folders.delete({ name: "Bestaatniet" })).rejects.toMatchObject({ code: "NOT_FOUND" });
    await api.folders.delete({ name: "Werk" });
    expect((await api.folders.list()).some((x) => x.name === "Werk")).toBe(false);
  });

  it("berichten: lijst (gesprekken, cursor, zoeken) en ophalen (auth, unsubscribe, bijlagen, markSeen)", async () => {
    const page = await api.messages.list({ folder: "INBOX" });
    expect(page.items.map((m) => m.uid)).toEqual([2, 1]);
    expect(page.items[0]!.threadId).toBe(page.items[1]!.threadId);
    expect(page.threads).toHaveLength(1);
    expect(page.threads[0]).toMatchObject({ count: 2, unseen: 1 });
    expect(page.nextCursor).toBe("195");
    expect((await api.messages.list({ folder: "INBOX", cursor: "195" })).nextCursor).toBeNull();
    expect((await api.messages.list({ folder: "INBOX", search: "Re:" })).items).toHaveLength(1);
    const m = await api.messages.get({ folder: "INBOX", uid: 1, markSeen: true });
    expect(m).toMatchObject({ seen: true, auth: { dkim: "fail", spf: "pass", dmarc: "fail" }, unsubscribe: { http: "https://news.example/u", oneClick: true }, externalImagesAllowed: false });
    expect(m.attachments[0]).toMatchObject({ filename: "offerte.pdf", downloadUrl: "/api/webmail/attachments/download?folder=INBOX&uid=1&part=2" });
    expect(boxes.get(A)!.msgs.find((x) => x.uid === 1)!.flags).toContain("\\Seen");
    await expect(api.messages.get({ folder: "INBOX", uid: 999 })).rejects.toMatchObject({ code: "NOT_FOUND", message: "WEBMAIL_NOT_FOUND" });
    await api.settings.update({ externalImagesAllowlist: ["example.org"] });
    expect((await api.messages.get({ folder: "INBOX", uid: 2 })).externalImagesAllowed).toBe(true);
    await api.settings.update({ externalImagesAllowlist: [] });
  });

  it("vlaggen, verplaatsen, verwijderen (prullenbak en definitief), archiveren (maakt Archive), spam/ham", async () => {
    await api.messages.flags({ folder: "INBOX", uids: [1], add: ["\\Flagged"], remove: [] });
    expect(boxes.get(A)!.msgs.find((x) => x.uid === 1)!.flags).toContain("\\Flagged");
    await expect(api.messages.flags({ folder: "INBOX", uids: [1], add: ["\\Deleted" as never] })).rejects.toMatchObject({ code: "BAD_REQUEST" });
    await api.messages.move({ folder: "INBOX", uids: [2], to: "Projecten" });
    expect(boxes.get(A)!.msgs.find((x) => x.uid === 2)!.folder).toBe("Projecten");
    expect(await api.messages.delete({ folder: "Projecten", uids: [2] })).toEqual({ ok: true, permanent: false });
    expect(boxes.get(A)!.msgs.find((x) => x.uid === 2)!.folder).toBe("Trash");
    expect(await api.messages.delete({ folder: "Trash", uids: [2] })).toEqual({ ok: true, permanent: true });
    expect(boxes.get(A)!.msgs.some((x) => x.uid === 2)).toBe(false);

    await api.messages.archive({ folder: "INBOX", uids: [1] });
    expect(boxes.get(A)!.folders.some((f) => f.name === "Archive")).toBe(true);
    expect(boxes.get(A)!.msgs.find((x) => x.uid === 1)!.folder).toBe("Archive");

    await api.messages.markSpam({ folder: "Archive", uids: [1] });
    expect(learned.at(-1)).toMatchObject({ mailbox: A, folder: "Archive", uids: [1], as: "spam" });
    expect(boxes.get(A)!.msgs.find((x) => x.uid === 1)!.folder).toBe("Junk");
    await api.messages.markHam({ folder: "Junk", uids: [1] });
    expect(learned.at(-1)).toMatchObject({ as: "ham", folder: "Junk" });
    expect(boxes.get(A)!.msgs.find((x) => x.uid === 1)!.folder).toBe("INBOX");
  });

  it("versturen: From uit de identiteiten, ontvangers, bijlagen (upload + doorsturen), concept weg, \\Answered", async () => {
    await expect(api.compose.send({ from: B, to: [{ address: "x@example.com" }] })).rejects.toMatchObject({ code: "FORBIDDEN", message: "FROM_NOT_ALLOWED" });
    await expect(api.compose.send({ from: "iets@panel.test", to: [{ address: "x@example.com" }] })).rejects.toMatchObject({ message: "FROM_NOT_ALLOWED" }); // catch-all telt niet
    await expect(api.compose.send({ from: A, to: [] })).rejects.toMatchObject({ code: "BAD_REQUEST" });
    expect(sent).toHaveLength(0);

    const up = await uploadFile(cookie, "notitie.txt", "text/plain", Buffer.from("hallo bijlage"));
    expect(up.status).toBe(200);
    const { uploads } = (await up.json()) as { uploads: Array<{ id: string }> };
    const r = await api.compose.send({
      from: "info@panel.test",
      to: [{ name: "Bram", address: "Bram@Example.org" }],
      cc: [{ address: "c@example.org" }],
      subject: "Re: Hallo Anna",
      html: "<p>hoi</p>",
      text: "hoi",
      inReplyTo: "<a1@x>",
      references: ["<a1@x>"],
      attachmentIds: [uploads[0]!.id],
      forwardAttachments: [{ folder: "INBOX", uid: 1, part: "2" }],
      draftUid: 5,
      replyTo: { folder: "INBOX", uid: 1, kind: "reply" },
    });
    expect(r.messageId).toBe("<new@panel.test>");
    const body = sent[0]!;
    expect(body).toMatchObject({ mailbox: A, from: { name: "Anna Jansen", address: "info@panel.test" }, to: [{ name: "Bram", address: "bram@example.org" }], cc: [{ address: "c@example.org" }], bcc: [], in_reply_to: "<a1@x>", references: ["<a1@x>"], save_sent: true });
    const atts = body.attachments as Array<{ filename: string; content_type: string; data_base64: string }>;
    expect(atts.map((a) => a.filename)).toEqual(["notitie.txt", "offerte.pdf"]);
    expect(Buffer.from(atts[0]!.data_base64, "base64").toString()).toBe("hallo bijlage");
    expect(atts[1]!.content_type).toBe("application/pdf");
    expect(boxes.get(A)!.msgs.some((m) => m.folder === "Drafts" && m.uid === 5)).toBe(false);
    expect(boxes.get(A)!.msgs.find((m) => m.uid === 1)!.flags).toContain("\\Answered");
    // De upload is na het versturen weg.
    await expect(api.compose.send({ from: A, to: [{ address: "x@example.com" }], attachmentIds: [uploads[0]!.id] })).rejects.toMatchObject({ message: "ATTACHMENT_NOT_FOUND" });
  });

  it("concept opslaan (vervangt replaceUid)", async () => {
    const r = await api.compose.saveDraft({ from: A, subject: "concept", replaceUid: 5 });
    expect(r.uid).toBe(77);
    expect(sent[0]).toMatchObject({ draft: true, mailbox: A, replace_uid: 5, to: [] });
    await expect(api.compose.saveDraft({ from: B })).rejects.toMatchObject({ message: "FROM_NOT_ALLOWED" });
  });

  it("afwezigheid: standaard uit, zetten, ophalen", async () => {
    expect(await api.vacation.get()).toEqual({ enabled: false, subject: "", body: "", fromDate: null, toDate: null });
    await api.vacation.set({ enabled: true, subject: "Weg", body: "Tot januari", fromDate: "2026-12-20", toDate: "2027-01-03" });
    expect(await api.vacation.get()).toEqual({ enabled: true, subject: "Weg", body: "Tot januari", fromDate: "2026-12-20", toDate: "2027-01-03" });
    await expect(api.vacation.set({ enabled: true, subject: "x", body: "y", fromDate: "2027-01-03", toDate: "2026-12-20" })).rejects.toMatchObject({ code: "BAD_REQUEST" });
  });

  it("instellingen: standaard, bijwerken, defaultIdentity moet een identiteit zijn", async () => {
    const s = await api.settings.get();
    expect(s).toMatchObject({ theme: "system", density: "comfortable", conversationView: true, defaultIdentity: null });
    const u = await api.settings.update({ theme: "dark", density: "compact", locale: "en", defaultIdentity: "info@panel.test", externalImagesAllowlist: ["Nieuws.example", "a@b.example"] });
    expect(u).toMatchObject({ theme: "dark", density: "compact", locale: "en", defaultIdentity: "info@panel.test", externalImagesAllowlist: ["nieuws.example", "a@b.example"] });
    expect((await api.identities.list()).find((i) => i.isDefault)!.address).toBe("info@panel.test");
    await expect(api.settings.update({ defaultIdentity: B })).rejects.toMatchObject({ message: "FROM_NOT_ALLOWED" });
    expect((await api.settings.get()).theme).toBe("dark");
  });

  it("daemonfouten worden vertaald", async () => {
    fake.fail = { status: 409, body: { error: "mail_not_running", message: "stack uit" } };
    await expect(api.folders.list()).rejects.toMatchObject({ code: "PRECONDITION_FAILED", message: "MAIL_NOT_RUNNING" });
    fake.fail = { status: 502, body: { error: "imap_error", message: "login failed" } };
    await expect(api.messages.list({ folder: "INBOX" })).rejects.toMatchObject({ code: "BAD_GATEWAY", message: "IMAP_ERROR" });
    fake.fail = { status: 502, body: { error: "smtp_error", message: "550 rejected" } };
    await expect(api.compose.send({ from: A, to: [{ address: "x@example.com" }] })).rejects.toMatchObject({ code: "BAD_GATEWAY", message: "SMTP_ERROR: 550 rejected" });
    fake.fail = { status: 503, body: { error: "unavailable" } };
    await expect(api.folders.list()).rejects.toMatchObject({ code: "INTERNAL_SERVER_ERROR", message: "DAEMON_UNREACHABLE" });
    fake.fail = { status: 404, body: { error: "not_local" } };
    await expect(api.folders.list()).rejects.toMatchObject({ code: "PRECONDITION_FAILED", message: "MAIL_NOT_CONFIGURED" });
  });

  it("liveToken: EdDSA-JWT met purpose/mailbox/aud/jti, 10 min, socketUrl", async () => {
    const r = await api.liveToken();
    expect(r.socketUrl).toBe("wss://node1.test/api/webmail/ws");
    const key = await getSigningKey();
    const v = verifyJwt(r.token, key.publicKey)!;
    expect(v.header).toMatchObject({ alg: "EdDSA", kid: key.kid });
    const c = v.claims as unknown as Record<string, unknown>;
    expect(c).toMatchObject({ purpose: "webmail", mailbox: A, aud: "node1.test", iss: h.env.PANEL_URL, sub: `mailbox:${mailboxA}` });
    expect(c.jti).toMatch(/^[0-9a-f-]{36}$/);
    expect((c.exp as number) - (c.iat as number)).toBe(600);
    expect(r.expiresAt.getTime()).toBe((c.exp as number) * 1000);
    const r2 = await api.liveToken();
    expect((verifyJwt(r2.token, key.publicKey)!.claims as unknown as Record<string, unknown>).jti).not.toBe(c.jti);
  });
});

describe("isolatie tussen mailboxen", () => {
  it("een sessie van A stuurt de daemon altijd A, ook met een mailbox-veld in de invoer", async () => {
    const a = await login(A, PW_A);
    const start = h.daemon.requests.length;
    await a.api.folders.list();
    await a.api.messages.list({ folder: "INBOX", mailbox: B } as never);
    await expect(a.api.messages.get({ folder: "INBOX", uid: 1, mailbox: B } as never)).resolves.toMatchObject({ subject: "Hallo Anna" });
    await a.api.messages.flags({ folder: "INBOX", uids: [1], add: ["\\Seen"], mailbox: B } as never);
    await a.api.vacation.get();
    await a.api.compose.send({ from: A, to: [{ address: B }], mailbox: B } as never);
    const calls = webmailCalls(start);
    expect(calls.length).toBeGreaterThanOrEqual(6);
    expect(calls.every((c) => c.mailbox === A)).toBe(true);
    expect(boxes.get(B)!.msgs[0]!.flags).toEqual([]);
  });

  it("sessie van B ziet alleen B; uploads van A zijn voor B onzichtbaar", async () => {
    const a = await login(A, PW_A);
    const b = await login(B, PW_B);
    const list = await b.api.messages.list({ folder: "INBOX" });
    expect(list.items.map((m) => m.subject)).toEqual(["GEHEIM van Bram"]);
    expect((await a.api.messages.list({ folder: "INBOX" })).items.some((m) => m.subject.includes("GEHEIM"))).toBe(false);
    const up = (await (await uploadFile(a.cookie, "a.txt", "text/plain", Buffer.from("van A"))).json()) as { uploads: Array<{ id: string }> };
    const id = up.uploads[0]!.id;
    await expect(b.api.compose.send({ from: B, to: [{ address: "x@example.com" }], attachmentIds: [id] })).rejects.toMatchObject({ message: "ATTACHMENT_NOT_FOUND" });
    await expect(b.api.attachments.remove({ id })).rejects.toMatchObject({ code: "NOT_FOUND" });
    // Ook een andere sessie van dezelfde mailbox ziet de upload niet.
    const a2 = await login(A, PW_A);
    await expect(a2.api.attachments.remove({ id })).rejects.toMatchObject({ code: "NOT_FOUND" });
    await a.api.attachments.remove({ id });
    // B vraagt een bijlage die alleen in A's mailbox bestaat: de daemon krijgt mailbox B, dus 404.
    const res = await downloadRoute(mailReq("/api/webmail/attachments/download?folder=INBOX&uid=1&part=2", { cookie: b.cookie }));
    expect(res.status).toBe(404);
  });
});

// ---------- route handlers ----------

let uploadRoute: (req: Request) => Promise<Response>;
let downloadRoute: (req: Request) => Promise<Response>;
let imageRoute: (req: Request) => Promise<Response>;
let trpcRoute: (req: Request) => Promise<Response>;
let manifestRoute: (req: Request) => Response;
beforeAll(async () => {
  uploadRoute = (await import("@/app/api/webmail/attachments/upload/route")).POST;
  downloadRoute = (await import("@/app/api/webmail/attachments/download/route")).GET;
  imageRoute = (await import("@/app/api/webmail/image-proxy/route")).GET;
  trpcRoute = (await import("@/app/api/webmail/trpc/[trpc]/route")).GET as (req: Request) => Promise<Response>;
  manifestRoute = (await import("@/app/webmail/manifest.webmanifest/route")).GET;
}, 60_000);

function uploadFile(cookie: string | null, name: string, type: string, data: Buffer, o: { site?: boolean; origin?: string } = {}): Promise<Response> {
  const fd = new FormData();
  fd.append("file", new File([new Uint8Array(data)], name, { type }));
  return uploadRoute(mailReq("/api/webmail/attachments/upload", { method: "POST", body: fd, cookie, site: o.site, headers: o.origin ? { origin: o.origin } : {} }));
}

describe("upload-route", () => {
  it("sessie, site en origin vereist", async () => {
    const a = await login(A, PW_A);
    expect((await uploadFile(null, "a.txt", "text/plain", Buffer.from("x"))).status).toBe(401);
    expect((await uploadFile(a.cookie, "a.txt", "text/plain", Buffer.from("x"), { site: false })).status).toBe(404);
    expect((await uploadFile(a.cookie, "a.txt", "text/plain", Buffer.from("x"), { origin: "https://evil.example" })).status).toBe(403);
    expect((await uploadFile(a.cookie, "a.txt", "text/plain", Buffer.from("x"), { origin: `http://${MAIL_HOST}` })).status).toBe(200);
  });

  it("bestandsnaam en type opgeschoond", async () => {
    const a = await login(A, PW_A);
    const r = (await (await uploadFile(a.cookie, '../../etc/pa"sswd', "text/html; charset=x", Buffer.from("x"))).json()) as { uploads: Array<{ filename: string; contentType: string; size: number; expiresAt: string }> };
    expect(r.uploads[0]).toMatchObject({ filename: "passwd", contentType: "text/html", size: 1 });
    expect(new Date(r.uploads[0]!.expiresAt).getTime()).toBeGreaterThan(Date.now());
  });

  it("max. 25 MB per bestand en samen per sessie", async () => {
    const a = await login(A, PW_A);
    const big = Buffer.alloc(26 * 1024 * 1024, 1);
    expect((await uploadFile(a.cookie, "groot.bin", "application/octet-stream", big)).status).toBe(413);
    const half = Buffer.alloc(13 * 1024 * 1024, 2);
    expect((await uploadFile(a.cookie, "deel1.bin", "application/octet-stream", half)).status).toBe(200);
    const second = await uploadFile(a.cookie, "deel2.bin", "application/octet-stream", half);
    expect(second.status).toBe(413);
    expect(await second.json()).toEqual({ error: "ATTACHMENTS_TOO_LARGE" });
  }, 60_000);

  it("geen multipart: 415; geen bestand: 400", async () => {
    const a = await login(A, PW_A);
    expect((await uploadRoute(mailReq("/api/webmail/attachments/upload", { method: "POST", body: "x", cookie: a.cookie, headers: { "content-type": "text/plain" } }))).status).toBe(415);
    const fd = new FormData();
    fd.append("other", "x");
    expect((await uploadRoute(mailReq("/api/webmail/attachments/upload", { method: "POST", body: fd, cookie: a.cookie }))).status).toBe(400);
  });
});

describe("download-route", () => {
  it("streamt via de daemon met veilige headers", async () => {
    const a = await login(A, PW_A);
    const start = h.daemon.requests.length;
    const res = await downloadRoute(mailReq("/api/webmail/attachments/download?folder=INBOX&uid=1&part=2&inline=1", { cookie: a.cookie }));
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("%PDF-1.4\n");
    expect(res.headers.get("content-type")).toBe("application/pdf");
    expect(res.headers.get("content-disposition")).toMatch(/^inline; filename="offerte.pdf"/);
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(webmailCalls(start)[0]).toMatchObject({ path: "/api/webmail/attachment", mailbox: A });
    const dl = await downloadRoute(mailReq("/api/webmail/attachments/download?folder=INBOX&uid=1&part=2", { cookie: a.cookie }));
    expect(dl.headers.get("content-disposition")).toMatch(/^attachment;/);
  });

  it("html-bijlage nooit inline", async () => {
    boxes.get(A)!.msgs[0]!.attachments = [{ part: "3", filename: "x.html", content_type: "text/html", size: 5 }];
    const a = await login(A, PW_A);
    const res = await downloadRoute(mailReq("/api/webmail/attachments/download?folder=INBOX&uid=1&part=3&inline=1", { cookie: a.cookie }));
    expect(res.headers.get("content-type")).toBe("application/octet-stream");
    expect(res.headers.get("content-disposition")).toMatch(/^attachment;/);
    expect(res.headers.get("content-security-policy")).toMatch(/sandbox/);
  });

  it("zonder sessie 401, zonder site 404, ongeldige invoer 400", async () => {
    const a = await login(A, PW_A);
    expect((await downloadRoute(mailReq("/api/webmail/attachments/download?folder=INBOX&uid=1&part=2"))).status).toBe(401);
    expect((await downloadRoute(mailReq("/api/webmail/attachments/download?folder=INBOX&uid=1&part=2", { cookie: a.cookie, site: false }))).status).toBe(404);
    expect((await downloadRoute(mailReq("/api/webmail/attachments/download?folder=INBOX&uid=x&part=2", { cookie: a.cookie }))).status).toBe(400);
    expect((await downloadRoute(mailReq("/api/webmail/attachments/download?folder=INBOX&uid=1&part=../../x", { cookie: a.cookie }))).status).toBe(400);
  });
});

describe("tRPC-route en manifest alleen op het mail-domein", () => {
  it("zonder header of op een ander host: 404", async () => {
    const a = await login(A, PW_A);
    expect((await trpcRoute(mailReq("/api/webmail/trpc/auth.me", { cookie: a.cookie }))).status).toBe(200);
    expect((await trpcRoute(mailReq("/api/webmail/trpc/auth.me", { cookie: a.cookie, site: false }))).status).toBe(404);
    expect((await trpcRoute(mailReq("/api/webmail/trpc/auth.me", { cookie: a.cookie, host: "panel.test" }))).status).toBe(404);
    expect(manifestRoute(mailReq("/webmail/manifest.webmanifest")).status).toBe(200);
    expect(manifestRoute(mailReq("/webmail/manifest.webmanifest", { site: false })).status).toBe(404);
  });
});

// ---------- afbeeldingsproxy ----------

describe("afbeeldingsproxy", () => {
  let upstream: Server;
  let upstreamPort = 0;
  let lastHeaders: IncomingHttpHeaders = {};
  const origResolve = imageProxyHooks.resolve;
  beforeAll(async () => {
    upstream = createServer((req, res) => {
      lastHeaders = req.headers;
      const u = new URL(req.url!, "http://x");
      if (u.pathname === "/ok.png") return void res.writeHead(200, { "content-type": "image/png" }).end(Buffer.from("PNGDATA"));
      if (u.pathname === "/evil.svg") return void res.writeHead(200, { "content-type": "image/svg+xml" }).end("<svg onload=alert(1)>");
      if (u.pathname === "/page.html") return void res.writeHead(200, { "content-type": "text/html" }).end("<html>");
      if (u.pathname === "/huge.png") {
        res.writeHead(200, { "content-type": "image/png" });
        const chunk = Buffer.alloc(1024 * 1024);
        for (let i = 0; i < 11; i++) res.write(chunk);
        return void res.end();
      }
      if (u.pathname === "/redir-private") return void res.writeHead(302, { location: "http://10.0.0.5/x.png" }).end();
      if (u.pathname === "/redir-ok") return void res.writeHead(302, { location: "/ok.png" }).end();
      res.writeHead(404).end();
    });
    await new Promise<void>((r) => upstream.listen(0, "127.0.0.1", () => r()));
    upstreamPort = (upstream.address() as AddressInfo).port;
    // "Publieke" testhosts lossen op naar een documentatie-vrij publiek adres; de verbinding gaat naar de lokale upstream.
    imageProxyHooks.resolve = async (host) => {
      if (host === "img.example") return ["93.184.216.34"];
      if (host === "intern.example") return ["10.1.2.3"];
      if (host === "dubbel.example") return ["93.184.216.34", "127.0.0.1"];
      if (host === "v6.example") return ["fd00::1"];
      throw new Error("ENOTFOUND");
    };
    imageProxyHooks.connectTo = () => ({ host: "127.0.0.1", port: upstreamPort });
  });
  afterAll(async () => {
    imageProxyHooks.resolve = origResolve;
    imageProxyHooks.connectTo = null;
    await new Promise<void>((r) => upstream.close(() => r()));
  });

  it("privé-adressen", () => {
    for (const ip of ["127.0.0.1", "10.0.0.1", "172.16.5.5", "192.168.1.1", "169.254.169.254", "100.64.0.1", "0.0.0.0", "::1", "::", "fe80::1", "fd12::1", "::ffff:127.0.0.1", "::ffff:7f00:1", "224.0.0.1", "nonsense"]) expect(isPrivateAddress(ip), ip).toBe(true);
    for (const ip of ["93.184.216.34", "1.1.1.1", "2606:4700:4700::1111"]) expect(isPrivateAddress(ip), ip).toBe(false);
  });

  it("SSRF-blokkades: loopback, privé, link-local, IPv6, DNS naar privé-IP, schema, poort, credentials, redirect", async () => {
    const cases: Array<[string, string]> = [
      ["http://127.0.0.1/x.png", "blocked_address"],
      ["http://10.0.0.1/x.png", "blocked_address"],
      ["http://169.254.169.254/latest/meta-data/", "blocked_address"],
      ["http://[::1]/x.png", "blocked_address"],
      ["http://[::ffff:127.0.0.1]/x.png", "blocked_address"],
      ["http://intern.example/x.png", "blocked_address"],
      ["http://dubbel.example/x.png", "blocked_address"],
      ["http://v6.example/x.png", "blocked_address"],
      ["http://localhost/x.png", "blocked_host"],
      ["file:///etc/passwd", "invalid_scheme"],
      ["gopher://img.example/x", "invalid_scheme"],
      ["http://img.example:22/x.png", "port_not_allowed"],
      ["http://user:pw@img.example/x.png", "credentials_in_url"],
      ["http://img.example/redir-private", "blocked_address"],
      ["http://onbekend.example/x.png", "dns_failed"],
      ["geen url", "invalid_url"],
    ];
    for (const [url, reason] of cases) await expect(fetchImage(url), url).rejects.toMatchObject({ reason });
  });

  it("alleen afbeeldingen (geen SVG/HTML), max. 10 MB, redirects gevolgd", async () => {
    await expect(fetchImage("http://img.example/evil.svg")).rejects.toMatchObject({ status: 415 });
    await expect(fetchImage("http://img.example/page.html")).rejects.toMatchObject({ status: 415 });
    await expect(fetchImage("http://img.example/huge.png")).rejects.toMatchObject({ status: 413 });
    expect((await fetchImage("http://img.example/redir-ok")).body.toString()).toBe("PNGDATA");
    await expect(fetchImage("http://img.example/missing.png")).rejects.toBeInstanceOf(ImageProxyError);
  });

  it("route: sessie vereist, geen cookies/referrer naar buiten, cache-headers", async () => {
    const a = await login(A, PW_A);
    const url = `/api/webmail/image-proxy?url=${encodeURIComponent("http://img.example/ok.png")}`;
    expect((await imageRoute(mailReq(url))).status).toBe(401);
    expect((await imageRoute(mailReq(url, { cookie: a.cookie, site: false }))).status).toBe(404);
    const res = await imageRoute(mailReq(url, { cookie: a.cookie, headers: { referer: `https://${MAIL_HOST}/inbox` } }));
    expect(res.status).toBe(200);
    expect(Buffer.from(await res.arrayBuffer()).toString()).toBe("PNGDATA");
    expect(res.headers.get("content-type")).toBe("image/png");
    expect(res.headers.get("cache-control")).toMatch(/max-age=/);
    expect(res.headers.get("content-security-policy")).toMatch(/sandbox/);
    expect(lastHeaders.cookie).toBeUndefined();
    expect(lastHeaders.referer).toBeUndefined();
    expect(lastHeaders.host).toBe("img.example");
    const blocked = await imageRoute(mailReq(`/api/webmail/image-proxy?url=${encodeURIComponent("http://127.0.0.1/x.png")}`, { cookie: a.cookie }));
    expect(blocked.status).toBe(403);
  });
});
