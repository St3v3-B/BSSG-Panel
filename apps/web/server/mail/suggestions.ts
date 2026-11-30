/**
 * Maildomein uit een domein dat de gebruiker al heeft (docs/mail.md, "Domein uit je eigen DNS"):
 * - `myMail.domainSuggestions` / `mail.domainSuggestions`: zones, apexen van webdomeinen en subdomeinen onder een eigen
 *   maildomein, met "al geverifieerd", "op eigen DNS" en botsende records. Alleen gemak: `domains.create` controleert
 *   alles opnieuw (quota, verboden namen, bezet).
 * - `mailCoveredFor`: mag `myMail.domains.create` het domein meteen als geverifieerd aanmaken?
 * - `replaceDnsConflicts`: eigen MX/SPF/DMARC-waarden die met de mailrecords botsen uit de zone halen.
 */
import type { Ctx, MailDnsRecords, MailDomainSuggestion, MailDomainSuggestionConflict, MailDomainSuggestionSource, MailDomainSuggestions } from "@panel/api";
import { contentToTxt, dmarcRecordValue, MailDomainName, normZone } from "@panel/api";
import { TRPCError } from "@trpc/server";
import { and, eq, inArray, isNotNull } from "drizzle-orm";
import { getDb, schema } from "../db";
import { coveredForOwner } from "../domain-verify";
import { getEnv } from "../env";
import { apexOf, dns } from "../lib/dns";
import { canEditRecord, requireZone, zoneRole, type ZoneRow } from "../dns/access";
import { pdns } from "../dns/pdns";
import { isDnsEnabled } from "../dns/state";
import { syncZone, withPdns, zoneForHostname } from "../dns/zones";
import { mailDomainAccess, logMail, type Scope } from "./access";
import { loadRoutes, syncDomainDns } from "./dns-auto";
import { assertDomainAllowed, effectiveQuota, ownerUsage } from "./quota";

const under = (host: string, base: string) => host === base || host.endsWith(`.${base}`);
const err = (code: TRPCError["code"], message: string): never => {
  throw new TRPCError({ code, message });
};
/** Hoeveel domeinen we hoogstens via de publieke DNS op een botsende MX controleren (de rest: geen controle). */
const PUBLIC_LOOKUPS = 25;

interface MyZone {
  z: ZoneRow;
  shared: boolean;
}

/** Actieve zones waarop deze gebruiker eigenaar is of de rol beheren heeft (`manager`, zie dns/access.ts). */
async function myZones(ctx: Ctx, userId: number): Promise<MyZone[]> {
  if (!(await isDnsEnabled().catch(() => false))) return [];
  const zones = await getDb().select().from(schema.dnsZones).where(isNotNull(schema.dnsZones.verifiedAt));
  const out: MyZone[] = [];
  for (const z of zones) {
    if (z.ownerUserId === userId) out.push({ z, shared: false });
    // Een admin krijgt van zoneRole "admin" op alles: dat is geen eigen domein.
    else if ((await zoneRole(ctx, z)) === "manager") out.push({ z, shared: true });
  }
  return out;
}

/** De meest specifieke zone uit de lijst die het domein bevat. */
function zoneOf<T extends { z: ZoneRow }>(list: T[], domain: string): T | null {
  return list.filter((x) => under(domain, x.z.name)).sort((a, b) => b.z.name.length - a.z.name.length)[0] ?? null;
}

/**
 * Heeft deze gebruiker het domein al bewezen? Een geverifieerde zone, webdomein of maildomein van hem dekt het
 * (coveredForOwner), of het ligt in een actieve zone van een ander waarop hij de rol beheren heeft (wie de records van
 * de zone mag zetten, kan ook het TXT-record zetten).
 */
export async function mailCoveredFor(ctx: Ctx, userId: number, domain: string): Promise<boolean> {
  if (await coveredForOwner(userId, domain)) return true;
  return !!zoneOf((await myZones(ctx, userId)).filter((x) => x.shared), domain);
}

// ---------- botsende records ----------

type Rrsets = Map<string, string[]>; // "fqdn.|TYPE" → contents (zonder panelwaarden)

async function zoneRrsets(z: ZoneRow): Promise<Rrsets> {
  const out: Rrsets = new Map();
  const pz = await pdns().getZone(`${normZone(z.name)}.`);
  const managed = await getDb().select().from(schema.dnsManagedRecords).where(eq(schema.dnsManagedRecords.zoneId, z.id));
  const isManaged = new Set(managed.map((m) => `${m.name}|${m.type}|${m.content}`));
  for (const r of pz?.rrsets ?? []) {
    const own = r.records.map((x) => x.content).filter((c) => !isManaged.has(`${r.name}|${r.type}|${c}`));
    if (own.length) out.set(`${r.name}|${r.type}`, own);
  }
  return out;
}

