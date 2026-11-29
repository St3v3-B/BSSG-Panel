/**
 * Beveiliging van de mailserver (docs/mail.md, packages/api/mail-security-schemas.ts):
 *
 * - Uitgaande limieten per mailbox: Rspamd telt en weigert (4xx, prefilter PANEL_RATELIMIT); het panel geeft de
 *   limieten als map aan de daemon (`PUT /api/mail/ratelimits`). Voorrang: per mailbox (mail.mailboxes.send_limit_*) >
 *   per klant (mail.customer_limits) > pakket (plans.mail_send_limit_* van de lopende abonnementen) > de standaard
 *   (settings `mail.security`). Elke weigering komt als gebeurtenis
 *   `ratelimit` terug (trace-sync): opslaan in mail.send_limit_hits, melding aan de admin, en bij `autoBlockFactor` ×
 *   de limiet (verstuurd + geweigerd in het venster) de mailbox voor verzenden blokkeren (view v_send_blocked → Postfix).
 * - Brute force: mislukte logins van Dovecot (imap/pop3/sieve), Postfix (SASL op submission) en de webmail per IP in
 *   mail.auth_failures; `maxFailures` binnen `windowMinutes` → blokkade in mail.ip_blocks (view v_ip_blocks → Dovecot
 *   deny-passdb en Postfix check_client_access), oplopend ×4 per volgende blokkade binnen 30 dagen. Nooit voor
 *   loopback, privé-adressen (o.a. de Docker-gateway: IPv6 komt via docker-proxy van daar), de eigen IP's van de machine
 *   (MAIL_PUBLIC_IPV4/6) en de lijst "nooit blokkeren".
 * - postscreen: allow/deny-lijst naar de daemon (`PUT /api/mail/postscreen`).
 * - Relay-host: settings `mail.relay` (wachtwoord versleuteld) naar de daemon (`PUT /api/mail/relay`).
 * - App-wachtwoorden en webmail-2FA per mailbox (Dovecot: functie mail.app_password_auth).
 */
import type {
  Ctx,
  DaemonMailEvent,
  Implementation,
  MailAppPassword,
  MailAppPasswordCreated,
  MailIpBlock,
  MailMailboxSecurity,
  MailRelaySettings,
  MailRelayTestResult,
  MailSecuritySettings,
  MailSendLimitHit,
} from "@panel/api";
import { TRPCError } from "@trpc/server";
import { and, asc, count, desc, eq, gt, gte, inArray, isNotNull, isNull, lt, or, sql } from "drizzle-orm";
import { createHash, randomInt } from "node:crypto";
import { isIP } from "node:net";
import { logActivity } from "../activity";
import { DaemonHttpError, toTrpcError } from "../daemon";
import { getDb, schema } from "../db";
import { getEnv } from "../env";
import { decrypt, encrypt } from "../lib/crypto";
import { notify, type NotifyEvent } from "../notify";
import { hashMailPassword } from "./core";
import { LIVE_SUBSCRIPTIONS } from "./quota";
import { MailDaemonClient, mailDaemon } from "./daemon";
import { ADMIN, assertNeed, customerScope, logMail, visibleDomains, type Scope } from "./access";

type Db = ReturnType<typeof getDb>;
type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];
type MailboxRow = typeof schema.mailMailboxes.$inferSelect;

const ok = { ok: true as const };
const err = (code: TRPCError["code"], message: string): never => {
  throw new TRPCError({ code, message });
};

export const SECURITY_KEY = "mail.security";
export const RELAY_KEY = "mail.relay";
export const APP_PASSWORDS_MAX = 20;
const DAY = 86_400_000;

export const DEFAULT_SECURITY: MailSecuritySettings = {
  sendLimitHour: 100,
  sendLimitDay: 500,
  autoBlockFactor: 3,
  bruteForce: { enabled: true, maxFailures: 10, windowMinutes: 15, blockMinutes: 15, maxBlockMinutes: 10_080 },
  neverBlock: [],
  postscreenAllow: [],
  postscreenDeny: [],
};

// ---------- daemon-client ----------

export class MailSecurityClient extends MailDaemonClient {
  putRateLimits(body: { default: { hour: number; day: number }; mailboxes: { address: string; hour: number; day: number }[] }) {
    return this.request<void>("PUT", "/api/mail/ratelimits", body, 30_000);
  }
  putPostscreen(body: { allow: string[]; deny: string[] }) {
    return this.request<void>("PUT", "/api/mail/postscreen", body, 30_000);
  }
  putRelay(body: { enabled: boolean; host?: string; port?: number; security?: string; username?: string; password?: string }) {
    return this.request<void>("PUT", "/api/mail/relay", body, 30_000);
  }
  testRelay(body: { host: string; port: number; security: string; username: string; password: string }) {
    return this.request<{ ok: boolean; stage: "connect" | "tls" | "auth" | "done"; error?: string }>("POST", "/api/mail/relay/test", body, 30_000);
  }
}

export async function securityDaemon(): Promise<MailSecurityClient> {
  const d = await mailDaemon();
  return new MailSecurityClient({ nodeId: d.nodeId, baseUrl: d.baseUrl, token: getEnv().NODE_TOKEN });
}

// ---------- settings ----------

async function readSetting<T>(key: string, db: Db | Tx = getDb()): Promise<T | undefined> {
  const [r] = await db.select().from(schema.settings).where(eq(schema.settings.key, key));
  return r?.value as T | undefined;
}

async function writeSetting(key: string, value: unknown, db: Db | Tx = getDb()) {
  await db
    .insert(schema.settings)
    .values({ key, value })
    .onConflictDoUpdate({ target: schema.settings.key, set: { value, updatedAt: new Date() } });
}

const int = (v: unknown, def: number) => (Number.isInteger(v) ? (v as number) : def);

