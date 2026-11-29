/**
 * Nodes als secundaire nameserver (Knot DNS op de node, zie daemon/internal/dnsnode en docs/dns.md).
 *
 * Het panel bepaalt alles: per node een rij in `dns_nameservers` (role secondary) met NS-hostnaam, IP's en een eigen
 * TSIG-sleutel (versleuteld). De daemon haalt zijn configuratie met GET /api/remote/dns (catalog zone, adressen van
 * de primaire, sleutel) en meldt elke minuut zijn zones (POST /api/remote/dns/status). Hier wordt die melding naast
 * de serials van de primaire gelegd (achterstand per zone), de gezondheid bepaald, gemeld bij uitval of een
 * achterstand langer dan N minuten, en het overzicht voor Beheer › Nodes › node › DNS gebouwd. Elke wijziging van de
 * lijst gaat naar de primaire via ./dns-nameservers (nameserversChanged).
 */
import type { DashboardAlert as DashboardAlertSchema, DnsPortCheck, NodeDnsInput, NodeDnsStatus } from "@panel/api";
import type { z } from "zod";
import { nsHostnameErrors } from "@panel/api";
import { TRPCError } from "@trpc/server";
import { and, eq, ne } from "drizzle-orm";
import { daemonFor } from "./daemon";
import { getDb, schema } from "./db";
import {
  catalogZone,
  dnsPrimary,
  ensurePrimary,
  lagMinutes,
  listNameservers,
  nameserversChanged,
  nsDomain,
  setTsigForNode,
  upsertNameserver,
  type NameserverRow,
} from "./dns-nameservers";
import { decrypt } from "./lib/crypto";
import { querySoa, rcodeName, serialBefore } from "./lib/dns-wire";
import { notify } from "./notify";

type NodeRow = typeof schema.nodes.$inferSelect;
type Status = NonNullable<NameserverRow["status"]>;
type DashboardAlert = z.infer<typeof DashboardAlertSchema>;

/** Zonder melding langer dan dit: onbereikbaar. De daemon meldt elke minuut. */
export const REPORT_STALE_MS = 3 * 60_000;

async function rowForNode(nodeId: number): Promise<NameserverRow | null> {
  const [r] = await getDb().select().from(schema.dnsNameservers).where(eq(schema.dnsNameservers.nodeId, nodeId));
  return r ?? null;
}

/** ns<n>.<NS-domein>: n = 2 + aantal bestaande secundaires, het eerste vrije nummer. */
export async function suggestHostname(): Promise<string> {
  const dom = await nsDomain();
  const taken = new Set((await listNameservers()).map((n) => n.hostname));
  for (let i = 2; i < 100; i++) if (!taken.has(`ns${i}.${dom}`)) return `ns${i}.${dom}`;
  return `ns-${Date.now()}.${dom}`;
}

/**
 * Kan een secundaire nu zijn configuratie krijgen? Alleen als eigen DNS aan staat (PowerDNS draait) en de primaire een
 * IP-adres heeft; anders is de health van de secundaires `waiting_primary` in plaats van `unreachable`.
 */
export async function primaryReadiness(): Promise<{ dnsOn: boolean; hasIp: boolean; ready: boolean }> {
  const a = dnsPrimary();
  const [dnsOn, p] = await Promise.all([a.isEnabled ? a.isEnabled() : true, ensurePrimary()]);
  const hasIp = !!(p?.ipv4 || p?.ipv6);
  return { dnsOn, hasIp, ready: dnsOn && hasIp };
}

/** Waarschuwingen over de primaire (Nameservers-overzicht, DNS-kaart van een node, dashboard). */
export function primaryWarnings(r: { dnsOn: boolean; hasIp: boolean }, secondariesOn: number): { kind: "primary_off" | "primary_no_ip"; message: string }[] {
  const w: { kind: "primary_off" | "primary_no_ip"; message: string }[] = [];
  if (!r.dnsOn && secondariesOn > 0) w.push({ kind: "primary_off", message: "The primary DNS server is switched off (Admin › Settings › DNS server): the secondary nameservers wait for it and do not answer for your zones." });
  if (!r.hasIp && (r.dnsOn || secondariesOn > 0)) w.push({ kind: "primary_no_ip", message: "The primary nameserver has no IP address: the secondaries get no configuration and Knot DNS does not start. Set its IPv4 under Admin › Settings › DNS server › Nameservers." });
  return w;
}

