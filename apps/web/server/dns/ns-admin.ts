/**
 * Beheer › Instellingen › DNS-server › Nameservers (admin.dnsServer.nameservers / saveNameservers): alle nameservers
 * (primaire + secundaires) in één overzicht, met hostnaam, IP's, aan/uit en de volgorde van de NS-set.
 *
 * Eén bron van waarheid: `dns_nameservers` (+ setting `dns_ns_domain`). panel.env is alleen de startwaarde van de
 * primaire, of met DNS_PRIMARY_OVERRIDE=1 een override van de gezette velden (die zijn dan alleen-lezen). Na een
 * wijziging: `nameserversChanged()` (NS-records en glue in alle zones, ALSO-NOTIFY, TSIG) en een seintje aan de
 * secundaires (`pokeDns`), die hun configuratie (adressen van de primaire, sleutel) opnieuw ophalen. De secundaires
 * kennen de primaire alleen op IP (NOTIFY-ACL en transfers), dus een nieuwe hostnaam van de primaire raakt Knot niet.
 */
import type { DnsNameserverOverview } from "@panel/api";
import { nsHostnameErrors, zoneOfHost } from "@panel/api";
import { TRPCError } from "@trpc/server";
import { asc, eq, inArray } from "drizzle-orm";
import { getDb, schema } from "../db";
import {
  ensurePrimary,
  nameserverOrder,
  nameserversChanged,
  nsDomain,
  nsDomainSetting,
  primaryEnvLocks,
  primaryIpSuggestion,
  setNsDomainSetting,
  setTsigForNode,
} from "../dns-nameservers";
import { healthOf, pokeDns, primaryReadiness, primaryWarnings } from "../dns-secondary";
import { dns } from "../lib/dns";
import { isPrivateIp } from "./import";
import { getEnv } from "../env";
import { isDnsEnabled } from "./state";

type Health = DnsNameserverOverview["nameservers"][number]["health"];
type SaveInput = { nameservers: { id: number; hostname: string; ipv4: string | null; ipv6: string | null; enabled: boolean }[]; nsDomain?: string | null | undefined };

const bad = (message: string) => new TRPCError({ code: "BAD_REQUEST", message });

/**
 * Publiek IP van deze machine als voorstel, zonder externe "wat is mijn IP"-dienst: het A/AAAA-record van NODE_DOMAIN of
 * PANEL_DOMAIN via de resolvers van de DNS-controle (lib/dns), alleen publieke adressen. 10 minuten gecachet.
 */
let detectCache: { at: number; v: { ipv4: string | null; ipv6: string | null } } | null = null;
export async function detectPublicIp(): Promise<{ ipv4: string | null; ipv6: string | null }> {
  if (detectCache && Date.now() - detectCache.at < 10 * 60_000) return detectCache.v;
  const env = getEnv();
  const names = [...new Set([env.NODE_DOMAIN, env.PANEL_DOMAIN].filter(Boolean))];
  const first = async (f: (n: string) => Promise<string[]>) => {
    for (const n of names) {
      const ip = (await f(n).catch(() => [] as string[])).find((x) => !isPrivateIp(x));
      if (ip) return ip;
    }
    return null;
  };
  const v = { ipv4: await first((n) => dns().a(n)), ipv6: await first((n) => dns().aaaa(n)) };
  detectCache = { at: Date.now(), v };
  return v;
}
/** Alleen tests. */
export const clearDetectCache = () => (detectCache = null);

export async function nameserverOverview(errors: string[] = [], now = new Date()): Promise<DnsNameserverOverview> {
  await ensurePrimary();
  const db = getDb();
  const [rows, nodes, zones, dom, domSet, dnsEnabled, sug, prim] = await Promise.all([
    db.select().from(schema.dnsNameservers).orderBy(...nameserverOrder),
    db.select({ id: schema.nodes.id, name: schema.nodes.name, publicIp: schema.nodes.publicIp }).from(schema.nodes),
    db.select({ name: schema.dnsZones.name, verifiedAt: schema.dnsZones.verifiedAt }).from(schema.dnsZones).orderBy(asc(schema.dnsZones.name)),
    nsDomain(),
    nsDomainSetting(),
    isDnsEnabled(),
    primaryIpSuggestion(),
    primaryReadiness(),
  ]);
  const detected = sug.ipv4 && sug.ipv6 ? { ipv4: null, ipv6: null } : await detectPublicIp();
  const env = getEnv();
  const lock = primaryEnvLocks();
  const nodeOf = new Map(nodes.map((n) => [n.id, n]));
  const own = zones.filter((z) => z.verifiedAt).map((z) => z.name);
  const entries = rows.map((r, i) => {
    const primary = r.role === "primary";
    const node = r.nodeId ? nodeOf.get(r.nodeId) : undefined;
    const health: Health = primary ? (dnsEnabled ? "ok" : "disabled") : healthOf(r, r.status, now, prim.ready);
    return {
      id: r.id,
      role: r.role as "primary" | "secondary",
      hostname: r.hostname,
      ipv4: r.ipv4,
      ipv6: r.ipv6,
      enabled: primary ? true : r.enabled,
      position: i + 1,
      nodeId: r.nodeId,
      nodeName: node?.name ?? null,
      suggestedIpv4: primary ? (env.DNS_PRIMARY_IPV4 ?? sug.ipv4 ?? detected.ipv4) : (node?.publicIp ?? null),
      suggestedIpv6: primary ? (env.DNS_PRIMARY_IPV6 ?? sug.ipv6 ?? detected.ipv6) : null,
      health,
      locked: primary ? { hostname: !!lock.hostname, ipv4: !!lock.ipv4, ipv6: !!lock.ipv6 } : { hostname: false, ipv4: false, ipv6: false },
      ownZone: zoneOfHost(r.hostname, own),
    };
  });
  const on = entries.filter((e) => e.enabled);
  return {
    dnsEnabled,
    nsDomain: dom,
    nsDomainSet: domSet !== null,
    envOverride: env.DNS_PRIMARY_OVERRIDE,
    nameservers: entries,
    zones: zones.map((z) => ({ name: z.name, verified: !!z.verifiedAt })),
    registrar: {
      nameservers: on.map((e) => e.hostname),
      zones: own,
      glue: on.filter((e) => e.ownZone).map((e) => ({ hostname: e.hostname, zone: e.ownZone!, ipv4: e.ipv4, ipv6: e.ipv6 })),
      external: on.filter((e) => !e.ownZone).map((e) => ({ hostname: e.hostname, ipv4: e.ipv4, ipv6: e.ipv6 })),
    },
    warnings: primaryWarnings(prim, entries.filter((e) => e.role === "secondary" && e.enabled).length),
    errors,
  };
}