export async function securitySettings(db: Db | Tx = getDb()): Promise<MailSecuritySettings> {
  const v = (await readSetting<Partial<MailSecuritySettings>>(SECURITY_KEY, db)) ?? {};
  const bf = (v.bruteForce ?? {}) as Partial<MailSecuritySettings["bruteForce"]>;
  const d = DEFAULT_SECURITY;
  const list = (x: unknown) => (Array.isArray(x) ? x.filter((i): i is string => typeof i === "string") : []);
  return {
    sendLimitHour: int(v.sendLimitHour, d.sendLimitHour),
    sendLimitDay: int(v.sendLimitDay, d.sendLimitDay),
    autoBlockFactor: int(v.autoBlockFactor, d.autoBlockFactor),
    bruteForce: {
      enabled: typeof bf.enabled === "boolean" ? bf.enabled : d.bruteForce.enabled,
      maxFailures: int(bf.maxFailures, d.bruteForce.maxFailures),
      windowMinutes: int(bf.windowMinutes, d.bruteForce.windowMinutes),
      blockMinutes: int(bf.blockMinutes, d.bruteForce.blockMinutes),
      maxBlockMinutes: int(bf.maxBlockMinutes, d.bruteForce.maxBlockMinutes),
    },
    neverBlock: list(v.neverBlock),
    postscreenAllow: list(v.postscreenAllow),
    postscreenDeny: list(v.postscreenDeny),
  };
}

// ---------- IP's en CIDR's ----------

export interface Cidr {
  v6: boolean;
  net: bigint;
  bits: number;
  text: string;
}

function ipToBig(ip: string): { v6: boolean; n: bigint } | null {
  const kind = isIP(ip);
  if (kind === 4) {
    const p = ip.split(".").map(Number);
    return { v6: false, n: BigInt(((p[0]! << 24) >>> 0) + (p[1]! << 16) + (p[2]! << 8) + p[3]!) };
  }
  if (kind !== 6) return null;
  let s = ip.toLowerCase();
  // IPv4-in-IPv6 (::ffff:1.2.3.4) als IPv4.
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(s);
  if (mapped) return ipToBig(mapped[1]!);
  const tail4 = /(\d+\.\d+\.\d+\.\d+)$/.exec(s);
  if (tail4) {
    const v4 = ipToBig(tail4[1]!)!.n;
    s = s.slice(0, -tail4[1]!.length) + `${(v4 >> 16n).toString(16)}:${(v4 & 0xffffn).toString(16)}`;
  }
  const [head, tail] = s.includes("::") ? s.split("::") : [s, null];
  const h = head ? head.split(":") : [];
  const t = tail !== null && tail !== undefined && tail !== "" ? tail.split(":") : [];
  const groups = tail === null ? h : [...h, ...Array(8 - h.length - t.length).fill("0"), ...t];
  if (groups.length !== 8) return null;
  let n = 0n;
  for (const g of groups) n = (n << 16n) + BigInt(parseInt(g || "0", 16));
  return { v6: true, n };
}

function bigToIp(v6: boolean, n: bigint): string {
  if (!v6) return [24n, 16n, 8n, 0n].map((s) => String((n >> s) & 255n)).join(".");
  const g = Array.from({ length: 8 }, (_, i) => Number((n >> BigInt((7 - i) * 16)) & 0xffffn));
  // Langste reeks nullen (≥ 2) inkorten, zoals RFC 5952.
  let best = -1;
  let len = 0;
  for (let i = 0; i < 8; ) {
    if (g[i] !== 0) {
      i++;
      continue;
    }
    let j = i;
    while (j < 8 && g[j] === 0) j++;
    if (j - i > len && j - i >= 2) (best = i), (len = j - i);
    i = j;
  }
  const hex = g.map((x) => x.toString(16));
  if (best < 0) return hex.join(":");
  return `${hex.slice(0, best).join(":")}::${hex.slice(best + len).join(":")}`;
}

/** Normaliseert een IP-adres (IPv4-in-IPv6 → IPv4, IPv6 ingekort); null als het geen IP is. */
export function normalizeIp(ip: string | null | undefined): string | null {
  if (!ip) return null;
  const b = ipToBig(ip.trim().replace(/^\[|\]$/g, ""));
  return b ? bigToIp(b.v6, b.n) : null;
}

/** IP of CIDR → genormaliseerd; null als ongeldig. */
export function parseCidr(v: string): Cidr | null {
  const [ip, bitsStr, extra] = v.trim().split("/");
  if (extra !== undefined || !ip) return null;
  const b = ipToBig(ip);
  if (!b) return null;
  const max = b.v6 ? 128 : 32;
  const bits = bitsStr === undefined ? max : /^\d{1,3}$/.test(bitsStr) ? Number(bitsStr) : NaN;
  if (!Number.isInteger(bits) || bits < 0 || bits > max) return null;
  const mask = bits === 0 ? 0n : ((1n << BigInt(bits)) - 1n) << BigInt(max - bits);
  const net = b.n & mask;
  return { v6: b.v6, net, bits, text: `${bigToIp(b.v6, net)}/${bits}` };
}

export function cidrContains(c: Cidr, ip: string): boolean {
  const b = ipToBig(ip);
  if (!b || b.v6 !== c.v6) return false;
  const max = c.v6 ? 128 : 32;
  const mask = c.bits === 0 ? 0n : ((1n << BigInt(c.bits)) - 1n) << BigInt(max - c.bits);
  return (b.n & mask) === c.net;
}

/** Loopback, privé, link-local, CGNAT, ULA: hier kan een blokkade de machine zelf of de Docker-gateway treffen. */
const BUILTIN_PROTECTED = ["127.0.0.0/8", "10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16", "169.254.0.0/16", "100.64.0.0/10", "0.0.0.0/8", "::1/128", "::/128", "fc00::/7", "fe80::/10"].map((c) => parseCidr(c)!);

/** Nooit blokkeren: ingebouwde reeksen, de eigen IP's van de machine en de lijst `neverBlock`. */
export function isProtectedIp(ip: string, s: Pick<MailSecuritySettings, "neverBlock">): boolean {
  const env = getEnv();
  const own = [env.MAIL_PUBLIC_IPV4, env.MAIL_PUBLIC_IPV6].map((x) => normalizeIp(x)).filter((x): x is string => !!x);
  if (own.includes(ip)) return true;
  for (const c of BUILTIN_PROTECTED) if (cidrContains(c, ip)) return true;
  for (const v of s.neverBlock) {
    const c = parseCidr(v);
    if (c && cidrContains(c, ip)) return true;
  }
  return false;
}

function normCidrList(list: string[]): string[] {
  const out: string[] = [];
  for (const v of list) {
    const c = parseCidr(v);
    if (!c) err("BAD_REQUEST", "MAIL_INVALID_CIDR");
    if (!out.includes(c!.text)) out.push(c!.text);
  }
  return out;
}

