/**
 * Mailrecords automatisch zetten (docs/mail.md, "Records worden automatisch gezet").
 *
 * Twee sets:
 * - de **mailserver** zelf: A/AAAA van MAIL_HOSTNAME, SPF van de host, DMARC-autorisaties voor externe maildomeinen
 *   (`<domein>._report._dmarc.<MAIL_HOSTNAME>`) en de PTR (die zet de hoster: alleen tonen en controleren);
 * - per actief, geverifieerd **maildomein**: MX, SPF, DKIM, DMARC, MTA-STS, TLS-RPT, autoconfig/autodiscover en de SRV-records
 *   (ook CalDAV/CardDAV als die aan staan), zoals `buildRecords` in ./core.ts.
 *
 * Per record: staat de naam in een zone op de **eigen DNS**, dan zet ../dns/zones.ts (`desiredRecords`) hem; anders, staat
 * hij in een gekoppelde **Cloudflare**-zone, dan zet deze module hem en onthoudt welke records van het panel zijn
 * (`mail_cloudflare_records`); anders zet de gebruiker hem zelf. Botsende eigen records worden nooit stil overschreven:
 * ze worden gemeld, en `replace` (na een keuze van de gebruiker) haalt ze weg. Uitzetten of verwijderen haalt alleen de
 * records van het panel weg; records die er al precies zo stonden (`adopted`) blijven staan.
 *
 * Aan/uit: de setting `mail.dns_auto` (ontbreekt = aan). `mail.disable` met `removeDns` zet hem op false, `mail.enable`
 * weer op true.
 */
import type { MailDnsAuto, MailDnsConflict, MailDnsRecord, MailDnsSummary } from "@panel/api";
import { contentToTxt, dmarcAuthorizationName, dmarcAuthorizationNeeded, txtToContent } from "@panel/api";
import { and, asc, eq, inArray, isNotNull, isNull, notInArray } from "drizzle-orm";
import { getDb, schema } from "../db";
import { getEnv } from "../env";
import { CloudflareError, createRecord, deleteRecord, listRecordsByName, zoneFor, type CfDnsRecord } from "../lib/cloudflare";
import { decrypt } from "../lib/crypto";

export type Rec = Omit<MailDnsRecord, "status" | "actual">;
type DomainRow = typeof schema.mailDomains.$inferSelect;
export type MailDnsAutoState = NonNullable<DomainRow["dnsAuto"]>;
type ZoneRow = typeof schema.dnsZones.$inferSelect;
type ProviderRow = typeof schema.dnsProviders.$inferSelect;

export const DNS_AUTO_SETTING = "mail.dns_auto";
export const HOST_STATE_SETTING = "mail.dns_host_state";
export const HOST_CHECK_SETTING = "mail.dns_host_check";
/** SPF van de mailserver zelf (HELO en bounces met een lege afzender worden op MAIL_HOSTNAME gecontroleerd). */
export const HOST_SPF = "v=spf1 a -all";

const under = (host: string, base: string) => host === base || host.endsWith(`.${base}`);
const bare = (x: string) => x.trim().toLowerCase().replace(/\.$/, "");

async function setSetting(key: string, value: unknown): Promise<void> {
  await getDb()
    .insert(schema.settings)
    .values({ key, value })
    .onConflictDoUpdate({ target: schema.settings.key, set: { value, updatedAt: new Date() } });
}

async function getSetting(key: string): Promise<unknown> {
  const [r] = await getDb().select({ v: schema.settings.value }).from(schema.settings).where(eq(schema.settings.key, key));
  return r?.v;
}

/** Zet het panel mailrecords? Alleen met MAIL_HOSTNAME en niet uitgezet (mail.disable met removeDns). */
export async function mailDnsActive(): Promise<boolean> {
  if (!getEnv().MAIL_HOSTNAME) return false;
  return (await getSetting(DNS_AUTO_SETTING)) !== false;
}

export async function setMailDnsActive(on: boolean): Promise<void> {
  await setSetting(DNS_AUTO_SETTING, on);
}

// ---------- gewenste records ----------