/** Adressen van de primaire voor de secundaires (IPv4 eerst). */
async function primaryAddresses(): Promise<string[]> {
  const p = await ensurePrimary();
  return [p?.ipv4, p?.ipv6].filter((x): x is string => !!x);
}

export interface RemoteDnsConfig {
  enabled: boolean;
  known: boolean;
  hostname?: string;
  catalog?: string;
  primaries?: string[];
  tsig?: { name: string; algorithm: string; secret: string };
}

/** GET /api/remote/dns voor een node. Uit zolang er geen sleutel of geen adres van de primaire is. */
export async function dnsConfigFor(n: NodeRow): Promise<RemoteDnsConfig> {
  if (n.isLocal) return { enabled: false, known: true };
  const r = await rowForNode(n.id);
  if (!r) return { enabled: false, known: false };
  const primaries = await primaryAddresses();
  if (!r.enabled || !r.tsigKeyName || !r.tsigKeyEnc || primaries.length === 0) return { enabled: false, known: true };
  return {
    enabled: true,
    known: true,
    hostname: r.hostname,
    catalog: await catalogZone(),
    primaries,
    tsig: { name: r.tsigKeyName, algorithm: r.tsigAlgorithm, secret: decrypt(r.tsigKeyEnc) },
  };
}

/** Vraagt de daemon de configuratie nu op te halen (best effort; anders binnen een minuut). */
export async function pokeDns(n: NodeRow, timeoutMs = 120_000): Promise<void> {
  try {
    await daemonFor(n).dnsRefresh(timeoutMs);
  } catch {
    /* de node haalt het zelf op */
  }
}

/** Wijzigingen doorgeven: primaire (NS-set, allow-axfr, also-notify) en de daemon van de node. */
async function changed(n: NodeRow | null): Promise<string[]> {
  const errors = await nameserversChanged();
  if (n) void pokeDns(n);
  return errors;
}

/** POST /api/remote/dns/enroll: alleen als het panel deze node nog niet kent (een keuze van de admin blijft gelden). */
export async function enrollNode(n: NodeRow, b: { ipv4?: string; ipv6?: string }): Promise<RemoteDnsConfig | "local"> {
  if (n.isLocal) return "local";
  if (!(await rowForNode(n.id))) {
    const ipv4 = b.ipv4 || n.publicIp || null;
    if (ipv4 || b.ipv6) {
      await upsertNameserver({ nodeId: n.id, role: "secondary", hostname: await suggestHostname(), ipv4, ipv6: b.ipv6 || null, enabled: true });
      await setTsigForNode(n.id);
      await ensurePrimary();
      await nameserversChanged();
    }
  }
  return dnsConfigFor(n);
}

const badRequest = (m: string) => new TRPCError({ code: "BAD_REQUEST", message: m });

/** admin.nodes.setDns */
export async function setDns(n: NodeRow, input: NodeDnsInput): Promise<{ errors: string[] }> {
  if (n.isLocal) throw badRequest("DNS_LOCAL_IS_PRIMARY: the panel machine runs the primary nameserver");
  if (input.enabled && !input.ipv4 && !input.ipv6) throw badRequest("DNS_IP_REQUIRED: a nameserver needs an IPv4 or IPv6 address");
  const hostname = input.hostname.toLowerCase().replace(/\.$/, "");
  // Zelfde regels als Beheer › Instellingen › DNS-server › Nameservers (één bron: dns_nameservers).
  const zoneNames = (await getDb().select({ name: schema.dnsZones.name }).from(schema.dnsZones)).map((z) => z.name);
  const err = nsHostnameErrors([hostname], zoneNames)[0];
  if (err === "invalid") throw badRequest(`DNS_NS_INVALID: ${hostname}`);
  if (err === "zone_apex") throw badRequest(`DNS_NS_ZONE_APEX: ${hostname}`);
  const [other] = await getDb()
    .select({ id: schema.dnsNameservers.id })
    .from(schema.dnsNameservers)
    .where(and(eq(schema.dnsNameservers.hostname, hostname), ne(schema.dnsNameservers.nodeId, n.id)));
  if (other) throw new TRPCError({ code: "CONFLICT", message: "DNS_HOSTNAME_TAKEN" });
  await ensurePrimary();
  const row = await upsertNameserver({ nodeId: n.id, role: "secondary", hostname, ipv4: input.ipv4, ipv6: input.ipv6, enabled: input.enabled }).catch((e: unknown) => {
    const c = (e as { cause?: { code?: string }; code?: string }).cause?.code ?? (e as { code?: string }).code;
    throw c === "23505" ? new TRPCError({ code: "CONFLICT", message: "DNS_HOSTNAME_TAKEN" }) : e;
  });
  if (input.enabled && !row.tsigKeyEnc) await setTsigForNode(n.id);
  const health = input.enabled ? (row.health === "disabled" ? "unknown" : row.health) : "disabled";
  if (health !== row.health) await getDb().update(schema.dnsNameservers).set({ health }).where(eq(schema.dnsNameservers.id, row.id));
  return { errors: await changed(n) };
}

