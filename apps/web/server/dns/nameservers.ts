/**
 * Nameservers van alle zones (tabel dns_nameservers) en de koppeling met de secundaires. Contract met agent/dns-secondary,
 * zie docs/dns.md ("Contract with the secondaries"): dns-secondary schrijft de rijen van de secundaires en roept daarna
 * `nameserversChanged()` aan; het panel maakt de TSIG-sleutels (`ensureTsigKey`).
 */
import { randomBytes } from "node:crypto";
import type { DnsNameserver } from "@panel/api";
import { and, asc, eq, sql } from "drizzle-orm";
import { getDb, schema } from "../db";
import { getEnv } from "../env";
import { decrypt, encrypt } from "../lib/crypto";
import { pdns, PdnsError } from "./pdns";
import { catalogZone, isDnsEnabled } from "./state";

export type NameserverRow = typeof schema.dnsNameservers.$inferSelect;

export const tsigKeyName = (id: number) => `panel-ns-${id}`;

export async function listNameservers(o: { enabledOnly?: boolean } = {}): Promise<NameserverRow[]> {
  const rows = await getDb()
    .select()
    .from(schema.dnsNameservers)
    .where(o.enabledOnly ? eq(schema.dnsNameservers.enabled, true) : undefined)
    .orderBy(sql`case when ${schema.dnsNameservers.role} = 'primary' then 0 else 1 end`, asc(schema.dnsNameservers.hostname));
  return rows;
}

export const toNameserver = (r: NameserverRow): DnsNameserver => ({
  hostname: r.hostname,
  ipv4: r.ipv4,
  ipv6: r.ipv6,
  role: r.role === "primary" ? "primary" : "secondary",
  health: (["unknown", "ok", "lagging", "down"].includes(r.health) ? r.health : "unknown") as DnsNameserver["health"],
});

/**
 * De primaire uit panel.env (DNS_PRIMARY_HOSTNAME, DNS_PRIMARY_IPV4/6, anders NODE_PUBLIC_IP) in de tabel. Geeft true
 * als er iets veranderde (dan moeten de zones bijgewerkt worden).
 */
export async function ensurePrimaryRow(): Promise<boolean> {
  const e = getEnv();
  if (!e.DNS_PRIMARY_HOSTNAME) return false;
  const ipv4 = e.DNS_PRIMARY_IPV4 ?? e.NODE_PUBLIC_IP ?? null;
  const ipv6 = e.DNS_PRIMARY_IPV6 ?? null;
  const db = getDb();
  const [cur] = await db.select().from(schema.dnsNameservers).where(eq(schema.dnsNameservers.role, "primary"));
  if (cur && cur.hostname === e.DNS_PRIMARY_HOSTNAME && cur.ipv4 === ipv4 && cur.ipv6 === ipv6) return false;
  if (cur) await db.update(schema.dnsNameservers).set({ hostname: e.DNS_PRIMARY_HOSTNAME, ipv4, ipv6, updatedAt: new Date() }).where(eq(schema.dnsNameservers.id, cur.id));
  else await db.insert(schema.dnsNameservers).values({ hostname: e.DNS_PRIMARY_HOSTNAME, ipv4, ipv6, role: "primary", health: "ok" });
  return true;
}

/**
 * TSIG-sleutel van een secundaire: bestaat hij al (tabel én PowerDNS), dan die; anders een nieuwe (hmac-sha256, 32
 * bytes) in PowerDNS en versleuteld in de tabel. Ook herstelt het een sleutel die in PowerDNS ontbreekt (bv. na het
 * opnieuw aanmaken van de database) met het bewaarde geheim.
 */
export async function ensureTsigKey(nameserverId: number): Promise<{ name: string; algorithm: string; secret: string }> {
  const db = getDb();
  const [row] = await db.select().from(schema.dnsNameservers).where(eq(schema.dnsNameservers.id, nameserverId));
  if (!row) throw new Error(`dns_nameservers ${nameserverId} not found`);
  if (row.role !== "secondary") throw new Error("only secondaries have a TSIG key");
  const name = tsigKeyName(row.id);
  const algorithm = row.tsigAlgorithm || "hmac-sha256";
  const api = pdns();
  let secret = row.tsigKeyEnc ? decrypt(row.tsigKeyEnc) : null;
  const inPdns = await api.getTsigKey(name);
  if (secret && inPdns && inPdns.key === secret) return { name, algorithm, secret };
  if (!secret) secret = randomBytes(32).toString("base64");
  if (inPdns) await api.deleteTsigKey(name);
  await api.createTsigKey(name, algorithm, secret);
  await db.update(schema.dnsNameservers).set({ tsigKeyName: name, tsigAlgorithm: algorithm, tsigKeyEnc: encrypt(secret), updatedAt: new Date() }).where(eq(schema.dnsNameservers.id, row.id));
  return { name, algorithm, secret };
}