export async function saveSecuritySettings(input: MailSecuritySettings): Promise<MailSecuritySettings> {
  const s: MailSecuritySettings = {
    ...input,
    bruteForce: { ...input.bruteForce, maxBlockMinutes: Math.max(input.bruteForce.maxBlockMinutes, input.bruteForce.blockMinutes) },
    neverBlock: normCidrList(input.neverBlock),
    postscreenAllow: normCidrList(input.postscreenAllow),
    postscreenDeny: normCidrList(input.postscreenDeny),
  };
  await writeSetting(SECURITY_KEY, s);
  return s;
}

// ---------- uitgaande limieten ----------

export type LimitSource = "mailbox" | "customer" | "plan" | "default";

/** Volgorde: mailbox > klant > pakket > standaard (null/undefined = niet ingesteld op dat niveau; 0 = geen limiet). */
export function resolveLimit(own: number | null, customer: number | null | undefined, plan: number | null | undefined, def: number): { v: number; src: LimitSource } {
  if (own !== null) return { v: own, src: "mailbox" };
  if (customer !== null && customer !== undefined) return { v: customer, src: "customer" };
  if (plan !== null && plan !== undefined) return { v: plan, src: "plan" };
  return { v: def, src: "default" };
}

/** Meerdere pakketten met een limiet: het ruimste geldt (0 = geen limiet wint). */
export function combinePlanLimits(values: Array<number | null>): number | null {
  const set = values.filter((v): v is number => v !== null);
  if (!set.length) return null;
  return set.includes(0) ? 0 : Math.max(...set);
}

/** Uitgaande limieten uit de lopende pakketten per eigenaar (alleen eigenaren met minstens één ingestelde limiet). */
export async function planSendLimits(db: Db | Tx = getDb(), userIds?: number[]): Promise<Map<number, { h: number | null; d: number | null }>> {
  if (userIds && !userIds.length) return new Map();
  const S = schema.subscriptions;
  const P = schema.plans;
  const rows = await db
    .select({ userId: S.userId, h: P.mailSendLimitHour, d: P.mailSendLimitDay })
    .from(S)
    .innerJoin(P, eq(P.id, S.planId))
    .where(and(inArray(S.status, [...LIVE_SUBSCRIPTIONS]), or(isNotNull(P.mailSendLimitHour), isNotNull(P.mailSendLimitDay)), userIds ? inArray(S.userId, userIds) : undefined));
  const by = new Map<number, { hs: Array<number | null>; ds: Array<number | null> }>();
  for (const r of rows) {
    const e = by.get(r.userId) ?? { hs: [], ds: [] };
    e.hs.push(r.h);
    e.ds.push(r.d);
    by.set(r.userId, e);
  }
  return new Map([...by].map(([u, e]) => [u, { h: combinePlanLimits(e.hs), d: combinePlanLimits(e.ds) }]));
}

/** Effectieve limiet per mailbox die afwijkt van de standaard (eigen, via de klant of via het pakket). */
export async function rateLimitEntries(s: MailSecuritySettings, db: Db | Tx = getDb()) {
  const plans = await planSendLimits(db);
  const owners = [...plans.keys()];
  const rows = await db
    .select({ address: schema.mailMailboxes.address, owner: schema.mailDomains.ownerUserId, h: schema.mailMailboxes.sendLimitHour, d: schema.mailMailboxes.sendLimitDay, ch: schema.mailCustomerLimits.sendLimitHour, cd: schema.mailCustomerLimits.sendLimitDay })
    .from(schema.mailMailboxes)
    .innerJoin(schema.mailDomains, eq(schema.mailDomains.id, schema.mailMailboxes.domainId))
    .leftJoin(schema.mailCustomerLimits, eq(schema.mailCustomerLimits.userId, schema.mailDomains.ownerUserId))
    .where(
      or(
        isNotNull(schema.mailMailboxes.sendLimitHour),
        isNotNull(schema.mailMailboxes.sendLimitDay),
        isNotNull(schema.mailCustomerLimits.sendLimitHour),
        isNotNull(schema.mailCustomerLimits.sendLimitDay),
        owners.length ? inArray(schema.mailDomains.ownerUserId, owners) : undefined,
      ),
    )
    .orderBy(asc(schema.mailMailboxes.address));
  return rows
    .map((r) => {
      const p = r.owner === null ? undefined : plans.get(r.owner);
      return { address: r.address, hour: resolveLimit(r.h, r.ch, p?.h, s.sendLimitHour).v, day: resolveLimit(r.d, r.cd, p?.d, s.sendLimitDay).v };
    })
    .filter((e) => e.hour !== s.sendLimitHour || e.day !== s.sendLimitDay);
}

/** Na een wijziging aan pakketten of abonnementen (best effort; het uurlijkse pushSecurity haalt het anders in). */
export async function pushRateLimitsSoon(): Promise<void> {
  await tryPush("ratelimits", () => pushRateLimits());
}

export async function pushRateLimits(d?: MailSecurityClient): Promise<void> {
  const s = await securitySettings();
  const client = d ?? (await securityDaemon());
  await client.putRateLimits({ default: { hour: s.sendLimitHour, day: s.sendLimitDay }, mailboxes: await rateLimitEntries(s) });
}

export async function pushPostscreen(d?: MailSecurityClient): Promise<void> {
  const s = await securitySettings();
  const client = d ?? (await securityDaemon());
  await client.putPostscreen({ allow: s.postscreenAllow, deny: s.postscreenDeny });
}

/** Best effort na een wijziging (mailstack uit of daemon weg: het uurlijkse pushSecurity haalt het in). */
async function tryPush(name: string, fn: () => Promise<void>): Promise<void> {
  if (!getEnv().MAIL_HOSTNAME) return;
  try {
    await fn();
  } catch (e) {
    console.warn(`[mail] ${name}: ${(e as Error).message}`);
  }
}

// ---------- relay-host ----------

interface StoredRelay {
  enabled: boolean;
  host: string;
  port: number;
  security: "starttls" | "tls";
  username: string;
  passwordEnc: string | null;
  updatedAt: string | null;
  appliedAt: string | null;
  applyError: string | null;
}

const NO_RELAY: StoredRelay = { enabled: false, host: "", port: 587, security: "starttls", username: "", passwordEnc: null, updatedAt: null, appliedAt: null, applyError: null };