/** admin.nodes.rotateDnsTsig: nieuwe sleutel; de primaire en de node krijgen hem direct. */
export async function rotateTsig(n: NodeRow): Promise<{ errors: string[] }> {
  const r = await rowForNode(n.id);
  if (!r || !r.enabled) throw new TRPCError({ code: "PRECONDITION_FAILED", message: "DNS_NOT_CONFIGURED" });
  await setTsigForNode(n.id);
  return { errors: await changed(n) };
}

export type PortProbe = (ip: string, zone: string, tcp: boolean) => Promise<void>;
const defaultProbe: PortProbe = async (ip, zone, tcp) => {
  const r = await querySoa(ip, zone, { tcp, timeoutMs: 4000 });
  // Elk antwoord bewijst dat poort 53 open is; REFUSED betekent wel dat de catalog zone (nog) niet geladen is.
  if (r.rcode !== 0 && r.rcode !== 5) throw new Error(rcodeName(r.rcode));
};
let probe: PortProbe = defaultProbe;
/** Alleen tests. */
export function setPortProbe(p: PortProbe | null): void {
  probe = p ?? defaultProbe;
}

/** admin.nodes.checkDnsPort: SOA-vraag voor de catalog zone over UDP en TCP vanaf het panel. */
export async function checkPort(n: NodeRow): Promise<DnsPortCheck> {
  const r = await rowForNode(n.id);
  if (!r) throw new TRPCError({ code: "PRECONDITION_FAILED", message: "DNS_NOT_CONFIGURED" });
  const ip = r.ipv4 ?? r.ipv6;
  if (!ip) throw new TRPCError({ code: "PRECONDITION_FAILED", message: "DNS_IP_REQUIRED" });
  const zone = await catalogZone();
  const errs: string[] = [];
  const one = async (tcp: boolean) => {
    try {
      await probe(ip, zone, tcp);
      return true;
    } catch (e) {
      errs.push(`${tcp ? "TCP" : "UDP"}: ${(e as Error).message}`);
      return false;
    }
  };
  const [udp, tcp] = await Promise.all([one(false), one(true)]);
  const out = { udp, tcp, error: errs.length ? errs.join("; ").slice(0, 300) : null, checkedAt: new Date() };
  await getDb()
    .update(schema.dnsNameservers)
    .set({ portCheck: { ...out, checkedAt: out.checkedAt.toISOString() } })
    .where(eq(schema.dnsNameservers.id, r.id));
  return out;
}

// ---------- meldingen van de daemon ----------

/** Serials van de primaire: van dns-primary, anders een SOA-vraag aan de primaire (hooguit 200 zones, 30 s gecachet). */
const soaCache = new Map<string, { serial: number | null; at: number }>();
export async function primarySerials(names: string[]): Promise<Map<string, number>> {
  const a = dnsPrimary();
  if (a.zoneSerials) return a.zoneSerials(names);
  const out = new Map<string, number>();
  const [ip] = await primaryAddresses();
  if (!ip) return out;
  const now = Date.now();
  await Promise.all(
    names.slice(0, 200).map(async (z) => {
      const c = soaCache.get(z);
      if (c && now - c.at < 30_000) {
        if (c.serial !== null) out.set(z, c.serial);
        return;
      }
      const r = await querySoa(ip, z, { timeoutMs: 2000 }).catch(() => null);
      const serial = r && r.rcode === 0 ? r.serial : null;
      soaCache.set(z, { serial, at: now });
      if (serial !== null) out.set(z, serial);
    }),
  );
  return out;
}
/** Alleen tests. */
export const clearSoaCache = () => soaCache.clear();