/** Eigen DNS: eigen MX/SPF/DMARC-waarden die het panel niet zou zetten (zie dns/plan.ts: dan zet het panel niets). */
function zoneConflicts(rr: Rrsets, domain: string, mailHostname: string): MailDomainSuggestionConflict[] {
  const out: MailDomainSuggestionConflict[] = [];
  const mx = (rr.get(`${domain}.|MX`) ?? []).filter((c) => c.trim().split(/\s+/)[1]?.replace(/\.$/, "").toLowerCase() !== mailHostname);
  if (mx.length) out.push({ kind: "mx", name: domain, found: mx });
  const spf = (rr.get(`${domain}.|TXT`) ?? []).map(contentToTxt).filter((t) => /^v=spf1(\s|$)/i.test(t.trim()) && t.trim() !== "v=spf1 mx -all");
  if (spf.length) out.push({ kind: "spf", name: domain, found: spf });
  const want = dmarcRecordValue(domain, mailHostname);
  const dmarc = (rr.get(`_dmarc.${domain}.|TXT`) ?? []).map(contentToTxt).filter((t) => /^v=dmarc1\s*(;|$)/i.test(t.trim()) && t.trim() !== want);
  if (dmarc.length) out.push({ kind: "dmarc", name: `_dmarc.${domain}`, found: dmarc });
  return out;
}

/** Andere DNS: een MX die naar een andere provider wijst (de gebruiker zet de records zelf; alleen een waarschuwing). */
async function publicConflicts(domain: string, mailHostname: string): Promise<MailDomainSuggestionConflict[]> {
  const l = dns();
  const mx = l.mx ? await l.mx(domain).catch(() => []) : [];
  const other = mx.filter((v) => v.split(/\s+/)[1]?.toLowerCase() !== mailHostname);
  return other.length ? [{ kind: "mx", name: domain, found: other }] : [];
}

// ---------- suggesties ----------

interface Candidate {
  domain: string;
  sources: Set<MailDomainSuggestionSource>;
  ownerId: number;
}

function isCandidate(domain: string): boolean {
  if (!MailDomainName.safeParse(domain).success) return false;
  try {
    assertDomainAllowed(domain);
    return true;
  } catch {
    return false;
  }
}

class Candidates {
  readonly map = new Map<string, Candidate>();
  constructor(private readonly taken: Set<string>) {}
  add(raw: string, source: MailDomainSuggestionSource, ownerId: number) {
    const domain = raw.toLowerCase().replace(/^\*\./, "").replace(/\.$/, "");
    if (this.taken.has(domain) || !isCandidate(domain)) return;
    const c = this.map.get(domain) ?? { domain, sources: new Set(), ownerId };
    c.sources.add(source);
    this.map.set(domain, c);
  }
}

const sortSuggestions = (list: MailDomainSuggestion[]) =>
  list.sort((a, b) => Number(b.ownDns) - Number(a.ownDns) || Number(b.verified) - Number(a.verified) || a.domain.localeCompare(b.domain));

/** Botsingen per kandidaat: eigen DNS via PowerDNS (één keer per zone), anders MX via de publieke DNS (max PUBLIC_LOOKUPS). */
async function withConflicts(items: Array<{ domain: string; zone: ZoneRow | null }>, mailHostname: string): Promise<Map<string, MailDomainSuggestionConflict[]>> {
  const out = new Map<string, MailDomainSuggestionConflict[]>();
  const rrCache = new Map<number, Promise<Rrsets | null>>();
  let publicLeft = PUBLIC_LOOKUPS;
  await Promise.all(
    items.map(async ({ domain, zone }) => {
      if (zone) {
        if (!rrCache.has(zone.id)) rrCache.set(zone.id, zoneRrsets(zone).catch(() => null));
        const rr = await rrCache.get(zone.id)!;
        out.set(domain, rr ? zoneConflicts(rr, domain, mailHostname) : []);
      } else if (publicLeft-- > 0) {
        out.set(domain, await publicConflicts(domain, mailHostname));
      } else out.set(domain, []);
    }),
  );
  return out;
}

