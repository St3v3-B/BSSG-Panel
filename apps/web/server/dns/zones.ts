/**
 * Zones in PowerDNS: aanmaken (na verificatie), synchroniseren van de panelrecords, eigen records zetten, DNSSEC,
 * en het detailoverzicht voor het scherm. Zie docs/dns.md.
 */
import type { DnsDsRecord, DnsManagedSource, DnsRrset, DnsZone, DnsZoneDetail, DnsZoneRole } from "@panel/api";
import { contentToValue, DNS_NEGATIVE_TTL, DNS_RECORD_TYPES, DNS_SYSTEM_TYPES, normZone, relName, txtToContent } from "@panel/api";
import { TRPCError } from "@trpc/server";
import { and, asc, eq, inArray, isNotNull, isNull, or, sql } from "drizzle-orm";
import { getDb, schema } from "../db";
import { getEnv } from "../env";
import { domainVerifyValue } from "../domain-verify";
import { activationOf } from "../auto-verify";
import { httpIp, nodeIp } from "../relay";
import { canEditRecord, permissionsOf, zoneManagerIds, zoneReadOnly, type ZoneRow } from "./access";
import { applyZoneAcl, catalogZone, ensureCatalogZone, listNameservers, toApiNameserver } from "./nameservers";
import { pdns, PdnsError, PdnsUnreachableError, type PdnsRrset, type RrsetChange } from "./pdns";
import { planManaged, type CurrentRrset, type Desired, type ManagedRow } from "./plan";
import { isDnsEnabled, soaRname } from "./state";

const dotted = (z: string) => `${normZone(z)}.`;
const under = (host: string, zone: string) => host === zone || host.endsWith(`.${zone}`);
const SKIP_TYPES = new Set<string>(DNS_SYSTEM_TYPES);
/** TTL van node-records (A/AAAA van een node-domein). */
export const NODE_RECORD_TTL = 300;

/** PowerDNS-fouten naar tRPC. */
export function pdnsTrpc(e: unknown): TRPCError {
  if (e instanceof TRPCError) return e;
  if (e instanceof PdnsUnreachableError) return new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "DNS_UNREACHABLE" });
  if (e instanceof PdnsError) {
    if (e.status === 422 || e.status === 400) return new TRPCError({ code: "BAD_REQUEST", message: `DNS_RECORD_INVALID: ${e.message}` });
    return new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: `DNS_ERROR: ${e.message}` });
  }
  return new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: (e as Error)?.message ?? "DNS_ERROR" });
}

export async function withPdns<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (e) {
    throw pdnsTrpc(e);
  }
}

// ---------- gewenste panelrecords ----------

/** Primaire allocatie, of die van de Velocity-proxy als de hostnaam een forced host van die proxy is. */
async function minecraftPort(hostname: string, serverId: number): Promise<number | null> {
  const db = getDb();
  const [fh] = await db
    .select({ proxyId: schema.networkForcedHosts.proxyServerId })
    .from(schema.networkForcedHosts)
    .where(and(eq(schema.networkForcedHosts.hostname, hostname), eq(schema.networkForcedHosts.backendServerId, serverId)));
  const sid = fh?.proxyId ?? serverId;
  const [p] = await db.select({ port: schema.allocations.port }).from(schema.allocations).where(and(eq(schema.allocations.serverId, sid), eq(schema.allocations.isPrimary, true)));
  if (p) return p.port;
  const [any] = await db.select({ port: schema.allocations.port }).from(schema.allocations).where(eq(schema.allocations.serverId, serverId)).orderBy(asc(schema.allocations.id)).limit(1);
  return any?.port ?? null;
}

/**
 * Server-id → node waar de records van die server al naar wijzen terwijl hij verhuist (dns/move.ts). Zo draait een
 * tussentijdse sync de omgezette records niet terug voordat de database de nieuwe node kent.
 */
export const dnsNodeOverrides = new Map<number, typeof schema.nodes.$inferSelect>();