export interface DnsReport {
  enabled: boolean;
  configured?: boolean | undefined;
  running: boolean;
  tsig_key_name?: string | undefined;
  error?: string | null | undefined;
  zones: { name: string; serial: number | null; catalog?: boolean | undefined; last_transfer_at?: string | null | undefined; last_refresh_at?: string | null | undefined; error?: string | null | undefined }[];
  errors?: string[] | undefined;
  checked_at?: string | null | undefined;
}

const norm = (z: string) => (z.endsWith(".") ? z : `${z}.`).toLowerCase();

/** POST /api/remote/dns/status */
export async function storeDnsReport(n: NodeRow, b: DnsReport, now = new Date()): Promise<void> {
  const r = await rowForNode(n.id);
  if (!r) return;
  const catalog = await catalogZone();
  const zones = b.zones.filter((z) => !z.catalog && norm(z.name) !== catalog).slice(0, 20000);
  const prim = await primarySerials(zones.map((z) => norm(z.name))).catch(() => new Map<string, number>());
  const prev = new Map((r.status?.zones ?? []).map((z) => [z.name, z]));
  const out: Status["zones"] = zones.map((z) => {
    const name = norm(z.name);
    const ps = prim.get(name) ?? null;
    const behind = ps !== null && (z.serial === null || serialBefore(z.serial, ps));
    const p = prev.get(name);
    return {
      name,
      serial: z.serial,
      primarySerial: ps,
      lastTransferAt: z.last_transfer_at ?? null,
      lastRefreshAt: z.last_refresh_at ?? null,
      lagSince: behind ? (p?.lagSince ?? now.toISOString()) : null,
      error: z.error?.slice(0, 300) ?? null,
    };
  });
  const status: Status = { running: b.running, error: b.error?.slice(0, 500) ?? null, zones: out, errors: (b.errors ?? []).slice(-20).map((e) => e.slice(0, 300)), reportedAt: now.toISOString() };
  const serials = out.map((z) => z.serial).filter((s): s is number => s !== null);
  const { ready } = await primaryReadiness();
  await getDb()
    .update(schema.dnsNameservers)
    .set({ status, health: healthOf(r, status, now, ready), lastSerial: serials.length ? Math.min(...serials) : null })
    .where(eq(schema.dnsNameservers.id, r.id));
}

/** `primaryReady` = primaryReadiness().ready: zonder primaire (uit of geen IP) wacht een secundaire (`waiting_primary`). */
export function healthOf(r: Pick<NameserverRow, "enabled">, st: Status | null, now: Date, primaryReady = true): NodeDnsStatus["health"] {
  if (!r.enabled) return "disabled";
  if (!primaryReady) return "waiting_primary";
  if (!st) return "unknown";
  if (!st.running || now.getTime() - new Date(st.reportedAt).getTime() > REPORT_STALE_MS) return "unreachable";
  if (st.zones.some((z) => z.lagSince)) return "lagging";
  return "ok";
}

// ---------- bewaking: meldingen bij uitval en achterstand ----------

const notified = new Map<number, "down" | "lagging">();
/** Alleen tests. */
export const resetDnsMonitor = () => notified.clear();

/** Vanuit de monitor (elke minuut): gezondheid bijwerken en admins melden bij een overgang. */
export async function checkNameservers(now = new Date()): Promise<void> {
  const db = getDb();
  const rows = await db.select().from(schema.dnsNameservers).where(and(eq(schema.dnsNameservers.role, "secondary"), eq(schema.dnsNameservers.enabled, true)));
  if (rows.length === 0) return;
  const nodes = new Map((await db.select({ id: schema.nodes.id, name: schema.nodes.name }).from(schema.nodes)).map((x) => [x.id, x.name]));
  const lagMs = (await lagMinutes()) * 60_000;
  const { ready } = await primaryReadiness();
  for (const r of rows) {
    const health = healthOf(r, r.status, now, ready);
    if (health !== r.health) await db.update(schema.dnsNameservers).set({ health }).where(eq(schema.dnsNameservers.id, r.id));
    // Alleen melden als er al eens een melding was (een net aangezette node start nog).
    if (!r.status) continue;
    const lagging = (r.status.zones ?? []).filter((z) => z.lagSince && now.getTime() - new Date(z.lagSince).getTime() >= lagMs);
    const state: "down" | "lagging" | null = health === "unreachable" ? "down" : lagging.length ? "lagging" : null;
    const was = notified.get(r.id);
    const base = { hostname: r.hostname, nodeName: r.nodeId ? (nodes.get(r.nodeId) ?? null) : null };
    if (state && state !== was) {
      notified.set(r.id, state);
      const minutes = state === "lagging" ? Math.round(Math.max(...lagging.map((z) => now.getTime() - new Date(z.lagSince!).getTime())) / 60_000) : null;
      await notify({ kind: "dns_nameserver", state, ...base, zones: lagging.map((z) => z.name), minutes, error: state === "down" ? (r.status.error ?? (r.status.running ? "no report from the node" : "Knot DNS is not running")) : null }, { server: null, hooks: [], admin: true, users: [] });
    } else if (!state && was && health === "ok") {
      notified.delete(r.id);
      await notify({ kind: "dns_nameserver", state: "ok", ...base, zones: [], minutes: null, error: null }, { server: null, hooks: [], admin: true, users: [] });
    }
  }
}

