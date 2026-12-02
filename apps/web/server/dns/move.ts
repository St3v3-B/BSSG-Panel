/**
 * DNS meeverhuizen bij admin.servers.transfer (zie routers/transfer.ts).
 *
 * Staat een domein van de server in een zone van de eigen DNS, dan zet het panel vóór de route op de doelnode komt de
 * records om die naar de oude node wijzen (A/AAAA met het IP van de oude node, CNAME naar de fqdn van de oude node), met
 * een korte TTL, en wacht (begrensd) tot de secundaires de nieuwe serial hebben. Zo ziet Let's Encrypt bij de eerste
 * certificaataanvraag op de doelnode meteen het goede adres.
 *
 * - Eigen waarden én panelwaarden (dns_managed_records) worden omgezet; andere waarden (bv. een eigen proxy) blijven staan.
 * - Zolang de verhuizing loopt rekent de zonesynchronisatie (desiredRecords) voor deze server al met de doelnode
 *   (`dnsNodeOverrides`), zodat een tussentijdse sync niets terugdraait.
 * - Mislukt de verhuizing: `revertDnsMove` zet precies de omgezette RRsets terug (alleen als ze sindsdien niet veranderd
 *   zijn). Gelukt: `finishDnsMove` zet de oorspronkelijke TTL terug; daarna synchroniseert de aanroeper de zones.
 * - Domeinen buiten de eigen DNS: niets veranderd, ze staan in `manual` (de gebruiker moet ze zelf omzetten).
 *
 * De logica is los te testen: alles wat PowerDNS, de database, DNS-vragen of de klok raakt zit in `DnsMoveDeps`.
 */
import { isIP } from "node:net";
import { and, eq } from "drizzle-orm";
import { getDb, schema } from "../db";
import { listNameservers } from "../dns-nameservers";
import { dns } from "../lib/dns";
import { querySoa, serialBefore } from "../lib/dns-wire";
import { httpEntry, nodeIp } from "../relay";
import { pdns, type PdnsRrset, type RrsetChange } from "./pdns";
import { zoneForHostname } from "./zones";

/** TTL van omgezette records tijdens de verhuizing. */
export const MOVE_TTL = 60;
/** Hoe lang (en hoe vaak) er op de secundaires gewacht wordt; tests zetten dit lager. */
export const dnsMoveTiming = { timeoutMs: 75_000, pollMs: 2_000 };

export type AddrKind = "http" | "node";

/** Adressen van een node zoals ze in DNS staan. `fqdns`: de namen waar een CNAME naar kan wijzen. */
export interface NodeAddrs {
  v4: string | null;
  v6: string | null;
  fqdns: string[];
}

/** Wat er per type vervangen wordt: oud → nieuw (null = waarde weghalen, de doelnode heeft die adresfamilie niet). */
export interface AddrMap {
  A: Map<string, string | null>;
  AAAA: Map<string, string | null>;
  CNAME: Map<string, string>;
}

export interface MoveDomain {
  hostname: string;
  wildcard: boolean;
  protocol: string;
}

export interface ManagedRecord {
  name: string;
  type: string;
  content: string;
  source: string;
  ref: string | null;
  ttl: number;
  adopted: boolean;
}

export interface RrsetEdit {
  zoneId: number;
  /** Zone met punt. */
  zone: string;
  name: string;
  type: string;
  before: { ttl: number; contents: string[] };
  after: { ttl: number; contents: string[] };
  /** Beheerde rijen van deze RRset vóór de wijziging (voor terugzetten). */
  managedBefore?: ManagedRecord[];
}

export interface DnsMovePlan {
  edits: RrsetEdit[];
  /** Hostnamen waarvan records zijn (of worden) omgezet. */
  switched: string[];
  /** Hostnamen in de eigen DNS waar niets naar de oude node wees. */
  unchanged: string[];
  /** Hostnamen buiten de eigen DNS: zelf omzetten. */
  manual: string[];
  errors: string[];
}

