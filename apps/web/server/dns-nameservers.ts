/**
 * De lijst met nameservers van de eigen DNS (tabel `dns_nameservers`): de primaire (PowerDNS op de panelmachine) en
 * de secundaires op nodes (Knot DNS, zie ./dns-secondary). Dit is de afspraak met de primaire (dns-primary):
 *
 * - `listNameservers()` levert de nameservers; met `{ enabledOnly: true }` precies de NS-set van alle zones.
 * - `upsertNameserver()` maakt of wijzigt een rij (één per node; de primaire hangt aan de lokale node).
 * - `setTsigForNode()` maakt (of roteert) de TSIG-sleutel van een secundaire; het geheim staat versleuteld in
 *   `tsig_key_enc` en gaat alleen naar die node (GET /api/remote/dns) en naar de primaire (TSIG-ALLOW-AXFR).
 * - `onNameserversChanged(fn)`: dns-primary registreert hier bij de start een functie die de NS-records van alle zones,
 *   ALSO-NOTIFY, TSIG-ALLOW-AXFR (de sleutels uit `listNameservers({ enabledOnly: true, withSecrets: true })`) en de
 *   A/AAAA-records van de NS-hostnamen in een eigen zone bijwerkt via de PowerDNS-API. Elke wijziging hier roept
 *   `nameserversChanged()` aan.
 * - `registerDnsPrimary()`: optionele bronnen van dns-primary (serials van de primaire, welke zones er zijn). Zonder
 *   die bron vraagt het panel de serial zelf op bij het adres van de primaire (SOA over UDP, ./lib/dns-wire).
 *
 * De catalog zone heet standaard `catalog.invalid.` (setting `dns_catalog_zone`); het domein van de NS-hostnamen is
 * `dns_ns_domain` of het panel-domein zonder het eerste label (panel.example.com → ns1.example.com).
 *
 * Eén bron van waarheid: deze tabel (hostnamen, IP's, aan/uit, `position` = volgorde in de NS-set) en `dns_ns_domain`,
 * te beheren in Beheer › Instellingen › DNS-server › Nameservers en per node. panel.env (DNS_PRIMARY_HOSTNAME/_IPV4/_IPV6)
 * is alleen de startwaarde van de primaire (`ensurePrimary`), behalve met DNS_PRIMARY_OVERRIDE=1 (`primaryEnvLocks`).
 */
import { randomBytes } from "node:crypto";
import { and, asc, eq, sql } from "drizzle-orm";
import { getDb, schema } from "./db";
import { getEnv } from "./env";
import { decrypt, encrypt } from "./lib/crypto";

export type NameserverRow = typeof schema.dnsNameservers.$inferSelect;
export type NameserverRole = "primary" | "secondary";

export interface Nameserver {
  id: number;
  hostname: string;
  ipv4: string | null;
  ipv6: string | null;
  role: NameserverRole;
  nodeId: number | null;
  enabled: boolean;
  /** Volgorde in de NS-set (oplopend). */
  position: number;
  /** Met punt aan het eind; null bij de primaire. */
  tsigKeyName: string | null;
  tsigAlgorithm: string;
  /** Alleen met `withSecrets`. */
  tsigSecret?: string | null;
  lastSerial: number | null;
  health: string;
}

export const DEFAULT_CATALOG = "catalog.invalid.";
export const TSIG_ALGORITHM = "hmac-sha256";

const fqdn = (s: string) => (s.endsWith(".") ? s : `${s}.`);

export function toNameserver(r: NameserverRow, withSecrets = false): Nameserver {
  const out: Nameserver = {
    id: r.id,
    hostname: r.hostname,
    ipv4: r.ipv4,
    ipv6: r.ipv6,
    role: r.role as NameserverRole,
    nodeId: r.nodeId,
    enabled: r.enabled,
    position: r.position,
    tsigKeyName: r.tsigKeyName,
    tsigAlgorithm: r.tsigAlgorithm,
    lastSerial: r.lastSerial,
    health: r.health,
  };
  if (withSecrets) out.tsigSecret = r.tsigKeyEnc ? decrypt(r.tsigKeyEnc) : null;
  return out;
}

async function setting(key: string): Promise<unknown> {
  const [r] = await getDb().select().from(schema.settings).where(eq(schema.settings.key, key));
  return r?.value;
}

/** Naam van de catalog zone (met punt). */
export async function catalogZone(): Promise<string> {
  const v = await setting("dns_catalog_zone");
  return typeof v === "string" && v ? fqdn(v.toLowerCase()) : DEFAULT_CATALOG;
}

/** Domein van de NS-hostnamen (zonder punt): setting dns_ns_domain, anders PANEL_DOMAIN zonder het eerste label. */
export async function nsDomain(): Promise<string> {
  const v = await setting("dns_ns_domain");
  if (typeof v === "string" && v) return v.toLowerCase().replace(/\.$/, "");
  const d = getEnv().PANEL_DOMAIN.toLowerCase();
  const parts = d.split(".");
  return parts.length > 2 ? parts.slice(1).join(".") : d;
}

