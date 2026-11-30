/**
 * Wie mag eigen DNS gebruiken (docs/dns.md, "Who may create zones").
 *
 * Toegang is een eigenschap van de **eigenaar** van een zone (een gebruiker), niet van de aanroeper: een subuser of
 * domeinbeheerder werkt op de zones van een eigenaar zolang die eigenaar toegang heeft; een API-sleutel handelt als zijn
 * gebruiker. Volgorde:
 *  1. admin-account (users.is_admin of in admin_discord_ids): altijd, zonder limiet;
 *  2. instelling `dns_access` = `admins`: verder niemand;
 *  3. eigen limiet van een admin (users.max_dns_zones, ook 0 = geen toegang);
 *  4. som van `plans.max_dns_zones` over de lopende abonnementen (zoals de mail van een pakket);
 *  5. bij `everyone` minstens `defaultLimit`;
 *  6. anders geen toegang.
 * Toegang = limiet > 0. Zonder toegang blijven bestaande zones beantwoord (en de panelrecords bijgewerkt), maar alleen-lezen.
 */
import { DNS_ACCESS_DEFAULTS, DnsAccessSettings, type DnsUserAccess } from "@panel/api";
import { TRPCError } from "@trpc/server";
import { and, count, eq, inArray, or, sql } from "drizzle-orm";
import { getDb, schema } from "../db";
import { LIVE_SUBSCRIPTIONS } from "../mail/quota";
import { readSetting, writeSetting } from "../setup/store";

type Db = ReturnType<typeof getDb>;
type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

export const DNS_ACCESS_SETTING = "dns_access";

export async function readDnsAccessSettings(db: Db | Tx = getDb()): Promise<DnsAccessSettings> {
  const raw = await readSetting(DNS_ACCESS_SETTING, db);
  const p = DnsAccessSettings.safeParse({ ...DNS_ACCESS_DEFAULTS, ...(raw && typeof raw === "object" ? raw : {}) });
  return p.success ? p.data : DNS_ACCESS_DEFAULTS;
}

export async function writeDnsAccessSettings(v: DnsAccessSettings): Promise<void> {
  await writeSetting(DNS_ACCESS_SETTING, v);
}

export interface DnsAccessInfo {
  access: DnsUserAccess;
  override: number | null;
  plan: number;
  isAdmin: boolean;
}

/** Toegang van meerdere gebruikers in één keer (lijst in Beheer › Gebruikers). */
export async function dnsAccessFor(userIds: number[], db: Db | Tx = getDb()): Promise<Map<number, DnsAccessInfo>> {
  const out = new Map<number, DnsAccessInfo>();
  if (!userIds.length) return out;
  const settings = await readDnsAccessSettings(db);
  const users = await db
    .select({ id: schema.users.id, isAdmin: schema.users.isAdmin, own: schema.users.maxDnsZones, listed: schema.adminDiscordIds.discordId })
    .from(schema.users)
    .leftJoin(schema.adminDiscordIds, eq(schema.adminDiscordIds.discordId, schema.users.discordId))
    .where(inArray(schema.users.id, userIds));
  const plans = await db
    .select({ u: schema.subscriptions.userId, n: sql<number>`coalesce(sum(${schema.plans.maxDnsZones}), 0)::int` })
    .from(schema.subscriptions)
    .innerJoin(schema.plans, eq(schema.plans.id, schema.subscriptions.planId))
    .where(and(inArray(schema.subscriptions.userId, userIds), inArray(schema.subscriptions.status, [...LIVE_SUBSCRIPTIONS])))
    .groupBy(schema.subscriptions.userId);
  const zones = await db.select({ u: schema.dnsZones.ownerUserId, n: count() }).from(schema.dnsZones).where(inArray(schema.dnsZones.ownerUserId, userIds)).groupBy(schema.dnsZones.ownerUserId);
  const planOf = new Map(plans.map((p) => [p.u, Number(p.n)]));
  const zonesOf = new Map(zones.map((z) => [z.u, Number(z.n)]));
  for (const u of users) {
    const isAdmin = u.isAdmin || u.listed !== null;
    const plan = planOf.get(u.id) ?? 0;
    const n = zonesOf.get(u.id) ?? 0;
    let limit: number | null;
    let source: DnsUserAccess["source"];
    if (isAdmin) [limit, source] = [null, "admin"];
    else if (settings.mode === "admins") [limit, source] = [0, "admins_only"];
    else if (u.own !== null) [limit, source] = [u.own, "override"];
    else if (settings.mode === "everyone") [limit, source] = plan > settings.defaultLimit ? [plan, "plan"] : [settings.defaultLimit, "default"];
    else if (plan > 0) [limit, source] = [plan, "plan"];
    else [limit, source] = [0, "none"];
    out.set(u.id, { access: { allowed: limit === null || limit > 0, limit, zones: n, source }, override: u.own, plan, isAdmin });
  }
  return out;
}