export interface DnsMoveResult {
  switched: string[];
  manual: string[];
  /** Nameservers (hostnaam) die binnen de wachttijd de nieuwe serial nog niet hadden. */
  notPropagated: string[];
  errors: string[];
}

export interface DnsMoveDeps {
  zoneFor(hostname: string): Promise<{ id: number; name: string } | null>;
  rrsets(zone: string): Promise<PdnsRrset[]>;
  patch(zone: string, changes: RrsetChange[]): Promise<void>;
  notify(zone: string): Promise<void>;
  /** SOA-serial op de primaire (PowerDNS-API). */
  primarySerial(zone: string): Promise<number | null>;
  /** Secundaires die aan staan, met het adres om ze te vragen. */
  secondaries(): Promise<Array<{ hostname: string; ip: string }>>;
  /** SOA-serial die een nameserver nu geeft (null = geen antwoord). */
  soa(ip: string, zone: string): Promise<number | null>;
  managedRows(zoneId: number, name: string, type: string): Promise<ManagedRecord[]>;
  setManagedRows(zoneId: number, name: string, type: string, rows: ManagedRecord[]): Promise<void>;
  now(): number;
  sleep(ms: number): Promise<void>;
}

// ---------- pure functies ----------

const dot = (n: string) => (n.endsWith(".") ? n : `${n}.`).toLowerCase();
const normIp = (ip: string) => ip.toLowerCase();

/** Vervangingen van `from` naar `to`; gelijke adressen worden niet opgenomen. */
export function addrMap(from: NodeAddrs, to: NodeAddrs): AddrMap {
  const m: AddrMap = { A: new Map(), AAAA: new Map(), CNAME: new Map() };
  if (from.v4 && from.v4 !== to.v4) m.A.set(from.v4, to.v4);
  if (from.v6 && normIp(from.v6) !== (to.v6 && normIp(to.v6))) m.AAAA.set(normIp(from.v6), to.v6);
  const target = to.fqdns[0];
  if (target) for (const f of from.fqdns) if (dot(f) !== dot(target) && !to.fqdns.some((t) => dot(t) === dot(f))) m.CNAME.set(dot(f), dot(target));
  return m;
}

/** Nieuwe inhoud van een RRset, of null als er niets naar de oude node wijst. */
export function rewriteContents(type: string, contents: string[], map: AddrMap): string[] | null {
  let changed = false;
  const out: string[] = [];
  for (const c of contents) {
    let next: string | null = c;
    if (type === "A" && map.A.has(c)) next = map.A.get(c)!;
    else if (type === "AAAA" && map.AAAA.has(normIp(c))) next = map.AAAA.get(normIp(c))!;
    else if (type === "CNAME" && map.CNAME.has(dot(c))) next = map.CNAME.get(dot(c))!;
    if (next !== c) changed = true;
    if (next !== null && !out.includes(next)) out.push(next);
  }
  return changed ? out : null;
}

/** Beheerde rijen meenemen: oude inhoud wordt nieuwe inhoud (weg als die er al is of null is). */
export function rewriteManaged(rows: ManagedRecord[], type: string, map: AddrMap): ManagedRecord[] {
  const out: ManagedRecord[] = [];
  for (const r of rows) {
    const next = rewriteContents(type, [r.content], map);
    const content = next === null ? r.content : next[0];
    if (content === undefined) continue;
    if (out.some((o) => o.content === content)) continue;
    out.push({ ...r, content });
  }
  return out;
}

const MOVE_TYPES = ["A", "AAAA", "CNAME"] as const;

/**
 * Welke RRsets omgezet moeten worden. `maps.http` geldt voor web-domeinen (HTTP-ingang, eventueel de relay),
 * `maps.node` voor Minecraft-domeinen (het directe IP van de node).
 */