/** ACL voor transfers van één zone uit de secundaires die aan staan. */
async function aclFor(): Promise<{ keys: string[]; ips: string[] }> {
  const rows = (await listNameservers({ enabledOnly: true })).filter((r) => r.role === "secondary");
  const keys: string[] = [];
  const ips: string[] = [];
  for (const r of rows) {
    if (r.tsigKeyEnc) keys.push(r.tsigKeyName ?? tsigKeyName(r.id));
    if (r.ipv4) ips.push(r.ipv4);
    if (r.ipv6) ips.push(r.ipv6);
  }
  return { keys, ips };
}

/** TSIG-ALLOW-AXFR, ALLOW-AXFR-FROM en ALSO-NOTIFY voor één zone (met punt). */
export async function applyZoneAcl(zone: string, acl?: { keys: string[]; ips: string[] }): Promise<void> {
  const a = acl ?? (await aclFor());
  const api = pdns();
  await api.setMetadata(zone, "TSIG-ALLOW-AXFR", a.keys);
  await api.setMetadata(zone, "ALLOW-AXFR-FROM", a.ips);
  await api.setMetadata(zone, "ALSO-NOTIFY", a.ips.map((ip) => (ip.includes(":") ? `[${ip}]:53` : `${ip}:53`)));
}

/** De catalog zone (producer) aanmaken als hij er niet is. */
export async function ensureCatalogZone(): Promise<void> {
  const api = pdns();
  const name = catalogZone();
  if (await api.getZone(name, false)) return;
  try {
    await api.createZone({ name, kind: "Producer", nameservers: ["invalid."] });
  } catch (e) {
    if (!(e instanceof PdnsError && e.status === 409)) throw e;
  }
}

/** Alleen het ACL-deel van nameserversChanged: alle zones in het panel plus de catalog zone. */
export async function applyTransferAcl(): Promise<{ zones: number; errors: number }> {
  const acl = await aclFor();
  const zones = await getDb().select({ name: schema.dnsZones.name }).from(schema.dnsZones).where(sql`${schema.dnsZones.verifiedAt} is not null`);
  let errors = 0;
  await ensureCatalogZone();
  for (const z of [{ name: catalogZone() }, ...zones.map((x) => ({ name: `${x.name}.` }))]) {
    try {
      await applyZoneAcl(z.name, acl);
    } catch (e) {
      errors++;
      console.warn(`[dns] acl ${z.name}: ${(e as Error).message}`);
    }
  }
  return { zones: zones.length, errors };
}

/**
 * Na elke wijziging in dns_nameservers: NS-records (en glue) van alle zones, de transfer-ACL van alle zones en de catalog
 * zone, en een NOTIFY. Doet niets als eigen DNS uit staat. Geeft { zones, errors }.
 */
export async function nameserversChanged(): Promise<{ zones: number; errors: number }> {
  if (!(await isDnsEnabled())) return { zones: 0, errors: 0 };
  const acl = await applyTransferAcl();
  const { syncAllZones } = await import("./zones");
  const r = await syncAllZones();
  try {
    await pdns().notify(catalogZone());
  } catch {
    /* geen secundaires: niets te melden */
  }
  return { zones: r.zones, errors: r.errors + acl.errors };
}

/** SOA-serial per zone op de primaire (zonder punt): { "example.test": 2026112901 }. */
export async function primarySerials(): Promise<Record<string, number>> {
  const zones = await pdns().listZones();
  const out: Record<string, number> = {};
  const cat = catalogZone();
  for (const z of zones) if (z.name !== cat) out[z.name.replace(/\.$/, "")] = z.serial;
  return out;
}

/** Voor dns-secondary en de check: een secundaire meldt serials/gezondheid (helper; schrijven mag ook direct). */
export async function recordNameserverHealth(id: number, h: { serials?: Record<string, number>; health?: "unknown" | "ok" | "lagging" | "down"; detail?: string | null }): Promise<void> {
  await getDb()
    .update(schema.dnsNameservers)
    .set({ ...(h.serials ? { lastSerials: h.serials } : {}), ...(h.health ? { health: h.health } : {}), ...(h.detail !== undefined ? { healthDetail: h.detail } : {}), lastSeenAt: new Date(), updatedAt: new Date() })
    .where(and(eq(schema.dnsNameservers.id, id)));
}