async function takenDomains(): Promise<Array<{ id: number; domain: string; ownerUserId: number | null; verified: boolean }>> {
  const rows = await getDb().select({ id: schema.mailDomains.id, domain: schema.mailDomains.domain, ownerUserId: schema.mailDomains.ownerUserId, verifiedAt: schema.mailDomains.verifiedAt }).from(schema.mailDomains);
  return rows.map((r) => ({ id: r.id, domain: r.domain.toLowerCase(), ownerUserId: r.ownerUserId, verified: !!r.verifiedAt }));
}

/** myMail.domainSuggestions. Gooit niet: zonder mailrechten een lege lijst. */
export async function userSuggestions(ctx: Ctx): Promise<MailDomainSuggestions> {
  const userId = ctx.session!.userId;
  const mailHostname = getEnv().MAIL_HOSTNAME?.toLowerCase();
  const db = getDb();
  const all = await takenDomains();
  const mailDomains = all.filter((d) => d.ownerUserId === userId).map((d) => ({ id: d.id, domain: d.domain }));
  const { limits } = await effectiveQuota(db, userId);
  if (!mailHostname || !limits) return { canAdd: false, suggestions: [], mailDomains };
  const usage = await ownerUsage(db, userId);
  const canAdd = usage.domains < limits.maxDomains;

  const c = new Candidates(new Set(all.map((d) => d.domain)));
  const zones = await myZones(ctx, userId);
  for (const { z, shared } of zones) c.add(z.name, shared ? "zone_shared" : "zone", userId);
  const web = await db
    .select({ h: schema.domains.hostname })
    .from(schema.domains)
    .innerJoin(schema.servers, eq(schema.servers.id, schema.domains.serverId))
    .where(eq(schema.servers.ownerId, userId));
  const myVerifiedMail = all.filter((d) => d.ownerUserId === userId && d.verified).map((d) => d.domain);
  for (const { h } of web) {
    const host = h.toLowerCase().replace(/^\*\./, "");
    c.add(apexOf(host), "web", userId);
    // Subdomein van een site onder een eigen geverifieerd maildomein (shop.klant.test onder klant.test).
    if (host !== apexOf(host) && !host.startsWith("www.") && myVerifiedMail.some((m) => host !== m && under(host, m))) c.add(host, "mail", userId);
  }

  const items = [...c.map.values()].map((x) => ({ ...x, zone: zoneOf(zones, x.domain) }));
  const conflicts = await withConflicts(items.map((x) => ({ domain: x.domain, zone: x.zone?.z ?? null })), mailHostname);
  const suggestions: MailDomainSuggestion[] = [];
  for (const x of items) {
    suggestions.push({
      domain: x.domain,
      sources: [...x.sources],
      owner: null,
      verified: (await coveredForOwner(userId, x.domain)) || !!x.zone?.shared,
      ownDns: !!x.zone,
      zoneId: x.zone?.z.id ?? null,
      conflicts: conflicts.get(x.domain) ?? [],
    });
  }
  return { canAdd, suggestions: sortSuggestions(suggestions), mailDomains };
}

/** mail.domainSuggestions: zones en webdomeinen in het panel (of van één gebruiker). Een admin-domein is meteen geverifieerd. */
export async function adminSuggestions(userId: number | null): Promise<MailDomainSuggestions> {
  const mailHostname = getEnv().MAIL_HOSTNAME?.toLowerCase();
  const db = getDb();
  const all = await takenDomains();
  const mailDomains = all.filter((d) => userId === null || d.ownerUserId === userId).map((d) => ({ id: d.id, domain: d.domain }));
  if (!mailHostname) return { canAdd: false, suggestions: [], mailDomains };
  const c = new Candidates(new Set(all.map((d) => d.domain)));
  const zones = (await isDnsEnabled().catch(() => false)) ? await db.select().from(schema.dnsZones).where(isNotNull(schema.dnsZones.verifiedAt)) : [];
  for (const z of zones) if (userId === null || z.ownerUserId === userId) c.add(z.name, "zone", z.ownerUserId);
  const web = await db
    .select({ h: schema.domains.hostname, owner: schema.servers.ownerId })
    .from(schema.domains)
    .innerJoin(schema.servers, eq(schema.servers.id, schema.domains.serverId))
    .where(userId === null ? undefined : eq(schema.servers.ownerId, userId));
  for (const { h, owner } of web) c.add(apexOf(h.toLowerCase().replace(/^\*\./, "")), "web", owner);

  const zoneList = zones.map((z) => ({ z }));
  const items = [...c.map.values()].map((x) => ({ ...x, zone: zoneOf(zoneList, x.domain)?.z ?? null }));
  const ownerIds = [...new Set(items.map((x) => x.ownerId))];
  const names = new Map((ownerIds.length ? await db.select({ id: schema.users.id, name: schema.users.name }).from(schema.users).where(inArray(schema.users.id, ownerIds)) : []).map((u) => [u.id, u.name]));
  const conflicts = await withConflicts(items, mailHostname);
  const suggestions = items.map(
    (x): MailDomainSuggestion => ({
      domain: x.domain,
      sources: [...x.sources],
      owner: { id: x.ownerId, name: names.get(x.ownerId) ?? null },
      verified: true,
      ownDns: !!x.zone,
      zoneId: x.zone?.id ?? null,
      conflicts: conflicts.get(x.domain) ?? [],
    }),
  );
  return { canAdd: true, suggestions: sortSuggestions(suggestions), mailDomains };
}

