/**
 * Agenda en contacten (docs/mail.md, "Agenda en contacten"): Radicale (compose-profiel `mail-dav`) op
 * `https://<MAIL_HOSTNAME>/dav/`.
 *
 * - Inloggen: Caddy stuurt elk DAV-verzoek eerst naar `GET /api/dav/auth` (forward_auth, header `X-Panel-Site: dav`
 *   die alleen de mailsite van Caddy zet). Die controleert de Basic-gegevens (mailboxadres + wachtwoord, net als IMAP)
 *   en antwoordt met `X-Remote-User: <adres>`; Radicale vertrouwt alleen die header. Net als Dovecot: het hoofdwachtwoord
 *   (niet bij webmail_only) of een app-wachtwoord; geblokkeerde IP's niet; mislukte pogingen tellen mee voor de
 *   brute-force-blokkade. Gedeelde mailboxen kunnen niet inloggen. Een geslaagde controle wordt 5 minuten in het geheugen bewaard (SHA-256 van adres + wachtwoord), anders zou
 *   elke DAV-aanvraag een Argon2-controle kosten. Mislukte pogingen tellen per IP en per adres (zelfde limieten als de
 *   webmail). `verifyDavLogin` is de enige plek waar het wachtwoord gecontroleerd wordt.
 * - Webmail: het panel leest de agenda's en adresboeken van de ingelogde mailbox rechtstreeks bij Radicale
 *   (MAIL_DAV_URL, X-Remote-User = het adres uit de sessie) en toont ze alleen-lezen; bewerken gaat met een
 *   CalDAV/CardDAV-programma (keuze: geen tweede agenda-editor bouwen, wel laten zien wat er is).
 */
import { createHash } from "node:crypto";
import type { Implementation } from "@panel/api";
import type { WebmailDavContact, WebmailDavEvent } from "@panel/api/webmail";
import { TRPCError } from "@trpc/server";
import { and, eq } from "drizzle-orm";
import { logActivity } from "../activity";
import { getDb, schema } from "../db";
import { getEnv } from "../env";
import { getLimiter } from "../lib/ratelimit";
import { clientIp } from "../login";
import { verifyMailPassword } from "./core";
import { mailDaemon } from "./daemon";
import { appPasswordLookup, isIpBlocked, recordWebmailFailure } from "./security";
import { DAV_SETTING, daemonCall, log } from "./router";

export const DAV_FAIL_MAX_IP = 20;
export const DAV_FAIL_MAX_ADDRESS = 10;
export const DAV_FAIL_WINDOW_SECONDS = 15 * 60;
export const DAV_CACHE_MS = 5 * 60_000;

const davUrl = (host: string | null | undefined) => (host ? `https://${host}/dav/` : null);

// ---------- beheer (admin) ----------

async function setDavSetting(on: boolean) {
  await getDb()
    .insert(schema.settings)
    .values({ key: DAV_SETTING, value: on })
    .onConflictDoUpdate({ target: schema.settings.key, set: { value: on, updatedAt: new Date() } });
}

async function status() {
  const host = getEnv().MAIL_HOSTNAME ?? null;
  let enabled = false;
  let running = false;
  try {
    const st = await (await mailDaemon()).davStatus();
    enabled = !!st.enabled;
    running = !!st.running;
  } catch {
    // Daemon onbereikbaar of zonder DAV: uit.
  }
  return { configured: !!host, enabled, running, url: davUrl(host) };
}

export const mailDav: Implementation["mail"]["dav"] = {
  status: () => status(),
  enable: async ({ ctx }) => {
    if (!getEnv().MAIL_HOSTNAME) throw new TRPCError({ code: "PRECONDITION_FAILED", message: "MAIL_DAV_NOT_CONFIGURED" });
    const d = await mailDaemon();
    await daemonCall(() => d.setDav(true));
    await setDavSetting(true);
    await log(ctx, "dav.enable", {});
    return status();
  },
  disable: async ({ ctx }) => {
    const d = await mailDaemon();
    await daemonCall(() => d.setDav(false));
    await setDavSetting(false);
    await log(ctx, "dav.disable", {});
    return status();
  },
};

// ---------- inloggen (forward_auth) ----------

const okCache = new Map<string, number>();
const cacheKey = (address: string, password: string) => createHash("sha256").update(`${address}\u0000${password}`).digest();

/** Alleen voor tests. */
export function clearDavCache(): void {
  okCache.clear();
}

/**
 * Adres + wachtwoord van een actieve (niet-gedeelde) mailbox in een actief, geverifieerd domein? Zoals Dovecot: het
 * hoofdwachtwoord (niet bij webmail_only: dan alleen de webmail) of een app-wachtwoord (mail.app_passwords).
 */