/** Wat het panel in deze zone wil hebben. Fouten per bron (bv. onbekend IP) slaan alleen die bron over. */
export async function desiredRecords(z: ZoneRow): Promise<{ desired: Desired[]; errors: string[] }> {
  const zone = normZone(z.name);
  const apex = `${zone}.`;
  const ttl = z.defaultTtl;
  const out: Desired[] = [];
  const errors: string[] = [];
  const add = (name: string, type: string, content: string, source: DnsManagedSource, ref: string | null, t = ttl) => {
    const n = name.endsWith(".") ? name.toLowerCase() : `${name.toLowerCase()}.`;
    if (n === apex || n.endsWith(`.${apex}`)) out.push({ name: n, type, content, source, ref, ttl: t });
  };

  // NS in de volgorde van de NS-set (position), en glue voor nameservers in deze zone.
  for (const ns of await listNameservers({ enabledOnly: true })) {
    add(apex, "NS", `${ns.hostname}.`, "ns", ns.hostname, 3600);
    if (under(ns.hostname, zone)) {
      if (ns.ipv4) add(ns.hostname, "A", ns.ipv4, "ns", ns.hostname, 3600);
      if (ns.ipv6) add(ns.hostname, "AAAA", ns.ipv6, "ns", ns.hostname, 3600);
    }
  }
  // Domeinverificatie (dekt alle hostnamen van de eigenaar onder de zone) en CAA voor Let's Encrypt.
  add(`_bssg-verify.${apex}`, "TXT", txtToContent(domainVerifyValue(z.ownerUserId)), "verify", null);
  add(apex, "CAA", '0 issue "letsencrypt.org"', "caa", null, 3600);
  add(apex, "CAA", '0 issuewild "letsencrypt.org"', "caa", null, 3600);

  // Sites en gameservers van de eigenaar.
  const db = getDb();
  const rows = await db
    .select({ d: schema.domains, server: { id: schema.servers.id }, node: schema.nodes })
    .from(schema.domains)
    .innerJoin(schema.servers, eq(schema.servers.id, schema.domains.serverId))
    .innerJoin(schema.nodes, eq(schema.nodes.id, schema.servers.nodeId))
    .where(and(eq(schema.servers.ownerId, z.ownerUserId), sql`(${schema.domains.hostname} = ${zone} or ${schema.domains.hostname} like ${`%.${zone}`})`))
    .orderBy(asc(schema.domains.id));
  for (const { d, server, node: dbNode } of rows) {
    const node = dnsNodeOverrides.get(server.id) ?? dbNode;
    try {
      if (d.protocol === "minecraft") {
        const ip = await nodeIp(node);
        add(d.hostname, ip.includes(":") ? "AAAA" : "A", ip, "game", d.hostname);
        const port = await minecraftPort(d.hostname, server.id);
        if (port) add(`_minecraft._tcp.${d.hostname}`, "SRV", `0 5 ${port} ${d.hostname}.`, "game", d.hostname);
      } else {
        const ip = await httpIp(node);
        const type = ip.includes(":") ? "AAAA" : "A";
        add(d.hostname, type, ip, "site", d.hostname);
        if (d.wildcard) add(`*.${d.hostname}`, type, ip, "site", d.hostname);
      }
    } catch (e) {
      errors.push(`${d.hostname}: ${(e as Error).message}`);
    }
  }

  // Node-domeinen in deze zone (join-wizard): A naar het IP van de node of van zijn relay-node, AAAA als het IPv6 bekend is.
  // Korte TTL: tijdens een join kan het IP nog veranderen. Geen IP bekend (nog niet gejoind) = nog geen record.
  try {
    const { expectedNodeIp } = await import("../join");
    const { nodeIpv6 } = await import("../join-checks");
    const nodes = await db.select().from(schema.nodes).where(sql`(${schema.nodes.fqdn} = ${zone} or ${schema.nodes.fqdn} like ${`%.${zone}`})`);
    for (const n of nodes) {
      const ip = await expectedNodeIp(n).catch(() => null);
      if (ip) add(n.fqdn, ip.includes(":") ? "AAAA" : "A", ip, "node", n.fqdn, NODE_RECORD_TTL);
      const ip6 = n.isLocal ? null : await nodeIpv6(n);
      if (ip6) add(n.fqdn, "AAAA", ip6, "node", n.fqdn, NODE_RECORD_TTL);
    }
  } catch (e) {
    errors.push(`nodes: ${(e as Error).message}`);
  }

  // Mail (zie ../mail/dns-auto.ts): de records van de mailserver zelf als MAIL_HOSTNAME in deze zone ligt, en de maildomeinen in
  // deze zone (van de eigenaar, van een gebruiker met de rol beheren, of van de beheerder). Niets als het panel geen
  // mailrecords zet (mail uit met removeDns, of geen MAIL_HOSTNAME); het verificatierecord blijft wel.
  const { mailDnsActive, hostRecords, domainRecords, pdnsContent } = await import("../mail/dns-auto");
  const mailOn = await mailDnsActive().catch(() => false);
  const mailHost = getEnv().MAIL_HOSTNAME?.toLowerCase();
  if (mailOn && mailHost && under(mailHost, zone)) {
    try {
      for (const r of await hostRecords()) if (r.where === "dns") add(r.name, r.type, pdnsContent(r), "mail", r.id === "dmarc_auth" ? `${mailHost}:dmarc_auth:${r.name.split("._report.")[0]}` : `${mailHost}:${r.id}`);
    } catch (e) {
      errors.push(`mail ${mailHost}: ${(e as Error).message}`);
    }
  }
  const mailOwners = [z.ownerUserId, ...(await zoneManagerIds(z))];
  const mailDomains = await db
    .select()
    .from(schema.mailDomains)
    .where(and(sql`(${schema.mailDomains.domain} = ${zone} or ${schema.mailDomains.domain} like ${`%.${zone}`})`, or(inArray(schema.mailDomains.ownerUserId, mailOwners), isNull(schema.mailDomains.ownerUserId))));
  if (mailDomains.length) {
    const { verifyName, verifyValue } = await import("../mail/quota");
    for (const m of mailDomains) {
      try {
        if (!m.verifiedAt) {
          if (m.verifyToken) add(verifyName(m.domain), "TXT", txtToContent(verifyValue(m.verifyToken)), "mail", m.domain);
          continue;
        }
        if (!mailOn) continue;
        for (const r of await domainRecords(m)) add(r.name, r.type, pdnsContent(r), "mail", `${m.domain}:${r.id}`);
      } catch (e) {
        errors.push(`mail ${m.domain}: ${(e as Error).message}`);
      }
    }
  }
  return { desired: out, errors };
}