// ---------- botsende records vervangen ----------

/**
 * Eigen waarden die met de mailrecords van dit maildomein botsen (de conflicten van de zone met bron `mail`) uit de zone
 * halen en opnieuw synchroniseren. Rechten: `dns` op het maildomein en mailrecords op de zone (requireZone + canEditRecord).
 */
export async function replaceDnsConflicts(ctx: Ctx, scope: Scope, id: number, view: (d: typeof schema.mailDomains.$inferSelect) => Promise<MailDnsRecords>): Promise<MailDnsRecords> {
  const { domain: d } = await mailDomainAccess(scope, id, "dns");
  if (!d.verifiedAt) err("PRECONDITION_FAILED", "MAIL_DOMAIN_UNVERIFIED");
  const z0 = await zoneForHostname(d.domain);
  if (!z0) {
    // Gekoppelde Cloudflare-zone (./dns-auto.ts): botsende records weg en die van het panel erin. Het token is van de
    // beheerder, dus alleen een admin.
    const route = (await loadRoutes())(d.domain);
    if (route.via !== "cloudflare") err("PRECONDITION_FAILED", "MAIL_NOT_ON_OWN_DNS");
    if (scope.userId !== null) err("FORBIDDEN", "DNS_PROVIDER_ADMIN_ONLY");
    const r = await syncDomainDns(d, { replace: true });
    await logMail(ctx, scope, "domain.dns_replace", { id: d.id, domain: d.domain, zone: route.via === "cloudflare" ? route.zone.name : null, via: "cloudflare", removed: r.replaced }, d.id);
    const [row] = await getDb().select().from(schema.mailDomains).where(eq(schema.mailDomains.id, d.id));
    return view(row ?? d);
  }
  const { z, role } = await requireZone(ctx, z0!.id, "records");
  const zone = normZone(z.name);
  await withPdns(() => syncZone(z));
  const [fresh] = await getDb().select().from(schema.dnsZones).where(eq(schema.dnsZones.id, z.id));
  const mine = (fresh?.conflicts ?? []).filter((c) => c.source === "mail" && under(c.name.toLowerCase(), d.domain));
  for (const c of mine) if (!canEditRecord(role, zone, `${c.name}.`, c.type)) err("FORBIDDEN", "DNS_RECORD_NOT_ALLOWED");
  const removed: Array<{ name: string; type: string; values: string[] }> = [];
  if (mine.length) {
    await withPdns(async () => {
      const pz = await pdns().getZone(`${zone}.`);
      const changes: Parameters<ReturnType<typeof pdns>["patchRrsets"]>[1] = [];
      for (const c of mine) {
        const fqdn = `${c.name.toLowerCase()}.`;
        const rr = pz?.rrsets?.find((r) => r.name === fqdn && r.type === c.type);
        if (!rr) continue;
        const keep = rr.records.map((r) => r.content).filter((x) => !c.found.includes(x));
        removed.push({ name: c.name, type: c.type, values: c.found });
        changes.push(keep.length ? { name: fqdn, type: c.type, ttl: rr.ttl, changetype: "REPLACE", records: keep.map((x) => ({ content: x, disabled: false })) } : { name: fqdn, type: c.type, changetype: "DELETE" });
      }
      if (changes.length) await pdns().patchRrsets(`${zone}.`, changes);
    });
    await withPdns(() => syncZone(z));
  }
  await logMail(ctx, scope, "domain.dns_replace", { id: d.id, domain: d.domain, zone, removed }, d.id);
  const [row] = await getDb().select().from(schema.mailDomains).where(and(eq(schema.mailDomains.id, d.id)));
  return view(row ?? d);
}