export async function verifyDavLogin(address: string, password: string, now = Date.now()): Promise<boolean> {
  const key = cacheKey(address, password).toString("hex");
  const hit = okCache.get(key);
  if (hit && hit > now) return true;
  const [m] = await getDb()
    .select({ id: schema.mailMailboxes.id, hash: schema.mailMailboxes.passwordHash, active: schema.mailMailboxes.active, shared: schema.mailMailboxes.shared, webmailOnly: schema.mailMailboxes.webmailOnly, domainActive: schema.mailDomains.active, verified: schema.mailDomains.verifiedAt })
    .from(schema.mailMailboxes)
    .innerJoin(schema.mailDomains, eq(schema.mailDomains.id, schema.mailMailboxes.domainId))
    .where(eq(schema.mailMailboxes.address, address));
  if (!m || !m.active || m.shared || !m.domainActive || !m.verified) return false;
  let ok = !m.webmailOnly && (await verifyMailPassword(m.hash, password));
  if (!ok) {
    const [app] = await getDb()
      .select({ id: schema.mailAppPasswords.id, hash: schema.mailAppPasswords.passwordHash })
      .from(schema.mailAppPasswords)
      .where(and(eq(schema.mailAppPasswords.mailboxId, m.id), eq(schema.mailAppPasswords.lookup, appPasswordLookup(password))));
    ok = !!app && (await verifyMailPassword(app.hash, password));
    if (ok) await getDb().update(schema.mailAppPasswords).set({ lastUsedAt: new Date(now) }).where(eq(schema.mailAppPasswords.id, app!.id));
  }
  if (!ok) return false;
  if (okCache.size > 10_000) okCache.clear();
  okCache.set(key, now + DAV_CACHE_MS);
  return true;
}

function parseBasic(h: string | null): { user: string; password: string } | null {
  const m = /^Basic\s+([A-Za-z0-9+/=]{4,2000})$/i.exec(h?.trim() ?? "");
  if (!m) return null;
  const raw = Buffer.from(m[1]!, "base64").toString("utf8");
  const i = raw.indexOf(":");
  if (i <= 0) return null;
  return { user: raw.slice(0, i).trim().toLowerCase(), password: raw.slice(i + 1) };
}