/** Records van de mailserver zelf (A/AAAA alleen met een bekend IP; PTR alleen ter informatie). */
export async function hostRecords(): Promise<Rec[]> {
  const host = getEnv().MAIL_HOSTNAME?.toLowerCase();
  if (!host) return [];
  const { mailIps } = await import("./router");
  const { ipv4, ipv6 } = await mailIps();
  const out: Rec[] = [];
  if (ipv4) out.push({ id: "a", type: "A", name: host, value: ipv4, priority: null, required: true, where: "dns" });
  if (ipv6) out.push({ id: "aaaa", type: "AAAA", name: host, value: ipv6, priority: null, required: false, where: "dns" });
  out.push({ id: "host_spf", type: "TXT", name: host, value: HOST_SPF, priority: null, required: false, where: "dns" });
  const doms = await getDb()
    .select({ domain: schema.mailDomains.domain })
    .from(schema.mailDomains)
    .where(and(isNotNull(schema.mailDomains.verifiedAt), eq(schema.mailDomains.active, true)))
    .orderBy(asc(schema.mailDomains.domain));
  for (const { domain } of doms) {
    if (!dmarcAuthorizationNeeded(domain, host)) continue;
    out.push({ id: "dmarc_auth", type: "TXT", name: dmarcAuthorizationName(domain, host), value: "v=DMARC1", priority: null, required: false, where: "dns" });
  }
  if (ipv4) out.push({ id: "ptr", type: "PTR", name: ipv4, value: host, priority: null, required: false, where: "hosting" });
  return out;
}

/** Records van één maildomein die het panel kan zetten (leeg als het domein niet actief of niet geverifieerd is). */
export async function domainRecords(d: DomainRow): Promise<Rec[]> {
  if (!d.verifiedAt || !d.active) return [];
  const { recordContext } = await import("./router");
  const { buildRecords } = await import("./core");
  const c = await recordContext(d);
  if (!c.mailHostname) return [];
  // A/AAAA van de mailhost horen bij de mailserver (hostRecords), PTR bij de hoster.
  return buildRecords(c).filter((r) => r.where === "dns" && r.id !== "a" && r.id !== "aaaa" && under(r.name.toLowerCase(), d.domain.toLowerCase()));
}

/** PowerDNS-notatie (zie ../dns/plan.ts). */
export function pdnsContent(r: Pick<Rec, "type" | "value" | "priority">): string {
  if (r.type === "TXT") return txtToContent(r.value);
  if (r.type === "MX") return `${r.priority ?? 10} ${r.value}.`;
  if (r.type === "SRV") return `${r.priority ?? 0} ${r.value}.`;
  if (r.type === "CNAME") return `${r.value}.`;
  return r.value;
}

// ---------- waar staat een naam? ----------

export type Route = { via: "own_dns"; zone: ZoneRow } | { via: "cloudflare"; provider: ProviderRow; zone: { id: string; name: string } } | { via: "manual" };

/** Eén keer de zones en providers laden; daarna per naam: eigen DNS (langste zone), anders Cloudflare, anders zelf. */
export async function loadRoutes(): Promise<(name: string) => Route> {
  const { isDnsEnabled } = await import("../dns/state");
  const zones = (await isDnsEnabled().catch(() => false)) ? await getDb().select().from(schema.dnsZones).where(isNotNull(schema.dnsZones.verifiedAt)) : [];
  const providers = await getDb().select().from(schema.dnsProviders).orderBy(asc(schema.dnsProviders.id));
  return (name: string) => {
    const n = bare(name);
    const z = zones.filter((x) => under(n, bare(x.name))).sort((a, b) => b.name.length - a.name.length)[0];
    if (z) return { via: "own_dns", zone: z };
    for (const p of providers) {
      const cz = zoneFor(p.zones, n);
      if (cz) return { via: "cloudflare", provider: p, zone: cz };
    }
    return { via: "manual" };
  };
}

// ---------- Cloudflare ----------

const unquote = (c: string) => contentToTxt(c.trim().startsWith('"') ? c : JSON.stringify(c));

