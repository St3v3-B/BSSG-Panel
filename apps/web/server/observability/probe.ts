/**
 * Uptime-probe vanaf het panel: HTTP(S), TCP of Minecraft-server-list-ping. Tegen SSRF: de host komt altijd uit
 * een domein of allocation van de server zelf (./uptime), wordt hier opgezocht en ELK adres moet publiek zijn
 * (zelfde lijst als de afbeeldingsproxy); de verbinding gaat vast naar het gecontroleerde IP (geen tweede lookup,
 * dus geen DNS-rebinding). Geen redirects, geen cookies of headers van gebruikers.
 */
import { lookup as dnsLookup } from "node:dns/promises";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { connect, isIP, type LookupFunction } from "node:net";
import { isPrivateAddress } from "../webmail/image-proxy";

export type ProbeKind = "http" | "https" | "tcp" | "minecraft";
export interface ProbeResult {
  ok: boolean;
  latencyMs: number;
  error: string | null;
  statusCode?: number;
}

/** Testhaken: resolver en (alleen tests) loopback/privé toestaan. */
export const probeHooks: { resolve: (host: string) => Promise<string[]>; allowPrivate: boolean } = {
  resolve: async (host) => (await dnsLookup(host, { all: true, verbatim: true })).map((a) => a.address),
  allowPrivate: false,
};

export class ProbeBlocked extends Error {}

export async function resolveTarget(hostname: string): Promise<string> {
  const host = hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (!probeHooks.allowPrivate && (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".internal") || host.endsWith(".local"))) throw new ProbeBlocked("blocked host");
  let ips: string[];
  if (isIP(host)) ips = [host];
  else {
    try {
      ips = await probeHooks.resolve(host);
    } catch {
      throw new Error("dns lookup failed");
    }
  }
  if (!ips.length) throw new Error("dns lookup failed");
  if (!probeHooks.allowPrivate && ips.some(isPrivateAddress)) throw new ProbeBlocked("blocked address");
  return ips[0]!;
}

const errText = (e: unknown): string => {
  const x = e as { code?: string; message?: string };
  if (x?.code === "ETIMEDOUT" || x?.message === "timeout") return "timeout";
  if (x?.code) return x.code;
  return (x?.message ?? String(e)).slice(0, 200);
};

function tcp(ip: string, port: number, timeoutMs: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const sock = connect({ host: ip, port });
    const t = setTimeout(() => sock.destroy(Object.assign(new Error("timeout"), { code: "ETIMEDOUT" })), timeoutMs);
    sock.once("connect", () => {
      clearTimeout(t);
      sock.destroy();
      resolve();
    });
    sock.once("error", (e) => {
      clearTimeout(t);
      reject(e);
    });
  });
}

// ---------- Minecraft server-list-ping ----------

function varint(n: number): Buffer {
  const out: number[] = [];
  let v = n >>> 0;
  do {
    let b = v & 0x7f;
    v >>>= 7;
    if (v) b |= 0x80;
    out.push(b);
  } while (v);
  return Buffer.from(out);
}
const packet = (id: number, payload: Buffer) => {
  const body = Buffer.concat([varint(id), payload]);
  return Buffer.concat([varint(body.length), body]);
};
function readVarint(b: Buffer, off: number): [number, number] | null {
  let v = 0;
  for (let i = 0; i < 5; i++) {
    if (off + i >= b.length) return null;
    const x = b[off + i]!;
    v |= (x & 0x7f) << (7 * i);
    if (!(x & 0x80)) return [v >>> 0, off + i + 1];
  }
  throw new Error("bad varint");
}