const ADDRESS_RE = /^[a-z0-9_+-]+(\.[a-z0-9_+-]+)*@([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;

function unauthorized(): Response {
  return new Response("authentication required\n", { status: 401, headers: { "www-authenticate": 'Basic realm="Agenda en contacten", charset="UTF-8"', "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" } });
}

/**
 * GET /api/dav/auth (forward_auth van Caddy op de mailsite). Alleen met `X-Panel-Site: dav` (Caddy zet die zelf en
 * verwijdert een meegestuurde op de andere sites); anders 404, zodat dit geen wachtwoord-orakel op het panel-domein is.
 */
export async function handleDavAuth(req: Request): Promise<Response> {
  if (!getEnv().MAIL_HOSTNAME || req.headers.get("x-panel-site") !== "dav") {
    return new Response("not found\n", { status: 404 });
  }
  const cred = parseBasic(req.headers.get("authorization"));
  if (!cred || !ADDRESS_RE.test(cred.user) || cred.password.length > 500) return unauthorized();
  const ip = clientIp(req) ?? "unknown";
  const l = getLimiter();
  const ipKey = `dav:fail:ip:${ip}`;
  const addrKey = `dav:fail:a:${cred.user}`;
  if ((await l.get(ipKey)) >= DAV_FAIL_MAX_IP || (await l.get(addrKey)) >= DAV_FAIL_MAX_ADDRESS || (await isIpBlocked(ip))) {
    return new Response("too many attempts\n", { status: 429, headers: { "retry-after": String(DAV_FAIL_WINDOW_SECONDS), "cache-control": "no-store" } });
  }
  if (!(await verifyDavLogin(cred.user, cred.password))) {
    await l.hit(ipKey, DAV_FAIL_WINDOW_SECONDS);
    await l.hit(addrKey, DAV_FAIL_WINDOW_SECONDS);
    await logActivity({ action: "dav.login.failed", ip, metadata: { address: cred.user } });
    // Telt mee voor de brute-force-blokkade van de mailmodule (Admin > Mail > Beveiliging).
    await recordWebmailFailure(ip === "unknown" ? null : ip, cred.user).catch(() => undefined);
    return unauthorized();
  }
  return new Response(null, { status: 200, headers: { "x-remote-user": cred.user, "cache-control": "no-store" } });
}

// ---------- lezen voor de webmail ----------

const MAX_BODY = 8 * 1024 * 1024;

async function davFetch(address: string, path: string, init: { method: string; body?: string; headers?: Record<string, string> }): Promise<string | null> {
  const base = getEnv().MAIL_DAV_URL;
  try {
    const r = await fetch(`${base}${path}`, { method: init.method, body: init.body, headers: { "x-remote-user": address, ...(init.headers ?? {}) }, signal: AbortSignal.timeout(8000), redirect: "error" });
    if (!r.ok && r.status !== 207) return null;
    const len = Number(r.headers.get("content-length") ?? 0);
    if (len > MAX_BODY) return null;
    const t = await r.text();
    return t.length > MAX_BODY ? null : t;
  } catch {
    return null;
  }
}

export interface DavCollection {
  href: string;
  name: string;
  kind: "calendar" | "addressbook";
}

/** Uit een PROPFIND-multistatus: de agenda's en adresboeken (href, displayname). */
export function parseCollections(xml: string): DavCollection[] {
  const out: DavCollection[] = [];
  for (const m of xml.matchAll(/<(?:\w+:)?response\b[\s\S]*?<\/(?:\w+:)?response>/g)) {
    const r = m[0];
    const href = decodeXml(/<(?:\w+:)?href>([^<]*)<\/(?:\w+:)?href>/.exec(r)?.[1] ?? "");
    const rt = /<(?:\w+:)?resourcetype>([\s\S]*?)<\/(?:\w+:)?resourcetype>/.exec(r)?.[1] ?? "";
    const kind = /<(?:\w+:)?calendar\s*\/>/.test(rt) ? "calendar" : /<(?:\w+:)?addressbook\s*\/>/.test(rt) ? "addressbook" : null;
    if (!kind || !href.startsWith("/")) continue;
    const name = decodeXml(/<(?:\w+:)?displayname>([^<]*)<\/(?:\w+:)?displayname>/.exec(r)?.[1] ?? "") || decodeURIComponent(href.replace(/\/$/, "").split("/").pop() ?? "");
    out.push({ href, name, kind });
  }
  return out;
}

const decodeXml = (s: string) => s.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, "&").trim();

async function collections(address: string): Promise<DavCollection[]> {
  const body = '<?xml version="1.0" encoding="utf-8"?><propfind xmlns="DAV:"><prop><resourcetype/><displayname/></prop></propfind>';
  const xml = await davFetch(address, `/${encodeURIComponent(address)}/`, { method: "PROPFIND", body, headers: { depth: "1", "content-type": "application/xml; charset=utf-8" } });
  return xml ? parseCollections(xml) : [];
}

/** RFC 5545/6350: regels ontvouwen. */
function unfold(text: string): string[] {
  return text.replace(/\r\n[ \t]/g, "").replace(/\n[ \t]/g, "").split(/\r?\n/);
}

function prop(line: string): { name: string; params: Record<string, string>; value: string } | null {
  const i = line.indexOf(":");
  if (i <= 0) return null;
  const [name, ...ps] = line.slice(0, i).split(";");
  const params: Record<string, string> = {};
  for (const p of ps) {
    const [k, v] = p.split("=");
    if (k && v) params[k.toUpperCase()] = v.replace(/^"|"$/g, "");
  }
  return { name: name!.toUpperCase(), params, value: line.slice(i + 1) };
}

const unescapeText = (s: string) => s.replace(/\\n/gi, "\n").replace(/\\([,;\\])/g, "$1").trim();

/** Offset van Europe/Amsterdam (of een andere IANA-zone) op een moment, in minuten. */
function zoneOffset(tz: string, at: Date): number {
  try {
    const f = new Intl.DateTimeFormat("en-US", { timeZone: tz, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit" });
    const p = Object.fromEntries(f.formatToParts(at).map((x) => [x.type, x.value]));
    const asUtc = Date.UTC(Number(p.year), Number(p.month) - 1, Number(p.day), Number(p.hour), Number(p.minute), Number(p.second));
    return (asUtc - at.getTime()) / 60_000;
  } catch {
    return 0;
  }
}

/** DATE of DATE-TIME uit iCalendar (UTC met Z, met TZID, of zwevend = Europe/Amsterdam). */
export function parseIcalDate(value: string, params: Record<string, string>): { date: Date; allDay: boolean } | null {
  const m = /^(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2})?(Z)?)?$/.exec(value.trim());
  if (!m) return null;
  const [, y, mo, d, h, mi, s, z] = m;
  if (!h || params.VALUE === "DATE") return { date: new Date(Date.UTC(+y!, +mo! - 1, +d!)), allDay: true };
  const utc = Date.UTC(+y!, +mo! - 1, +d!, +h, +mi!, +(s ?? 0));
  if (z) return { date: new Date(utc), allDay: false };
  const tz = params.TZID ?? "Europe/Amsterdam";
  const off = zoneOffset(tz, new Date(utc));
  return { date: new Date(utc - off * 60_000), allDay: false };
}

/** VEVENT's uit een iCalendar-tekst (alleen de eerste keer bij herhalingen). */
export function parseEvents(ics: string, calendar: string): WebmailDavEvent[] {
  const out: WebmailDavEvent[] = [];
  let cur: Partial<WebmailDavEvent> | null = null;
  for (const line of unfold(ics)) {
    if (line === "BEGIN:VEVENT") cur = { calendar, location: null, end: null, allDay: false, summary: "" };
    else if (line === "END:VEVENT" && cur) {
      if (cur.uid && cur.start) out.push(cur as WebmailDavEvent);
      cur = null;
    } else if (cur) {
      const p = prop(line);
      if (!p) continue;
      if (p.name === "UID") cur.uid = p.value.slice(0, 300);
      else if (p.name === "SUMMARY") cur.summary = unescapeText(p.value).slice(0, 300);
      else if (p.name === "LOCATION") cur.location = unescapeText(p.value).slice(0, 300) || null;
      else if (p.name === "DTSTART") {
        const d = parseIcalDate(p.value, p.params);
        if (d) [cur.start, cur.allDay] = [d.date, d.allDay];
      } else if (p.name === "DTEND") cur.end = parseIcalDate(p.value, p.params)?.date ?? null;
    }
  }
  return out;
}

/** vCards uit een adresboek-tekst. */
export function parseContacts(vcf: string, addressBook: string): WebmailDavContact[] {
  const out: WebmailDavContact[] = [];
  let cur: WebmailDavContact | null = null;
  for (const line of unfold(vcf)) {
    if (line === "BEGIN:VCARD") cur = { uid: "", addressBook, name: "", emails: [], phones: [], organization: null };
    else if (line === "END:VCARD" && cur) {
      if (cur.name || cur.emails.length) out.push({ ...cur, uid: cur.uid || `${addressBook}:${cur.name}:${cur.emails[0] ?? ""}` });
      cur = null;
    } else if (cur) {
      const p = prop(line);
      if (!p) continue;
      const name = p.name.replace(/^ITEM\d+\./, "");
      if (name === "UID") cur.uid = p.value.slice(0, 300);
      else if (name === "FN") cur.name = unescapeText(p.value).slice(0, 200);
      else if (name === "N" && !cur.name) cur.name = p.value.split(";").slice(0, 2).reverse().join(" ").trim().slice(0, 200);
      else if (name === "EMAIL" && cur.emails.length < 10) cur.emails.push(p.value.trim().slice(0, 254));
      else if (name === "TEL" && cur.phones.length < 10) cur.phones.push(p.value.trim().slice(0, 50));
      else if (name === "ORG") cur.organization = unescapeText(p.value.split(";")[0] ?? "").slice(0, 200) || null;
    }
  }
  return out;
}

export async function davInfo(address: string) {
  const host = getEnv().MAIL_HOSTNAME ?? null;
  const [r] = await getDb().select({ v: schema.settings.value }).from(schema.settings).where(eq(schema.settings.key, DAV_SETTING));
  const enabled = !!host && r?.v === true;
  return { enabled, serverUrl: enabled ? davUrl(host) : null, principalUrl: enabled ? `${davUrl(host)}${encodeURIComponent(address).replace(/%40/g, "@")}/` : null, username: address };
}

export async function davEvents(address: string, days: number, now = new Date()): Promise<WebmailDavEvent[]> {
  if (!(await davInfo(address)).enabled) return [];
  const until = now.getTime() + days * 86_400_000;
  const from = now.getTime() - 86_400_000;
  const out: WebmailDavEvent[] = [];
  for (const c of (await collections(address)).filter((x) => x.kind === "calendar").slice(0, 20)) {
    const ics = await davFetch(address, c.href, { method: "GET" });
    if (ics) out.push(...parseEvents(ics, c.name));
  }
  return out.filter((e) => e.start.getTime() <= until && (e.end ?? e.start).getTime() >= from).sort((a, b) => a.start.getTime() - b.start.getTime()).slice(0, 500);
}

export async function davContacts(address: string, search?: string): Promise<WebmailDavContact[]> {
  if (!(await davInfo(address)).enabled) return [];
  const out: WebmailDavContact[] = [];
  for (const c of (await collections(address)).filter((x) => x.kind === "addressbook").slice(0, 20)) {
    const vcf = await davFetch(address, c.href, { method: "GET" });
    if (vcf) out.push(...parseContacts(vcf, c.name));
  }
  const q = search?.toLowerCase();
  return out
    .filter((c) => !q || c.name.toLowerCase().includes(q) || c.emails.some((e) => e.toLowerCase().includes(q)))
    .sort((a, b) => a.name.localeCompare(b.name))
    .slice(0, 1000);
}