/** Vergelijkbare vorm van een gewenst record. */
export function wantKey(r: Pick<Rec, "type" | "value" | "priority">): string {
  if (r.type === "MX") return `${r.priority ?? 10} ${bare(r.value)}`;
  if (r.type === "SRV") {
    const [w, port, target] = r.value.split(/\s+/);
    return `${r.priority ?? 0} ${w} ${port} ${bare(target ?? "")}`;
  }
  if (r.type === "TXT") return r.value;
  return bare(r.value);
}

/** Dezelfde vorm voor een record uit Cloudflare. */
export function cfKey(x: CfDnsRecord): string {
  if (x.type === "MX") return `${x.priority ?? 0} ${bare(x.content ?? "")}`;
  if (x.type === "SRV") {
    const d = x.data ?? {};
    if (d.target) return `${d.priority ?? 0} ${d.weight ?? 0} ${d.port ?? 0} ${bare(d.target)}`;
    // Sommige API-versies geven alleen content "gewicht poort doel" met priority apart.
    return `${x.priority ?? 0} ${(x.content ?? "").split(/\s+/).map((p, i) => (i === 2 ? bare(p) : p)).join(" ")}`;
  }
  if (x.type === "TXT") return unquote(x.content ?? "");
  return bare(x.content ?? "");
}

function cfDisplay(x: CfDnsRecord): string {
  return x.type === "MX" || x.type === "SRV" ? cfKey(x) : x.type === "TXT" ? unquote(x.content ?? "") : (x.content ?? "");
}

/** Cloudflare-body; mailrecords altijd zonder proxy (oranje wolk werkt niet voor SMTP/IMAP). */
export function cfBody(r: Rec): Record<string, unknown> {
  if (r.type === "MX") return { type: "MX", name: r.name, content: r.value, priority: r.priority ?? 10, ttl: 1 };
  if (r.type === "SRV") {
    const [w, port, target] = r.value.split(/\s+/);
    return { type: "SRV", name: r.name, ttl: 1, data: { priority: r.priority ?? 0, weight: Number(w), port: Number(port), target } };
  }
  if (r.type === "TXT") return { type: "TXT", name: r.name, content: r.value, ttl: 1 };
  return { type: r.type, name: r.name, content: r.value, ttl: 1, proxied: false };
}

/** TXT-soorten waarvan er per naam maar één mag zijn (zoals ../dns/plan.ts). */
function txtKind(t: string): string | null {
  const s = t.trim().toLowerCase();
  for (const [k, p] of [["spf", "v=spf1"], ["dmarc", "v=dmarc1"], ["sts", "v=stsv1"], ["tlsrpt", "v=tlsrptv1"], ["dkim", "v=dkim1"]] as const) {
    if (s === p || s.startsWith(`${p} `) || s.startsWith(`${p};`)) return k;
  }
  return null;
}

/** Eigen records op de naam die het gewenste record in de weg zitten. */
export function cfConflicts(want: Rec, user: CfDnsRecord[]): CfDnsRecord[] {
  const key = wantKey(want);
  const others = user.filter((x) => !(x.type === want.type && cfKey(x) === key));
  if (want.type === "CNAME") return others;
  const cname = others.filter((x) => x.type === "CNAME");
  if (cname.length) return cname;
  if (want.type === "A" || want.type === "AAAA" || want.type === "MX") return others.filter((x) => x.type === want.type);
  if (want.type === "TXT") {
    const k = txtKind(want.value);
    return k ? others.filter((x) => x.type === "TXT" && txtKind(unquote(x.content ?? "")) === k) : [];
  }
  return [];
}

type Tracked = typeof schema.mailCloudflareRecords.$inferSelect;
const ownerWhere = (owner: string | null) => (owner === null ? isNull(schema.mailCloudflareRecords.domain) : eq(schema.mailCloudflareRecords.domain, owner));

/**
 * De Cloudflare-records van één eigenaar (maildomein, of null = de mailserver) gelijkzetten met `wants` (alleen de records
 * die naar Cloudflare gaan, met hun route). Records van het panel die niet meer nodig zijn gaan weg; botsingen worden
 * gemeld (met `replace`: de botsende eigen records weg en die van het panel erin).
 */