/** admin.dnsServer.saveNameservers. Valideert alles vooraf; daarna in één transactie (hostnamen mogen van plek ruilen). */
export async function saveNameservers(input: SaveInput): Promise<{ overview: DnsNameserverOverview; changes: Record<string, unknown>[] }> {
  await ensurePrimary();
  const db = getDb();
  const rows = await db.select().from(schema.dnsNameservers);
  const byId = new Map(rows.map((r) => [r.id, r]));
  const ids = input.nameservers.map((n) => n.id);
  if (ids.length !== rows.length || new Set(ids).size !== ids.length || ids.some((id) => !byId.has(id))) throw bad("DNS_NS_LIST_MISMATCH");

  const zoneNames = (await db.select({ name: schema.dnsZones.name }).from(schema.dnsZones)).map((z) => z.name);
  const errs = nsHostnameErrors(input.nameservers.map((n) => n.hostname), zoneNames);
  errs.forEach((e, i) => {
    const h = input.nameservers[i]!.hostname;
    if (e === "invalid") throw bad(`DNS_NS_INVALID: ${h}`);
    if (e === "duplicate") throw bad(`DNS_NS_DUPLICATE: ${h}`);
    if (e === "zone_apex") throw bad(`DNS_NS_ZONE_APEX: ${h}`);
  });

  const lock = primaryEnvLocks();
  const next = input.nameservers.map((n, i) => {
    const cur = byId.get(n.id)!;
    const primary = cur.role === "primary";
    if (primary && ((lock.hostname && n.hostname !== lock.hostname) || (lock.ipv4 && n.ipv4 !== lock.ipv4) || (lock.ipv6 && n.ipv6 !== lock.ipv6))) {
      throw new TRPCError({ code: "PRECONDITION_FAILED", message: "DNS_PRIMARY_ENV_OVERRIDE" });
    }
    const enabled = primary ? true : n.enabled;
    if (enabled && !n.ipv4 && !n.ipv6) throw bad(`DNS_IP_REQUIRED: ${n.hostname}`);
    return { cur, hostname: n.hostname, ipv4: n.ipv4, ipv6: n.ipv6, enabled, position: i };
  });

  const changes = next
    .filter((n) => n.cur.hostname !== n.hostname || n.cur.ipv4 !== n.ipv4 || n.cur.ipv6 !== n.ipv6 || n.cur.enabled !== n.enabled || n.cur.position !== n.position)
    .map((n) => ({ id: n.cur.id, role: n.cur.role, from: n.cur.hostname, hostname: n.hostname, ipv4: n.ipv4, ipv6: n.ipv6, enabled: n.enabled, position: n.position + 1 }));
  const domainChanged = input.nsDomain !== undefined && input.nsDomain !== (await nsDomainSetting());

  if (changes.length) {
    await db.transaction(async (tx) => {
      // Eerst tijdelijke namen: hostname is uniek en twee rijen mogen van naam ruilen.
      for (const n of next) if (n.cur.hostname !== n.hostname) await tx.update(schema.dnsNameservers).set({ hostname: `swap-${n.cur.id}.invalid` }).where(eq(schema.dnsNameservers.id, n.cur.id));
      for (const n of next) {
        const health = n.cur.role === "primary" ? n.cur.health : n.enabled ? (n.cur.health === "disabled" ? "unknown" : n.cur.health) : "disabled";
        await tx
          .update(schema.dnsNameservers)
          .set({ hostname: n.hostname, ipv4: n.ipv4, ipv6: n.ipv6, enabled: n.enabled, position: n.position, health, updatedAt: new Date() })
          .where(eq(schema.dnsNameservers.id, n.cur.id));
      }
    });
    for (const n of next) if (n.cur.role === "secondary" && n.enabled && !n.cur.tsigKeyEnc && n.cur.nodeId) await setTsigForNode(n.cur.nodeId);
  }
  if (domainChanged) await setNsDomainSetting(input.nsDomain ?? null);

  let errors: string[] = [];
  if (changes.length) {
    errors = await nameserversChanged();
    // De secundaires halen hun configuratie opnieuw op (adressen van de primaire, aan/uit); anders binnen een minuut.
    const nodeIds = rows.filter((r) => r.role === "secondary" && r.nodeId).map((r) => r.nodeId!);
    if (nodeIds.length) {
      const nodes = await db.select().from(schema.nodes).where(inArray(schema.nodes.id, nodeIds));
      for (const node of nodes) void pokeDns(node);
    }
  }
  return { overview: await nameserverOverview(errors), changes: [...changes, ...(domainChanged ? [{ nsDomain: input.nsDomain ?? null }] : [])] };
}

