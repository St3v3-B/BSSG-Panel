/**
 * Web Push (PWA) zonder externe dienst of bibliotheek:
 * - VAPID (RFC 8292): het panel maakt bij het eerste gebruik een P-256-sleutelpaar en bewaart de privésleutel
 *   versleuteld in `settings` (`vapid_keys_enc`). Elke push draagt een ES256-JWT (aud = origin van de pushdienst, 12 uur).
 * - Versleuteling (RFC 8291, aes128gcm): per bericht een tijdelijke ECDH-sleutel, salt en één record.
 *
 * Eindpunten zijn capability-URL's van de pushdienst van de browser. Om het panel geen willekeurige URL's te laten
 * aanroepen (SSRF) staan alleen https-eindpunten van bekende pushdiensten toe (PUSH_SERVICE_SUFFIXES).
 * Bezorgen: 404/410 = abonnement weg (rij verwijderd), andere fouten tellen op; na MAX_FAILURES weg.
 */
import { createECDH, createPrivateKey, generateKeyPairSync, hkdfSync, randomBytes, sign, createCipheriv, type KeyObject } from "node:crypto";
import type { PushConfig, PushDevice, PushSubscriptionInput } from "@panel/api";
import { TRPCError } from "@trpc/server";
import { and, eq, inArray, sql } from "drizzle-orm";
import { getDb, schema } from "./db";
import { getEnv } from "./env";
import { decrypt, encrypt, sha256 } from "./lib/crypto";

export const VAPID_KEY = "vapid_keys_enc";
export const MAX_DEVICES = 20;
export const MAX_FAILURES = 5;
const TTL_SECONDS = 24 * 3600;

/** Hosts (en subdomeinen) van de pushdiensten van de gangbare browsers. */
export const PUSH_SERVICE_SUFFIXES = [
  "fcm.googleapis.com", // Chrome, Edge (Android), Opera, Brave, Samsung
  "android.googleapis.com",
  "push.services.mozilla.com", // Firefox
  "push.apple.com", // Safari (web.push.apple.com)
  "notify.windows.com", // Edge (Windows, WNS)
];

/** Testhaakjes: eigen fetch en extra toegestane hosts. */
export const pushTransport: { fetch: typeof fetch; extraHosts: string[] } = { fetch: (...a) => fetch(...a), extraHosts: [] };

export function allowedEndpoint(endpoint: string): boolean {
  let u: URL;
  try {
    u = new URL(endpoint);
  } catch {
    return false;
  }
  if (u.protocol !== "https:" || u.username || u.password || (u.port && u.port !== "443")) return false;
  const h = u.hostname.toLowerCase();
  if (pushTransport.extraHosts.includes(h)) return true;
  return PUSH_SERVICE_SUFFIXES.some((s) => h === s || h.endsWith(`.${s}`));
}

const b64u = (b: Buffer | Uint8Array) => Buffer.from(b).toString("base64url");
const unb64u = (s: string) => Buffer.from(s, "base64url");

// ---------- VAPID ----------

interface Vapid {
  publicKey: string; // base64url, 65 bytes (0x04 || x || y)
  privateKey: KeyObject;
}
const g = globalThis as unknown as { __panelVapid?: Vapid | null };

/** Alleen tests. */
export function resetVapidCache(): void {
  g.__panelVapid = null;
}