export async function syncCloudflare(owner: string | null, wants: Array<{ rec: Rec; route: Extract<Route, { via: "cloudflare" }> }>, o: { replace?: boolean } = {}): Promise<{ set: number; conflicts: MailDnsConflict[]; replaced: Array<{ name: string; type: string; value: string }> }> {
  const db = getDb();
  const rows = await db.select().from(schema.mailCloudflareRecords).where(ownerWhere(owner));
  const groups = new Map<string, { provider: ProviderRow | null; providerId: number; zone: { id: string; name: string }; wants: Rec[]; rows: Tracked[] }>();
  const gkey = (p: number, z: string) => `${p}|${z}`;
  for (const w of wants) {
    const k = gkey(w.route.provider.id, w.route.zone.id);
    const g = groups.get(k) ?? { provider: w.route.provider, providerId: w.route.provider.id, zone: w.route.zone, wants: [], rows: [] };
    g.wants.push(w.rec);
    groups.set(k, g);
  }
  for (const r of rows) {
    const k = gkey(r.providerId, r.zoneId);
    const g = groups.get(k) ?? { provider: null, providerId: r.providerId, zone: { id: r.zoneId, name: r.zoneName }, wants: [], rows: [] };
    g.rows.push(r);
    groups.set(k, g);
  }
  let set = 0;
  const conflicts: MailDnsConflict[] = [];
  const replaced: Array<{ name: string; type: string; value: string }> = [];
  for (const g of groups.values()) {
    const provider = g.provider ?? (await db.select().from(schema.dnsProviders).where(eq(schema.dnsProviders.id, g.providerId)))[0] ?? null;
    if (!provider) continue; // provider weg: de rijen zijn met cascade al weg
    const token = decrypt(provider.apiTokenEnc);
    // Alle records van het panel in deze zone (ook van andere eigenaars): die zijn nooit "eigen records".
    const trackedAll = new Set((await db.select({ id: schema.mailCloudflareRecords.recordId }).from(schema.mailCloudflareRecords).where(and(eq(schema.mailCloudflareRecords.providerId, provider.id), eq(schema.mailCloudflareRecords.zoneId, g.zone.id)))).map((r) => r.id));
    const names = [...new Set([...g.wants.map((w) => w.name.toLowerCase()), ...g.rows.map((r) => r.name)])];
    const existing = new Map<string, CfDnsRecord[]>();
    for (const n of names) existing.set(n, await listRecordsByName(token, g.zone.id, n));
    const wantSet = new Set(g.wants.map((w) => `${w.type}|${w.name.toLowerCase()}|${wantKey(w)}`));
    const drop = (name: string, id: string) => existing.set(name, (existing.get(name) ?? []).filter((x) => x.id !== id));

    // 1. Records van het panel die niet meer nodig zijn (of in Cloudflare verdwenen) weg.
    for (const r of g.rows) {
      const still = (existing.get(r.name) ?? []).some((x) => x.id === r.recordId);
      if (wantSet.has(`${r.type}|${r.name}|${r.content}`) && still) continue;
      if (still && !r.adopted) await deleteRecord(token, g.zone.id, r.recordId);
      if (still && !r.adopted) drop(r.name, r.recordId);
      await db.delete(schema.mailCloudflareRecords).where(eq(schema.mailCloudflareRecords.id, r.id));
      trackedAll.delete(r.recordId);
    }
    const mine = new Set((await db.select({ id: schema.mailCloudflareRecords.recordId }).from(schema.mailCloudflareRecords).where(and(ownerWhere(owner), eq(schema.mailCloudflareRecords.providerId, provider.id)))).map((r) => r.id));

    // 2. Gewenste records zetten.
    for (const w of g.wants) {
      const name = w.name.toLowerCase();
      const key = wantKey(w);
      const recs = existing.get(name) ?? [];
      const match = recs.find((x) => x.type === w.type && cfKey(x) === key);
      if (match) {
        if (!mine.has(match.id) && !trackedAll.has(match.id)) {
          await db.insert(schema.mailCloudflareRecords).values({ providerId: provider.id, zoneId: g.zone.id, zoneName: g.zone.name, recordId: match.id, domain: owner, ref: w.id, type: w.type, name, content: key, adopted: true }).onConflictDoNothing();
          mine.add(match.id);
          trackedAll.add(match.id);
        }
        set++;
        continue;
      }
      const bad = cfConflicts(w, recs.filter((x) => !trackedAll.has(x.id)));
      if (bad.length && !o.replace) {
        conflicts.push({ name, type: w.type, wanted: [key], found: bad.map(cfDisplay) });
        continue;
      }
      for (const x of bad) {
        await deleteRecord(token, g.zone.id, x.id);
        drop(name, x.id);
        replaced.push({ name, type: x.type, value: cfDisplay(x) });
      }
      const id = await createRecord(token, g.zone.id, cfBody({ ...w, name }));
      await db.insert(schema.mailCloudflareRecords).values({ providerId: provider.id, zoneId: g.zone.id, zoneName: g.zone.name, recordId: id, domain: owner, ref: w.id, type: w.type, name, content: key, adopted: false });
      existing.set(name, [...(existing.get(name) ?? []), { id, type: w.type, name, ...(cfBody(w) as object) } as CfDnsRecord]);
      mine.add(id);
      trackedAll.add(id);
      set++;
    }
  }
  return { set, conflicts, replaced };
}