// ---------- PowerDNS ----------

const toCurrent = (rr: PdnsRrset[]): CurrentRrset[] =>
  rr.filter((r) => !SKIP_TYPES.has(r.type) && r.records.length).map((r) => ({ name: r.name, type: r.type, ttl: r.ttl, contents: r.records.map((x) => x.content) }));

/** MNAME in de SOA: de primaire (niet per se de eerste in de NS-set). */
async function soaMname(zone: string): Promise<string> {
  const primary = (await listNameservers()).find((n) => n.role === "primary");
  return primary ? `${primary.hostname}.` : `ns1.${zone}`;
}

/** SOA met de huidige primaire als MNAME (na een nieuwe hostnaam van de primaire); null als hij al klopt. */
export function soaWithMname(soa: PdnsRrset | undefined, mname: string): RrsetChange | null {
  const content = soa?.records[0]?.content;
  if (!soa || !content) return null;
  const parts = content.trim().split(/\s+/);
  if (parts[0]?.toLowerCase() === mname.toLowerCase()) return null;
  parts[0] = mname;
  return { name: soa.name, type: "SOA", ttl: soa.ttl, changetype: "REPLACE", records: [{ content: parts.join(" "), disabled: false }] };
}

/** De zone in PowerDNS zetten (na verificatie): SOA, catalog, DNSSEC, ACL. Bestaat hij al, dan alleen de eigenschappen. */
export async function activateZone(z: ZoneRow): Promise<void> {
  const api = pdns();
  await ensureCatalogZone();
  const name = dotted(z.name);
  const mname = await soaMname(name);
  const existing = await api.getZone(name, false);
  if (!existing) {
    await api.createZone({
      name,
      kind: "Primary",
      soa_edit_api: "DEFAULT",
      catalog: await catalogZone(),
      dnssec: z.dnssec,
      rrsets: [{ name, type: "SOA", ttl: 3600, records: [{ content: `${mname} ${soaRname()} 0 10800 3600 604800 ${DNS_NEGATIVE_TTL}`, disabled: false }] }],
    });
  } else {
    await api.updateZone(name, { kind: "Primary", soa_edit_api: "DEFAULT", catalog: await catalogZone() });
    if (existing.dnssec !== z.dnssec) await api.updateZone(name, { dnssec: z.dnssec });
  }
  await applyZoneAcl(name);
}

