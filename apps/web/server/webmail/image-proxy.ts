/**
 * Afbeeldingsproxy voor externe afbeeldingen in mail (`/api/webmail/image-proxy?url=`), tegen SSRF:
 * - alleen http(s) op poort 80/443/8080/8443, geen gebruikersnaam/wachtwoord in de URL;
 * - de hostnaam wordt opgezocht en ELK adres moet publiek zijn (geen loopback, privé, link-local, CGNAT, multicast,
 *   documentatie, IPv4-in-IPv6 naar zo'n adres, …); de verbinding gaat daarna vast naar dat gecontroleerde IP
 *   (geen tweede DNS-lookup, dus geen DNS-rebinding); redirects (max. 3) worden opnieuw gecontroleerd;
 * - geen cookies, referrer of andere headers van de gebruiker; timeouts; max. 10 MB; alleen image/* (geen SVG).
 */
import { lookup as dnsLookup } from "node:dns/promises";
import { request as httpRequest, type IncomingMessage } from "node:http";
import { request as httpsRequest } from "node:https";
import { BlockList, isIP, type LookupFunction } from "node:net";

export const IMAGE_MAX_BYTES = 10 * 1024 * 1024;
export const IMAGE_TIMEOUT_MS = 10_000;
const MAX_REDIRECTS = 3;
const ALLOWED_PORTS = new Set([80, 443, 8080, 8443]);
const ALLOWED_TYPES = /^image\/(png|jpe?g|gif|webp|avif|bmp|x-icon|vnd\.microsoft\.icon)$/;

// Twee lijsten: BlockList laat IPv4-adressen ook tegen IPv4-mapped IPv6-regels (::ffff:0:0/96) matchen.
const blocked4 = new BlockList();
const blocked6 = new BlockList();
for (const [net, prefix] of [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16], ["172.16.0.0", 12],
  ["192.0.0.0", 24], ["192.0.2.0", 24], ["192.88.99.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15], ["198.51.100.0", 24],
  ["203.0.113.0", 24], ["224.0.0.0", 4], ["240.0.0.0", 4],
] as const) blocked4.addSubnet(net, prefix, "ipv4");
for (const [net, prefix] of [
  ["::", 128], ["::1", 128], ["::ffff:0:0", 96], ["64:ff9b::", 96], ["64:ff9b:1::", 48], ["100::", 64], ["2001::", 23], ["2001:db8::", 32],
  ["2002::", 16], ["fc00::", 7], ["fe80::", 10], ["fec0::", 10], ["ff00::", 8],
] as const) blocked6.addSubnet(net, prefix, "ipv6");

/** true als het adres NIET publiek is (ook ongeldige adressen). */
export function isPrivateAddress(ip: string): boolean {
  const fam = isIP(ip);
  if (fam === 4) return blocked4.check(ip, "ipv4");
  if (fam === 6) {
    const lower = ip.toLowerCase();
    // IPv4-mapped/-compatible in puntnotatie (::ffff:a.b.c.d, ::a.b.c.d): altijd weigeren (een echte mailafbeelding
    // heeft dat nooit nodig); de hexvorm valt onder ::ffff:0:0/96 hieronder.
    if (/^::(?:ffff:)?\d+\.\d+\.\d+\.\d+$/.test(lower)) return true;
    return blocked6.check(lower, "ipv6");
  }
  return true;
}

export class ImageProxyError extends Error {
  constructor(readonly status: number, readonly reason: string) {
    super(reason);
  }
}

/** Testhaken: een eigen resolver, en (alleen tests) waarheen een gecontroleerd IP echt verbindt. */
export const imageProxyHooks: {
  resolve: (host: string) => Promise<string[]>;
  connectTo: ((ip: string, port: number) => { host: string; port: number }) | null;
} = {
  resolve: async (host) => (await dnsLookup(host, { all: true, verbatim: true })).map((a) => a.address),
  connectTo: null,
};

export function parseImageUrl(raw: string): URL {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new ImageProxyError(400, "invalid_url");
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") throw new ImageProxyError(400, "invalid_scheme");
  if (u.username || u.password) throw new ImageProxyError(400, "credentials_in_url");
  const port = u.port ? Number(u.port) : u.protocol === "https:" ? 443 : 80;
  if (!ALLOWED_PORTS.has(port)) throw new ImageProxyError(400, "port_not_allowed");
  if (raw.length > 4096) throw new ImageProxyError(400, "url_too_long");
  return u;
}