/** Alle Cloudflare-records van het panel van deze eigenaar weg (`undefined` = alle eigenaars). Geeft het aantal. */
export async function removeCloudflare(owner?: string | null): Promise<number> {
  const db = getDb();
  const rows = await db.select().from(schema.mailCloudflareRecords).where(owner === undefined ? undefined : ownerWhere(owner));
  const providers = new Map((await db.select().from(schema.dnsProviders)).map((p) => [p.id, p]));
  let n = 0;
  for (const r of rows) {
    const p = providers.get(r.providerId);
    if (p && !r.adopted) {
      try {
        await deleteRecord(decrypt(p.apiTokenEnc), r.zoneId, r.recordId);
        n++;
      } catch (e) {
        console.warn(`[mail] cloudflare ${r.name}: ${(e as Error).message}`);
        continue; // rij houden: volgende keer opnieuw
      }
    }
    await db.delete(schema.mailCloudflareRecords).where(eq(schema.mailCloudflareRecords.id, r.id));
  }
  return n;
}

/** Voor het verwijderen van een Cloudflare-koppeling: de mailrecords van het panel in zijn zones weg. */
export async function removeCloudflareForProvider(providerId: number): Promise<number> {
  const db = getDb();
  const [p] = await db.select().from(schema.dnsProviders).where(eq(schema.dnsProviders.id, providerId));
  if (!p) return 0;
  const rows = await db.select().from(schema.mailCloudflareRecords).where(eq(schema.mailCloudflareRecords.providerId, providerId));
  let n = 0;
  for (const r of rows) {
    if (!r.adopted) {
      await deleteRecord(decrypt(p.apiTokenEnc), r.zoneId, r.recordId);
      n++;
    }
    await db.delete(schema.mailCloudflareRecords).where(eq(schema.mailCloudflareRecords.id, r.id));
  }
  return n;
}

// ---------- synchroniseren ----------

interface SyncResult {
  set: number;
  manual: number;
  conflicts: number;
}

async function touchOwnDns(names: string[]): Promise<void> {
  const { dnsTouch } = await import("../dns/zones");
  for (const n of [...new Set(names)]) await dnsTouch(n);
}

const errText = (e: unknown) => (e instanceof CloudflareError ? `CLOUDFLARE_ERROR: ${e.message}` : (e as Error)?.message ?? String(e)).slice(0, 500);