export async function dnsAccessOf(userId: number, db: Db | Tx = getDb()): Promise<DnsAccessInfo> {
  const r = (await dnsAccessFor([userId], db)).get(userId);
  if (!r) throw new TRPCError({ code: "NOT_FOUND", message: "USER_NOT_FOUND" });
  return r;
}

export const notAllowed = () => new TRPCError({ code: "FORBIDDEN", message: "DNS_NOT_ALLOWED" });

/** Een nieuwe zone voor deze eigenaar: toegang en ruimte binnen de limiet (anders DNS_NOT_ALLOWED / DNS_ZONE_LIMIT). */
export async function assertZoneRoom(ownerId: number, db: Db | Tx = getDb()): Promise<void> {
  const { access } = await dnsAccessOf(ownerId, db);
  if (!access.allowed) throw notAllowed();
  if (access.limit !== null && access.zones + 1 > access.limit) throw new TRPCError({ code: "PRECONDITION_FAILED", message: "DNS_ZONE_LIMIT" });
}

/** Serialiseert het aanmaken van zones per eigenaar (binnen een transactie), zodat de limiet niet samen overschreden wordt. */
export async function lockZoneOwner(tx: Tx, userId: number): Promise<void> {
  await tx.execute(sql`select pg_advisory_xact_lock(4242200, ${userId})`);
}

/** Mogen de zones van deze eigenaar gewijzigd worden (heeft hij toegang)? */
export async function ownerMayEdit(ownerId: number): Promise<boolean> {
  return (await dnsAccessFor([ownerId])).get(ownerId)?.access.allowed ?? false;
}

/**
 * Heeft deze gebruiker een rol op minstens één zone (eigenaar, lid via Delen, subuser met domain.manage op een server
 * van de eigenaar met een domein in de zone, of domeinbeheerder met `dns`)? Zelfde regels als access.ts/zoneRole, in een paar
 * queries; voor het menu-item.
 */
export async function hasAnyZoneRole(userId: number, viaKey: boolean): Promise<boolean> {
  const db = getDb();
  const [own] = await db.select({ id: schema.dnsZones.id }).from(schema.dnsZones).where(eq(schema.dnsZones.ownerUserId, userId)).limit(1);
  if (own) return true;
  if (viaKey) return false;
  // Lid van een gedeelde zone (Delen, dns/members.ts): geen eigen DNS-toegang nodig.
  const [member] = await db.select({ id: schema.dnsZoneMembers.zoneId }).from(schema.dnsZoneMembers).where(eq(schema.dnsZoneMembers.userId, userId)).limit(1);
  if (member) return true;
  const sub = await db
    .select({ owner: schema.servers.ownerId, h: schema.domains.hostname })
    .from(schema.subusers)
    .innerJoin(schema.servers, eq(schema.servers.id, schema.subusers.serverId))
    .innerJoin(schema.domains, eq(schema.domains.serverId, schema.servers.id))
    .where(and(eq(schema.subusers.userId, userId), sql`'domain.manage' = any(${schema.subusers.permissions})`));
  const mail = await db
    .select({ d: schema.mailDomains.domain, perms: schema.mailDomainAdmins.permissions })
    .from(schema.mailDomainAdmins)
    .innerJoin(schema.mailDomains, eq(schema.mailDomains.id, schema.mailDomainAdmins.domainId))
    .where(eq(schema.mailDomainAdmins.userId, userId));
  const mailNames = mail.filter((m) => m.perms.includes("dns")).map((m) => m.d);
  if (!sub.length && !mailNames.length) return false;
  const owners = [...new Set(sub.map((s) => s.owner))];
  const zones = await db
    .select({ name: schema.dnsZones.name, owner: schema.dnsZones.ownerUserId })
    .from(schema.dnsZones)
    .where(or(owners.length ? inArray(schema.dnsZones.ownerUserId, owners) : sql`false`, mailNames.length ? inArray(schema.dnsZones.name, mailNames) : sql`false`));
  const under = (host: string, zone: string) => host === zone || host.endsWith(`.${zone}`);
  return zones.some((z) => mailNames.includes(z.name) || sub.some((s) => s.owner === z.owner && under(s.h, z.name)));
}