/** Zoekt de host op; gooit als er geen adres is of als één adres niet publiek is. */
export async function resolvePublic(hostname: string): Promise<string> {
  const host = hostname.replace(/^\[|\]$/g, "");
  if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".internal") || host.endsWith(".local")) throw new ImageProxyError(403, "blocked_host");
  let ips: string[];
  if (isIP(host)) ips = [host];
  else {
    try {
      ips = await imageProxyHooks.resolve(host);
    } catch {
      throw new ImageProxyError(502, "dns_failed");
    }
  }
  if (!ips.length) throw new ImageProxyError(502, "dns_failed");
  if (ips.some(isPrivateAddress)) throw new ImageProxyError(403, "blocked_address");
  return ips[0]!;
}

function once(u: URL, ip: string, signal: AbortSignal): Promise<IncomingMessage> {
  const https = u.protocol === "https:";
  const port = u.port ? Number(u.port) : https ? 443 : 80;
  const target = imageProxyHooks.connectTo?.(ip, port) ?? { host: ip, port };
  return new Promise((resolve, reject) => {
    const req = (https ? httpsRequest : httpRequest)(
      {
        host: u.hostname.replace(/^\[|\]$/g, ""),
        port: target.port,
        path: `${u.pathname}${u.search}`,
        method: "GET",
        // Vast naar het gecontroleerde adres; SNI/certificaat blijven op de hostnaam.
        lookup: ((_h, opts, cb) => {
          const fam = isIP(target.host) || 4;
          if ((opts as { all?: boolean })?.all) (cb as unknown as (e: null, a: Array<{ address: string; family: number }>) => void)(null, [{ address: target.host, family: fam }]);
          else cb(null, target.host, fam);
        }) as LookupFunction,
        headers: { host: u.host, "user-agent": "Mozilla/5.0 (compatible; Harbor-Webmail-ImageProxy/1.0)", accept: "image/avif,image/webp,image/png,image/jpeg,image/gif,image/*;q=0.8" },
        signal,
        timeout: IMAGE_TIMEOUT_MS,
      },
      resolve,
    );
    req.on("timeout", () => req.destroy(new ImageProxyError(504, "timeout")));
    req.on("error", (e) => reject(e instanceof ImageProxyError ? e : new ImageProxyError(502, "fetch_failed")));
    req.end();
  });
}

export interface ProxiedImage {
  contentType: string;
  body: Buffer;
}

/** Haalt de afbeelding op met alle controles hierboven. */
export async function fetchImage(raw: string): Promise<ProxiedImage> {
  const signal = AbortSignal.timeout(IMAGE_TIMEOUT_MS * 2);
  let u = parseImageUrl(raw);
  for (let hop = 0; ; hop++) {
    const ip = await resolvePublic(u.hostname);
    const res = await once(u, ip, signal);
    const status = res.statusCode ?? 0;
    if (status >= 300 && status < 400 && res.headers.location) {
      res.resume();
      if (hop >= MAX_REDIRECTS) throw new ImageProxyError(502, "too_many_redirects");
      u = parseImageUrl(new URL(res.headers.location, u).toString());
      continue;
    }
    if (status !== 200) {
      res.resume();
      throw new ImageProxyError(502, `upstream_${status}`);
    }
    const type = String(res.headers["content-type"] ?? "").split(";")[0]!.trim().toLowerCase();
    if (!ALLOWED_TYPES.test(type)) {
      res.destroy();
      throw new ImageProxyError(415, "not_an_image");
    }
    if (Number(res.headers["content-length"] ?? 0) > IMAGE_MAX_BYTES) {
      res.destroy();
      throw new ImageProxyError(413, "too_large");
    }
    const chunks: Buffer[] = [];
    let n = 0;
    try {
      for await (const c of res) {
        n += (c as Buffer).length;
        if (n > IMAGE_MAX_BYTES) {
          res.destroy();
          throw new ImageProxyError(413, "too_large");
        }
        chunks.push(c as Buffer);
      }
    } catch (e) {
      throw e instanceof ImageProxyError ? e : new ImageProxyError(502, "fetch_failed");
    }
    return { contentType: type, body: Buffer.concat(chunks) };
  }
}