export function minecraftPing(ip: string, port: number, hostname: string, timeoutMs: number): Promise<{ online: number; max: number }> {
  return new Promise((resolve, reject) => {
    const sock = connect({ host: ip, port });
    let buf = Buffer.alloc(0);
    const t = setTimeout(() => sock.destroy(Object.assign(new Error("timeout"), { code: "ETIMEDOUT" })), timeoutMs);
    const done = (e: Error | null, v?: { online: number; max: number }) => {
      clearTimeout(t);
      sock.destroy();
      if (e) reject(e);
      else resolve(v!);
    };
    sock.once("connect", () => {
      const host = Buffer.from(hostname.slice(0, 255), "utf8");
      const portBuf = Buffer.alloc(2);
      portBuf.writeUInt16BE(port);
      // Handshake (protocol -1 = alleen status), daarna een statusverzoek.
      sock.write(packet(0, Buffer.concat([varint(-1), varint(host.length), host, portBuf, varint(1)])));
      sock.write(packet(0, Buffer.alloc(0)));
    });
    sock.on("data", (d: Buffer) => {
      buf = Buffer.concat([buf, d]);
      if (buf.length > 1 << 20) return done(new Error("response too large"));
      try {
        const len = readVarint(buf, 0);
        if (!len || buf.length < len[1] + len[0]) return;
        const id = readVarint(buf, len[1]);
        if (!id || id[0] !== 0) return done(new Error("bad packet"));
        const sl = readVarint(buf, id[1]);
        if (!sl) return done(new Error("bad packet"));
        const js = JSON.parse(buf.subarray(sl[1], sl[1] + sl[0]).toString("utf8")) as { players?: { online?: number; max?: number } };
        done(null, { online: Number(js.players?.online ?? 0), max: Number(js.players?.max ?? 0) });
      } catch (e) {
        done(e as Error);
      }
    });
    sock.once("error", (e) => done(e));
    sock.once("close", () => done(new Error("connection closed")));
  });
}

function http(kind: "http" | "https", hostname: string, ip: string, port: number, timeoutMs: number): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = (kind === "https" ? httpsRequest : httpRequest)(
      {
        host: hostname,
        port,
        path: "/",
        method: "GET",
        servername: isIP(hostname) ? undefined : hostname,
        lookup: ((_h, opts, cb) => {
          const fam = isIP(ip) || 4;
          if ((opts as { all?: boolean })?.all) (cb as unknown as (e: null, a: Array<{ address: string; family: number }>) => void)(null, [{ address: ip, family: fam }]);
          else cb(null, ip, fam);
        }) as LookupFunction,
        headers: { host: port === (kind === "https" ? 443 : 80) ? hostname : `${hostname}:${port}`, "user-agent": "Harbor-Panel-Uptime/1.0", accept: "*/*" },
        timeout: timeoutMs,
        agent: false,
      },
      (res) => {
        res.resume();
        res.once("end", () => resolve(res.statusCode ?? 0));
        res.once("error", reject);
        // Niet de hele body afwachten.
        setTimeout(() => {
          res.destroy();
          resolve(res.statusCode ?? 0);
        }, 200).unref();
      },
    );
    req.on("timeout", () => req.destroy(Object.assign(new Error("timeout"), { code: "ETIMEDOUT" })));
    req.on("error", reject);
    req.end();
  });
}

/** Eén probe. Gooit nooit: een fout is `ok: false` met een korte reden. */
export async function probe(kind: ProbeKind, host: string, port: number, timeoutMs = 10_000): Promise<ProbeResult> {
  let start = performance.now();
  let ip: string;
  try {
    ip = await resolveTarget(host);
  } catch (e) {
    return { ok: false, latencyMs: Math.round(performance.now() - start), error: errText(e) };
  }
  start = performance.now();
  try {
    if (kind === "tcp") await tcp(ip, port, timeoutMs);
    else if (kind === "minecraft") await minecraftPing(ip, port, host, timeoutMs);
    else {
      const code = await http(kind, host, ip, port, timeoutMs);
      const ms = Math.round(performance.now() - start);
      return code >= 500 || code === 0 ? { ok: false, latencyMs: ms, error: `HTTP ${code}`, statusCode: code } : { ok: true, latencyMs: ms, error: null, statusCode: code };
    }
    return { ok: true, latencyMs: Math.round(performance.now() - start), error: null };
  } catch (e) {
    return { ok: false, latencyMs: Math.round(performance.now() - start), error: errText(e) };
  }
}