/** De setting dns_ns_domain zelf (null = niet gezet, dan afgeleid van PANEL_DOMAIN). */
export async function nsDomainSetting(): Promise<string | null> {
  const v = await setting("dns_ns_domain");
  return typeof v === "string" && v ? v.toLowerCase().replace(/\.$/, "") : null;
}

/** dns_ns_domain zetten (null = wissen). */
export async function setNsDomainSetting(domain: string | null): Promise<void> {
  const db = getDb();
  if (domain === null) {
    await db.delete(schema.settings).where(eq(schema.settings.key, "dns_ns_domain"));
    return;
  }
  const value = domain.toLowerCase().replace(/\.$/, "");
  await db.insert(schema.settings).values({ key: "dns_ns_domain", value }).onConflictDoUpdate({ target: schema.settings.key, set: { value, updatedAt: new Date() } });
}

/** Minuten achterstand voordat een melding gaat (setting dns_lag_minutes, standaard 15). */
export async function lagMinutes(): Promise<number> {
  const v = await setting("dns_lag_minutes");
  return typeof v === "number" && v >= 1 && v <= 1440 ? v : 15;
}

export async function listNameservers(opts: { enabledOnly?: boolean; withSecrets?: boolean } = {}): Promise<Nameserver[]> {
  const db = getDb();
  const rows = await db
    .select()
    .from(schema.dnsNameservers)
    .where(opts.enabledOnly ? eq(schema.dnsNameservers.enabled, true) : undefined)
    .orderBy(...nameserverOrder);
  return rows.map((r) => toNameserver(r, opts.withSecrets));
}

/** Volgorde van de NS-set: position, dan de primaire eerst, dan de hostnaam. */
export const nameserverOrder = [asc(schema.dnsNameservers.position), asc(schema.dnsNameservers.role), asc(schema.dnsNameservers.hostname)] as const;

/** Volgende vrije plek achteraan de NS-set. */
async function nextPosition(): Promise<number> {
  const [r] = await getDb()
    .select({ n: sql<number>`coalesce(max(${schema.dnsNameservers.position}) + 1, 0)::int` })
    .from(schema.dnsNameservers);
  return Number(r?.n ?? 0);
}

export interface NameserverInput {
  nodeId: number | null;
  role: NameserverRole;
  hostname: string;
  ipv4: string | null;
  ipv6: string | null;
  enabled?: boolean;
}

/** Rij voor deze node (of de primaire zonder node) maken of bijwerken. Roept nameserversChanged() niet zelf aan. */
export async function upsertNameserver(input: NameserverInput): Promise<NameserverRow> {
  const db = getDb();
  const hostname = input.hostname.toLowerCase().replace(/\.$/, "");
  const where = input.nodeId === null ? and(eq(schema.dnsNameservers.role, input.role)) : eq(schema.dnsNameservers.nodeId, input.nodeId);
  const [cur] = await db.select().from(schema.dnsNameservers).where(where).limit(1);
  const values = { hostname, ipv4: input.ipv4, ipv6: input.ipv6, role: input.role, nodeId: input.nodeId, ...(input.enabled === undefined ? {} : { enabled: input.enabled }), updatedAt: new Date() };
  if (cur) {
    const [r] = await db.update(schema.dnsNameservers).set(values).where(eq(schema.dnsNameservers.id, cur.id)).returning();
    return r!;
  }
  const [r] = await db.insert(schema.dnsNameservers).values({ ...values, position: await nextPosition() }).returning();
  return r!;
}

/** Nieuwe TSIG-sleutel (of de meegegeven) voor de secundaire van deze node. Naam per generatie: panel-ns-node<id>-g<n>. */
export async function setTsigForNode(nodeId: number, key?: { name: string; secret: string }): Promise<{ name: string; secret: string }> {
  const db = getDb();
  const [cur] = await db.select().from(schema.dnsNameservers).where(eq(schema.dnsNameservers.nodeId, nodeId));
  if (!cur) throw new Error(`no nameserver for node ${nodeId}`);
  const gen = Number(/-g(\d+)\.$/.exec(cur.tsigKeyName ?? "")?.[1] ?? 0) + 1;
  const k = key ?? { name: `panel-ns-node${nodeId}-g${gen}.`, secret: randomBytes(32).toString("base64") };
  await db
    .update(schema.dnsNameservers)
    .set({ tsigKeyName: fqdn(k.name), tsigAlgorithm: TSIG_ALGORITHM, tsigKeyEnc: encrypt(k.secret), tsigRotatedAt: new Date(), updatedAt: new Date() })
    .where(eq(schema.dnsNameservers.id, cur.id));
  return { name: fqdn(k.name), secret: k.secret };
}

type Listener = (list: Nameserver[]) => Promise<void> | void;
const listeners = new Set<Listener>();

