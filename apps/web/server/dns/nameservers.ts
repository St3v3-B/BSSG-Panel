/**
 * De PowerDNS-kant van het contract met de secundaires (docs/dns.md, "Contract with the secondaries"). De lijst zelf
 * staat in `dns_nameservers` en wordt beheerd via ../dns-nameservers.ts (van agent/dns-secondary). Hier:
 *
 * - de listener (`onNameserversChanged`): TSIG-sleutels in PowerDNS, op alle zones en de catalog zone
 *   TSIG-ALLOW-AXFR + ALLOW-AXFR-FROM + ALSO-NOTIFY, NS-records (en glue van NS-hostnamen in een eigen zone) van alle
 *   zones, en een NOTIFY;
 * - `registerDnsPrimary({ zoneSerials, hasZone })` voor de status en de glue-uitleg van de secundaires;
 * - de primaire rij: `ensurePrimary()` maakt hem de eerste keer (startwaarden uit panel.env, DNS_PRIMARY_*); daarna is de
 *   tabel de bron (Beheer › Instellingen › DNS-server › Nameservers). Alleen met DNS_PRIMARY_OVERRIDE=1 zet panel.env de
 *   gezette velden bij elke start (`ensurePrimaryRow`).
 */
import type { DnsNameserver } from "@panel/api";
import { normZone } from "@panel/api";
import { and, eq, isNotNull } from "drizzle-orm";
import { getDb, schema } from "../db";
import { catalogZone, ensurePrimary, listNameservers, onNameserversChanged, primaryEnvLocks, primaryIpSuggestion, registerDnsPrimary, upsertNameserver, type Nameserver } from "../dns-nameservers";
import { getEnv } from "../env";
import { pdns, PdnsError } from "./pdns";
import { isDnsEnabled } from "./state";

export { catalogZone, listNameservers, nameserversChanged, type Nameserver } from "../dns-nameservers";

const HEALTH = ["unknown", "ok", "lagging", "unreachable", "disabled"] as const;
export const toApiNameserver = (r: Nameserver): DnsNameserver => ({
  hostname: r.hostname,
  ipv4: r.ipv4,
  ipv6: r.ipv6,
  role: r.role,
  health: (HEALTH as readonly string[]).includes(r.health) ? (r.health as DnsNameserver["health"]) : "unknown",
});

/** TSIG-sleutelnaam zoals PowerDNS hem gebruikt (zonder punt). */
const keyName = (n: string) => n.replace(/\.$/, "");

/**
 * De primaire in dns_nameservers (bij de start en bij het aanzetten). Bestaat hij nog niet: `ensurePrimary()` met de
 * startwaarden uit panel.env. Bestaat hij al, dan blijft de waarde uit het panel staan, behalve de velden die
 * DNS_PRIMARY_OVERRIDE=1 vastzet. Geeft true als er iets veranderde.
 */
export async function ensurePrimaryRow(): Promise<boolean> {
  const db = getDb();
  const [cur] = await db.select().from(schema.dnsNameservers).where(eq(schema.dnsNameservers.role, "primary"));
  const row = cur ?? (await ensurePrimary());
  if (!row) return false;
  const lock = primaryEnvLocks();
  // Heeft de primaire helemaal geen IP (bv. NODE_PUBLIC_IP was leeg bij het aanmaken), dan gelden de startwaarden alsnog:
  // DNS_PRIMARY_IPV4/_IPV6, anders het voorstel. Een IP dat in het panel staat, blijft staan.
  const env = getEnv();
  const noIp = !row.ipv4 && !row.ipv6;
  const sug = noIp ? await primaryIpSuggestion() : { ipv4: null, ipv6: null };
  const want = {
    hostname: lock.hostname ?? row.hostname,
    ipv4: lock.ipv4 ?? row.ipv4 ?? (noIp ? (env.DNS_PRIMARY_IPV4 ?? sug.ipv4) : null),
    ipv6: lock.ipv6 ?? row.ipv6 ?? (noIp ? (env.DNS_PRIMARY_IPV6 ?? sug.ipv6) : null),
  };
  if (want.hostname === row.hostname && want.ipv4 === row.ipv4 && want.ipv6 === row.ipv6) return !cur;
  try {
    await upsertNameserver({ nodeId: row.nodeId, role: "primary", ...want });
  } catch (e) {
    // Bv. de hostname is al van een secundaire: niet starten weigeren, wel melden.
    console.warn(`[dns] DNS_PRIMARY_OVERRIDE not applied: ${(e as Error).message}`);
    return !cur;
  }
  return true;
}