/** Zone uit PowerDNS (en de beheerde rijen weg). */
export async function deactivateZone(z: ZoneRow): Promise<void> {
  const api = pdns();
  try {
    await api.deleteZone(dotted(z.name));
  } catch (e) {
    if (!(e instanceof PdnsError && (e.status === 404 || e.status === 422))) throw e;
  }
  await getDb().delete(schema.dnsManagedRecords).where(eq(schema.dnsManagedRecords.zoneId, z.id));
}

/** Beheerde rijen van een zone. */
async function managedRows(zoneId: number): Promise<ManagedRow[]> {
  const rows = await getDb().select().from(schema.dnsManagedRecords).where(eq(schema.dnsManagedRecords.zoneId, zoneId));
  return rows.map((r) => ({ name: r.name, type: r.type, content: r.content, source: r.source, ref: r.ref, ttl: r.ttl, adopted: r.adopted }));
}

/**
 * Panelrecords van één zone gelijkzetten (gewenst vs. PowerDNS vs. dns_managed_records), conflicten bewaren, NOTIFY als
 * er iets veranderde. Geeft het aantal geschreven RRsets.
 */
export async function syncZone(z: ZoneRow): Promise<{ writes: number; conflicts: number; errors: string[] }> {
  if (!z.verifiedAt) return { writes: 0, conflicts: 0, errors: [] };
  const api = pdns();
  const db = getDb();
  const name = dotted(z.name);
  try {
    let zone = await api.getZone(name);
    if (!zone) {
      await activateZone(z);
      zone = await api.getZone(name);
    }
    const { desired, errors } = await desiredRecords(z);
    const plan = planManaged(desired, toCurrent(zone?.rrsets ?? []), await managedRows(z.id));
    const changes: RrsetChange[] = plan.writes.map((w) =>
      w.contents.length
        ? { name: w.name, type: w.type, ttl: w.ttl, changetype: "REPLACE", records: w.contents.map((c) => ({ content: c, disabled: false })) }
        : { name: w.name, type: w.type, changetype: "DELETE" },
    );
    const soa = soaWithMname(zone?.rrsets?.find((r) => r.type === "SOA" && r.name === name), await soaMname(name));
    if (soa) changes.push(soa);
    await api.patchRrsets(name, changes);
    await db.transaction(async (tx) => {
      await tx.delete(schema.dnsManagedRecords).where(eq(schema.dnsManagedRecords.zoneId, z.id));
      if (plan.rows.length) await tx.insert(schema.dnsManagedRecords).values(plan.rows.map((r) => ({ zoneId: z.id, name: r.name, type: r.type, content: r.content, source: r.source, ref: r.ref, ttl: r.ttl, adopted: r.adopted }))).onConflictDoNothing();
      await tx.update(schema.dnsZones).set({ conflicts: plan.conflicts, syncedAt: new Date(), syncError: errors.length ? errors.join("; ").slice(0, 1000) : null }).where(eq(schema.dnsZones.id, z.id));
    });
    if (changes.length) await api.notify(name).catch(() => {});
    return { writes: changes.length, conflicts: plan.conflicts.length, errors };
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    await db.update(schema.dnsZones).set({ syncError: msg.slice(0, 1000), syncedAt: new Date() }).where(eq(schema.dnsZones.id, z.id));
    throw e;
  }
}

/** Alle geverifieerde zones (scheduler, nameserversChanged, admin.dnsServer.syncAll). */
export async function syncAllZones(): Promise<{ zones: number; errors: number }> {
  if (!(await isDnsEnabled())) return { zones: 0, errors: 0 };
  const zones = await getDb().select().from(schema.dnsZones).where(isNotNull(schema.dnsZones.verifiedAt)).orderBy(asc(schema.dnsZones.id));
  let errors = 0;
  for (const z of zones) {
    try {
      const r = await syncZone(z);
      if (r.errors.length) errors++;
    } catch (e) {
      errors++;
      console.warn(`[dns] sync ${z.name}: ${(e as Error).message}`);
    }
  }
  return { zones: zones.length, errors };
}

