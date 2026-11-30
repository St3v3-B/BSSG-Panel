/**
 * Kleine DNS-client (RFC 1035) voor één ding: een SOA-vraag aan een bepaalde nameserver, over UDP of TCP, zonder
 * recursie. Gebruikt voor de controle "is poort 53 van deze nameserver van buitenaf bereikbaar" en om de serial van de
 * primaire te lezen als dns-primary geen eigen bron heeft. Geen resolver van het systeem: de vraag gaat rechtstreeks
 * naar het opgegeven IP.
 */
import { randomInt } from "node:crypto";
import { createSocket } from "node:dgram";
import { isIP, Socket } from "node:net";

export interface SoaAnswer {
  /** 0 NOERROR, 3 NXDOMAIN, 5 REFUSED, ... */
  rcode: number;
  /** Authoritative answer. */
  aa: boolean;
  /** Serial uit het SOA-record in het antwoord; null als er geen is. */
  serial: number | null;
  ms: number;
}

const RCODES: Record<number, string> = { 0: "NOERROR", 1: "FORMERR", 2: "SERVFAIL", 3: "NXDOMAIN", 4: "NOTIMP", 5: "REFUSED", 9: "NOTAUTH" };
export const rcodeName = (n: number) => RCODES[n] ?? `RCODE${n}`;

export function encodeQuery(id: number, name: string, type = 6): Buffer {
  const labels = name.replace(/\.$/, "").split(".").filter(Boolean);
  const parts: Buffer[] = [];
  const h = Buffer.alloc(12);
  h.writeUInt16BE(id, 0);
  h.writeUInt16BE(0x0000, 2); // standaardvraag, RD=0
  h.writeUInt16BE(1, 4);
  parts.push(h);
  for (const l of labels) {
    const b = Buffer.from(l, "ascii");
    if (b.length === 0 || b.length > 63) throw new Error(`invalid label in ${name}`);
    parts.push(Buffer.from([b.length]), b);
  }
  const tail = Buffer.alloc(5);
  tail.writeUInt8(0, 0);
  tail.writeUInt16BE(type, 1);
  tail.writeUInt16BE(1, 3); // IN
  parts.push(tail);
  return Buffer.concat(parts);
}

/** Slaat een (eventueel gecomprimeerde) naam over; geeft de offset erna. */
function skipName(b: Buffer, off: number): number {
  for (let guard = 0; guard < 128; guard++) {
    if (off >= b.length) throw new Error("truncated name");
    const len = b[off]!;
    if (len === 0) return off + 1;
    if ((len & 0xc0) === 0xc0) return off + 2;
    off += 1 + len;
  }
  throw new Error("name too long");
}

export function decodeSoaResponse(b: Buffer, id: number): Omit<SoaAnswer, "ms"> {
  if (b.length < 12) throw new Error("short response");
  if (b.readUInt16BE(0) !== id) throw new Error("wrong id");
  const flags = b.readUInt16BE(2);
  if (!(flags & 0x8000)) throw new Error("not a response");
  const qd = b.readUInt16BE(4);
  const an = b.readUInt16BE(6);
  let off = 12;
  for (let i = 0; i < qd; i++) off = skipName(b, off) + 4;
  let serial: number | null = null;
  for (let i = 0; i < an && off < b.length; i++) {
    off = skipName(b, off);
    const type = b.readUInt16BE(off);
    const rdlen = b.readUInt16BE(off + 8);
    const rd = off + 10;
    if (type === 6) {
      const p = skipName(b, skipName(b, rd));
      serial = b.readUInt32BE(p);
    }
    off = rd + rdlen;
  }
  return { rcode: flags & 0x0f, aa: !!(flags & 0x0400), serial };
}

export interface QueryOpts {
  port?: number;
  tcp?: boolean;
  timeoutMs?: number;
}

/** SOA-vraag voor `zone` aan `server` (IP-adres). Gooit bij een timeout of verbindingsfout. */
export async function querySoa(server: string, zone: string, opts: QueryOpts = {}): Promise<SoaAnswer> {
  const fam = isIP(server);
  if (!fam) throw new Error(`not an IP address: ${server}`);
  const port = opts.port ?? 53;
  const timeout = opts.timeoutMs ?? 3000;
  const id = randomInt(0, 0x10000);
  const q = encodeQuery(id, zone);
  const t0 = Date.now();
  const raw = opts.tcp ? await viaTcp(server, port, q, timeout) : await viaUdp(server, port, fam, q, timeout);
  return { ...decodeSoaResponse(raw, id), ms: Date.now() - t0 };
}

function viaUdp(server: string, port: number, fam: number, q: Buffer, timeout: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const s = createSocket(fam === 6 ? "udp6" : "udp4");
    const done = (e: Error | null, b?: Buffer) => {
      clearTimeout(timer);
      s.close();
      if (e) reject(e);
      else resolve(b!);
    };
    const timer = setTimeout(() => done(new Error("timeout (UDP)")), timeout);
    s.on("error", (e) => done(e));
    s.on("message", (m) => done(null, m));
    s.send(q, port, server, (e) => e && done(e));
  });
}

function viaTcp(server: string, port: number, q: Buffer, timeout: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const s = new Socket();
    let buf = Buffer.alloc(0);
    const done = (e: Error | null, b?: Buffer) => {
      clearTimeout(timer);
      s.destroy();
      if (e) reject(e);
      else resolve(b!);
    };
    const timer = setTimeout(() => done(new Error("timeout (TCP)")), timeout);
    s.on("error", (e) => done(e));
    s.on("data", (d: Buffer) => {
      buf = Buffer.concat([buf, d]);
      if (buf.length >= 2 && buf.length >= 2 + buf.readUInt16BE(0)) done(null, buf.subarray(2, 2 + buf.readUInt16BE(0)));
    });
    s.connect(port, server, () => {
      const len = Buffer.alloc(2);
      len.writeUInt16BE(q.length);
      s.write(Buffer.concat([len, q]));
    });
  });
}