async function storedRelay(): Promise<StoredRelay> {
  const v = await readSetting<Partial<StoredRelay>>(RELAY_KEY);
  return { ...NO_RELAY, ...(v ?? {}) };
}

function relayView(r: StoredRelay): MailRelaySettings {
  const date = (v: string | null) => (v ? new Date(v) : null);
  return { enabled: r.enabled, host: r.host, port: r.port, security: r.security, username: r.username, hasPassword: !!r.passwordEnc, updatedAt: date(r.updatedAt), appliedAt: date(r.appliedAt), applyError: r.applyError };
}

const decOrEmpty = (enc: string | null) => {
  if (!enc) return "";
  try {
    return decrypt(enc);
  } catch {
    return "";
  }
};

/** Relay naar de daemon; legt het resultaat vast (appliedAt / applyError). */
export async function pushRelay(d?: MailSecurityClient): Promise<StoredRelay> {
  const r = await storedRelay();
  const client = d ?? (await securityDaemon());
  try {
    await client.putRelay(r.enabled ? { enabled: true, host: r.host, port: r.port, security: r.security, username: r.username, password: decOrEmpty(r.passwordEnc) } : { enabled: false });
    r.appliedAt = new Date().toISOString();
    r.applyError = null;
  } catch (e) {
    r.applyError = (e instanceof DaemonHttpError ? e.message : (e as Error).message).slice(0, 300);
    await writeSetting(RELAY_KEY, r);
    throw e;
  }
  await writeSetting(RELAY_KEY, r);
  return r;
}

/** Of uitgaande mail via een relay-host gaat (voor de systeemcheck: poort 25 uitgaand is dan niet nodig). */
export async function relayEnabled(): Promise<boolean> {
  const r = await storedRelay();
  return r.enabled && !!r.host;
}

/** Alles opnieuw naar de daemon (elk uur vanuit quarantineTick, zodat een nieuwe container het terugkrijgt). */
export async function pushSecurity(d?: MailSecurityClient): Promise<void> {
  const client = d ?? (await securityDaemon());
  const errors: string[] = [];
  for (const [name, fn] of [
    ["ratelimits", () => pushRateLimits(client)],
    ["postscreen", () => pushPostscreen(client)],
    ["relay", () => pushRelay(client).then(() => undefined)],
  ] as const) {
    try {
      await fn();
    } catch (e) {
      errors.push(`${name}: ${(e as Error).message}`);
    }
  }
  if (errors.length) throw new Error(errors.join("; "));
}

// ---------- gebeurtenissen (vanuit ingestEvents, in dezelfde transactie) ----------

/** Blokkadeduur in minuten voor de zoveelste blokkade (×4 per stap, tot het maximum). */
export function blockMinutes(level: number, s: MailSecuritySettings["bruteForce"]): number {
  return Math.min(s.blockMinutes * 4 ** Math.max(0, level - 1), Math.max(s.maxBlockMinutes, s.blockMinutes));
}

async function activeBlock(db: Db | Tx, ip: string, now = new Date()) {
  const [b] = await db
    .select({ id: schema.mailIpBlocks.id })
    .from(schema.mailIpBlocks)
    .where(and(eq(schema.mailIpBlocks.ip, ip), isNull(schema.mailIpBlocks.liftedAt), gt(schema.mailIpBlocks.expiresAt, now)))
    .limit(1);
  return b ?? null;
}

export async function isIpBlocked(ip: string | null | undefined): Promise<boolean> {
  const n = normalizeIp(ip);
  return n ? !!(await activeBlock(getDb(), n)) : false;
}

export interface AuthFailure {
  ip: string;
  at: Date;
  service: string;
  username: string | null;
  attempts: number;
}

/**
 * Slaat mislukte logins op en blokkeert IP's die over de drempel gaan. Beschermde IP's en IP's die al geblokkeerd zijn
 * tellen niet. Geeft de meldingen terug (pas na de commit versturen).
 */
export async function recordFailures(tx: Db | Tx, failures: AuthFailure[], now = new Date()): Promise<NotifyEvent[]> {
  const s = await securitySettings(tx);
  if (!s.bruteForce.enabled || !failures.length) return [];
  const out: NotifyEvent[] = [];
  const byIp = new Map<string, AuthFailure[]>();
  for (const f of failures) {
    const ip = normalizeIp(f.ip);
    if (!ip || isProtectedIp(ip, s)) continue;
    byIp.set(ip, [...(byIp.get(ip) ?? []), { ...f, ip }]);
  }
  for (const [ip, list] of byIp) {
    if (await activeBlock(tx, ip, now)) continue;
    await tx.insert(schema.mailAuthFailures).values(list.map((f) => ({ ip, at: f.at, service: f.service.slice(0, 20), username: f.username?.slice(0, 254) ?? null, attempts: Math.min(Math.max(f.attempts, 1), 1000) })));
    const latest = list.reduce((m, f) => (f.at > m ? f.at : m), list[0]!.at);
    const ref = latest > now ? now : latest;
    // Pogingen na de vorige blokkade (opheffen begint de teller opnieuw).
    const [prev] = await tx.select({ at: sql<Date>`max(coalesce(${schema.mailIpBlocks.liftedAt}, ${schema.mailIpBlocks.expiresAt}))` }).from(schema.mailIpBlocks).where(eq(schema.mailIpBlocks.ip, ip));
    const from = new Date(Math.max(ref.getTime() - s.bruteForce.windowMinutes * 60_000, prev?.at ? new Date(prev.at).getTime() : 0));
    const rows = await tx
      .select({ attempts: schema.mailAuthFailures.attempts, service: schema.mailAuthFailures.service, username: schema.mailAuthFailures.username })
      .from(schema.mailAuthFailures)
      .where(and(eq(schema.mailAuthFailures.ip, ip), gte(schema.mailAuthFailures.at, from)));
    const total = rows.reduce((n, r) => n + r.attempts, 0);
    if (total < s.bruteForce.maxFailures) continue;
    const [{ n } = { n: 0 }] = await tx
      .select({ n: count() })
      .from(schema.mailIpBlocks)
      .where(and(eq(schema.mailIpBlocks.ip, ip), gte(schema.mailIpBlocks.createdAt, new Date(now.getTime() - 30 * DAY))));
    const level = Number(n) + 1;
    const minutes = blockMinutes(level, s.bruteForce);
    const services = [...new Set(rows.map((r) => r.service))].sort();
    const usernames = [...new Set(rows.map((r) => r.username).filter((u): u is string => !!u))].slice(-10);
    await tx.insert(schema.mailIpBlocks).values({ ip, reason: "bruteforce", level, failures: total, services, usernames, createdAt: now, expiresAt: new Date(now.getTime() + minutes * 60_000) });
    out.push({ kind: "mail_ip_blocked", ip, failures: total, minutes, level, services, usernames });
  }
  return out;
}