/**
 * Een hostnaam veranderde (domein, maildomein): de zone(s) die hem bevatten bijwerken. Best effort en zonder te wachten
 * op fouten; doet niets als eigen DNS uit staat.
 */
export async function dnsTouch(hostname: string): Promise<void> {
  try {
    if (!(await isDnsEnabled())) return;
    const h = hostname.toLowerCase().replace(/^\*\./, "");
    const zones = await getDb().select().from(schema.dnsZones).where(isNotNull(schema.dnsZones.verifiedAt));
    for (const z of zones.filter((x) => under(h, x.name))) await syncZone(z).catch((e) => console.warn(`[dns] sync ${z.name}: ${(e as Error).message}`));
  } catch (e) {
    console.warn(`[dns] touch ${hostname}: ${(e as Error).message}`);
  }
}

/** De zone van het panel die een hostnaam bevat (langste match), of null. */
export async function zoneForHostname(hostname: string): Promise<ZoneRow | null> {
  if (!(await isDnsEnabled())) return null;
  const h = hostname.toLowerCase().replace(/^\*\./, "");
  const zones = await getDb().select().from(schema.dnsZones).where(isNotNull(schema.dnsZones.verifiedAt));
  return zones.filter((z) => under(h, z.name)).sort((a, b) => b.name.length - a.name.length)[0] ?? null;
}

// ---------- overzicht ----------

export function zoneStatus(z: ZoneRow): DnsZone["status"] {
  if (!z.verifiedAt) return "pending_verification";
  return z.syncError ? "error" : "active";
}

export function toZone(z: ZoneRow, role: DnsZoneRole, ownerName: string | null, readOnly = false, shared = false): DnsZone {
  const lc = z.lastCheck as { status?: "ok" | "warning" | "error" } | null;
  return {
    id: z.id,
    name: z.name,
    ownerUserId: z.ownerUserId,
    ownerName,
    status: zoneStatus(z),
    dnssec: z.dnssec,
    defaultTtl: z.defaultTtl,
    role,
    conflicts: z.conflicts.length,
    syncError: z.syncError,
    lastCheckedAt: z.lastCheckedAt,
    lastCheckStatus: lc?.status ?? null,
    createdAt: z.createdAt,
    readOnly,
    shared,
    activation: activationOf(z, (z.verifyCheck as { status?: "ok" | "missing" | "wrong" } | null)?.status),
  };
}

const ALG_NUMBER: Record<string, number> = { ecdsap256sha256: 13, ecdsap384sha384: 14, ed25519: 15, ed448: 16, rsasha256: 8, rsasha512: 10 };

/** DS-records (SHA-256) en de DNSKEY van de actieve sleutel. */
export async function dsRecords(zone: string): Promise<{ ds: DnsDsRecord[]; dnskey: string | null }> {
  const keys = (await pdns().cryptokeys(dotted(zone))).filter((k) => k.active && (k.keytype === "csk" || k.keytype === "ksk"));
  const ds: DnsDsRecord[] = [];
  let dnskey: string | null = null;
  for (const k of keys) {
    dnskey ??= `${dotted(zone)} IN DNSKEY ${k.dnskey}`;
    for (const line of k.ds ?? []) {
      const [tag, alg, dt, digest] = line.split(/\s+/);
      if (dt !== "2") continue; // SHA-256 (wat registrars vragen); SHA-1/384 niet tonen
      ds.push({ keyTag: Number(tag), algorithm: Number(alg ?? ALG_NUMBER[k.algorithm?.toLowerCase() ?? ""] ?? 13), digestType: 2, digest: digest!.toUpperCase(), text: `${dotted(zone)} IN DS ${tag} ${alg} 2 ${digest!.toUpperCase()}` });
    }
  }
  return { ds, dnskey };
}