// ---------- recursieve vraag aan een publieke resolver (PTR, A, AAAA met TTL) ----------

export const QTYPE = { A: 1, PTR: 12, AAAA: 28 } as const;

/** Leest een (eventueel gecomprimeerde) naam; geeft de naam (kleine letters, zonder punt) en de offset erna. */
function readName(b: Buffer, off: number): { name: string; next: number } {
  const labels: string[] = [];
  let next = -1;
  for (let guard = 0; guard < 128; guard++) {
    if (off >= b.length) throw new Error("truncated name");
    const len = b[off]!;
    if (len === 0) return { name: labels.join(".").toLowerCase(), next: next < 0 ? off + 1 : next };
    if ((len & 0xc0) === 0xc0) {
      if (next < 0) next = off + 2;
      off = ((len & 0x3f) << 8) | b[off + 1]!;
      continue;
    }
    labels.push(b.subarray(off + 1, off + 1 + len).toString("ascii"));
    off += 1 + len;
  }
  throw new Error("name too long");
}

export interface RecordAnswer {
  rcode: number;
  /** Waarden van het gevraagde type (PTR: naam; A/AAAA: adres), met de TTL zoals de resolver hem teruggeeft. */
  records: Array<{ value: string; ttl: number }>;
}

/** Antwoord op een vraag van type `type` (alleen PTR/A/AAAA worden gelezen; CNAME's in de keten worden overgeslagen). */
export function decodeRecords(b: Buffer, id: number, type: number): RecordAnswer {
  if (b.length < 12) throw new Error("short response");
  if (b.readUInt16BE(0) !== id) throw new Error("wrong id");
  const flags = b.readUInt16BE(2);
  if (!(flags & 0x8000)) throw new Error("not a response");
  const qd = b.readUInt16BE(4);
  const an = b.readUInt16BE(6);
  let off = 12;
  for (let i = 0; i < qd; i++) off = skipName(b, off) + 4;
  const records: RecordAnswer["records"] = [];
  for (let i = 0; i < an && off < b.length; i++) {
    off = skipName(b, off);
    const t = b.readUInt16BE(off);
    const ttl = b.readUInt32BE(off + 4);
    const rdlen = b.readUInt16BE(off + 8);
    const rd = off + 10;
    if (t === type && type === QTYPE.PTR) records.push({ value: readName(b, rd).name, ttl });
    else if (t === type && type === QTYPE.A && rdlen === 4) records.push({ value: [...b.subarray(rd, rd + 4)].join("."), ttl });
    else if (t === type && type === QTYPE.AAAA && rdlen === 16) {
      const parts: string[] = [];
      for (let p = 0; p < 16; p += 2) parts.push(b.readUInt16BE(rd + p).toString(16));
      records.push({ value: compressV6(parts), ttl });
    }
    off = rd + rdlen;
  }
  return { rcode: flags & 0x0f, records };
}

function compressV6(parts: string[]): string {
  // Langste reeks nullen (≥ 2) wordt "::" (RFC 5952).
  let best = -1, bestLen = 1;
  for (let i = 0; i < 8; ) {
    if (parts[i] !== "0") { i++; continue; }
    let j = i;
    while (j < 8 && parts[j] === "0") j++;
    if (j - i > bestLen) [best, bestLen] = [i, j - i];
    i = j;
  }
  if (best < 0) return parts.join(":");
  return `${parts.slice(0, best).join(":")}::${parts.slice(best + bestLen).join(":")}`;
}

/** in-addr.arpa / ip6.arpa-naam van een IP. */
export function reverseName(ip: string): string {
  if (isIP(ip) === 4) return `${ip.split(".").reverse().join(".")}.in-addr.arpa`;
  const [head = "", tail = ""] = ip.toLowerCase().split("::");
  const h = head ? head.split(":") : [];
  const t = tail ? tail.split(":") : [];
  const groups = ip.includes("::") ? [...h, ...Array(8 - h.length - t.length).fill("0"), ...t] : h;
  return `${groups.map((g) => g.padStart(4, "0")).join("").split("").reverse().join(".")}.ip6.arpa`;
}

/**
 * Recursieve vraag (RD=1) rechtstreeks aan `server` (bv. 1.1.1.1): nooit de resolver van het systeem of /etc/hosts.
 * UDP, en bij een afgekapt antwoord (TC) opnieuw over TCP.
 */
export async function queryRecords(server: string, name: string, type: number, opts: QueryOpts = {}): Promise<RecordAnswer> {
  const fam = isIP(server);
  if (!fam) throw new Error(`not an IP address: ${server}`);
  const port = opts.port ?? 53;
  const timeout = opts.timeoutMs ?? 3000;
  const id = randomInt(0, 0x10000);
  const q = encodeQuery(id, name, type);
  q.writeUInt16BE(0x0100, 2); // RD
  let raw = opts.tcp ? await viaTcp(server, port, q, timeout) : await viaUdp(server, port, fam, q, timeout);
  if (!opts.tcp && raw.length >= 4 && raw.readUInt16BE(2) & 0x0200) raw = await viaTcp(server, port, q, timeout);
  return decodeRecords(raw, id, type);
}

/** RFC 1982: is serial a ouder dan b? */
export function serialBefore(a: number, b: number): boolean {
  const d = (b - a + 2 ** 32) % 2 ** 32;
  return d !== 0 && d < 2 ** 31;
}