export async function planDnsMove(domains: MoveDomain[], maps: Record<AddrKind, AddrMap>, deps: Pick<DnsMoveDeps, "zoneFor" | "rrsets">): Promise<DnsMovePlan> {
  const plan: DnsMovePlan = { edits: [], switched: [], unchanged: [], manual: [], errors: [] };
  const cache = new Map<string, PdnsRrset[]>();
  for (const d of domains) {
    const host = d.hostname.toLowerCase();
    let z: { id: number; name: string } | null;
    try {
      z = await deps.zoneFor(host);
    } catch (e) {
      plan.errors.push(`${host}: ${(e as Error).message}`);
      plan.manual.push(host);
      continue;
    }
    if (!z) {
      plan.manual.push(host);
      continue;
    }
    const zone = dot(z.name);
    let rr = cache.get(zone);
    if (!rr) {
      try {
        rr = await deps.rrsets(zone);
      } catch (e) {
        plan.errors.push(`${zone}: ${(e as Error).message}`);
        plan.manual.push(host);
        continue;
      }
      cache.set(zone, rr);
    }
    const names = [dot(host), ...(d.wildcard ? [`*.${dot(host)}`] : [])];
    const map = maps[d.protocol === "minecraft" ? "node" : "http"];
    let any = false;
    for (const r of rr) {
      if (!names.includes(r.name.toLowerCase()) || !(MOVE_TYPES as readonly string[]).includes(r.type)) continue;
      if (plan.edits.some((e) => e.zone === zone && e.name === r.name && e.type === r.type)) {
        any = true;
        continue;
      }
      const contents = r.records.filter((x) => !x.disabled).map((x) => x.content);
      const next = rewriteContents(r.type, contents, map);
      if (!next) continue;
      plan.edits.push({ zoneId: z.id, zone, name: r.name, type: r.type, before: { ttl: r.ttl, contents }, after: { ttl: MOVE_TTL, contents: next } });
      any = true;
    }
    (any ? plan.switched : plan.unchanged).push(host);
  }
  return plan;
}

const change = (e: RrsetEdit, v: { ttl: number; contents: string[] }): RrsetChange =>
  v.contents.length ? { name: e.name, type: e.type, ttl: v.ttl, changetype: "REPLACE", records: v.contents.map((content) => ({ content, disabled: false })) } : { name: e.name, type: e.type, changetype: "DELETE" };

const byZone = (edits: RrsetEdit[]) => {
  const m = new Map<string, RrsetEdit[]>();
  for (const e of edits) m.set(e.zone, [...(m.get(e.zone) ?? []), e]);
  return m;
};

const sameSet = (a: string[], b: string[]) => a.length === b.length && a.every((x) => b.includes(x));

/** Huidige inhoud van de RRsets van de plannen (per zone één keer opgehaald). */
async function currentOf(edits: RrsetEdit[], deps: Pick<DnsMoveDeps, "rrsets">): Promise<Map<RrsetEdit, string[] | null>> {
  const out = new Map<RrsetEdit, string[] | null>();
  for (const [zone, list] of byZone(edits)) {
    const rr = await deps.rrsets(zone);
    for (const e of list) {
      const r = rr.find((x) => x.name === e.name && x.type === e.type);
      out.set(e, r ? r.records.filter((x) => !x.disabled).map((x) => x.content) : null);
    }
  }
  return out;
}

// ---------- uitvoeren ----------

/**
 * Records omzetten (per zone één PATCH) en de beheerde rijen meenemen; daarna NOTIFY. Mislukt een zone, dan wordt wat
 * al omgezet was teruggezet en gooit de functie.
 */