// ---------- overzicht (Beheer › Nodes › node › DNS) ----------

const v4net = (ip: string | null) => (ip && /^\d+\.\d+\.\d+\.\d+$/.test(ip) ? ip.split(".").slice(0, 3).join(".") : null);

/** Waarschuwingen over de hele set: één nameserver, alles op één machine of in hetzelfde /24. */
export function setWarnings(list: { hostname: string; ipv4: string | null; ipv6: string | null; enabled: boolean; health: string; role: string }[]): NodeDnsStatus["warnings"] {
  const on = list.filter((n) => n.enabled);
  const w: NodeDnsStatus["warnings"] = [];
  if (on.length < 2) w.push({ kind: "single_nameserver", message: "Only one nameserver: if it fails, all your domains stop resolving. Registrars usually require at least two." });
  const ips = on.map((n) => n.ipv4 ?? n.ipv6).filter((x): x is string => !!x);
  if (on.length >= 2 && new Set(ips).size === 1 && ips.length === on.length) w.push({ kind: "same_machine", message: "All nameservers run on the same machine (same IP): one outage takes them all down." });
  else if (on.length >= 2) {
    const nets = on.map((n) => v4net(n.ipv4));
    if (nets.every((x) => x !== null) && new Set(nets).size === 1) w.push({ kind: "same_network", message: `All nameservers are in the same /24 network (${nets[0]}.0/24): put at least one in another network.` });
  }
  for (const n of on) if (!n.ipv4 && !n.ipv6) w.push({ kind: "no_ip", message: `${n.hostname} has no IP address.` });
  return w;
}

