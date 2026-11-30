/**
 * Rechten op een DNS-zone (zie DnsZoneRole in packages/api/dns-schemas.ts):
 * admin (volledig, 2FA) > owner > manager (subuser met domain.manage op een server van de eigenaar met een domein in de
 * zone) > mail (domeinbeheerder van het maildomein = de zone, met het recht `dns`).
 */
import type { Ctx, DnsZoneRole } from "@panel/api";
import { absName, normZone } from "@panel/api";
import { TRPCError } from "@trpc/server";
import { and, eq, sql } from "drizzle-orm";
import { apiKeyOf } from "../apikey";
import { getDb, schema } from "../db";
import { isFullAdmin } from "../servers-data";
import { notAllowed, ownerMayEdit } from "./quota";

export type ZoneRow = typeof schema.dnsZones.$inferSelect;

const under = (host: string, zone: string) => host === zone || host.endsWith(`.${zone}`);

/** Rol van de aanroeper op de zone, of null. */
export async function zoneRole(ctx: Ctx, z: Pick<ZoneRow, "id" | "name" | "ownerUserId">): Promise<DnsZoneRole | null> {
  const s = ctx.session;
  if (!s) return null;
  if (isFullAdmin(ctx)) return "admin";
  // API-sleutels: alleen als eigenaar (geen subuser-/domeinbeheerderrechten via een sleutel).
  if (s.userId === z.ownerUserId) return "owner";
  if (apiKeyOf(ctx)) return null;
  const db = getDb();
  const sub = await db
    .select({ h: schema.domains.hostname })
    .from(schema.subusers)
    .innerJoin(schema.servers, eq(schema.servers.id, schema.subusers.serverId))
    .innerJoin(schema.domains, eq(schema.domains.serverId, schema.servers.id))
    .where(and(eq(schema.subusers.userId, s.userId), eq(schema.servers.ownerId, z.ownerUserId), sql`'domain.manage' = any(${schema.subusers.permissions})`));
  if (sub.some((r) => under(r.h, z.name))) return "manager";
  const mail = await db
    .select({ perms: schema.mailDomainAdmins.permissions })
    .from(schema.mailDomainAdmins)
    .innerJoin(schema.mailDomains, eq(schema.mailDomains.id, schema.mailDomainAdmins.domainId))
    .where(and(eq(schema.mailDomainAdmins.userId, s.userId), eq(schema.mailDomains.domain, z.name)));
  if (mail.some((m) => m.perms.includes("dns"))) return "mail";
  return null;
}

/**
 * Alleen-lezen: de eigenaar heeft geen toegang (meer) tot eigen DNS (dns/quota.ts). Geldt voor iedereen behalve een
 * volledige admin, dus ook voor subusers, domeinbeheerders en API-sleutels.
 */
export async function zoneReadOnly(role: DnsZoneRole, z: Pick<ZoneRow, "ownerUserId">): Promise<boolean> {
  if (role === "admin") return false;
  return !(await ownerMayEdit(z.ownerUserId));
}

/**
 * Zone met de rol van de aanroeper. `write` (standaard: alles behalve `read`) weigert met FORBIDDEN `DNS_NOT_ALLOWED`
 * als de zone alleen-lezen is; verwijderen, de activiteit en de synchronisatie van de panelrecords geven `write: false`.
 */
export async function requireZone(ctx: Ctx, id: number, need: "read" | "records" | "manage" = "read", opts: { write?: boolean } = {}): Promise<{ z: ZoneRow; role: DnsZoneRole; readOnly: boolean }> {
  const [z] = await getDb().select().from(schema.dnsZones).where(eq(schema.dnsZones.id, id));
  if (!z) throw new TRPCError({ code: "NOT_FOUND", message: "DNS_ZONE_NOT_FOUND" });
  const role = await zoneRole(ctx, z);
  // Geen rol: zelfde antwoord als een zone die niet bestaat (geen namen raden).
  if (!role) throw new TRPCError({ code: "NOT_FOUND", message: "DNS_ZONE_NOT_FOUND" });
  if (need === "manage" && role !== "admin" && role !== "owner") throw new TRPCError({ code: "FORBIDDEN", message: "OWNER_ONLY" });
  // mail mag alleen mailrecords: dat controleert canEditRecord per record.
  const readOnly = await zoneReadOnly(role, z);
  if (readOnly && (opts.write ?? need !== "read")) throw notAllowed();
  return { z, role, readOnly };
}

export const permissionsOf = (role: DnsZoneRole, readOnly = false) => ({
  records: !readOnly && role !== "mail",
  mailRecords: !readOnly,
  manage: !readOnly && (role === "admin" || role === "owner"),
  delete: role === "admin" || role === "owner",
});

const MAIL_PREFIXES = ["_dmarc", "_mta-sts", "mta-sts", "_smtp._tls", "autoconfig", "autodiscover", "_autodiscover._tcp", "_imaps._tcp", "_submissions._tcp", "_caldavs._tcp", "_carddavs._tcp", "_bssg-verify"];

/** Is dit een mailrecord (voor de rol `mail`)? `fqdn` met punt. */
export function isMailRecord(zone: string, fqdn: string, type: string): boolean {
  const z = normZone(zone);
  const apex = `${z}.`;
  if (fqdn === apex) return type === "MX" || type === "TXT";
  if (fqdn.endsWith(`._domainkey.${apex}`)) return type === "TXT" || type === "CNAME";
  const rel = fqdn.slice(0, -(apex.length + 1));
  if (!MAIL_PREFIXES.includes(rel)) return false;
  return ["TXT", "CNAME", "SRV", "A", "AAAA"].includes(type);
}

/** Mag deze rol dit record (naam + type) wijzigen? */
export function canEditRecord(role: DnsZoneRole, zone: string, name: string, type: string): boolean {
  const fqdn = absName(name, zone);
  if (!fqdn) return false;
  if (type === "NS" && fqdn === `${normZone(zone)}.`) return false;
  if (role === "mail") return isMailRecord(zone, fqdn, type);
  return true;
}

/**
 * Gebruikers met de rol beheren (`manager`) op een zone: subusers met domain.manage op een server van de eigenaar met
 * een domein in de zone (zelfde regel als zoneRole). Hun maildomeinen in de zone krijgen ook de mailrecords van het
 * panel (zones.ts, desiredRecords). Docs: docs/dns.md, "Mail aanzetten voor dit domein".
 */
export async function zoneManagerIds(z: Pick<ZoneRow, "name" | "ownerUserId">): Promise<number[]> {
  const rows = await getDb()
    .select({ u: schema.subusers.userId, h: schema.domains.hostname })
    .from(schema.subusers)
    .innerJoin(schema.servers, eq(schema.servers.id, schema.subusers.serverId))
    .innerJoin(schema.domains, eq(schema.domains.serverId, schema.servers.id))
    .where(and(eq(schema.servers.ownerId, z.ownerUserId), sql`'domain.manage' = any(${schema.subusers.permissions})`));
  return [...new Set(rows.filter((r) => under(r.h, z.name)).map((r) => r.u))].filter((u) => u !== z.ownerUserId);
}