/** Eén mislukte webmail-login (of foute 2FA-code); meteen verwerkt, melding na de commit. */
export async function recordWebmailFailure(ip: string | null, username: string): Promise<void> {
  if (!ip) return;
  const events = await getDb().transaction((tx) => recordFailures(tx, [{ ip, at: new Date(), service: "webmail", username, attempts: 1 }]));
  for (const e of events) {
    await logActivity({ action: "mail.security.ip_blocked", ip: e.kind === "mail_ip_blocked" ? e.ip : null, metadata: e as unknown as Record<string, unknown> });
    void notify(e, { server: null, hooks: [], admin: true });
  }
}

/** Gebeurtenissen `auth_failed` en `ratelimit` uit een pagina van de daemon; geeft de meldingen terug. */
export async function ingestSecurityEvents(tx: Tx, events: DaemonMailEvent[], now = new Date()): Promise<NotifyEvent[]> {
  const fails: AuthFailure[] = [];
  const out: NotifyEvent[] = [];
  const s = await securitySettings(tx);
  for (const e of events) {
    const at = new Date(e.time);
    if (Number.isNaN(at.getTime())) continue;
    if (e.kind === "auth_failed" && e.ip) {
      fails.push({ ip: e.ip, at, service: e.service || e.source, username: e.user || null, attempts: e.attempts ?? 1 });
    } else if (e.kind === "ratelimit" && e.sender && (e.window === "hour" || e.window === "day")) {
      const address = e.sender.toLowerCase();
      const [m] = await tx.select({ id: schema.mailMailboxes.id, blockedAt: schema.mailMailboxes.sendBlockedAt }).from(schema.mailMailboxes).where(eq(schema.mailMailboxes.address, address));
      const sent = e.sent ?? 0;
      const refused = e.refused ?? e.nrcpt ?? 1;
      const limit = e.limit ?? 0;
      await tx.insert(schema.mailSendLimitHits).values({ mailboxId: m?.id ?? null, address, at, window: e.window, sent, limit, refused, queueId: e.queue_id ?? null });
      let blocked = false;
      if (m && !m.blockedAt && s.autoBlockFactor > 0 && limit > 0 && sent + refused >= s.autoBlockFactor * limit) {
        const reason = `auto: ${sent + refused} recipients in one ${e.window} (limit ${limit})`;
        await tx.update(schema.mailMailboxes).set({ sendBlockedAt: now, sendBlockedReason: reason }).where(eq(schema.mailMailboxes.id, m.id));
        m.blockedAt = now;
        blocked = true;
      }
      if (m && (blocked || !m.blockedAt)) out.push({ kind: "mail_send_limit", address, window: e.window, limit, sent, refused, blocked });
    }
  }
  out.push(...(await recordFailures(tx, fails, now)));
  return out;
}

/** Na de commit van ingestEvents: activiteitenlog en meldingen. */
export async function dispatchSecurityEvents(events: NotifyEvent[]): Promise<void> {
  for (const e of events) {
    if (e.kind === "mail_ip_blocked") await logActivity({ action: "mail.security.ip_blocked", ip: e.ip, metadata: { failures: e.failures, minutes: e.minutes, level: e.level, services: e.services } });
    if (e.kind === "mail_send_limit" && e.blocked) await logActivity({ action: "mail.security.sending_blocked", metadata: { address: e.address, window: e.window, limit: e.limit, sent: e.sent, refused: e.refused } });
    void notify(e, { server: null, hooks: [], admin: true });
  }
}

/** Opruimen (elk uur): mislukte logins na 2 dagen, overschrijdingen na 30, verlopen blokkades na 90. */
export async function pruneSecurity(now = new Date()): Promise<void> {
  const db = getDb();
  await db.delete(schema.mailAuthFailures).where(lt(schema.mailAuthFailures.at, new Date(now.getTime() - 2 * DAY)));
  await db.delete(schema.mailSendLimitHits).where(lt(schema.mailSendLimitHits.at, new Date(now.getTime() - 30 * DAY)));
  await db.delete(schema.mailIpBlocks).where(lt(schema.mailIpBlocks.expiresAt, new Date(now.getTime() - 90 * DAY)));
}

// ---------- app-wachtwoorden ----------

const APP_ALPHABET = "abcdefghijkmnpqrstuvwxyz23456789"; // 32 tekens: 16 tekens = 80 bits

export function generateAppPassword(): string {
  const chars = Array.from({ length: 16 }, () => APP_ALPHABET[randomInt(APP_ALPHABET.length)]);
  return [0, 4, 8, 12].map((i) => chars.slice(i, i + 4).join("")).join("-");
}

/** Zelfde sleutel als mail.app_password_auth in Postgres: eerste 16 hex-tekens van sha256 (UTF-8). */
export const appPasswordLookup = (pw: string) => createHash("sha256").update(pw, "utf8").digest("hex").slice(0, 16);

const toApp = (a: typeof schema.mailAppPasswords.$inferSelect): MailAppPassword => ({ id: a.id, name: a.name, createdAt: a.createdAt, lastUsedAt: a.lastUsedAt, lastUsedIp: a.lastUsedIp });

export async function listAppPasswords(mailboxId: number): Promise<MailAppPassword[]> {
  const rows = await getDb().select().from(schema.mailAppPasswords).where(eq(schema.mailAppPasswords.mailboxId, mailboxId)).orderBy(asc(schema.mailAppPasswords.createdAt), asc(schema.mailAppPasswords.id));
  return rows.map(toApp);
}

export async function createAppPassword(mailboxId: number, name: string): Promise<MailAppPasswordCreated> {
  const password = generateAppPassword();
  const passwordHash = await hashMailPassword(password);
  const row = await getDb().transaction(async (tx) => {
    await tx.execute(sql`select 1 from mail.mailboxes where id = ${mailboxId} for update`);
    const [{ n } = { n: 0 }] = await tx.select({ n: count() }).from(schema.mailAppPasswords).where(eq(schema.mailAppPasswords.mailboxId, mailboxId));
    if (Number(n) >= APP_PASSWORDS_MAX) err("PRECONDITION_FAILED", "MAIL_APP_PASSWORD_LIMIT");
    const [r] = await tx.insert(schema.mailAppPasswords).values({ mailboxId, name, passwordHash, lookup: appPasswordLookup(password) }).returning();
    return r!;
  });
  return { appPassword: toApp(row), password };
}