export async function dnsStatus(n: NodeRow, now = new Date()): Promise<NodeDnsStatus> {
  const db = getDb();
  await ensurePrimary();
  const [r, all, nodes, catalog, dom, lag, prim] = await Promise.all([
    rowForNode(n.id),
    db.select().from(schema.dnsNameservers),
    db.select({ id: schema.nodes.id, name: schema.nodes.name }).from(schema.nodes),
    catalogZone(),
    nsDomain(),
    lagMinutes(),
    primaryReadiness(),
  ]);
  const nodeName = new Map(nodes.map((x) => [x.id, x.name]));
  // Volgorde van de NS-set (position), zoals in Beheer › Instellingen › DNS-server › Nameservers.
  const sorted = all.sort((a, b) => a.position - b.position || (a.role === b.role ? a.hostname.localeCompare(b.hostname) : a.role === "primary" ? -1 : 1));
  const summaries = sorted.map((x) => ({
    id: x.id,
    hostname: x.hostname,
    role: x.role as "primary" | "secondary",
    nodeId: x.nodeId,
    nodeName: x.nodeId ? (nodeName.get(x.nodeId) ?? null) : null,
    ipv4: x.ipv4,
    ipv6: x.ipv6,
    enabled: x.enabled,
    health: (x.role === "primary" ? (x.enabled && prim.dnsOn ? "ok" : "disabled") : healthOf(x, x.status, now, prim.ready)) as NodeDnsStatus["health"],
    reportedAt: x.status ? new Date(x.status.reportedAt) : null,
    zones: x.status?.zones.length ?? 0,
    behind: x.status?.zones.filter((z) => z.lagSince).length ?? 0,
  }));
  // Glue: A/AAAA van de NS-hostnamen. Staat het NS-domein zelf op de eigen DNS, dan zet dns-primary ze (auto).
  const auto = (await dnsPrimary().hasZone?.(dom).catch(() => false)) ?? false;
  const glue = sorted
    .filter((x) => x.enabled)
    .flatMap((x) => [
      ...(x.ipv4 ? [{ hostname: x.hostname, type: "A" as const, value: x.ipv4, auto }] : []),
      ...(x.ipv6 ? [{ hostname: x.hostname, type: "AAAA" as const, value: x.ipv6, auto }] : []),
    ]);
  const warnings = [...primaryWarnings(prim, sorted.filter((x) => x.role === "secondary" && x.enabled).length), ...setWarnings(sorted)];
  const health = r ? healthOf(r, r.status, now, prim.ready) : "disabled";
  if (r?.enabled && r.portCheck && (!r.portCheck.udp || !r.portCheck.tcp)) warnings.push({ kind: "port_closed", message: `Port 53 of ${r.hostname} is not reachable from the panel (${r.portCheck.error ?? "closed"}).` });
  if (r?.enabled && health === "unreachable") warnings.push({ kind: "unreachable", message: `${r.hostname} does not report: the node is offline or Knot DNS is not running.` });
  const behind = r?.status?.zones.filter((z) => z.lagSince) ?? [];
  if (r?.enabled && behind.length) warnings.push({ kind: "lagging", message: `${behind.length} zone(s) behind the primary: ${behind.slice(0, 5).map((z) => z.name).join(", ")}` });
  return {
    available: !n.isLocal,
    enabled: r?.enabled ?? false,
    hostname: r?.hostname ?? null,
    suggestedHostname: r?.hostname ?? (await suggestHostname()),
    ipv4: r?.ipv4 ?? null,
    ipv6: r?.ipv6 ?? null,
    nodeIpv4: n.publicIp,
    tsig: r?.tsigKeyName ? { name: r.tsigKeyName, algorithm: r.tsigAlgorithm, rotatedAt: r.tsigRotatedAt } : null,
    health,
    report: r?.status ? { running: r.status.running, error: r.status.error, errors: r.status.errors, reportedAt: new Date(r.status.reportedAt) } : null,
    zones: (r?.status?.zones ?? []).map((z) => ({
      name: z.name,
      serial: z.serial,
      primarySerial: z.primarySerial,
      inSync: !z.lagSince && z.serial !== null,
      lastTransferAt: z.lastTransferAt ? new Date(z.lastTransferAt) : null,
      lastRefreshAt: z.lastRefreshAt ? new Date(z.lastRefreshAt) : null,
      lagSince: z.lagSince ? new Date(z.lagSince) : null,
      error: z.error,
    })),
    portCheck: r?.portCheck ? { ...r.portCheck, checkedAt: new Date(r.portCheck.checkedAt) } : null,
    nsDomain: dom,
    catalog,
    lagMinutes: lag,
    nameservers: summaries,
    glue,
    warnings,
  };
}

/** Dashboard: secundaires die onbereikbaar zijn of achterlopen. */
export async function dnsAlerts(now: Date): Promise<DashboardAlert[]> {
  const rows = await getDb().select().from(schema.dnsNameservers).where(and(eq(schema.dnsNameservers.role, "secondary"), eq(schema.dnsNameservers.enabled, true)));
  const out: DashboardAlert[] = [];
  if (rows.length) {
    const prim = await primaryReadiness();
    for (const w of primaryWarnings(prim, rows.length)) out.push({ kind: "dns_nameserver", message: w.message, at: now, serverUuid: null, nodeId: null });
    if (!prim.ready) return out;
  }
  for (const r of rows) {
    const h = healthOf(r, r.status, now);
    if (h === "unreachable") out.push({ kind: "dns_nameserver", message: `Nameserver ${r.hostname} does not report (node offline or Knot DNS stopped)`, at: r.status ? new Date(r.status.reportedAt) : now, serverUuid: null, nodeId: r.nodeId });
    else if (h === "lagging") out.push({ kind: "dns_nameserver", message: `Nameserver ${r.hostname} is behind the primary in ${r.status!.zones.filter((z) => z.lagSince).length} zone(s)`, at: now, serverUuid: null, nodeId: r.nodeId });
  }
  return out;
}