export async function applyDnsMove(plan: DnsMovePlan, maps: Record<AddrKind, AddrMap>, deps: DnsMoveDeps): Promise<void> {
  const done: RrsetEdit[] = [];
  try {
    for (const [zone, list] of byZone(plan.edits)) {
      for (const e of list) e.managedBefore = await deps.managedRows(e.zoneId, e.name, e.type);
      await deps.patch(zone, list.map((e) => change(e, e.after)));
      done.push(...list);
      for (const e of list) {
        if (!e.managedBefore?.length) continue;
        // Welke map: de waarde die vervangen werd hoort bij één van beide; beide proberen is veilig (andere adressen).
        let rows = rewriteManaged(e.managedBefore, e.type, maps.http);
        rows = rewriteManaged(rows, e.type, maps.node);
        await deps.setManagedRows(e.zoneId, e.name, e.type, rows);
      }
      await deps.notify(zone).catch(() => undefined);
    }
  } catch (err) {
    await revertDnsMove({ ...plan, edits: done }, deps).catch(() => undefined);
    throw err;
  }
}

/**
 * Wachten tot de secundaires de serial van de primaire (na de wijziging) hebben, of tot de tijd om is. Geeft de
 * hostnamen van nameservers die nog achterliepen. De primaire zelf is na de PATCH meteen bij (API = bron).
 */
export async function waitForDns(zones: string[], deps: DnsMoveDeps, timing = dnsMoveTiming): Promise<string[]> {
  if (!zones.length) return [];
  const want = new Map<string, number>();
  for (const z of zones) {
    const s = await deps.primarySerial(z).catch(() => null);
    if (s !== null) want.set(z, s);
  }
  const secondaries = await deps.secondaries().catch(() => []);
  const pending = new Map<string, { hostname: string; ip: string; zones: Set<string> }>();
  for (const ns of secondaries) pending.set(ns.hostname, { ...ns, zones: new Set(want.keys()) });
  const t0 = deps.now();
  for (;;) {
    for (const p of [...pending.values()]) {
      for (const z of [...p.zones]) {
        const s = await deps.soa(p.ip, z).catch(() => null);
        if (s !== null && !serialBefore(s, want.get(z)!)) p.zones.delete(z);
      }
      if (!p.zones.size) pending.delete(p.hostname);
    }
    if (!pending.size) return [];
    if (deps.now() - t0 >= timing.timeoutMs) return [...pending.keys()].sort();
    await deps.sleep(timing.pollMs);
  }
}

/** Terugzetten na een mislukte verhuizing: alleen RRsets die nog precies zo staan als wij ze zetten. */
export async function revertDnsMove(plan: Pick<DnsMovePlan, "edits">, deps: Pick<DnsMoveDeps, "rrsets" | "patch" | "notify" | "setManagedRows">): Promise<void> {
  if (!plan.edits.length) return;
  const cur = await currentOf(plan.edits, deps);
  for (const [zone, list] of byZone(plan.edits)) {
    const back = list.filter((e) => {
      const c = cur.get(e) ?? [];
      return sameSet(c, e.after.contents);
    });
    if (!back.length) continue;
    await deps.patch(zone, back.map((e) => change(e, e.before)));
    for (const e of back) if (e.managedBefore) await deps.setManagedRows(e.zoneId, e.name, e.type, e.managedBefore);
    await deps.notify(zone).catch(() => undefined);
  }
}

/** Na een gelukte verhuizing: de oorspronkelijke TTL terug (inhoud blijft de nieuwe). */
export async function finishDnsMove(plan: Pick<DnsMovePlan, "edits">, deps: Pick<DnsMoveDeps, "rrsets" | "patch" | "notify">): Promise<void> {
  if (!plan.edits.length) return;
  const cur = await currentOf(plan.edits, deps);
  for (const [zone, list] of byZone(plan.edits)) {
    const ttl = list.filter((e) => e.after.contents.length && e.before.ttl !== e.after.ttl && sameSet(cur.get(e) ?? [], e.after.contents));
    if (!ttl.length) continue;
    await deps.patch(zone, ttl.map((e) => change(e, { ttl: e.before.ttl, contents: e.after.contents })));
    await deps.notify(zone).catch(() => undefined);
  }
}