/** Verwijdert een app-wachtwoord van een van deze mailboxen; NOT_FOUND anders. Geeft de mailbox-id. */
export async function revokeAppPassword(id: number, allowed: (mailboxId: number) => Promise<boolean>): Promise<{ mailboxId: number; name: string }> {
  const [a] = await getDb().select().from(schema.mailAppPasswords).where(eq(schema.mailAppPasswords.id, id));
  if (!a || !(await allowed(a.mailboxId))) err("NOT_FOUND", "MAIL_APP_PASSWORD_NOT_FOUND");
  await getDb().delete(schema.mailAppPasswords).where(eq(schema.mailAppPasswords.id, id));
  return { mailboxId: a!.mailboxId, name: a!.name };
}

// ---------- beveiliging per mailbox ----------

/** Mailbox met toegangscontrole (access.ts): klant/domeinbeheerder met het recht `security`; andermans id → NOT_FOUND. */
async function mailbox(id: number, scope: Scope): Promise<MailboxRow & { ownerUserId: number | null }> {
  const [r] = await getDb()
    .select({ m: schema.mailMailboxes, owner: schema.mailDomains.ownerUserId })
    .from(schema.mailMailboxes)
    .innerJoin(schema.mailDomains, eq(schema.mailDomains.id, schema.mailMailboxes.domainId))
    .where(and(eq(schema.mailMailboxes.id, id), visibleDomains(scope, "view")));
  if (!r) err("NOT_FOUND", "MAIL_MAILBOX_NOT_FOUND");
  await assertNeed(scope, { id: r!.m.domainId, ownerUserId: r!.owner }, "security", "MAIL_MAILBOX_NOT_FOUND");
  return { ...r!.m, ownerUserId: r!.owner };
}

const toHit = (h: typeof schema.mailSendLimitHits.$inferSelect): MailSendLimitHit => ({ id: h.id, mailboxId: h.mailboxId, address: h.address, at: h.at, window: h.window === "day" ? "day" : "hour", sent: h.sent, limit: h.limit, refused: h.refused, queueId: h.queueId });

export async function mailboxSecurityView(m: MailboxRow & { ownerUserId: number | null }): Promise<MailMailboxSecurity> {
  const s = await securitySettings();
  const [c] = m.ownerUserId === null ? [] : await getDb().select({ h: schema.mailCustomerLimits.sendLimitHour, d: schema.mailCustomerLimits.sendLimitDay }).from(schema.mailCustomerLimits).where(eq(schema.mailCustomerLimits.userId, m.ownerUserId));
  const p = m.ownerUserId === null ? undefined : (await planSendLimits(getDb(), [m.ownerUserId])).get(m.ownerUserId);
  const h = resolveLimit(m.sendLimitHour, c?.h, p?.h, s.sendLimitHour);
  const d = resolveLimit(m.sendLimitDay, c?.d, p?.d, s.sendLimitDay);
  const hits = await getDb()
    .select()
    .from(schema.mailSendLimitHits)
    .where(and(eq(schema.mailSendLimitHits.mailboxId, m.id), gte(schema.mailSendLimitHits.at, new Date(Date.now() - 7 * DAY))))
    .orderBy(desc(schema.mailSendLimitHits.at))
    .limit(20);
  return {
    mailboxId: m.id,
    address: m.address,
    sendLimitHour: m.sendLimitHour,
    sendLimitDay: m.sendLimitDay,
    effective: { hour: h.v, day: d.v, hourSource: h.src, daySource: d.src },
    sendBlockedAt: m.sendBlockedAt,
    sendBlockedReason: m.sendBlockedReason,
    webmailOnly: m.webmailOnly,
    totpEnabled: !!m.totpEnabledAt,
    appPasswords: await listAppPasswords(m.id),
    recentHits: hits.map(toHit),
  };
}

async function log(ctx: Ctx, scope: Scope, action: string, metadata: Record<string, unknown>, domainId?: number) {
  await logMail(ctx, scope, action, metadata, domainId);
}

type MailImpl = Implementation["mail"];
type MyMailImpl = Implementation["myMail"];

function mailboxProcedures(scopeOf: (ctx: Ctx) => Promise<Scope>) {
  const refresh = async (id: number, scope: Scope) => mailboxSecurityView(await mailbox(id, scope));
  return {
    get: async ({ input, ctx }: { input: { id: number }; ctx: Ctx }) => refresh(input.id, await scopeOf(ctx)),
    update: async ({ input, ctx }: { input: { id: number; sendLimitHour?: number | null; sendLimitDay?: number | null; webmailOnly?: boolean }; ctx: Ctx }) => {
      const scope = await scopeOf(ctx);
      const m = await mailbox(input.id, scope);
      const limits = input.sendLimitHour !== undefined || input.sendLimitDay !== undefined;
      if (limits && scope.userId !== null) err("FORBIDDEN", "MAIL_ADMIN_ONLY");
      const set: Partial<MailboxRow> = {};
      if (input.sendLimitHour !== undefined) set.sendLimitHour = input.sendLimitHour;
      if (input.sendLimitDay !== undefined) set.sendLimitDay = input.sendLimitDay;
      if (input.webmailOnly !== undefined) set.webmailOnly = input.webmailOnly;
      if (Object.keys(set).length) await getDb().update(schema.mailMailboxes).set(set).where(eq(schema.mailMailboxes.id, m.id));
      await log(ctx, scope, "mailbox.security", { id: m.id, address: m.address, ...set }, m.domainId);
      if (limits) await tryPush("ratelimits", () => pushRateLimits());
      return refresh(m.id, scope);
    },
    resetTotp: async ({ input, ctx }: { input: { id: number }; ctx: Ctx }) => {
      const scope = await scopeOf(ctx);
      const m = await mailbox(input.id, scope);
      await getDb().update(schema.mailMailboxes).set({ totpSecretEnc: null, totpEnabledAt: null }).where(eq(schema.mailMailboxes.id, m.id));
      await log(ctx, scope, "mailbox.reset_totp", { id: m.id, address: m.address }, m.domainId);
      return refresh(m.id, scope);
    },
    createAppPassword: async ({ input, ctx }: { input: { mailboxId: number; name: string }; ctx: Ctx }) => {
      const scope = await scopeOf(ctx);
      const m = await mailbox(input.mailboxId, scope);
      const r = await createAppPassword(m.id, input.name);
      await log(ctx, scope, "mailbox.app_password.create", { id: m.id, address: m.address, appPasswordId: r.appPassword.id, name: input.name }, m.domainId);
      return r;
    },
    revokeAppPassword: async ({ input, ctx }: { input: { id: number }; ctx: Ctx }) => {
      const scope = await scopeOf(ctx);
      let domainId: number | undefined;
      const r = await revokeAppPassword(input.id, async (mid) => {
        try {
          domainId = (await mailbox(mid, scope)).domainId;
          return true;
        } catch {
          return false;
        }
      });
      await log(ctx, scope, "mailbox.app_password.revoke", { id: r.mailboxId, appPasswordId: input.id, name: r.name }, domainId);
      return ok;
    },
  };
}