/** Records van één maildomein zetten (eigen DNS en Cloudflare) en de toestand bewaren. */
export async function syncDomainDns(d: DomainRow, o: { replace?: boolean; route?: (n: string) => Route } = {}): Promise<SyncResult & { replaced: Array<{ name: string; type: string; value: string }> }> {
  const active = await mailDnsActive();
  const recs = active ? await domainRecords(d) : [];
  const route = o.route ?? (await loadRoutes());
  const routed = recs.map((rec) => ({ rec, route: route(rec.name) }));
  await touchOwnDns([d.domain]);
  let state: MailDnsAutoState = { syncedAt: new Date().toISOString(), error: null, cloudflareConflicts: [] };
  let set = routed.filter((x) => x.route.via === "own_dns").length;
  let replaced: Array<{ name: string; type: string; value: string }> = [];
  try {
    const cf = await syncCloudflare(d.domain, routed.filter((x): x is { rec: Rec; route: Extract<Route, { via: "cloudflare" }> } => x.route.via === "cloudflare"), o);
    set += cf.set;
    replaced = cf.replaced;
    state = { ...state, cloudflareConflicts: cf.conflicts };
  } catch (e) {
    state = { ...state, error: errText(e) };
    console.warn(`[mail] dns ${d.domain}: ${state.error}`);
  }
  await getDb().update(schema.mailDomains).set({ dnsAuto: state }).where(eq(schema.mailDomains.id, d.id));
  return { set, manual: routed.filter((x) => x.route.via === "manual").length, conflicts: state.cloudflareConflicts.length, replaced };
}

/** Na een wijziging aan een maildomein (ook verwijderd: dan alleen de records van het panel weg). Best effort. */
export async function syncDomainDnsByName(domain: string): Promise<void> {
  try {
    const [d] = await getDb().select().from(schema.mailDomains).where(eq(schema.mailDomains.domain, domain));
    if (d) await syncDomainDns(d);
    else {
      await removeCloudflare(domain);
      await touchOwnDns([domain]);
    }
    // De DMARC-autorisaties van de mailserver hangen af van de set maildomeinen.
    await syncHostDns();
  } catch (e) {
    console.warn(`[mail] dns ${domain}: ${(e as Error).message}`);
  }
}

/** Records van de mailserver zelf zetten. */
export async function syncHostDns(o: { replace?: boolean; route?: (n: string) => Route } = {}): Promise<SyncResult> {
  const active = await mailDnsActive();
  const host = getEnv().MAIL_HOSTNAME?.toLowerCase();
  const recs = active ? (await hostRecords()).filter((r) => r.where === "dns") : [];
  const route = o.route ?? (await loadRoutes());
  const routed = recs.map((rec) => ({ rec, route: route(rec.name) }));
  if (host) await touchOwnDns([host]);
  let state: MailDnsAutoState = { syncedAt: new Date().toISOString(), error: null, cloudflareConflicts: [] };
  let set = routed.filter((x) => x.route.via === "own_dns").length;
  try {
    const cf = await syncCloudflare(null, routed.filter((x): x is { rec: Rec; route: Extract<Route, { via: "cloudflare" }> } => x.route.via === "cloudflare"), o);
    set += cf.set;
    state = { ...state, cloudflareConflicts: cf.conflicts };
  } catch (e) {
    state = { ...state, error: errText(e) };
    console.warn(`[mail] dns host: ${state.error}`);
  }
  await setSetting(HOST_STATE_SETTING, state);
  return { set, manual: routed.filter((x) => x.route.via === "manual").length, conflicts: state.cloudflareConflicts.length };
}

/**
 * Alles opnieuw: de mailserver, elk geverifieerd maildomein, en Cloudflare-records van maildomeinen die niet meer
 * bestaan weg. Ook de zones op de eigen DNS die mailrecords hebben (zodat uitzetten ze daar weghaalt).
 */