// ---------- echte afhankelijkheden ----------

type MoveNode = Parameters<typeof nodeIp>[0] & { fqdn: string; httpRelayNodeId?: number | null };

/**
 * Adressen van een node voor DNS: het IP dat het panel ook in de panelrecords zet (`nodeIp`/`httpIp`), aangevuld met de
 * andere adresfamilie uit de nameserverrij van die node of (zonder relay) het AAAA/A-record van de fqdn.
 */
export async function nodeAddrs(node: MoveNode, kind: AddrKind): Promise<NodeAddrs> {
  const entry = (kind === "http" ? await httpEntry(node) : node) as MoveNode;
  const ip = await nodeIp(entry).catch(() => null);
  const out: NodeAddrs = { v4: ip && isIP(ip) === 4 ? ip : null, v6: ip && isIP(ip) === 6 ? ip : null, fqdns: [...new Set([entry.fqdn, node.fqdn].map((f) => f.toLowerCase()))] };
  if (out.v4 && out.v6) return out;
  const [ns] = await getDb().select({ ipv4: schema.dnsNameservers.ipv4, ipv6: schema.dnsNameservers.ipv6 }).from(schema.dnsNameservers).where(eq(schema.dnsNameservers.nodeId, entry.id));
  out.v4 ??= ns?.ipv4 ?? null;
  out.v6 ??= ns?.ipv6 ?? null;
  // Zonder relay wijst de fqdn van de node naar de node zelf.
  if (!entry.httpRelayNodeId) {
    if (!out.v6) out.v6 = (await dns().aaaa(entry.fqdn).catch(() => []))[0] ?? null;
    if (!out.v4) out.v4 = (await dns().a(entry.fqdn).catch(() => []))[0] ?? null;
  }
  return out;
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export const realDnsMoveDeps = (): DnsMoveDeps => ({
  zoneFor: async (h) => {
    const z = await zoneForHostname(h);
    return z ? { id: z.id, name: z.name } : null;
  },
  rrsets: async (zone) => (await pdns().getZone(zone))?.rrsets ?? [],
  patch: (zone, changes) => pdns().patchRrsets(zone, changes),
  notify: (zone) => pdns().notify(zone),
  primarySerial: async (zone) => (await pdns().getZone(zone, false))?.serial ?? null,
  secondaries: async () =>
    (await listNameservers({ enabledOnly: true }))
      .filter((n) => n.role === "secondary" && (n.ipv4 || n.ipv6))
      .map((n) => ({ hostname: n.hostname, ip: (n.ipv4 ?? n.ipv6)! })),
  soa: async (ip, zone) => {
    const r = await querySoa(ip, zone, { timeoutMs: 2000 });
    return r.rcode === 0 ? r.serial : null;
  },
  managedRows: async (zoneId, name, type) => {
    const rows = await getDb()
      .select()
      .from(schema.dnsManagedRecords)
      .where(and(eq(schema.dnsManagedRecords.zoneId, zoneId), eq(schema.dnsManagedRecords.name, name), eq(schema.dnsManagedRecords.type, type)));
    return rows.map((r) => ({ name: r.name, type: r.type, content: r.content, source: r.source, ref: r.ref, ttl: r.ttl, adopted: r.adopted }));
  },
  setManagedRows: async (zoneId, name, type, rows) => {
    await getDb().transaction(async (tx) => {
      const k = and(eq(schema.dnsManagedRecords.zoneId, zoneId), eq(schema.dnsManagedRecords.name, name), eq(schema.dnsManagedRecords.type, type));
      await tx.delete(schema.dnsManagedRecords).where(k);
      if (rows.length) await tx.insert(schema.dnsManagedRecords).values(rows.map((r) => ({ ...r, zoneId }))).onConflictDoNothing();
    });
  },
  now: () => Date.now(),
  sleep,
});