export async function getVapid(): Promise<Vapid> {
  if (g.__panelVapid) return g.__panelVapid;
  const db = getDb();
  const load = async () => {
    const [r] = await db.select().from(schema.settings).where(eq(schema.settings.key, VAPID_KEY));
    if (typeof r?.value !== "string") return null;
    const jwk = JSON.parse(decrypt(r.value)) as { kty: "EC"; crv: "P-256"; x: string; y: string; d: string };
    return { publicKey: b64u(Buffer.concat([Buffer.from([4]), unb64u(jwk.x), unb64u(jwk.y)])), privateKey: createPrivateKey({ key: jwk, format: "jwk" }) };
  };
  let v = await load();
  if (!v) {
    const { privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
    const jwk = privateKey.export({ format: "jwk" });
    // Twee processen tegelijk: de eerste wint, de ander leest diens sleutel.
    await db.insert(schema.settings).values({ key: VAPID_KEY, value: encrypt(JSON.stringify(jwk)) }).onConflictDoNothing();
    v = await load();
  }
  g.__panelVapid = v!;
  return v!;
}

function vapidJwt(audience: string, v: Vapid, now = Date.now()): string {
  const header = b64u(Buffer.from(JSON.stringify({ typ: "JWT", alg: "ES256" })));
  const sub = getEnv().PANEL_PUBLIC_URL.startsWith("https://") ? getEnv().PANEL_PUBLIC_URL : "mailto:push@panel.invalid";
  const claims = b64u(Buffer.from(JSON.stringify({ aud: audience, exp: Math.floor(now / 1000) + 12 * 3600, sub })));
  const sig = sign("sha256", Buffer.from(`${header}.${claims}`), { key: v.privateKey, dsaEncoding: "ieee-p1363" });
  return `${header}.${claims}.${b64u(sig)}`;
}

// ---------- versleuteling (RFC 8291) ----------

/** Versleutelt `plaintext` voor een abonnement: body voor `Content-Encoding: aes128gcm`. */
export function encryptPayload(plaintext: Buffer, p256dh: string, auth: string, salt: Buffer = randomBytes(16)): Buffer {
  const uaPublic = unb64u(p256dh);
  const authSecret = unb64u(auth);
  if (uaPublic.length !== 65 || uaPublic[0] !== 4 || authSecret.length !== 16) throw new Error("invalid subscription keys");
  const ecdh = createECDH("prime256v1");
  const asPublic = ecdh.generateKeys();
  const shared = ecdh.computeSecret(uaPublic);
  const keyInfo = Buffer.concat([Buffer.from("WebPush: info\0"), uaPublic, asPublic]);
  const ikm = Buffer.from(hkdfSync("sha256", shared, authSecret, keyInfo, 32));
  const cek = Buffer.from(hkdfSync("sha256", ikm, salt, Buffer.from("Content-Encoding: aes128gcm\0"), 16));
  const nonce = Buffer.from(hkdfSync("sha256", ikm, salt, Buffer.from("Content-Encoding: nonce\0"), 12));
  const cipher = createCipheriv("aes-128-gcm", cek, nonce);
  // Eén record: data || 0x02 (laatste record, geen opvulling).
  const body = Buffer.concat([cipher.update(Buffer.concat([plaintext, Buffer.from([2])])), cipher.final(), cipher.getAuthTag()]);
  const header = Buffer.alloc(16 + 4 + 1);
  salt.copy(header, 0);
  header.writeUInt32BE(4096, 16);
  header.writeUInt8(asPublic.length, 20);
  return Buffer.concat([header, asPublic, body]);
}

// ---------- bezorgen ----------

export interface PushMessage {
  title: string;
  body: string;
  /** Pad in het panel (wordt geopend bij een klik). */
  link: string | null;
  /** Gelijke tag vervangt een eerdere melding op het apparaat. */
  tag?: string;
  level?: "info" | "success" | "warning" | "error";
}

type SubRow = typeof schema.pushSubscriptions.$inferSelect;

/** Eén push; geeft ok of de reden. Werkt de rij bij (laatst gebruikt / fout / verwijderd). */
export async function sendOne(row: SubRow, msg: PushMessage): Promise<{ ok: boolean; error: string | null }> {
  const db = getDb();
  let endpoint: string;
  try {
    endpoint = decrypt(row.endpointEnc);
  } catch {
    await db.delete(schema.pushSubscriptions).where(eq(schema.pushSubscriptions.id, row.id));
    return { ok: false, error: "undecryptable" };
  }
  if (!allowedEndpoint(endpoint)) {
    await db.delete(schema.pushSubscriptions).where(eq(schema.pushSubscriptions.id, row.id));
    return { ok: false, error: "endpoint not allowed" };
  }
  let error: string | null = null;
  let gone = false;
  try {
    const v = await getVapid();
    const payload = Buffer.from(JSON.stringify({ title: msg.title, body: msg.body.slice(0, 500), link: msg.link, tag: msg.tag ?? null, level: msg.level ?? "info" }));
    const res = await pushTransport.fetch(endpoint, {
      method: "POST",
      redirect: "manual",
      signal: AbortSignal.timeout(10_000),
      headers: {
        authorization: `vapid t=${vapidJwt(new URL(endpoint).origin, v)}, k=${v.publicKey}`,
        "content-encoding": "aes128gcm",
        "content-type": "application/octet-stream",
        ttl: String(TTL_SECONDS),
        urgency: msg.level === "error" || msg.level === "warning" ? "high" : "normal",
        ...(msg.tag ? { topic: sha256(msg.tag).slice(0, 32) } : {}),
      },
      body: new Uint8Array(encryptPayload(payload, row.p256dh, row.auth)),
    });
    if (res.status === 404 || res.status === 410) gone = true;
    else if (res.status < 200 || res.status >= 300) error = `HTTP ${res.status}`;
    await res.body?.cancel().catch(() => {});
  } catch (e) {
    error = ((e as Error).message ?? String(e)).slice(0, 200);
  }
  if (gone || (error && row.failures + 1 >= MAX_FAILURES)) {
    await db.delete(schema.pushSubscriptions).where(eq(schema.pushSubscriptions.id, row.id));
    return { ok: false, error: gone ? "subscription expired" : error };
  }
  if (error) await db.update(schema.pushSubscriptions).set({ failures: sql`${schema.pushSubscriptions.failures} + 1`, lastError: error }).where(eq(schema.pushSubscriptions.id, row.id));
  else await db.update(schema.pushSubscriptions).set({ failures: 0, lastError: null, lastUsedAt: new Date() }).where(eq(schema.pushSubscriptions.id, row.id));
  return { ok: !error, error };
}

/** Naar alle apparaten van deze gebruikers. Gooit nooit. */
export async function pushToUsers(userIds: number[], msg: PushMessage): Promise<{ sent: number; failed: number }> {
  if (!userIds.length) return { sent: 0, failed: 0 };
  try {
    const rows = await getDb().select().from(schema.pushSubscriptions).where(inArray(schema.pushSubscriptions.userId, [...new Set(userIds)]));
    const out = await Promise.all(rows.map((r) => sendOne(r, msg).catch((e) => ({ ok: false, error: String(e) }))));
    return { sent: out.filter((x) => x.ok).length, failed: out.filter((x) => !x.ok).length };
  } catch (e) {
    console.error("[push]", e);
    return { sent: 0, failed: 0 };
  }
}

// ---------- beheer (account.push) ----------

const toDevice = (r: SubRow): PushDevice => ({ id: r.id, name: r.name, service: r.service, createdAt: r.createdAt, lastUsedAt: r.lastUsedAt, lastError: r.lastError });

/** Korte apparaatnaam uit de user-agent ("Firefox op Linux"). */
export function deviceName(ua: string | null): string {
  if (!ua) return "Browser";
  const browser = /Edg\//.test(ua) ? "Edge" : /OPR\//.test(ua) ? "Opera" : /Firefox\//.test(ua) ? "Firefox" : /Chrome\//.test(ua) ? "Chrome" : /Safari\//.test(ua) ? "Safari" : "Browser";
  const os = /Android/.test(ua) ? "Android" : /iPhone|iPad|iOS/.test(ua) ? "iOS" : /Windows/.test(ua) ? "Windows" : /Mac OS X|Macintosh/.test(ua) ? "macOS" : /Linux/.test(ua) ? "Linux" : null;
  return os ? `${browser} · ${os}` : browser;
}

export async function pushConfig(userId: number): Promise<PushConfig> {
  const [v, rows] = await Promise.all([getVapid(), getDb().select().from(schema.pushSubscriptions).where(eq(schema.pushSubscriptions.userId, userId)).orderBy(schema.pushSubscriptions.id)]);
  return { publicKey: v.publicKey, devices: rows.map(toDevice) };
}

export async function subscribe(userId: number, input: PushSubscriptionInput, userAgent: string | null): Promise<PushDevice> {
  if (!allowedEndpoint(input.endpoint)) throw new TRPCError({ code: "BAD_REQUEST", message: "PUSH_ENDPOINT_NOT_ALLOWED" });
  const key = unb64u(input.keys.p256dh);
  if (key.length !== 65 || key[0] !== 4 || unb64u(input.keys.auth).length !== 16) throw new TRPCError({ code: "BAD_REQUEST", message: "INVALID_PUSH_KEYS" });
  const db = getDb();
  const hash = sha256(input.endpoint);
  const name = (input.name?.trim() || deviceName(userAgent)).slice(0, 100);
  const [existing] = await db.select().from(schema.pushSubscriptions).where(eq(schema.pushSubscriptions.endpointHash, hash));
  if (!existing) {
    const [{ n }] = (await db.select({ n: sql<number>`count(*)::int` }).from(schema.pushSubscriptions).where(eq(schema.pushSubscriptions.userId, userId))) as [{ n: number }];
    if (n >= MAX_DEVICES) throw new TRPCError({ code: "CONFLICT", message: "TOO_MANY_DEVICES" });
  }
  const values = { userId, endpointEnc: encrypt(input.endpoint), endpointHash: hash, service: new URL(input.endpoint).hostname, p256dh: input.keys.p256dh, auth: input.keys.auth, name, failures: 0, lastError: null };
  // Zelfde eindpunt: bijwerken (ook als het van een andere gebruiker was: dezelfde browser, nu iemand anders ingelogd).
  const [row] = await db.insert(schema.pushSubscriptions).values(values).onConflictDoUpdate({ target: schema.pushSubscriptions.endpointHash, set: values }).returning();
  return toDevice(row!);
}

export async function unsubscribe(userId: number, by: { id?: number; endpoint?: string }): Promise<void> {
  const conds = [eq(schema.pushSubscriptions.userId, userId)];
  if (by.id !== undefined) conds.push(eq(schema.pushSubscriptions.id, by.id));
  else if (by.endpoint) conds.push(eq(schema.pushSubscriptions.endpointHash, sha256(by.endpoint)));
  else return;
  await getDb().delete(schema.pushSubscriptions).where(and(...conds));
}