export async function syncAllMailDns(): Promise<MailDnsSummary> {
  const db = getDb();
  const route = await loadRoutes();
  const host = await syncHostDns({ route });
  const doms = await db.select().from(schema.mailDomains).where(isNotNull(schema.mailDomains.verifiedAt)).orderBy(asc(schema.mailDomains.id));
  const sum = { set: host.set, manual: host.manual, conflicts: host.conflicts };
  for (const d of doms) {
    const r = await syncDomainDns(d, { route });
    sum.set += r.set;
    sum.manual += r.manual;
    sum.conflicts += r.conflicts;
  }
  // Wezen: Cloudflare-records van domeinen die er niet meer zijn.
  const names = doms.map((d) => d.domain);
  const orphans = await db
    .selectDistinct({ domain: schema.mailCloudflareRecords.domain })
    .from(schema.mailCloudflareRecords)
    .where(and(isNotNull(schema.mailCloudflareRecords.domain), names.length ? notInArray(schema.mailCloudflareRecords.domain, names) : undefined));
  for (const o of orphans) await removeCloudflare(o.domain).catch((e) => console.warn(`[mail] cloudflare ${o.domain}: ${(e as Error).message}`));
  // Eigen DNS: botsingen op de zones tellen mee.
  sum.conflicts += (await ownConflicts(null)).length + (await Promise.all(doms.map((d) => ownConflicts(d.domain)))).reduce((n, c) => n + c.length, 0);
  const { ptr } = await ptrOf();
  return { ...sum, domains: doms.length, ptr };
}

async function ptrOf(): Promise<{ ptr: MailDnsSummary["ptr"] }> {
  const host = getEnv().MAIL_HOSTNAME?.toLowerCase();
  if (!host) return { ptr: null };
  const { mailIps } = await import("./router");
  const { ipv4 } = await mailIps();
  return { ptr: ipv4 ? { name: ipv4, value: host } : null };
}

/** Alles van het panel weg (mail.disable): Cloudflare en eigen DNS. Geeft het aantal weggehaalde records. */
export async function removeAllMailDns(): Promise<number> {
  const db = getDb();
  const countOwn = async () => (await db.select({ n: schema.dnsManagedRecords.name }).from(schema.dnsManagedRecords).where(and(eq(schema.dnsManagedRecords.source, "mail"), eq(schema.dnsManagedRecords.adopted, false)))).length;
  const before = await countOwn();
  await setMailDnsActive(false);
  const n = await removeCloudflare();
  const zones = await db
    .selectDistinct({ id: schema.dnsManagedRecords.zoneId })
    .from(schema.dnsManagedRecords)
    .where(eq(schema.dnsManagedRecords.source, "mail"));
  if (zones.length) {
    const { syncZone } = await import("../dns/zones");
    for (const z of await db.select().from(schema.dnsZones).where(inArray(schema.dnsZones.id, zones.map((x) => x.id)))) await syncZone(z).catch((e) => console.warn(`[dns] sync ${z.name}: ${(e as Error).message}`));
  }
  await setSetting(HOST_STATE_SETTING, { syncedAt: new Date().toISOString(), error: null, cloudflareConflicts: [] });
  return n + Math.max(0, before - (await countOwn()));
}

// ---------- status ----------

/** Botsingen op de eigen DNS (bron mail) voor deze eigenaar: maildomein, of null = de namen van de mailserver. */
async function ownConflicts(owner: string | null): Promise<MailDnsConflict[]> {
  const host = getEnv().MAIL_HOSTNAME?.toLowerCase();
  const base = owner?.toLowerCase() ?? host;
  if (!base) return [];
  const zones = await getDb().select({ name: schema.dnsZones.name, conflicts: schema.dnsZones.conflicts }).from(schema.dnsZones).where(isNotNull(schema.dnsZones.verifiedAt));
  const out: MailDnsConflict[] = [];
  for (const z of zones) {
    if (!under(base, bare(z.name)) && !under(bare(z.name), base)) continue;
    for (const c of z.conflicts) {
      if (c.source !== "mail") continue;
      const n = c.name.toLowerCase();
      // De namen van de mailserver liggen onder MAIL_HOSTNAME; die van een domein eronder, maar niet onder de mailserver.
      const mine = owner === null ? under(n, base) : under(n, base) && !(host && under(n, host));
      if (mine) out.push({ name: n, type: c.type, wanted: c.wanted.map((w) => (c.type === "TXT" ? contentToTxt(w) : bare(w))), found: c.found.map((f) => (c.type === "TXT" ? contentToTxt(f) : bare(f))) });
    }
  }
  return out;
}

