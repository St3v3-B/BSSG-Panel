/**
 * Kleine DNS-client op draadniveau (dns-packet) voor wat node:dns niet kan: een vraag aan één bepaalde nameserver
 * (SOA-serial per nameserver), DS-records (DNSSEC bij de parent) en AXFR (zone importeren van de oude provider).
 */
import { createSocket } from "node:dgram";
import { randomInt } from "node:crypto";
import { isIP, Socket } from "node:net";
import * as packet from "dns-packet";

export interface WireAnswer {
  name: string;
  type: string;
  ttl: number;
  /** Presentatievorm zoals in een zonebestand (doelen met punt, TXT tussen aanhalingstekens). null = type niet ondersteund. */
  content: string | null;
}

export interface WireResponse {
  rcode: string;
  authoritative: boolean;
  truncated: boolean;
  /** AD-bit: de (validerende) resolver heeft het antwoord met DNSSEC gecontroleerd (alleen zinvol met `dnssec`). */
  authenticated: boolean;
  answers: WireAnswer[];
  authorities: WireAnswer[];
}

export class DnsWireError extends Error {
  constructor(
    readonly code: "timeout" | "refused" | "network" | "format",
    message: string,
  ) {
    super(message);
  }
}

const dot = (n: string) => (n === "" || n === "." ? "." : `${n.toLowerCase().replace(/\.$/, "")}.`);
const quote = (s: string) => `"${s.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;

/** dns-packet-data → presentatievorm. */
export function presentation(type: string, data: unknown): string | null {
  const d = data as Record<string, unknown>;
  switch (type) {
    case "A":
    case "AAAA":
      return String(data);
    case "CNAME":
    case "NS":
    case "PTR":
    case "DNAME":
      return dot(String(data));
    case "MX":
      return `${d.preference} ${dot(String(d.exchange))}`;
    case "SRV":
      return `${d.priority ?? 0} ${d.weight ?? 0} ${d.port} ${dot(String(d.target))}`;
    case "TXT": {
      const parts = (Array.isArray(data) ? data : [data]) as Array<Buffer | string>;
      return parts.map((p) => quote(Buffer.isBuffer(p) ? p.toString("utf8") : String(p))).join(" ");
    }
    case "CAA":
      return `${d.flags ?? 0} ${d.tag} ${quote(String(d.value))}`;
    case "SOA":
      return `${dot(String(d.mname))} ${dot(String(d.rname))} ${d.serial} ${d.refresh} ${d.retry} ${d.expire} ${d.minimum}`;
    case "DS":
      return `${d.keyTag} ${d.algorithm} ${d.digestType} ${(d.digest as Buffer).toString("hex").toUpperCase()}`;
    case "SSHFP":
      return `${d.algorithm} ${d.hash} ${(d.fingerprint as string).toUpperCase?.() ?? d.fingerprint}`;
    case "TLSA":
      return `${d.usage} ${d.selector} ${d.matchingType} ${(d.certificate as Buffer).toString("hex").toUpperCase()}`;
    case "NAPTR":
      return `${d.order} ${d.preference} ${quote(String(d.flags))} ${quote(String(d.services))} ${quote(String(d.regexp))} ${dot(String(d.replacement))}`;
    default:
      return null;
  }
}

function toAnswer(a: packet.Answer): WireAnswer {
  const any = a as { name: string; type: string; ttl?: number; data?: unknown };
  return { name: dot(any.name), type: any.type, ttl: any.ttl ?? 0, content: presentation(any.type, any.data) };
}

function buildQuery(name: string, type: string, dnssec: boolean): Buffer {
  return packet.encode({
    type: "query",
    id: randomInt(1, 65535),
    flags: 0, // RD uit: we vragen een authoritative server rechtstreeks (resolvers: RD aan, zie `recursive`)
    questions: [{ type: type as packet.RecordType, name: name.replace(/\.$/, "") }],
    additionals: [{ type: "OPT", name: ".", udpPayloadSize: 1232, flags: dnssec ? packet.DNSSEC_OK : 0 } as packet.Answer],
  });
}

function parse(buf: Buffer): WireResponse {
  let p: packet.Packet;
  try {
    p = packet.decode(buf);
  } catch (e) {
    throw new DnsWireError("format", `bad DNS response: ${(e as Error).message}`);
  }
  const flags = p.flags ?? 0;
  return {
    rcode: (p as { rcode?: string }).rcode ?? "NOERROR",
    authoritative: !!(flags & packet.AUTHORITATIVE_ANSWER),
    truncated: !!(flags & packet.TRUNCATED_RESPONSE),
    authenticated: !!(flags & (1 << 5)), // AD (dns-packet AUTHENTIC_DATA)
    answers: (p.answers ?? []).map(toAnswer),
    authorities: (p.authorities ?? []).map(toAnswer),
  };
}

function setRd(q: Buffer): Buffer {
  q[2] = q[2]! | 0x01;
  return q;
}

function udp(host: string, port: number, q: Buffer, timeoutMs: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const sock = createSocket(isIP(host) === 6 ? "udp6" : "udp4");
    const t = setTimeout(() => {
      sock.close();
      reject(new DnsWireError("timeout", `no answer from ${host}:${port}`));
    }, timeoutMs);
    sock.on("error", (e) => {
      clearTimeout(t);
      sock.close();
      reject(new DnsWireError("network", e.message));
    });
    sock.on("message", (m) => {
      if (m.readUInt16BE(0) !== q.readUInt16BE(0)) return;
      clearTimeout(t);
      sock.close();
      resolve(m);
    });
    sock.send(q, port, host);
  });
}

/** TCP: stuurt één vraag en levert elk antwoordbericht aan `onMessage`; die geeft true als het klaar is. */
function tcp(host: string, port: number, q: Buffer, timeoutMs: number, onMessage: (m: Buffer) => boolean, maxBytes = 64 * 1024 * 1024): Promise<void> {
  return new Promise((resolve, reject) => {
    const sock = new Socket();
    let buf = Buffer.alloc(0);
    let total = 0;
    let done = false;
    const finish = (e?: Error) => {
      if (done) return;
      done = true;
      clearTimeout(t);
      sock.destroy();
      if (e) reject(e);
      else resolve();
    };
    const t = setTimeout(() => finish(new DnsWireError("timeout", `no answer from ${host}:${port}`)), timeoutMs);
    sock.on("error", (e) => finish(new DnsWireError((e as NodeJS.ErrnoException).code === "ECONNREFUSED" ? "refused" : "network", e.message)));
    sock.on("close", () => finish(new DnsWireError("network", "connection closed")));
    sock.on("data", (chunk: Buffer) => {
      total += chunk.length;
      if (total > maxBytes) return finish(new DnsWireError("format", "response too large"));
      buf = Buffer.concat([buf, chunk]);
      while (buf.length >= 2) {
        const len = buf.readUInt16BE(0);
        if (buf.length < len + 2) break;
        const msg = buf.subarray(2, len + 2);
        buf = buf.subarray(len + 2);
        try {
          if (onMessage(msg)) return finish();
        } catch (e) {
          return finish(e as Error);
        }
      }
    });
    sock.connect(port, host, () => {
      const len = Buffer.alloc(2);
      len.writeUInt16BE(q.length);
      sock.write(Buffer.concat([len, q]));
    });
  });
}

export interface QueryOptions {
  port?: number;
  /** Andere TCP-poort dan `port` (tests: dnsdist publiceert UDP en TCP op verschillende hostpoorten). */
  tcpPort?: number;
  timeoutMs?: number;
  tcp?: boolean;
  /** Bij TC het afgekapte UDP-antwoord teruggeven in plaats van opnieuw over TCP. */
  noTcpFallback?: boolean;
  /** RD-bit (een resolver vragen) */
  recursive?: boolean;
  dnssec?: boolean;
}

/** Eén vraag aan één server (UDP, bij TC opnieuw over TCP). */
export async function query(host: string, name: string, type: string, o: QueryOptions = {}): Promise<WireResponse> {
  const port = o.port ?? 53;
  const timeoutMs = o.timeoutMs ?? 3000;
  let q = buildQuery(name, type, !!o.dnssec);
  if (o.recursive) q = setRd(q);
  if (!o.tcp) {
    const r = parse(await udp(host, port, q, timeoutMs));
    if (!r.truncated || o.noTcpFallback) return r;
  }
  let out: WireResponse | null = null;
  await tcp(host, o.tcpPort ?? port, q, timeoutMs, (m) => ((out = parse(m)), true));
  return out!;
}

/** SOA-serial van een zone op één nameserver; null bij geen (authoritative) antwoord. */
export async function soaSerial(host: string, zone: string, o: QueryOptions = {}): Promise<number | null> {
  const r = await query(host, zone, "SOA", o);
  const soa = r.answers.find((a) => a.type === "SOA");
  if (r.rcode !== "NOERROR" || !soa?.content) return null;
  return Number(soa.content.split(" ")[2]);
}

/**
 * AXFR van een zone (TCP). Levert alle records (zonder de afsluitende tweede SOA). DnsWireError `refused` als de
 * server weigert (REFUSED/NOTAUTH of verbinding geweigerd).
 */
export async function axfr(host: string, zone: string, o: { port?: number; timeoutMs?: number; maxRecords?: number } = {}): Promise<WireAnswer[]> {
  const q = packet.encode({ type: "query", id: randomInt(1, 65535), flags: 0, questions: [{ type: "AXFR", name: zone.replace(/\.$/, "") }] });
  const out: WireAnswer[] = [];
  let soas = 0;
  await tcp(host, o.port ?? 53, q, o.timeoutMs ?? 20_000, (m) => {
    const r = parse(m);
    if (r.rcode !== "NOERROR") throw new DnsWireError("refused", `AXFR ${r.rcode}`);
    if (r.answers.length === 0) throw new DnsWireError("refused", "AXFR: empty answer");
    for (const a of r.answers) {
      if (a.type === "SOA") {
        soas++;
        if (soas === 2) return true;
      }
      out.push(a);
      if (out.length > (o.maxRecords ?? 50_000)) throw new DnsWireError("format", "AXFR: too many records");
    }
    return false;
  });
  return out;
}