export async function zoneDetail(z: ZoneRow, role: DnsZoneRole, shared = false): Promise<DnsZoneDetail> {
  const db = getDb();
  const [owner] = await db.select({ name: schema.users.name }).from(schema.users).where(eq(schema.users.id, z.ownerUserId));
  const nameservers = (await listNameservers({ enabledOnly: true })).map(toApiNameserver);
  const readOnly = await zoneReadOnly(role, z);
  const base = toZone(z, role, owner?.name ?? null, readOnly, shared);
  const zone = normZone(z.name);
  const glue = nameservers.filter((n) => under(n.hostname, zone)).map((n) => ({ hostname: n.hostname, ipv4: n.ipv4, ipv6: n.ipv6 }));
  let rrsets: DnsRrset[] = [];
  let serial: number | null = null;
  let ds: DnsDsRecord[] = [];
  let dnskey: string | null = null;
  let verification: DnsZoneDetail["verification"] = null;
  if (z.verifiedAt) {
    const pz = await withPdns(() => pdns().getZone(dotted(zone)));
    if (pz) {
      serial = pz.serial;
      const managed = await managedRows(z.id);
      const m = new Map(managed.map((r) => [`${r.name}|${r.type}|${r.content}`, r]));
      rrsets = (pz.rrsets ?? [])
        .filter((r) => !SKIP_TYPES.has(r.type) && r.records.length)
        .map((r) => ({
          name: relName(r.name, zone),
          fqdn: r.name.replace(/\.$/, ""),
          type: r.type,
          ttl: r.ttl,
          values: r.records.map((x) => {
            const row = m.get(`${r.name}|${r.type}|${x.content}`);
            return { value: contentToValue(r.type, x.content), managed: row ? { source: row.source as DnsManagedSource, ref: row.ref } : null };
          }),
          editable: !readOnly && (DNS_RECORD_TYPES as readonly string[]).includes(r.type) && canEditRecord(role, zone, r.name, r.type),
        }))
        .sort((a, b) => (a.name === "@" ? -1 : b.name === "@" ? 1 : a.fqdn.split(".").reverse().join(".").localeCompare(b.fqdn.split(".").reverse().join("."))) || a.type.localeCompare(b.type));
      // Een RRset heeft in DNS geen volgorde (PowerDNS geeft hem in eigen volgorde terug): NS op de apex tonen in de
      // volgorde van de NS-set, eigen waarden erachter.
      const nsRank = new Map(nameservers.map((n, i) => [n.hostname, i]));
      for (const r of rrsets) if (r.name === "@" && r.type === "NS") r.values.sort((a, b) => (nsRank.get(a.value) ?? 1e6) - (nsRank.get(b.value) ?? 1e6));
      if (z.dnssec) ({ ds, dnskey } = await withPdns(() => dsRecords(zone)));
    }
  } else {
    const c = z.verifyCheck as { status?: "ok" | "missing" | "wrong"; actual?: string[]; checkedAt?: string } | null;
    verification = {
      name: `_bssg-verify.${zone}`,
      value: domainVerifyValue(z.ownerUserId),
      status: c?.status ?? "unchecked",
      actual: c?.actual ?? [],
      checkedAt: c?.checkedAt ? new Date(c.checkedAt) : null,
    };
  }
  return { ...base, rrsets, conflictList: z.conflicts.map((c) => ({ ...c, source: c.source as DnsManagedSource })), nameservers, glue, ds, dnskey, verification, serial, negativeTtl: DNS_NEGATIVE_TTL, permissions: permissionsOf(role, readOnly) };
}

/** Eigen waarden van één RRset in PowerDNS (zonder de beheerde). */
export async function userContents(zoneId: number, zone: string, fqdn: string, type: string): Promise<{ user: string[]; managed: ManagedRow[]; ttl: number | null }> {
  const pz = await pdns().getZone(dotted(zone));
  const rr = pz?.rrsets?.find((r) => r.name === fqdn && r.type === type);
  const managed = (await managedRows(zoneId)).filter((r) => r.name === fqdn && r.type === type);
  const mc = new Set(managed.map((r) => r.content));
  return { user: (rr?.records ?? []).map((r) => r.content).filter((c) => !mc.has(c)), managed, ttl: rr?.ttl ?? null };
}

/** Alle beheerde rijen op één naam (voor de conflictregels van records.set). */
export async function managedAtName(zoneId: number, fqdn: string): Promise<ManagedRow[]> {
  return (await managedRows(zoneId)).filter((r) => r.name === fqdn);
}
