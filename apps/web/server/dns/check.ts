/**
 * Controle van een zone op eigen DNS: NS bij de registrar (via de publieke resolvers), SOA-serial op elke nameserver
 * (rechtstreeks gevraagd) en DNSSEC (DS bij de parent tegen onze sleutels). Gebruikt door dns.zones.check en het blok
 * `ownDns` van de domeincheck.
 */
import type { DnsZoneCheck } from "@panel/api";
import { normZone } from "@panel/api";
import { and, eq, isNotNull } from "drizzle-orm";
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
type ParentAnswer = { server: string; ds: string[]; error: string | null };
/** DS rechtstreeks bij (hooguit twee) nameservers van de parent-zone: niet gecachet, dus meteen na het zetten zichtbaar. */
async function defaultDsAtParentNs(zone: string): Promise<ParentAnswer[]> {
  const parent = zone.split(".").slice(1).join(".");
  if (!parent) return [];
  const r = RESOLVERS[0]!;
  const ns = (await query(r, parent, "NS", { recursive: true, timeoutMs: 3000 }).catch(() => null))?.answers.filter((a) => a.type === "NS" && a.content).map((a) => a.content!.replace(/\.$/, "")) ?? [];
  return Promise.all(
    ns.sort().slice(0, 2).map(async (server): Promise<ParentAnswer> => {
      try {
        const ip = (await query(r, server, "A", { recursive: true, timeoutMs: 3000 })).answers.find((a) => a.type === "A")?.content;
        if (!ip) return { server, ds: [], error: "no address" };
        const res = await query(ip, zone, "DS", { timeoutMs: 3000 });
        return { server, ds: res.answers.filter((a) => a.type === "DS" && a.content).map((a) => a.content!.toUpperCase()).sort(), error: null };
      } catch (e) {
        return { server, ds: [], error: (e as Error).message };
      }
    }),
  );
}
/** Valideren de publieke resolvers de zone? true = AD-bit bij alle die antwoordden, "bogus" = SERVFAIL, false = geen AD. */
async function defaultValidates(zone: string): Promise<boolean | "bogus"> {
  const res = await Promise.all(RESOLVERS.map((r) => query(r, zone, "SOA", { recursive: true, dnssec: true, timeoutMs: 3000 }).catch(() => null)));
  const ok = res.filter((x) => x !== null);
  if (ok.some((x) => x.rcode === "SERVFAIL")) return "bogus";
  return ok.length > 0 && ok.every((x) => x.authenticated);
}

let targetOf = defaultTarget;
let dsAtParent = defaultDsAtParent;
let dsAtParentNs = defaultDsAtParentNs;
let validates = defaultValidates;

/** Alleen voor tests. */
export function setCheckOverrides(
  o: {
    target?: (ns: NsAddr) => Target;
    dsAtParent?: (zone: string) => Promise<string[]>;
    dsAtParentNs?: (zone: string) => Promise<ParentAnswer[]>;
    validates?: (zone: string) => Promise<boolean | "bogus">;
  } | null,
): void {
  targetOf = o?.target ?? defaultTarget;
  dsAtParent = o?.dsAtParent ?? defaultDsAtParent;
  // Met overrides (tests) nooit stilletjes het internet op: parent-nameservers en validatie standaard leeg/false.
  dsAtParentNs = o ? (o.dsAtParentNs ?? (async () => [])) : defaultDsAtParentNs;
  validates = o ? (o.validates ?? (async () => false)) : defaultValidates;
}

type Stage = NonNullable<DnsZoneCheck["dnssec"]["stage"]>;
/**
 * Stap van de DNSSEC-hulp uit onze DS-records ("<tag> <alg> <type> <DIGEST>"), de DS die gevonden is (publieke resolvers
 * en parent-nameservers samen) en of de resolvers valideren.
 */
export function dnssecStage(ours: string[], found: string[], validation: boolean | "bogus"): Stage {
  if (found.length === 0) return "missing";
  const tags = new Set(ours.map((d) => d.split(" ")[0]));
  if (!found.some((d) => tags.has(d.split(" ")[0]))) return "keytag_mismatch";
  if (!found.some((d) => ours.includes(d))) return "digest_mismatch";
  return validation === "bogus" ? "bogus" : validation ? "validating" : "published";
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

  let dnssec: DnsZoneCheck["dnssec"] = { status: "off", expected: [], actual: [], stage: null, parent: [] };
  if (z.dnssec && z.verifiedAt) {
    const ours = (await dsRecords(zone).catch(() => ({ ds: [] }))).ds.map((d) => `${d.keyTag} ${d.algorithm} ${d.digestType} ${d.digest}`);
    const [resolverDs, parent] = await Promise.all([dsAtParent(zone), dsAtParentNs(zone).catch(() => [] as ParentAnswer[])]);
    // De parent-nameservers zien een nieuwe DS meteen; de resolvers pas na hun cache (TTL).
    const found = [...new Set([...resolverDs, ...parent.flatMap((p) => p.ds)])].sort();
    const found256 = found.filter((p) => p.split(" ")[2] === "2");
    const stage = ours.length === 0 ? null : dnssecStage(ours, found256.length ? found256 : found, found.length ? await validates(zone).catch(() => false) : false);
    dnssec = {
      status: ours.length === 0 ? "unchecked" : stage === "missing" ? "missing" : stage === "keytag_mismatch" || stage === "digest_mismatch" || stage === "bogus" ? "wrong" : "ok",
      expected: ours,
      actual: found,
      stage,
      parent,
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

/**
 * Periodiek (scheduler, elke 5 min aangeroepen): zones met DNSSEC waarvan de DS nog niet actief valideert elk kwartier
 * opnieuw controleren, de rest elke 6 uur. Hooguit 20 zones per ronde.
 */
export async function dnssecTick(now = new Date()): Promise<number> {
  const zones = await getDb().select().from(schema.dnsZones).where(and(eq(schema.dnsZones.dnssec, true), isNotNull(schema.dnsZones.verifiedAt)));
  const due = zones.filter((z) => {
    const stage = (z.lastCheck as { dnssec?: { stage?: string | null } } | null)?.dnssec?.stage;
    const age = z.lastCheckedAt ? now.getTime() - z.lastCheckedAt.getTime() : Infinity;
    return age >= (stage === "validating" ? 6 * 3_600_000 : 15 * 60_000);
  });
  let n = 0;
  for (const z of due.slice(0, 20)) {
    await checkZone(z)
      .then(() => n++)
      .catch((e) => console.warn(`[dns] check ${z.name}: ${(e as Error).message}`));
  }
  return n;
}

export function storedCheck(z: ZoneRow): DnsZoneCheck | null {
  const c = z.lastCheck as (DnsZoneCheck & { checkedAt: string }) | null;
  return c ? { ...c, checkedAt: new Date(c.checkedAt) } : null;
}