const ADMIN_SCOPE = async (): Promise<Scope> => ADMIN;
const CUSTOMER_SCOPE = customerScope;

const toBlock = (b: typeof schema.mailIpBlocks.$inferSelect, now = Date.now()): MailIpBlock => ({
  id: b.id,
  ip: b.ip,
  reason: b.reason === "manual" ? "manual" : "bruteforce",
  level: b.level,
  failures: b.failures,
  services: b.services,
  usernames: b.usernames,
  note: b.note,
  createdAt: b.createdAt,
  expiresAt: b.expiresAt,
  liftedAt: b.liftedAt,
  active: !b.liftedAt && b.expiresAt.getTime() > now,
});

async function relayDaemonCall<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (e) {
    if (e instanceof DaemonHttpError && e.status === 400) err("BAD_REQUEST", "MAIL_RELAY_INVALID");
    if (e instanceof DaemonHttpError && e.code === "mail_not_configured") err("PRECONDITION_FAILED", "MAIL_NOT_CONFIGURED");
    throw toTrpcError(e);
  }
}

const adminMailbox = mailboxProcedures(ADMIN_SCOPE);

export const securityAdmin: Pick<MailImpl, "security" | "mailboxSecurity" | "relay"> = {
  security: {
    settings: async () => securitySettings(),
    updateSettings: async ({ input, ctx }) => {
      const before = await securitySettings();
      const s = await saveSecuritySettings(input);
      await logActivity({ action: "admin.mail.security.settings", userId: ctx.session?.userId ?? null, ip: ctx.ip, ctx, metadata: { before, after: s } });
      await tryPush("ratelimits", () => pushRateLimits());
      if (JSON.stringify([before.postscreenAllow, before.postscreenDeny]) !== JSON.stringify([s.postscreenAllow, s.postscreenDeny])) await tryPush("postscreen", () => pushPostscreen());
      return s;
    },
    sendHits: async ({ input }) => {
      const rows = await getDb().select().from(schema.mailSendLimitHits).orderBy(desc(schema.mailSendLimitHits.at), desc(schema.mailSendLimitHits.id)).limit(input.limit);
      return rows.map(toHit);
    },
    blockedSenders: async () => {
      const rows = await getDb()
        .select({ id: schema.mailMailboxes.id, domainId: schema.mailMailboxes.domainId, address: schema.mailMailboxes.address, at: schema.mailMailboxes.sendBlockedAt, reason: schema.mailMailboxes.sendBlockedReason })
        .from(schema.mailMailboxes)
        .where(isNotNull(schema.mailMailboxes.sendBlockedAt))
        .orderBy(desc(schema.mailMailboxes.sendBlockedAt));
      return rows.map((r) => ({ mailboxId: r.id, domainId: r.domainId, address: r.address, blockedAt: r.at!, reason: r.reason }));
    },
    authFailures: async () => {
      const s = await securitySettings();
      const since = new Date(Date.now() - DAY);
      const rows = await getDb()
        .select({ ip: schema.mailAuthFailures.ip, n: sql<number>`sum(${schema.mailAuthFailures.attempts})::int`, services: sql<string[]>`array_agg(distinct ${schema.mailAuthFailures.service})`, last: sql<Date>`max(${schema.mailAuthFailures.at})` })
        .from(schema.mailAuthFailures)
        .where(gte(schema.mailAuthFailures.at, since))
        .groupBy(schema.mailAuthFailures.ip)
        .orderBy(desc(sql`sum(${schema.mailAuthFailures.attempts})`))
        .limit(100);
      const ips = rows.map((r) => r.ip);
      const blocked = ips.length
        ? new Set((await getDb().select({ ip: schema.mailIpBlocks.ip }).from(schema.mailIpBlocks).where(and(inArray(schema.mailIpBlocks.ip, ips), isNull(schema.mailIpBlocks.liftedAt), gt(schema.mailIpBlocks.expiresAt, new Date())))).map((r) => r.ip))
        : new Set<string>();
      return rows.map((r) => ({ ip: r.ip, failures: Number(r.n), services: [...(r.services ?? [])].sort(), lastAt: new Date(r.last), blocked: blocked.has(r.ip), protected: isProtectedIp(r.ip, s) }));
    },
    ipBlocks: {
      list: async ({ input }) => {
        const now = new Date();
        const rows = await getDb()
          .select()
          .from(schema.mailIpBlocks)
          .where(input.status === "active" ? and(isNull(schema.mailIpBlocks.liftedAt), gt(schema.mailIpBlocks.expiresAt, now)) : undefined)
          .orderBy(desc(schema.mailIpBlocks.createdAt), desc(schema.mailIpBlocks.id))
          .limit(input.limit);
        return rows.map((b) => toBlock(b, now.getTime()));
      },
      add: async ({ input, ctx }) => {
        const ip = normalizeIp(input.ip);
        if (!ip) err("BAD_REQUEST", "MAIL_INVALID_CIDR");
        if (isProtectedIp(ip!, await securitySettings())) err("BAD_REQUEST", "MAIL_IP_PROTECTED");
        const now = new Date();
        const [r] = await getDb()
          .insert(schema.mailIpBlocks)
          .values({ ip: ip!, reason: "manual", level: 1, failures: 0, note: input.note, createdAt: now, expiresAt: new Date(now.getTime() + input.minutes * 60_000), createdBy: ctx.session?.userId ?? null })
          .returning();
        await logActivity({ action: "admin.mail.security.ip_block", userId: ctx.session?.userId ?? null, ip: ctx.ip, ctx, metadata: { blockedIp: ip, minutes: input.minutes, note: input.note } });
        return toBlock(r!);
      },
      lift: async ({ input, ctx }) => {
        const [b] = await getDb().select().from(schema.mailIpBlocks).where(eq(schema.mailIpBlocks.id, input.id));
        if (!b) err("NOT_FOUND", "MAIL_IP_BLOCK_NOT_FOUND");
        const now = new Date();
        // Ook andere lopende blokkades van hetzelfde IP (er is er normaal één).
        await getDb()
          .update(schema.mailIpBlocks)
          .set({ liftedAt: now, liftedBy: ctx.session?.userId ?? null })
          .where(and(eq(schema.mailIpBlocks.ip, b!.ip), isNull(schema.mailIpBlocks.liftedAt), gt(schema.mailIpBlocks.expiresAt, now)));
        await logActivity({ action: "admin.mail.security.ip_unblock", userId: ctx.session?.userId ?? null, ip: ctx.ip, ctx, metadata: { blockedIp: b!.ip, id: b!.id } });
        return ok;
      },
    },
    customerLimits: async ({ input }) => {
      const [r] = await getDb().select({ h: schema.mailCustomerLimits.sendLimitHour, d: schema.mailCustomerLimits.sendLimitDay }).from(schema.mailCustomerLimits).where(eq(schema.mailCustomerLimits.userId, input.userId));
      return { userId: input.userId, sendLimitHour: r?.h ?? null, sendLimitDay: r?.d ?? null };
    },
    setCustomerLimits: async ({ input, ctx }) => {
      const [u] = await getDb().select({ id: schema.users.id }).from(schema.users).where(eq(schema.users.id, input.userId));
      if (!u) err("NOT_FOUND", "USER_NOT_FOUND");
      if (input.sendLimitHour === null && input.sendLimitDay === null) await getDb().delete(schema.mailCustomerLimits).where(eq(schema.mailCustomerLimits.userId, input.userId));
      else {
        const v = { sendLimitHour: input.sendLimitHour, sendLimitDay: input.sendLimitDay, updatedAt: new Date() };
        await getDb().insert(schema.mailCustomerLimits).values({ userId: input.userId, ...v }).onConflictDoUpdate({ target: schema.mailCustomerLimits.userId, set: v });
      }
      await logActivity({ action: "admin.mail.security.customer_limits", userId: ctx.session?.userId ?? null, ip: ctx.ip, ctx, metadata: { ...input } });
      await tryPush("ratelimits", () => pushRateLimits());
      return input;
    },
  },
  mailboxSecurity: {
    ...adminMailbox,
    unblockSending: async ({ input, ctx }) => {
      const m = await mailbox(input.id, { userId: null });
      await getDb().update(schema.mailMailboxes).set({ sendBlockedAt: null, sendBlockedReason: null }).where(eq(schema.mailMailboxes.id, m.id));
      await log(ctx, { userId: null }, "mailbox.unblock_sending", { id: m.id, address: m.address, reason: m.sendBlockedReason }, m.domainId);
      return mailboxSecurityView(await mailbox(m.id, { userId: null }));
    },
    blockSending: async ({ input, ctx }) => {
      const m = await mailbox(input.id, { userId: null });
      await getDb().update(schema.mailMailboxes).set({ sendBlockedAt: new Date(), sendBlockedReason: input.reason ? `manual: ${input.reason}` : "manual" }).where(eq(schema.mailMailboxes.id, m.id));
      await log(ctx, { userId: null }, "mailbox.block_sending", { id: m.id, address: m.address, reason: input.reason }, m.domainId);
      return mailboxSecurityView(await mailbox(m.id, { userId: null }));
    },
  },
  relay: {
    get: async () => relayView(await storedRelay()),
    update: async ({ input, ctx }) => {
      const cur = await storedRelay();
      const passwordEnc = input.password === null ? cur.passwordEnc : input.password === "" ? null : encrypt(input.password);
      if (input.enabled && !input.host) err("BAD_REQUEST", "MAIL_RELAY_INVALID");
      if (input.username && !passwordEnc) err("PRECONDITION_FAILED", "MAIL_RELAY_PASSWORD_REQUIRED");
      const next: StoredRelay = { ...cur, enabled: input.enabled, host: input.host, port: input.port, security: input.security, username: input.username, passwordEnc: input.username ? passwordEnc : null, updatedAt: new Date().toISOString() };
      await writeSetting(RELAY_KEY, next);
      await logActivity({
        action: "admin.mail.relay.update",
        userId: ctx.session?.userId ?? null,
        ip: ctx.ip,
        ctx,
        metadata: { enabled: next.enabled, host: next.host, port: next.port, security: next.security, username: next.username, passwordChanged: input.password !== null },
      });
      if (getEnv().MAIL_HOSTNAME) {
        try {
          await pushRelay();
        } catch (e) {
          if (e instanceof DaemonHttpError && e.status === 400) err("BAD_REQUEST", "MAIL_RELAY_INVALID");
          // Mailstack uit of daemon weg: opgeslagen, applyError staat in de instelling; het uur-tick probeert opnieuw.
        }
      }
      return relayView(await storedRelay());
    },
    test: async ({ input }) => {
      const cur = await storedRelay();
      if (!input.host) err("BAD_REQUEST", "MAIL_RELAY_INVALID");
      const password = input.password === null ? decOrEmpty(cur.passwordEnc) : input.password;
      if (input.username && !password) err("PRECONDITION_FAILED", "MAIL_RELAY_PASSWORD_REQUIRED");
      const d = await securityDaemon();
      const r = await relayDaemonCall(() => d.testRelay({ host: input.host, port: input.port, security: input.security, username: input.username, password: input.username ? password : "" }));
      const res: MailRelayTestResult = { ok: r.ok, stage: r.stage, error: r.error || null };
      return res;
    },
  },
};

export const securityCustomer: Pick<MyMailImpl, "mailboxSecurity"> = {
  mailboxSecurity: mailboxProcedures(CUSTOMER_SCOPE),
};