/** dns-primary registreert hier zijn bijwerkfunctie; geeft een functie terug om af te melden. */
export function onNameserversChanged(fn: Listener): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

/**
 * Na elke wijziging van de lijst: de listeners krijgen de ingeschakelde nameservers met hun geheimen. Fouten van een
 * listener worden gelogd en teruggegeven (de wijziging zelf blijft staan; de primaire haalt bij zijn volgende start of
 * aanroep alles opnieuw op).
 */
export async function nameserversChanged(): Promise<string[]> {
  if (listeners.size === 0) return [];
  const list = await listNameservers({ enabledOnly: true, withSecrets: true });
  const errors: string[] = [];
  for (const fn of listeners) {
    try {
      await fn(list);
    } catch (e) {
      console.error("[dns] nameserver listener:", e);
      errors.push((e as Error).message ?? String(e));
    }
  }
  return errors;
}

/** Optionele bronnen van dns-primary. */
export interface DnsPrimaryAdapter {
  /** Serial per zone op de primaire (namen met punt). */
  zoneSerials?(names: string[]): Promise<Map<string, number>>;
  /** Staat deze zone (zonder of met punt) op de eigen DNS? Voor de glue-uitleg. */
  hasZone?(name: string): Promise<boolean>;
  /** Draait de primaire (eigen DNS aan)? Zonder deze bron gaat het panel ervan uit dat hij draait. */
  isEnabled?(): Promise<boolean>;
}
let adapter: DnsPrimaryAdapter = {};
export function registerDnsPrimary(a: DnsPrimaryAdapter): void {
  adapter = a;
}
export const dnsPrimary = (): DnsPrimaryAdapter => adapter;

const V4 = /^(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(\.(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$/;
const asV4 = (v: string | null | undefined) => (v && V4.test(v.trim()) ? v.trim() : null);

/** Voorstel voor de IP's van de primaire (zonder DNS_PRIMARY_*): NODE_PUBLIC_IP, MAIL_PUBLIC_IPV4, het IP van de lokale node. */
export async function primaryIpSuggestion(): Promise<{ ipv4: string | null; ipv6: string | null }> {
  const env = getEnv();
  const [local] = await getDb().select({ publicIp: schema.nodes.publicIp }).from(schema.nodes).where(eq(schema.nodes.isLocal, true));
  return { ipv4: asV4(env.NODE_PUBLIC_IP) ?? env.MAIL_PUBLIC_IPV4 ?? asV4(local?.publicIp) ?? null, ipv6: env.MAIL_PUBLIC_IPV6 ?? null };
}

/** Welke velden van de primaire panel.env vastzet: alleen met DNS_PRIMARY_OVERRIDE=1, en dan de gezette variabelen. */
export function primaryEnvLocks(): { hostname: string | null; ipv4: string | null; ipv6: string | null } {
  const e = getEnv();
  if (!e.DNS_PRIMARY_OVERRIDE) return { hostname: null, ipv4: null, ipv6: null };
  return { hostname: e.DNS_PRIMARY_HOSTNAME ?? null, ipv4: e.DNS_PRIMARY_IPV4 ?? null, ipv6: e.DNS_PRIMARY_IPV6 ?? null };
}

/**
 * De primaire: bestaande rij (nooit overschreven), of een nieuwe op de lokale node. Startwaarden: DNS_PRIMARY_HOSTNAME
 * (anders ns1.<NS-domein>), DNS_PRIMARY_IPV4/_IPV6 (anders het voorstel van primaryIpSuggestion), vooraan in de NS-set.
 */
export async function ensurePrimary(): Promise<NameserverRow | null> {
  const db = getDb();
  const [cur] = await db.select().from(schema.dnsNameservers).where(eq(schema.dnsNameservers.role, "primary")).limit(1);
  if (cur) return cur;
  const [local] = await db.select().from(schema.nodes).where(eq(schema.nodes.isLocal, true));
  const env = getEnv();
  const sug = await primaryIpSuggestion();
  const ipv4 = env.DNS_PRIMARY_IPV4 ?? sug.ipv4;
  const ipv6 = env.DNS_PRIMARY_IPV6 ?? sug.ipv6;
  const [first] = await db.select({ p: sql<number>`coalesce(min(${schema.dnsNameservers.position}), 1)::int` }).from(schema.dnsNameservers);
  const [r] = await db
    .insert(schema.dnsNameservers)
    .values({ hostname: env.DNS_PRIMARY_HOSTNAME ?? `ns1.${await nsDomain()}`, role: "primary", nodeId: local?.id ?? null, ipv4: ipv4 || null, ipv6: ipv6 || null, position: Math.min(0, Number(first?.p ?? 1) - 1) })
    .onConflictDoNothing()
    .returning();
  if (r) return r;
  const [again] = await db.select().from(schema.dnsNameservers).where(eq(schema.dnsNameservers.role, "primary")).limit(1);
  return again ?? null;
}
