/**
 * Controle van een zone op eigen DNS: NS bij de registrar (via de publieke resolvers), SOA-serial op elke nameserver
 * (rechtstreeks gevraagd) en DNSSEC (DS bij de parent tegen onze sleutels). Gebruikt door dns.zones.check en het blok
 * `ownDns` van de domeincheck.
 */
import type { DnsZoneCheck } from "@panel/api";
import { normZone } from "@panel/api";
import { eq } from "drizzle-orm";
import { getDb, schema } from "../db";
import { dns } from "../lib/dns";
import { query, soaSerial } from "../lib/dnswire";
import type { ZoneRow } from "./access";
import { listNameservers } from "./nameservers";
import { pdns } from "./pdns";
import { dsRecords } from "./zones";

const RESOLVERS = ["1.1.1.1", "8.8.8.8"];

/** Waar een nameserver te vragen is (tests: 127.0.0.1 met een eigen poort). */
type Target = { host: string; port: number; tcpPort?: number } | null;
type NsAddr = { hostname: string; ipv4: string | null; ipv6: string | null };
const defaultTarget = (ns: NsAddr): Target => (ns.ipv4 ? { host: ns.ipv4, port: 53 } : ns.ipv6 ? { host: ns.ipv6, port: 53 } : null);
/** DS-records van de zone bij de parent (via de publieke resolvers), als "<tag> <alg> <type> <DIGEST>". */
async function defaultDsAtParent(zone: string): Promise<string[]> {
  const all = await Promise.all(
    RESOLVERS.map((r) =>
      query(r, zone, "DS", { recursive: true, timeoutMs: 3000 })
        .then((x) => x.answers.filter((a) => a.type === "DS" && a.content).map((a) => a.content!.toUpperCase()))
        .catch(() => [] as string[]),
    ),
  );
  return [...new Set(all.flat())].sort();
}
let targetOf = defaultTarget;
let dsAtParent = defaultDsAtParent;

/** Alleen voor tests. */
export function setCheckOverrides(o: { target?: (ns: NsAddr) => Target; dsAtParent?: (zone: string) => Promise<string[]> } | null): void {
  targetOf = o?.target ?? defaultTarget;
  dsAtParent = o?.dsAtParent ?? defaultDsAtParent;
}

export async function checkZone(z: ZoneRow): Promise<DnsZoneCheck> {
  const zone = normZone(z.name);
  const nameservers = await listNameservers({ enabledOnly: true });
  const expected = nameservers.map((n) => n.hostname).sort();
  const actual = (await dns().ns(zone)).map((n) => n.toLowerCase().replace(/\.$/, "")).sort();
  const missing = expected.filter((e) => !actual.includes(e));
  const extra = actual.filter((a) => !expected.includes(a));
  const delegation: DnsZoneCheck["delegation"] = {
    status: actual.length === 0 ? "missing" : missing.length === 0 && extra.length === 0 ? "ok" : missing.length < expected.length ? "partial" : "wrong",
    expected,
    actual,
  };

  let primarySerial: number | null = null;
  if (z.verifiedAt) primarySerial = (await pdns().getZone(`${zone}.`, false).catch(() => null))?.serial ?? null;
  const serials: DnsZoneCheck["serials"] = await Promise.all(
    nameservers.map(async (ns) => {
      const t = targetOf(ns);
      const ip = ns.ipv4 ?? ns.ipv6;
      let serial: number | null = null;
      if (t) serial = await soaSerial(t.host, zone, { port: t.port, tcpPort: t.tcpPort, timeoutMs: 2500 }).catch(() => null);
      const status: "ok" | "lagging" | "unreachable" = serial === null ? "unreachable" : primarySerial !== null && serial < primarySerial ? "lagging" : "ok";
      return { hostname: ns.hostname, ip, role: ns.role === "primary" ? ("primary" as const) : ("secondary" as const), serial, status };
    }),
  );

  let dnssec: DnsZoneCheck["dnssec"] = { status: "off", expected: [], actual: [] };
  if (z.dnssec && z.verifiedAt) {
    const ours = (await dsRecords(zone).catch(() => ({ ds: [] }))).ds.map((d) => `${d.keyTag} ${d.algorithm} ${d.digestType} ${d.digest}`);
    const parent = await dsAtParent(zone);
    const parent256 = parent.filter((p) => p.split(" ")[2] === "2");
    dnssec = {
      status: ours.length === 0 ? "unchecked" : parent.length === 0 ? "missing" : parent256.some((p) => ours.includes(p)) ? "ok" : "wrong",
      expected: ours,
      actual: parent,
    };
  }

  // wrong DS = de zone is voor validerende resolvers kapot (SERVFAIL): fout. Ontbrekende DS of delegatie: waarschuwing.
  const status: DnsZoneCheck["status"] =
    delegation.status === "wrong" || dnssec.status === "wrong" || (delegation.status !== "missing" && serials.length > 0 && serials.every((s) => s.status === "unreachable"))
      ? "error"
      : delegation.status !== "ok" || dnssec.status === "missing" || serials.some((s) => s.status !== "ok")
        ? "warning"
        : "ok";
  const result: DnsZoneCheck = { zoneId: z.id, zone, checkedAt: new Date(), delegation, serials, primarySerial, dnssec, status };
  await getDb()
    .update(schema.dnsZones)
    .set({ lastCheck: { ...result, checkedAt: result.checkedAt.toISOString() }, lastCheckedAt: result.checkedAt })
    .where(eq(schema.dnsZones.id, z.id));
  return result;
}

export function storedCheck(z: ZoneRow): DnsZoneCheck | null {
  const c = z.lastCheck as (DnsZoneCheck & { checkedAt: string }) | null;
  return c ? { ...c, checkedAt: new Date(c.checkedAt) } : null;
}