/** De TSIG-sleutels van de secundaires in PowerDNS zetten; oude (geroteerde) `panel-ns-*`-sleutels weghalen. */
export async function syncTsigKeys(list: Nameserver[]): Promise<string[]> {
  const api = pdns();
  const want = new Map<string, { algorithm: string; secret: string }>();
  for (const n of list) if (n.role === "secondary" && n.tsigKeyName && n.tsigSecret) want.set(keyName(n.tsigKeyName), { algorithm: n.tsigAlgorithm, secret: n.tsigSecret });
  for (const [name, k] of want) {
    const cur = await api.getTsigKey(name);
    if (cur && cur.key === k.secret && cur.algorithm.replace(/\.$/, "") === k.algorithm) continue;
    if (cur) await api.deleteTsigKey(name);
    await api.createTsigKey(name, k.algorithm, k.secret);
  }
  for (const k of await api.listTsigKeys()) {
    const n = keyName(k.name);
    if (n.startsWith("panel-ns-") && !want.has(n)) await api.deleteTsigKey(n).catch(() => {});
  }
  return [...want.keys()];
}

type Acl = { keys: string[]; ips: string[] };

function aclOf(list: Nameserver[]): Acl {
  const keys: string[] = [];
  const ips: string[] = [];
  for (const n of list.filter((x) => x.role === "secondary" && x.enabled)) {
    if (n.tsigKeyName && n.tsigSecret) keys.push(keyName(n.tsigKeyName));
    if (n.ipv4) ips.push(n.ipv4);
    if (n.ipv6) ips.push(n.ipv6);
  }
  return { keys, ips };
}

/**
 * TSIG-ALLOW-AXFR en ALSO-NOTIFY voor één zone (met punt). ALLOW-AXFR-FROM blijft leeg: een IP daarin mag bij PowerDNS
 * ook zonder TSIG overdragen, en transfers gaan alleen met TSIG.
 */
export async function applyZoneAcl(zone: string, acl?: Acl): Promise<void> {
  const a = acl ?? aclOf(await listNameservers({ enabledOnly: true, withSecrets: true }));
  const api = pdns();
  await api.setMetadata(zone, "TSIG-ALLOW-AXFR", a.keys);
  await api.setMetadata(zone, "ALLOW-AXFR-FROM", []);
  await api.setMetadata(zone, "ALSO-NOTIFY", a.ips.map((ip) => (ip.includes(":") ? `[${ip}]:53` : `${ip}:53`)));
}

/** De catalog zone (producer) aanmaken als hij er niet is. */
export async function ensureCatalogZone(): Promise<void> {
  const api = pdns();
  const name = await catalogZone();
  if (await api.getZone(name, false)) return;
  try {
    await api.createZone({ name, kind: "Producer", nameservers: ["invalid."] });
  } catch (e) {
    if (!(e instanceof PdnsError && e.status === 409)) throw e;
  }
}

/** TSIG-sleutels en de ACL op alle zones en de catalog zone. */
export async function applyTransferAcl(list?: Nameserver[]): Promise<{ zones: number; errors: number }> {
  const l = list ?? (await listNameservers({ enabledOnly: true, withSecrets: true }));
  await syncTsigKeys(l);
  const acl = aclOf(l);
  const zones = await getDb().select({ name: schema.dnsZones.name }).from(schema.dnsZones).where(isNotNull(schema.dnsZones.verifiedAt));
  let errors = 0;
  await ensureCatalogZone();
  for (const z of [await catalogZone(), ...zones.map((x) => `${x.name}.`)]) {
    try {
      await applyZoneAcl(z, acl);
    } catch (e) {
      errors++;
      console.warn(`[dns] acl ${z}: ${(e as Error).message}`);
    }
  }
  return { zones: zones.length, errors };
}

/** De listener voor `onNameserversChanged`: alles in PowerDNS bijwerken. Doet niets als eigen DNS uit staat. */
export async function onListChanged(list: Nameserver[]): Promise<void> {
  if (!(await isDnsEnabled())) return;
  const acl = await applyTransferAcl(list);
  const { syncAllZones } = await import("./zones");
  const r = await syncAllZones();
  await pdns().notify(await catalogZone()).catch(() => {});
  if (acl.errors || r.errors) throw new Error(`dns: ${acl.errors + r.errors} zone(s) not updated`);
}

/** SOA-serial per zone op de primaire (namen met punt). */
export async function primarySerials(names?: string[]): Promise<Map<string, number>> {
  const zones = await pdns().listZones();
  const want = names ? new Set(names.map((n) => `${normZone(n)}.`)) : null;
  return new Map(zones.filter((z) => !want || want.has(z.name)).map((z) => [z.name, z.serial]));
}

let registered = false;
/** Listener en adapter bij dns-nameservers.ts aanmelden (idempotent; bij de start en bij het laden van deze module). */
export function registerWithNameservers(): void {
  if (registered) return;
  registered = true;
  onNameserversChanged(onListChanged);
  registerDnsPrimary({
    isEnabled: () => isDnsEnabled(),
    zoneSerials: async (names) => ((await isDnsEnabled()) ? primarySerials(names) : new Map()),
    hasZone: async (name) => {
      if (!(await isDnsEnabled())) return false;
      const [z] = await getDb()
        .select({ id: schema.dnsZones.id })
        .from(schema.dnsZones)
        .where(and(eq(schema.dnsZones.name, normZone(name)), isNotNull(schema.dnsZones.verifiedAt)));
      return !!z;
    },
  });
}
registerWithNameservers();