/**
 * Overzicht voor het scherm, en per record `via`/`conflict`. `isAdmin`: alleen een admin mag botsingen in Cloudflare
 * laten vervangen.
 */
export async function autoStatus(recs: Rec[], owner: string | null, state: MailDnsAutoState | null, isAdmin: boolean): Promise<{ auto: MailDnsAuto; annotate: <T extends Rec>(r: T) => T }> {
  const active = await mailDnsActive();
  if (!active) {
    return {
      auto: { via: "off", zone: null, set: 0, manual: recs.filter((r) => r.where === "dns").length, conflicts: [], canReplace: false, syncedAt: null, error: null },
      annotate: (r) => ({ ...r, via: "manual" as const }),
    };
  }
  const route = await loadRoutes();
  const own = await ownConflicts(owner);
  const cfc = state?.cloudflareConflicts ?? [];
  const info = new Map<Rec, { via: "own_dns" | "cloudflare" | "manual"; zone: string | null; conflict: boolean }>();
  for (const r of recs) {
    if (r.where !== "dns") {
      info.set(r, { via: "manual", zone: null, conflict: false });
      continue;
    }
    const rt = route(r.name);
    const n = r.name.toLowerCase();
    const list = rt.via === "own_dns" ? own : rt.via === "cloudflare" ? cfc : [];
    info.set(r, { via: rt.via, zone: rt.via === "own_dns" ? rt.zone.name : rt.via === "cloudflare" ? rt.zone.name : null, conflict: list.some((c) => c.name === n && c.type === r.type) });
  }
  const dnsRecs = recs.filter((r) => r.where === "dns");
  const vias = new Set(dnsRecs.map((r) => info.get(r)!.via));
  const zones = dnsRecs.map((r) => info.get(r)!.zone).filter((z): z is string => !!z);
  const zone = zones.sort((a, b) => zones.filter((x) => x === b).length - zones.filter((x) => x === a).length)[0] ?? null;
  const usedCf = dnsRecs.some((r) => info.get(r)!.via === "cloudflare");
  const conflicts = [...own.filter((c) => dnsRecs.some((r) => r.name.toLowerCase() === c.name && r.type === c.type)), ...(usedCf ? cfc : [])];
  let syncedAt = state?.syncedAt ? new Date(state.syncedAt) : null;
  const ownZone = dnsRecs.map((r) => route(r.name)).find((x) => x.via === "own_dns");
  if (ownZone?.via === "own_dns" && ownZone.zone.syncedAt && (!syncedAt || ownZone.zone.syncedAt > syncedAt)) syncedAt = ownZone.zone.syncedAt;
  return {
    auto: {
      via: vias.size === 0 ? "manual" : vias.size === 1 ? [...vias][0]! : "mixed",
      zone,
      set: dnsRecs.filter((r) => info.get(r)!.via !== "manual" && !info.get(r)!.conflict).length,
      manual: dnsRecs.filter((r) => info.get(r)!.via === "manual").length,
      conflicts,
      canReplace: conflicts.length > 0 && (isAdmin || !conflicts.some((c) => cfc.includes(c))),
      syncedAt,
      error: (ownZone?.via === "own_dns" ? ownZone.zone.syncError : null) ?? state?.error ?? null,
    },
    annotate: (r) => {
      const i = info.get(r);
      return i ? { ...r, via: i.via, conflict: i.conflict || undefined } : r;
    },
  };
}

export async function hostState(): Promise<MailDnsAutoState | null> {
  return ((await getSetting(HOST_STATE_SETTING)) as MailDnsAutoState | undefined) ?? null;
}

let lastTick = 0;
/** Scheduler (mail/checks.ts): elk kwartier, en meteen na een herstart (nieuwe MAIL_HOSTNAME of IP's). */
export async function mailDnsTick(now = new Date()): Promise<void> {
  if (now.getTime() - lastTick < 15 * 60_000) return;
  lastTick = now.getTime();
  if (!getEnv().MAIL_HOSTNAME) return;
  if (!(await mailDnsActive())) return;
  await syncAllMailDns();
}
