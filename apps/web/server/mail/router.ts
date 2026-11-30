/**
 * mail.* (admin) en myMail.* (klant): domeinen, mailboxen, aliassen, DKIM, DNS-records, systeemcheck, wachtrij en
 * mailquota. De builder dwingt het toegangsniveau af; de `Scope` (./access.ts) beperkt een klant tot zijn eigen en
 * beheerde domeinen (andermans id → NOT_FOUND, net als een niet-bestaand id; beheerder zonder het recht → FORBIDDEN).
 * De quota van een domeineigenaar gelden voor iedereen, ook voor admins en domeinbeheerders (zie quota.ts). Het panel schrijft in het schema `mail`; Postfix/Dovecot lezen de views (zie
 * packages/db), die alleen geverifieerde domeinen bevatten. Daemon-aanroepen gaan naar de lokale node (mail/daemon.ts).
 */
import { deleteMailboxSessions } from "../webmail/session";
import type { Ctx, Implementation, MailAlias, MailDnsRecord, MailDnsRecords, MailDomain, MailDomainAccess, MailDomainDetail, MailDomainRole, MailList, MailMailbox, MailMailboxMember } from "@panel/api";
import { TRPCError } from "@trpc/server";
import { and, asc, count, desc, eq, ilike, inArray, isNotNull, isNull, lt, ne, or, sql, sum } from "drizzle-orm";
import { logActivity } from "../activity";
import { DaemonHttpError, toTrpcError } from "../daemon";
import { getDb, schema } from "../db";
import { getEnv } from "../env";
import { decrypt, encrypt } from "../lib/crypto";
import { zoneFor } from "../lib/cloudflare";
import { dns, type DnsLookup } from "../lib/dns";
import { activationOf, scheduleAfterCheck, scheduleVerified, SYSTEM_CTX } from "../auto-verify";
import { lastReport, reportForEnable, requireMailHostname, runChecks } from "./checks";
import { buildRecords, dnsStatusOf, generateDkimKey, hashMailPassword, lookupRecords, nextSelector, splitGoto, toStored, withStoredStatus, type RecordContext } from "./core";
import { mailDaemon } from "./daemon";
import { quarantineAdmin, quarantineCustomer } from "./quarantine";
import { clearMtaStsCache, normMtaStsMode } from "./mta-sts";
import { randomBytes } from "node:crypto";
import { securityAdmin, securityCustomer } from "./security";
import { assertDomainAllowed, assertOwnerRoom, countsAsAlias, judgeVerification, newVerifyToken, ownerHasMailSql, ownerUsage, quotaOverview, SYSTEM_LOCAL_PARTS, UNVERIFIED_TTL_MS, verifyName, verifyValue } from "./quota";
import { accessMap, ADMIN, ADMIN_ACCESS, assertNeed, customerScope, logMail, mailDomainAccess, visibleDomains, type Need, type Scope } from "./access";
import { domainActivity, domainAdminsAdmin, domainAdminsCustomer, myMailAccess } from "./domain-admins";
import { adminSuggestions, mailCoveredFor, replaceDnsConflicts, userSuggestions } from "./suggestions";
import { autoStatus, mailDnsActive, removeAllMailDns, setMailDnsActive, syncAllMailDns, syncDomainDns, syncDomainDnsByName } from "./dns-auto";
import { hostDnsView, checkHostDns } from "./host-dns";

type DomainRow = typeof schema.mailDomains.$inferSelect;
type MailboxRow = typeof schema.mailMailboxes.$inferSelect;
type AliasRow = typeof schema.mailAliases.$inferSelect;
type ListRow = typeof schema.mailLists.$inferSelect;
type Tx = Parameters<Parameters<ReturnType<typeof getDb>["transaction"]>[0]>[0];
type Db = ReturnType<typeof getDb>;

/** Pauzeert of herstelt deze wijziging zijn domeinbeheerders? Dan meteen melden (anders doet de scheduler het). */
async function notifyAccessChange(userId: number): Promise<void> {
  const { domainAdminAccessTick } = await import("./access-notify");
  await domainAdminAccessTick([userId]).catch((e) => console.warn(`[mail] access: ${(e as Error).message}`));
}

const ok = { ok: true as const };
const err = (code: TRPCError["code"], message: string): never => {
  throw new TRPCError({ code, message });
};

export { ADMIN, customerScope, type Need, type Scope };

/**
 * Activiteitenlog: `admin.mail.<actie>` voor admins, `mail.<actie>` voor klanten en domeinbeheerders; met `domainId` ook in
 * het log van dat domein (zie access.ts).
 */
export async function log(ctx: Ctx, action: string, metadata: Record<string, unknown>, scope: Scope = ADMIN, domainId?: number | null, role?: MailDomainRole | null) {
  await logMail(ctx, scope, action, metadata, domainId, role);
}

/** Daemonfout → tRPC; 409 mail_not_configured → PRECONDITION_FAILED MAIL_NOT_CONFIGURED. */
export async function daemonCall<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (e) {
    if (e instanceof DaemonHttpError && e.code === "mail_not_configured") throw new TRPCError({ code: "PRECONDITION_FAILED", message: "MAIL_NOT_CONFIGURED", cause: e });
    throw toTrpcError(e);
  }
}

/** Zoals daemonCall, maar 404 (bestaat al niet) telt als geslaagd. */
async function daemonDelete(fn: () => Promise<unknown>): Promise<void> {
  try {
    await fn();
  } catch (e) {
    if (e instanceof DaemonHttpError && e.status === 404) return;
    throw toTrpcError(e);
  }
}

// ---------- domeinen ----------

/**
 * Domein met toegangscontrole (./access.ts). Zonder scope: admin. Met scope altijd ook `need` (recht, `view` of `owner`),
 * zodat geen enkele procedure de controle vergeet.
 */
export async function domainRow(id: number, tx?: Tx | Db, lock?: boolean): Promise<DomainRow>;
export async function domainRow(id: number, tx: Tx | Db, lock: boolean, scope: Scope, need: Need): Promise<DomainRow>;
export async function domainRow(id: number, tx: Tx | Db = getDb(), lock = false, scope: Scope = ADMIN, need: Need = "view"): Promise<DomainRow> {
  return (await mailDomainAccess(scope, id, need, { tx, lock })).domain;
}

type Usage = { mailboxes: number; quotaMb: number; aliases: number; owner: { id: number; name: string } | null; adminsPaused: boolean };
const NO_USAGE: Usage = { mailboxes: 0, quotaMb: 0, aliases: 0, owner: null, adminsPaused: false };

async function usage(domainIds: number[]): Promise<Map<number, Usage>> {
  if (!domainIds.length) return new Map<number, Usage>();
  const db = getDb();
  const mb = await db
    .select({ id: schema.mailMailboxes.domainId, n: count(), q: sum(schema.mailMailboxes.quotaMb) })
    .from(schema.mailMailboxes)
    .where(inArray(schema.mailMailboxes.domainId, domainIds))
    .groupBy(schema.mailMailboxes.domainId);
  const al = await db.select({ id: schema.mailAliases.domainId, n: count() }).from(schema.mailAliases).where(inArray(schema.mailAliases.domainId, domainIds)).groupBy(schema.mailAliases.domainId);
  const owners = await db
    .select({
      id: schema.mailDomains.id,
      ownerId: schema.users.id,
      name: schema.users.name,
      // Beheerders gepauzeerd: eigenaar zonder mail en minstens één beheerder (zie access.ts).
      paused: sql<boolean>`(not ${ownerHasMailSql(schema.mailDomains.ownerUserId)} and exists (select 1 from ${schema.mailDomainAdmins} where ${schema.mailDomainAdmins.domainId} = ${schema.mailDomains.id}))`,
    })
    .from(schema.mailDomains)
    .innerJoin(schema.users, eq(schema.users.id, schema.mailDomains.ownerUserId))
    .where(inArray(schema.mailDomains.id, domainIds));
  const out = new Map<number, Usage>(domainIds.map((id) => [id, { ...NO_USAGE }]));
  for (const r of mb) Object.assign(out.get(r.id)!, { mailboxes: Number(r.n), quotaMb: Number(r.q ?? 0) });
  for (const r of al) out.get(r.id)!.aliases = Number(r.n);
  for (const r of owners) Object.assign(out.get(r.id)!, { owner: { id: r.ownerId, name: r.name ?? `#${r.ownerId}` }, adminsPaused: !!r.paused });
  return out;
}

function toDomain(d: DomainRow, u: Usage, access: MailDomainAccess = ADMIN_ACCESS): MailDomain {
  return {
    id: d.id,
    domain: d.domain,
    description: d.description,
    maxMailboxes: d.maxMailboxes,
    maxQuotaMb: d.maxQuotaMb,
    dnsStatus: d.dnsStatus === "ok" || d.dnsStatus === "error" ? d.dnsStatus : "pending",
    dnsCheckedAt: d.dnsCheckedAt,
    active: d.active,
    ownerUserId: d.ownerUserId,
    owner: u.owner,
    verifiedAt: d.verifiedAt,
    createdAt: d.createdAt,
    mailboxCount: u.mailboxes,
    aliasCount: u.aliases,
    quotaAllocatedMb: u.quotaMb,
    mtaStsMode: normMtaStsMode(d.mtaStsMode),
    access,
    adminsPaused: u.adminsPaused,
    activation: mailActivation(d),
  };
}

const withUsage = async (d: DomainRow, access: MailDomainAccess = ADMIN_ACCESS) => toDomain(d, (await usage([d.id])).get(d.id)!, access);

async function activeDkim(domainId: number) {
  const [k] = await getDb()
    .select()
    .from(schema.mailDkimKeys)
    .where(and(eq(schema.mailDkimKeys.domainId, domainId), eq(schema.mailDkimKeys.active, true)))
    .orderBy(desc(schema.mailDkimKeys.id))
    .limit(1);
  return k ?? null;
}

async function domainDetail(d: DomainRow, access: MailDomainAccess = ADMIN_ACCESS): Promise<MailDomainDetail> {
  const k = await activeDkim(d.id);
  return { ...(await withUsage(d, access)), dkim: k ? { selector: k.selector, publicKey: k.publicKey, createdAt: k.createdAt, rotatedAt: k.rotatedAt } : null };
}

/** Publieke IP's van de mailserver: panel.env, anders NODE_PUBLIC_IP, anders wat de systeemcheck vond. */
export async function mailIps(): Promise<{ ipv4: string | null; ipv6: string | null }> {
  const env = getEnv();
  let ipv4 = env.MAIL_PUBLIC_IPV4 ?? env.NODE_PUBLIC_IP ?? null;
  let ipv6 = env.MAIL_PUBLIC_IPV6 ?? null;
  if (!ipv4 || !ipv6) {
    const r = await lastReport();
    const str = (v: unknown) => (typeof v === "string" && v ? v : null);
    for (const c of r?.checks ?? []) {
      ipv4 ??= str(c.data?.ipv4) ?? str(c.data?.public_ipv4);
      ipv6 ??= str(c.data?.ipv6) ?? str(c.data?.public_ipv6);
    }
  }
  return { ipv4, ipv6 };
}

/** Setting: de DAV-dienst (agenda/contacten) staat aan (bijgehouden door mail.dav.enable/disable, zie dav.ts). */
export const DAV_SETTING = "mail.dav_enabled";

export async function davEnabledSetting(): Promise<boolean> {
  const [r] = await getDb().select({ v: schema.settings.value }).from(schema.settings).where(eq(schema.settings.key, DAV_SETTING));
  return r?.v === true;
}

export async function recordContext(d: DomainRow): Promise<RecordContext> {
  const k = await activeDkim(d.id);
  return {
    domain: d.domain,
    mailHostname: getEnv().MAIL_HOSTNAME ?? null,
    ...(await mailIps()),
    dkim: k ? { selector: k.selector, publicKey: k.publicKey } : null,
    mtaStsMode: normMtaStsMode(d.mtaStsMode),
    davEnabled: await davEnabledSetting(),
  };
}

async function cloudflareFor(domain: string) {
  const providers = await getDb().select().from(schema.dnsProviders).orderBy(asc(schema.dnsProviders.id));
  for (const p of providers) {
    const z = zoneFor(p.zones, domain);
    if (z) return { provider: p, zone: z };
  }
  return null;
}

/** Sleutel in dns_last_check voor de laatste verificatiecontrole (naast de record-id's). */
const VERIFY_KEY = "_verify";

/** Automatische verificatie; een ongeverifieerd domein wordt na UNVERIFIED_TTL_MS opgeruimd, dus dan stopt het ook. */
function mailActivation(d: DomainRow) {
  const s = d.dnsLastCheck?.[VERIFY_KEY];
  const last = s && d.verifyToken && s.value === verifyValue(d.verifyToken) ? (s.status as "ok" | "missing" | "wrong") : null;
  return activationOf(d, d.verifiedAt ? "ok" : last, new Date(), new Date(d.createdAt.getTime() + UNVERIFIED_TTL_MS));
}

/** Verificatierecord van een ongeverifieerd domein (met de laatst bewaarde controle), anders null. */
function verificationOf(d: DomainRow): MailDnsRecords["verification"] {
  if (d.verifiedAt || !d.verifyToken) return null;
  const s = d.dnsLastCheck?.[VERIFY_KEY];
  const value = verifyValue(d.verifyToken);
  const fresh = !!s && s.value === value;
  return {
    name: verifyName(d.domain),
    value,
    status: fresh ? (s.status as "ok" | "missing" | "wrong") : "unchecked",
    actual: fresh ? s.actual : [],
    checkedAt: fresh ? d.dnsCheckedAt : null,
  };
}

export async function dnsView(d: DomainRow, scope: Scope = ADMIN, live?: MailDnsRecord[]): Promise<MailDnsRecords> {
  const c = await recordContext(d);
  // Cloudflare-koppelingen zijn van de beheerder: klanten zien en gebruiken ze niet (wel dat het panel er records zet).
  const cf = scope.userId === null ? await cloudflareFor(d.domain) : null;
  const records = live ?? withStoredStatus(buildRecords(c), d.dnsLastCheck ?? null);
  // Wie zet welk record (eigen DNS, Cloudflare, zelf) en wat botst er; zie ./dns-auto.ts.
  let auto: MailDnsRecords["auto"] = null;
  let annotated = records;
  if (d.verifiedAt && d.active && c.mailHostname) {
    // A/AAAA van de mailhost horen bij de mailserver (mail.dns), niet bij de status van dit domein.
    const st = await autoStatus(records.filter((r) => r.id !== "a" && r.id !== "aaaa"), d.domain, d.dnsAuto ?? null, scope.userId === null);
    auto = st.auto;
    annotated = records.map((r) => (r.id === "a" || r.id === "aaaa" ? r : st.annotate(r)));
  }
  return {
    domainId: d.id,
    domain: d.domain,
    mailHostname: c.mailHostname,
    dnsStatus: toDomain(d, NO_USAGE).dnsStatus,
    checkedAt: d.dnsCheckedAt,
    records: annotated,
    cloudflare: cf ? { providerId: cf.provider.id, zone: cf.zone.name } : null,
    verification: verificationOf(d),
    auto,
  };
}

/** Live DNS-controle; werkt dns_status bij. */
export async function checkDomainDns(d: DomainRow, scope: Scope = ADMIN): Promise<MailDnsRecords> {
  const c = await recordContext(d);
  const records = await lookupRecords(buildRecords(c), c, dns());
  const status = c.mailHostname ? dnsStatusOf(records) : "pending";
  const keep = d.dnsLastCheck?.[VERIFY_KEY];
  const [row] = await getDb()
    .update(schema.mailDomains)
    .set({ dnsStatus: status, dnsCheckedAt: new Date(), dnsLastCheck: { ...toStored(records), ...(keep ? { [VERIFY_KEY]: keep } : {}) } })
    .where(eq(schema.mailDomains.id, d.id))
    .returning();
  return { ...(await dnsView(row ?? d, scope, records)), dnsStatus: status, checkedAt: row?.dnsCheckedAt ?? new Date() };
}

/** Uurlijks (scheduler): geverifieerde domeinen waarvan de laatste DNS-controle ouder is dan een uur. */
export async function recheckStaleDomains(now = new Date(), limit = 20): Promise<number> {
  if (!getEnv().MAIL_HOSTNAME) return 0;
  const stale = await getDb()
    .select()
    .from(schema.mailDomains)
    .where(and(eq(schema.mailDomains.active, true), isNotNull(schema.mailDomains.verifiedAt), or(isNull(schema.mailDomains.dnsCheckedAt), lt(schema.mailDomains.dnsCheckedAt, new Date(now.getTime() - 3_600_000)))))
    .orderBy(asc(schema.mailDomains.dnsCheckedAt))
    .limit(limit);
  for (const d of stale) await checkDomainDns(d);
  return stale.length;
}

/**
 * Uurlijks: ongeverifieerde domeinen ouder dan een week weg, zodat niemand een domein van een ander bezet houdt.
 * Er kan niets in staan (mailboxen/aliassen pas na de verificatie) en DKIM ging nooit naar de daemon.
 */
export async function purgeUnverifiedDomains(now = new Date()): Promise<number> {
  const gone = await getDb()
    .delete(schema.mailDomains)
    .where(and(isNull(schema.mailDomains.verifiedAt), lt(schema.mailDomains.createdAt, new Date(now.getTime() - UNVERIFIED_TTL_MS))))
    .returning({ id: schema.mailDomains.id, domain: schema.mailDomains.domain, owner: schema.mailDomains.ownerUserId });
  for (const d of gone) await logActivity({ action: "mail.domain.expired", userId: d.owner, mailDomainId: d.id, metadata: { id: d.id, domain: d.domain } });
  return gone.length;
}

/** DKIM-sleutel naar de daemon; de daemon-fout gaat door naar de aanroeper. */
async function pushDkim(domain: string, selector: string, privateKeyPem: string) {
  const d = await mailDaemon();
  await daemonCall(() => d.putDkim(domain, { selector, private_key_pem: privateKeyPem }));
}

/** Actieve DKIM-sleutel van een (net geverifieerd) domein naar de daemon; fouten alleen in de log. */
async function pushActiveDkim(d: DomainRow): Promise<boolean> {
  const k = await activeDkim(d.id);
  if (!k) return false;
  return pushDkim(d.domain, k.selector, decrypt(k.privateKeyEnc)).then(
    () => true,
    (e) => (console.warn(`[mail] dkim ${d.domain}: ${(e as Error).message}`), false),
  );
}

/** Na `mail.enable`: alle actieve DKIM-sleutels van geverifieerde domeinen opnieuw naar de daemon (best effort). */
async function syncAllDkim(): Promise<void> {
  const rows = await getDb()
    .select({ domain: schema.mailDomains.domain, selector: schema.mailDkimKeys.selector, key: schema.mailDkimKeys.privateKeyEnc })
    .from(schema.mailDkimKeys)
    .innerJoin(schema.mailDomains, eq(schema.mailDomains.id, schema.mailDkimKeys.domainId))
    .where(and(eq(schema.mailDkimKeys.active, true), isNotNull(schema.mailDomains.verifiedAt)));
  for (const r of rows) await pushDkim(r.domain, r.selector, decrypt(r.key)).catch((e) => console.warn(`[mail] dkim ${r.domain}: ${(e as Error).message}`));
}

/**
 * Eigendom controleren via TXT `_bssg-verify.<domein>` = `bssg-verify=<token>`. Klopt het, dan verified_at = nu
 * (vanaf dan in de views, dus bij Postfix/Dovecot) en DKIM naar de daemon.
 */
async function verifyDomain(d: DomainRow, scope: Scope, o: { auto?: boolean; lookup?: DnsLookup; now?: Date } = {}): Promise<{ view: MailDnsRecords; verified: boolean; dkimPushed: boolean; won: boolean }> {
  if (d.verifiedAt || !d.verifyToken) return { view: await dnsView(d, scope), verified: !!d.verifiedAt, dkimPushed: false, won: false };
  const l = o.lookup ?? dns();
  const now = o.now ?? new Date();
  const actual = l.txt ? await l.txt(verifyName(d.domain)) : [];
  const status = judgeVerification(d.verifyToken, actual);
  const stored = { ...(d.dnsLastCheck ?? {}), [VERIFY_KEY]: { status, actual, value: verifyValue(d.verifyToken) } };
  // Alleen zolang hij ongeverifieerd is: knop en automatische taak tegelijk verifiëren hem één keer.
  const [row] = await getDb()
    .update(schema.mailDomains)
    .set({ dnsLastCheck: stored, dnsCheckedAt: now, ...(status === "ok" ? { verifiedAt: now, ...scheduleVerified(now) } : scheduleAfterCheck(d, now, !o.auto)) })
    .where(and(eq(schema.mailDomains.id, d.id), isNull(schema.mailDomains.verifiedAt)))
    .returning();
  const cur = row ?? (await domainRow(d.id));
  // `won`: deze aanroep heeft hem geverifieerd (niet een gelijktijdige andere).
  const won = status === "ok" && !!row;
  const dkimPushed = won ? await pushActiveDkim(cur) : false;
  return { view: await dnsView(cur, scope), verified: status === "ok", dkimPushed, won };
}

/** Automatische taak (../auto-verify.ts): één maildomein controleren zoals myMail.domains.verify. */
export async function autoVerifyMailDomain(id: number, o: { now: Date; lookup?: DnsLookup }): Promise<boolean> {
  const [d] = await getDb().select().from(schema.mailDomains).where(eq(schema.mailDomains.id, id));
  if (!d || d.verifiedAt || !d.verifyToken) return false;
  const r = await verifyDomain(d, ADMIN, { auto: true, lookup: o.lookup, now: o.now });
  if (r.won) {
    await logActivity({ action: "mail.domain.verify", userId: null, mailDomainId: d.id, metadata: { id: d.id, domain: d.domain, verified: true, status: "ok", dkimPushed: r.dkimPushed, auto: true }, ctx: SYSTEM_CTX });
    await syncDomainDnsByName(d.domain);
  }
  return r.won;
}

// ---------- adressen ----------

async function addressTaken(tx: Tx, address: string): Promise<boolean> {
  const [m] = await tx.select({ id: schema.mailMailboxes.id }).from(schema.mailMailboxes).where(eq(schema.mailMailboxes.address, address));
  if (m) return true;
  const [a] = await tx.select({ id: schema.mailAliases.id }).from(schema.mailAliases).where(eq(schema.mailAliases.address, address));
  if (a) return true;
  const [l] = await tx.select({ id: schema.mailLists.id }).from(schema.mailLists).where(eq(schema.mailLists.address, address));
  return !!l;
}

/**
 * Aliasdoelen: geldig adres (zod), niet het alias zelf, en een doel in een van onze eigen domeinen moet bestaan
 * (mailbox of alias), anders kaatst de mail terug. Een klant controleert alleen doelen in zijn eigen domeinen
 * (anders kan hij andermans adressen aftasten); de rest is voor hem een extern adres.
 */
async function validateTargets(tx: Tx, aliasAddress: string, goto: string[], scope: Scope = ADMIN): Promise<string[]> {
  const targets = [...new Set(goto.map((g) => g.trim().toLowerCase()))];
  if (targets.includes(aliasAddress)) err("BAD_REQUEST", "MAIL_INVALID_TARGET");
  const domains = [...new Set(targets.map((t) => t.split("@")[1]!))];
  const local = new Set(
    (await tx.select({ d: schema.mailDomains.domain }).from(schema.mailDomains).where(and(inArray(schema.mailDomains.domain, domains), visibleDomains(scope, "view")))).map((r) => r.d),
  );
  for (const t of targets) {
    if (!local.has(t.split("@")[1]!)) continue;
    if (!(await addressTaken(tx, t))) err("BAD_REQUEST", "MAIL_INVALID_TARGET");
  }
  return targets;
}

/** Quota-regels van het domein; `exceptId` = mailbox die gewijzigd wordt. */
async function checkDomainLimits(tx: Tx, d: DomainRow, o: { addMailbox: boolean; quotaMb: number; exceptId?: number }) {
  const where = o.exceptId ? and(eq(schema.mailMailboxes.domainId, d.id), ne(schema.mailMailboxes.id, o.exceptId)) : eq(schema.mailMailboxes.domainId, d.id);
  const [u] = await tx.select({ n: count(), q: sum(schema.mailMailboxes.quotaMb) }).from(schema.mailMailboxes).where(where);
  const n = Number(u?.n ?? 0);
  const q = Number(u?.q ?? 0);
  if (o.addMailbox && d.maxMailboxes > 0 && n + 1 > d.maxMailboxes) err("PRECONDITION_FAILED", "MAIL_MAILBOX_LIMIT");
  if (d.maxQuotaMb > 0 && q + o.quotaMb > d.maxQuotaMb) err("PRECONDITION_FAILED", "MAIL_DOMAIN_QUOTA");
}

const isUnique = (e: unknown) => (e as { code?: string })?.code === "23505" || (e as { cause?: { code?: string } })?.cause?.code === "23505";

function toMailbox(m: MailboxRow, usedBytes: number | null = null, memberCount = 0): MailMailbox {
  return { id: m.id, domainId: m.domainId, localPart: m.localPart, address: m.address, name: m.name, quotaMb: m.quotaMb, usedBytes, lastLogin: m.lastLogin, active: m.active, createdAt: m.createdAt, shared: m.shared, memberCount, sendBlockedAt: m.sendBlockedAt };
}

async function memberCounts(ids: number[]): Promise<Map<number, number>> {
  if (!ids.length) return new Map();
  const rows = await getDb()
    .select({ id: schema.mailMailboxMembers.mailboxId, n: count() })
    .from(schema.mailMailboxMembers)
    .where(inArray(schema.mailMailboxMembers.mailboxId, ids))
    .groupBy(schema.mailMailboxMembers.mailboxId);
  return new Map(rows.map((r) => [r.id, Number(r.n)]));
}

async function membersOf(mailboxId: number): Promise<MailMailboxMember[]> {
  const rows = await getDb()
    .select({ memberId: schema.mailMailboxMembers.memberId, address: schema.mailMailboxes.address, rights: schema.mailMailboxMembers.rights, sendAs: schema.mailMailboxMembers.sendAs })
    .from(schema.mailMailboxMembers)
    .innerJoin(schema.mailMailboxes, eq(schema.mailMailboxes.id, schema.mailMailboxMembers.memberId))
    .where(eq(schema.mailMailboxMembers.mailboxId, mailboxId))
    .orderBy(asc(schema.mailMailboxes.address));
  return rows.map((r) => ({ memberId: r.memberId, address: r.address, rights: r.rights === "read" ? "read" : "write", sendAs: r.sendAs }));
}

/** Dovecot-ACL van een gedeelde mailbox bij de daemon (fouten gaan door naar de aanroeper). */
async function pushAcl(m: MailboxRow, members: MailMailboxMember[]): Promise<void> {
  const d = await mailDaemon();
  await daemonCall(() => d.putMailboxAcl(m.address, { members: members.map((x) => ({ address: x.address, rights: x.rights })) }));
}

function toList(l: ListRow, members: string[]): MailList {
  return { id: l.id, domainId: l.domainId, address: l.address, name: l.name, membersOnly: l.membersOnly, active: l.active, members, createdAt: l.createdAt };
}

async function listMembers(ids: number[]): Promise<Map<number, string[]>> {
  const out = new Map<number, string[]>(ids.map((id) => [id, []]));
  if (!ids.length) return out;
  const rows = await getDb()
    .select({ id: schema.mailListMembers.listId, a: schema.mailListMembers.address })
    .from(schema.mailListMembers)
    .where(inArray(schema.mailListMembers.listId, ids))
    .orderBy(asc(schema.mailListMembers.address));
  for (const r of rows) out.get(r.id)?.push(r.a);
  return out;
}

const domainRef = { id: schema.mailDomains.id, ownerUserId: schema.mailDomains.ownerUserId };

async function listRow(tx: Tx | Db, id: number, scope: Scope, need: Need): Promise<ListRow> {
  const [r] = await tx
    .select({ l: schema.mailLists, d: domainRef })
    .from(schema.mailLists)
    .innerJoin(schema.mailDomains, eq(schema.mailDomains.id, schema.mailLists.domainId))
    .where(and(eq(schema.mailLists.id, id), visibleDomains(scope, "view")));
  if (!r) err("NOT_FOUND", "MAIL_LIST_NOT_FOUND");
  await assertNeed(scope, r!.d, need, "MAIL_LIST_NOT_FOUND");
  return r!.l;
}

/**
 * Lijsten waarop alleen leden mogen posten naar de daemon (Rspamd-map lists.map). Alle actieve lijsten met
 * members_only van actieve, geverifieerde domeinen. Best effort: fouten in de log; mailTick probeert het elk uur opnieuw.
 */
export async function pushLists(): Promise<boolean> {
  if (!getEnv().MAIL_HOSTNAME) return false;
  const rows = await getDb()
    .select({ id: schema.mailLists.id, address: schema.mailLists.address })
    .from(schema.mailLists)
    .innerJoin(schema.mailDomains, eq(schema.mailDomains.id, schema.mailLists.domainId))
    .where(and(eq(schema.mailLists.membersOnly, true), eq(schema.mailLists.active, true), eq(schema.mailDomains.active, true), isNotNull(schema.mailDomains.verifiedAt)));
  const members = await listMembers(rows.map((r) => r.id));
  try {
    await (await mailDaemon()).putLists({ lists: rows.map((r) => ({ address: r.address, members: members.get(r.id) ?? [] })) });
    return true;
  } catch (e) {
    console.warn(`[mail] lists: ${(e as Error).message}`);
    return false;
  }
}

function toAlias(a: AliasRow): MailAlias {
  return { id: a.id, domainId: a.domainId, address: a.address, catchAll: a.address.startsWith("@"), goto: splitGoto(a.goto), active: a.active, createdAt: a.createdAt };
}

/** Recht voor een mailbox: gedeelde mailboxen vallen onder `shared`, gewone onder `mailboxes`. */
export const boxNeed = (m: Pick<MailboxRow, "shared">): Need => (m.shared ? "shared" : "mailboxes");

/** Mailbox met toegangscontrole op zijn domein (zonder scope: admin). `need` mag van de mailbox afhangen. */
export async function mailboxRow(id: number): Promise<MailboxRow>;
export async function mailboxRow(id: number, scope: Scope, need: Need | ((m: MailboxRow) => Need)): Promise<MailboxRow>;
export async function mailboxRow(id: number, scope: Scope = ADMIN, need: Need | ((m: MailboxRow) => Need) = "view"): Promise<MailboxRow> {
  const [r] = await getDb()
    .select({ m: schema.mailMailboxes, d: domainRef })
    .from(schema.mailMailboxes)
    .innerJoin(schema.mailDomains, eq(schema.mailDomains.id, schema.mailMailboxes.domainId))
    .where(and(eq(schema.mailMailboxes.id, id), visibleDomains(scope, "view")));
  if (!r) err("NOT_FOUND", "MAIL_MAILBOX_NOT_FOUND");
  await assertNeed(scope, r!.d, typeof need === "function" ? need(r!.m) : need, "MAIL_MAILBOX_NOT_FOUND");
  return r!.m;
}

async function aliasRow(tx: Tx | Db, id: number, scope: Scope, need: Need): Promise<AliasRow> {
  const [r] = await tx
    .select({ a: schema.mailAliases, d: domainRef })
    .from(schema.mailAliases)
    .innerJoin(schema.mailDomains, eq(schema.mailDomains.id, schema.mailAliases.domainId))
    .where(and(eq(schema.mailAliases.id, id), visibleDomains(scope, "view")));
  if (!r) err("NOT_FOUND", "MAIL_ALIAS_NOT_FOUND");
  await assertNeed(scope, r!.d, need, "MAIL_ALIAS_NOT_FOUND");
  return r!.a;
}

const requireVerified = (d: DomainRow) => {
  if (!d.verifiedAt) err("PRECONDITION_FAILED", "MAIL_DOMAIN_UNVERIFIED");
};

/** Werkelijk gebruik per adres volgens Dovecot (best effort: null als de daemon niet antwoordt). */
async function usedBytesOf(addresses: string[]): Promise<Map<string, number> | null> {
  try {
    const r = await (await mailDaemon()).mailboxQuota(addresses);
    return new Map(r.items.map((i) => [i.address.toLowerCase(), i.used_bytes]));
  } catch {
    return null;
  }
}

const totalUsedBytes = async (addresses: string[]) => {
  const m = await usedBytesOf(addresses);
  return m ? [...m.values()].reduce((n, b) => n + b, 0) : null;
};

const likeEscape = (s: string) => s.replace(/[\\%_]/g, (c) => `\\${c}`);

// ---------- gedeelde procedures (admin en klant) ----------

export type ScopeOf = (ctx: Ctx) => Promise<Scope>;
type MailImpl = Implementation["mail"];
type Shared = {
  domains: Pick<MailImpl["domains"], "list" | "get" | "delete" | "dnsRecords" | "checkDns" | "setMtaSts" | "syncDns">;
  mailboxes: MailImpl["mailboxes"];
  aliases: MailImpl["aliases"];
  lists: MailImpl["lists"];
};

function sharedProcedures(scopeOf: ScopeOf): Shared {
  return {
    domains: {
      list: async ({ ctx }) => {
        const scope = await scopeOf(ctx);
        // Eigen domeinen plus beheerde domeinen, met per domein de rol en rechten van deze gebruiker.
        const rows = await getDb().select().from(schema.mailDomains).where(visibleDomains(scope, "view")).orderBy(asc(schema.mailDomains.domain));
        const [u, acc] = await Promise.all([usage(rows.map((r) => r.id)), accessMap(scope, rows)]);
        return rows.filter((r) => acc.has(r.id)).map((r) => toDomain(r, u.get(r.id)!, acc.get(r.id)!));
      },

      get: async ({ input, ctx }) => {
        const { domain, access } = await mailDomainAccess(await scopeOf(ctx), input.id, "view");
        return domainDetail(domain, access);
      },

      delete: async ({ input, ctx }) => {
        const scope = await scopeOf(ctx);
        // Alleen eigenaar en admin; een domeinbeheerder krijgt FORBIDDEN MAIL_OWNER_ONLY.
        const { domain: d, access } = await mailDomainAccess(scope, input.id, "owner");
        // Eerst uit (geen aflevering meer), dan Maildirs en DKIM bij de daemon weg, dan de rijen.
        await getDb().update(schema.mailDomains).set({ active: false }).where(eq(schema.mailDomains.id, d.id));
        const boxes = await getDb().select({ address: schema.mailMailboxes.address }).from(schema.mailMailboxes).where(eq(schema.mailMailboxes.domainId, d.id));
        const daemon = await mailDaemon();
        for (const b of boxes) await daemonDelete(() => daemon.deleteMailboxData(b.address));
        if (d.verifiedAt) await daemonDelete(() => daemon.deleteDkim(d.domain));
        await getDb().delete(schema.mailDomains).where(eq(schema.mailDomains.id, d.id));
        await log(ctx, "domain.delete", { id: d.id, domain: d.domain, mailboxes: boxes.length, ownerUserId: d.ownerUserId }, scope, d.id, access.role);
        return ok;
      },

      dnsRecords: async ({ input, ctx }) => {
        const scope = await scopeOf(ctx);
        return dnsView(await domainRow(input.id, getDb(), false, scope, "dns"), scope);
      },

      checkDns: async ({ input, ctx }) => {
        const scope = await scopeOf(ctx);
        requireMailHostname();
        const d = await domainRow(input.id, getDb(), false, scope, "dns");
        if (scope.userId !== null) requireVerified(d);
        const r = await checkDomainDns(d, scope);
        await log(ctx, "domain.check_dns", { id: r.domainId, domain: r.domain, dnsStatus: r.dnsStatus }, scope, d.id);
        return r;
      },

      syncDns: async ({ input, ctx }) => {
        const scope = await scopeOf(ctx);
        requireMailHostname();
        const d = await domainRow(input.id, getDb(), false, scope, "dns");
        requireVerified(d);
        // Zonder botsingen te overschrijven (dat is replaceDnsConflicts, na een keuze van de gebruiker).
        const r = await syncDomainDns(d);
        await log(ctx, "domain.dns_sync", { id: d.id, domain: d.domain, set: r.set, manual: r.manual, conflicts: r.conflicts }, scope, d.id);
        return checkDomainDns(await domainRow(d.id), scope);
      },

      setMtaSts: async ({ input, ctx }) => {
        const scope = await scopeOf(ctx);
        const d = await domainRow(input.id, getDb(), false, scope, "dns");
        const [row] = await getDb().update(schema.mailDomains).set({ mtaStsMode: input.mode }).where(eq(schema.mailDomains.id, d.id)).returning();
        clearMtaStsCache(d.domain);
        // Route mta-sts.<domein> erbij of eraf (bij de volgende DNS-controle, of meteen als die al klopte).
        const { syncAutoconfig } = await import("./autoconfig");
        await syncAutoconfig(Date.now(), true).catch((e) => console.warn(`[mail] autoconfig: ${(e as Error).message}`));
        await log(ctx, "domain.mta_sts", { id: d.id, domain: d.domain, from: normMtaStsMode(d.mtaStsMode), to: input.mode }, scope, d.id);
        return dnsView(row ?? d, scope);
      },
    },

    mailboxes: {
      list: async ({ input, ctx }) => {
        await domainRow(input.domainId, getDb(), false, await scopeOf(ctx), "view");
        const q = input.search?.trim();
        const pattern = q ? `%${likeEscape(q.toLowerCase())}%` : null;
        const rows = await getDb()
          .select()
          .from(schema.mailMailboxes)
          .where(and(eq(schema.mailMailboxes.domainId, input.domainId), pattern ? or(ilike(schema.mailMailboxes.address, pattern), ilike(schema.mailMailboxes.name, pattern)) : undefined))
          .orderBy(asc(schema.mailMailboxes.localPart));
        const used = rows.length ? ((await usedBytesOf(rows.map((m) => m.address))) ?? new Map<string, number>()) : new Map<string, number>();
        const members = await memberCounts(rows.filter((m) => m.shared).map((m) => m.id));
        return rows.map((m) => toMailbox(m, used.get(m.address) ?? null, members.get(m.id) ?? 0));
      },

      create: async ({ input, ctx }) => {
        const scope = await scopeOf(ctx);
        const passwordHash = await hashMailPassword(input.password);
        let m: MailboxRow;
        let systemAliases: string[] = [];
        try {
          ({ m, systemAliases } = await getDb().transaction(async (tx) => {
            const d = await domainRow(input.domainId, tx, true, scope, "mailboxes");
            requireVerified(d);
            const address = `${input.localPart}@${d.domain}`;
            if (await addressTaken(tx, address)) err("CONFLICT", "MAIL_ADDRESS_EXISTS");
            // Altijd de quota van de eigenaar, ook als een domeinbeheerder of admin de mailbox maakt.
            if (d.ownerUserId !== null) await assertOwnerRoom(tx, d.ownerUserId, { mailboxes: 1, storageMb: input.quotaMb });
            await checkDomainLimits(tx, d, { addMailbox: true, quotaMb: input.quotaMb });
            const [r] = await tx.insert(schema.mailMailboxes).values({ domainId: d.id, localPart: input.localPart, address, name: input.name, passwordHash, quotaMb: input.quotaMb, active: input.active }).returning();
            // Eerste mailbox van een (klant)domein: postmaster@ en abuse@ (RFC 2142) wijzen ernaar, als ze er nog niet zijn.
            const made: string[] = [];
            for (const lp of SYSTEM_LOCAL_PARTS) {
              const a = `${lp}@${d.domain}`;
              if (lp === input.localPart || (await addressTaken(tx, a))) continue;
              await tx.insert(schema.mailAliases).values({ domainId: d.id, address: a, goto: address });
              made.push(a);
            }
            return { m: r!, systemAliases: made };
          }));
        } catch (e) {
          if (isUnique(e)) err("CONFLICT", "MAIL_ADDRESS_EXISTS");
          throw e;
        }
        await log(ctx, "mailbox.create", { id: m.id, address: m.address, quotaMb: m.quotaMb, ...(systemAliases.length ? { systemAliases } : {}) }, scope, m.domainId);
        return toMailbox(m);
      },

      update: async ({ input, ctx }) => {
        const scope = await scopeOf(ctx);
        const cur = await mailboxRow(input.id, scope, boxNeed);
        const m = await getDb().transaction(async (tx) => {
          const d = await domainRow(cur.domainId, tx, true);
          const [now] = await tx.select().from(schema.mailMailboxes).where(eq(schema.mailMailboxes.id, cur.id));
          if (!now) err("NOT_FOUND", "MAIL_MAILBOX_NOT_FOUND");
          if (input.quotaMb !== undefined) {
            if (d.ownerUserId !== null && input.quotaMb > now!.quotaMb) await assertOwnerRoom(tx, d.ownerUserId, { storageMb: input.quotaMb - now!.quotaMb });
            await checkDomainLimits(tx, d, { addMailbox: false, quotaMb: input.quotaMb, exceptId: cur.id });
          }
          const set: Partial<MailboxRow> = {};
          if (input.name !== undefined) set.name = input.name;
          if (input.quotaMb !== undefined) set.quotaMb = input.quotaMb;
          if (input.active !== undefined) set.active = input.active;
          if (!Object.keys(set).length) return now!;
          const [r] = await tx.update(schema.mailMailboxes).set(set).where(eq(schema.mailMailboxes.id, cur.id)).returning();
          return r!;
        });
        await log(ctx, "mailbox.update", { id: m.id, address: m.address, changes: Object.fromEntries(Object.entries(input).filter(([k, v]) => k !== "id" && v !== undefined)) }, scope, m.domainId);
        return toMailbox(m);
      },

      setPassword: async ({ input, ctx }) => {
        const scope = await scopeOf(ctx);
        const m = await mailboxRow(input.id, scope, "mailboxes");
        if (m.shared) err("PRECONDITION_FAILED", "MAIL_SHARED_NO_LOGIN");
        await getDb().update(schema.mailMailboxes).set({ passwordHash: await hashMailPassword(input.password) }).where(eq(schema.mailMailboxes.id, m.id));
        // Nieuw wachtwoord (admin of klant): ook alle webmail-sessies van deze mailbox weg.
        await deleteMailboxSessions(m.id);
        await log(ctx, "mailbox.set_password", { id: m.id, address: m.address }, scope, m.domainId);
        return ok;
      },

      delete: async ({ input, ctx }) => {
        const scope = await scopeOf(ctx);
        const m = await mailboxRow(input.id, scope, boxNeed);
        // Eerst inactief (geen aflevering/login meer), dan de Maildir weg; lukt dat niet, dan blijft hij inactief staan.
        await getDb().update(schema.mailMailboxes).set({ active: false }).where(eq(schema.mailMailboxes.id, m.id));
        const d = await mailDaemon();
        await daemonDelete(() => d.deleteMailboxData(m.address));
        await getDb().delete(schema.mailMailboxes).where(eq(schema.mailMailboxes.id, m.id));
        await log(ctx, "mailbox.delete", { id: m.id, address: m.address }, scope, m.domainId);
        return ok;
      },

      createShared: async ({ input, ctx }) => {
        const scope = await scopeOf(ctx);
        // Niemand logt zelf in: een willekeurig wachtwoord dat nergens bewaard wordt.
        const passwordHash = await hashMailPassword(randomBytes(32).toString("base64url"));
        let m: MailboxRow;
        try {
          m = await getDb().transaction(async (tx) => {
            const d = await domainRow(input.domainId, tx, true, scope, "shared");
            requireVerified(d);
            const address = `${input.localPart}@${d.domain}`;
            if (await addressTaken(tx, address)) err("CONFLICT", "MAIL_ADDRESS_EXISTS");
            if (d.ownerUserId !== null) await assertOwnerRoom(tx, d.ownerUserId, { mailboxes: 1, storageMb: input.quotaMb });
            await checkDomainLimits(tx, d, { addMailbox: true, quotaMb: input.quotaMb });
            const [r] = await tx.insert(schema.mailMailboxes).values({ domainId: d.id, localPart: input.localPart, address, name: input.name, passwordHash, quotaMb: input.quotaMb, shared: true }).returning();
            return r!;
          });
        } catch (e) {
          if (isUnique(e)) err("CONFLICT", "MAIL_ADDRESS_EXISTS");
          throw e;
        }
        await log(ctx, "mailbox.create_shared", { id: m.id, address: m.address, quotaMb: m.quotaMb }, scope, m.domainId);
        return toMailbox(m);
      },

      members: async ({ input, ctx }) => {
        const m = await mailboxRow(input.mailboxId, await scopeOf(ctx), "view");
        return membersOf(m.id);
      },

      setMembers: async ({ input, ctx }) => {
        const scope = await scopeOf(ctx);
        const m = await mailboxRow(input.mailboxId, scope, "shared");
        if (!m.shared) err("PRECONDITION_FAILED", "MAIL_NOT_SHARED");
        const owner = (await domainRow(m.domainId)).ownerUserId;
        const ids = [...new Set(input.members.map((x) => x.memberId))];
        // Klantkant: alleen mailboxen in domeinen die deze gebruiker ziet (eigen of beheerd); zo is niets af te tasten.
        const found = ids.length
          ? await getDb()
              .select({ m: schema.mailMailboxes, owner: schema.mailDomains.ownerUserId })
              .from(schema.mailMailboxes)
              .innerJoin(schema.mailDomains, eq(schema.mailDomains.id, schema.mailMailboxes.domainId))
              .where(and(inArray(schema.mailMailboxes.id, ids), visibleDomains(scope, "view")))
          : [];
        // Alleen gewone mailboxen in domeinen van dezelfde eigenaar (een klant kan zo geen andermans mailbox toevoegen).
        for (const id of ids) {
          const f = found.find((x) => x.m.id === id);
          if (!f || f.m.id === m.id || f.m.shared || f.owner !== owner) err("BAD_REQUEST", "MAIL_INVALID_MEMBER");
        }
        const want = ids.map((id) => {
          const i = input.members.find((x) => x.memberId === id)!;
          return { memberId: id, address: found.find((x) => x.m.id === id)!.m.address, rights: i.rights, sendAs: i.sendAs } as MailMailboxMember;
        });
        // Eerst Dovecot (mislukt dat, dan verandert er niets), dan de database (mail.v_senders voor "versturen als").
        await pushAcl(m, want);
        await getDb().transaction(async (tx) => {
          await tx.delete(schema.mailMailboxMembers).where(eq(schema.mailMailboxMembers.mailboxId, m.id));
          if (want.length) await tx.insert(schema.mailMailboxMembers).values(want.map((w) => ({ mailboxId: m.id, memberId: w.memberId, rights: w.rights, sendAs: w.sendAs })));
        });
        await log(ctx, "mailbox.set_members", { id: m.id, address: m.address, members: want.map((w) => `${w.address}:${w.rights}${w.sendAs ? "+send" : ""}`) }, scope, m.domainId);
        return membersOf(m.id);
      },
    },

    aliases: {
      list: async ({ input, ctx }) => {
        await domainRow(input.domainId, getDb(), false, await scopeOf(ctx), "view");
        const rows = await getDb()
          .select()
          .from(schema.mailAliases)
          .where(eq(schema.mailAliases.domainId, input.domainId))
          // Catch-all (`@…`) onderaan.
          .orderBy(sql`${schema.mailAliases.address} like '@%'`, asc(schema.mailAliases.address));
        return rows.map(toAlias);
      },

      create: async ({ input, ctx }) => {
        const scope = await scopeOf(ctx);
        let a: AliasRow;
        try {
          a = await getDb().transaction(async (tx) => {
            const d = await domainRow(input.domainId, tx, true, scope, "aliases");
            requireVerified(d);
            const address = `${input.localPart ?? ""}@${d.domain}`;
            if (await addressTaken(tx, address)) err("CONFLICT", "MAIL_ADDRESS_EXISTS");
            if (d.ownerUserId !== null && countsAsAlias(address)) await assertOwnerRoom(tx, d.ownerUserId, { aliases: 1 });
            const goto = await validateTargets(tx, address, input.goto, scope);
            const [r] = await tx.insert(schema.mailAliases).values({ domainId: d.id, address, goto: goto.join(","), active: input.active }).returning();
            return r!;
          });
        } catch (e) {
          if (isUnique(e)) err("CONFLICT", "MAIL_ADDRESS_EXISTS");
          throw e;
        }
        await log(ctx, "alias.create", { id: a.id, address: a.address, goto: splitGoto(a.goto), catchAll: a.address.startsWith("@") }, scope, a.domainId);
        return toAlias(a);
      },

      update: async ({ input, ctx }) => {
        const scope = await scopeOf(ctx);
        await aliasRow(getDb(), input.id, scope, "aliases");
        const a = await getDb().transaction(async (tx) => {
          const [cur] = await tx.select().from(schema.mailAliases).where(eq(schema.mailAliases.id, input.id)).for("update");
          if (!cur) err("NOT_FOUND", "MAIL_ALIAS_NOT_FOUND");
          const set: Partial<AliasRow> = {};
          if (input.goto) set.goto = (await validateTargets(tx, cur!.address, input.goto, scope)).join(",");
          if (input.active !== undefined) set.active = input.active;
          if (!Object.keys(set).length) return cur!;
          const [r] = await tx.update(schema.mailAliases).set(set).where(eq(schema.mailAliases.id, cur!.id)).returning();
          return r!;
        });
        await log(ctx, "alias.update", { id: a.id, address: a.address, goto: splitGoto(a.goto), active: a.active }, scope, a.domainId);
        return toAlias(a);
      },

      delete: async ({ input, ctx }) => {
        const scope = await scopeOf(ctx);
        const cur = await aliasRow(getDb(), input.id, scope, "aliases");
        const [a] = await getDb().delete(schema.mailAliases).where(eq(schema.mailAliases.id, cur.id)).returning();
        if (!a) err("NOT_FOUND", "MAIL_ALIAS_NOT_FOUND");
        await log(ctx, "alias.delete", { id: a!.id, address: a!.address }, scope, a!.domainId);
        return ok;
      },
    },

    lists: {
      list: async ({ input, ctx }) => {
        await domainRow(input.domainId, getDb(), false, await scopeOf(ctx), "view");
        const rows = await getDb().select().from(schema.mailLists).where(eq(schema.mailLists.domainId, input.domainId)).orderBy(asc(schema.mailLists.address));
        const members = await listMembers(rows.map((r) => r.id));
        return rows.map((r) => toList(r, members.get(r.id) ?? []));
      },

      create: async ({ input, ctx }) => {
        const scope = await scopeOf(ctx);
        let res: { l: ListRow; members: string[] };
        try {
          res = await getDb().transaction(async (tx) => {
            const d = await domainRow(input.domainId, tx, true, scope, "aliases");
            requireVerified(d);
            const address = `${input.localPart}@${d.domain}`;
            if (await addressTaken(tx, address)) err("CONFLICT", "MAIL_ADDRESS_EXISTS");
            if (d.ownerUserId !== null) await assertOwnerRoom(tx, d.ownerUserId, { aliases: 1 });
            const members = await validateTargets(tx, address, input.members, scope).catch((e) => {
              if (e instanceof TRPCError && e.message === "MAIL_INVALID_TARGET") err("BAD_REQUEST", "MAIL_INVALID_MEMBER");
              throw e;
            });
            const [l] = await tx.insert(schema.mailLists).values({ domainId: d.id, address, name: input.name, membersOnly: input.membersOnly, active: input.active }).returning();
            await tx.insert(schema.mailListMembers).values(members.map((a) => ({ listId: l!.id, address: a })));
            return { l: l!, members: members.sort() };
          });
        } catch (e) {
          if (isUnique(e)) err("CONFLICT", "MAIL_ADDRESS_EXISTS");
          throw e;
        }
        await pushLists();
        await log(ctx, "list.create", { id: res.l.id, address: res.l.address, members: res.members.length, membersOnly: res.l.membersOnly }, scope, res.l.domainId);
        return toList(res.l, res.members);
      },

      update: async ({ input, ctx }) => {
        const scope = await scopeOf(ctx);
        const cur = await listRow(getDb(), input.id, scope, "aliases");
        const l = await getDb().transaction(async (tx) => {
          const set: Partial<ListRow> = {};
          if (input.name !== undefined) set.name = input.name;
          if (input.membersOnly !== undefined) set.membersOnly = input.membersOnly;
          if (input.active !== undefined) set.active = input.active;
          if (input.members) {
            const members = await validateTargets(tx, cur.address, input.members, scope).catch((e) => {
              if (e instanceof TRPCError && e.message === "MAIL_INVALID_TARGET") err("BAD_REQUEST", "MAIL_INVALID_MEMBER");
              throw e;
            });
            await tx.delete(schema.mailListMembers).where(eq(schema.mailListMembers.listId, cur.id));
            await tx.insert(schema.mailListMembers).values(members.map((a) => ({ listId: cur.id, address: a })));
          }
          if (!Object.keys(set).length) return cur;
          const [r] = await tx.update(schema.mailLists).set(set).where(eq(schema.mailLists.id, cur.id)).returning();
          return r!;
        });
        await pushLists();
        const members = (await listMembers([l.id])).get(l.id) ?? [];
        await log(ctx, "list.update", { id: l.id, address: l.address, changes: Object.fromEntries(Object.entries(input).filter(([k, v]) => k !== "id" && v !== undefined && k !== "members")), ...(input.members ? { members: members.length } : {}) }, scope, l.domainId);
        return toList(l, members);
      },

      delete: async ({ input, ctx }) => {
        const scope = await scopeOf(ctx);
        const cur = await listRow(getDb(), input.id, scope, "aliases");
        await getDb().delete(schema.mailLists).where(eq(schema.mailLists.id, cur.id));
        await pushLists();
        await log(ctx, "list.delete", { id: cur.id, address: cur.address }, scope, cur.domainId);
        return ok;
      },
    },
  };
}

// ---------- admin ----------

const adminShared = sharedProcedures(async () => ADMIN);

export const mail: Omit<Implementation["mail"], "dmarc" | "tlsrpt" | "imports" | "backups" | "dav"> = {
  // Quarantaine, toegestane afzenders, trace en statistieken: ./quarantine.ts.
  ...quarantineAdmin,
  ...securityAdmin,
  status: async () => {
    const env = getEnv();
    const db = getDb();
    const [[dc], [mc], [ac]] = await Promise.all([
      db.select({ n: count() }).from(schema.mailDomains),
      db.select({ n: count() }).from(schema.mailMailboxes),
      db.select({ n: count() }).from(schema.mailAliases),
    ]);
    const report = await lastReport();
    const base = {
      configured: !!env.MAIL_HOSTNAME,
      mailHostname: env.MAIL_HOSTNAME ?? null,
      lastCheck: report ? { checkedAt: report.checkedAt, ok: report.ok, failedRequired: report.checks.filter((c) => c.required && !c.ok).map((c) => c.id) } : null,
      counts: { domains: Number(dc?.n ?? 0), mailboxes: Number(mc?.n ?? 0), aliases: Number(ac?.n ?? 0) },
    };
    try {
      const st = await (await mailDaemon()).mailStatus(4000);
      return {
        ...base,
        reachable: true,
        enabled: !!st.enabled,
        containers: (st.containers ?? []).map((c) => ({ name: c.name, state: c.state, health: c.health ?? null })),
        queue: st.queue ? { active: st.queue.active, deferred: st.queue.deferred, hold: st.queue.hold } : null,
        vmailBytes: typeof st.vmail_bytes === "number" ? st.vmail_bytes : null,
      };
    } catch {
      return { ...base, reachable: false, enabled: false, containers: [], queue: null, vmailBytes: null };
    }
  },

  checks: {
    run: async ({ ctx }) => {
      const r = await runChecks();
      await log(ctx, "checks.run", { ok: r.ok, failed: r.checks.filter((c) => !c.ok).map((c) => c.id) });
      return r;
    },
    last: () => lastReport(),
  },

  enable: async ({ ctx }) => {
    requireMailHostname();
    const report = await reportForEnable();
    const failed = report.checks.filter((c) => c.required && !c.ok).map((c) => c.id);
    if (failed.length) {
      await log(ctx, "enable_refused", { failed });
      throw new TRPCError({ code: "PRECONDITION_FAILED", message: "MAIL_CHECKS_FAILED" });
    }
    const d = await mailDaemon();
    await daemonCall(() => d.mailEnable());
    await syncAllDkim();
    // Mailrecords automatisch zetten: de mailserver en alle bestaande maildomeinen (eigen DNS en Cloudflare).
    await setMailDnsActive(true);
    const dns = await syncAllMailDns();
    await log(ctx, "enable", { checkedAt: report.checkedAt.toISOString(), dns: { set: dns.set, manual: dns.manual, conflicts: dns.conflicts } });
    return { ok: true as const, dns };
  },

  disable: async ({ input, ctx }) => {
    const d = await mailDaemon();
    await daemonCall(() => d.mailDisable());
    // Alleen de records van het panel weg (eigen DNS en Cloudflare); eigen records van gebruikers blijven staan.
    const dnsRemoved = (input?.removeDns ?? true) ? await removeAllMailDns() : 0;
    await log(ctx, "disable", { removeDns: input?.removeDns ?? true, dnsRemoved });
    return { ok: true as const, dnsRemoved };
  },

  dns: {
    get: () => hostDnsView(),
    check: async () => {
      requireMailHostname();
      return checkHostDns();
    },
    sync: async ({ ctx }) => {
      requireMailHostname();
      const r = await syncAllMailDns();
      await log(ctx, "dns_sync", { set: r.set, manual: r.manual, conflicts: r.conflicts, domains: r.domains });
      return r;
    },
  },

  domains: {
    ...adminShared.domains,

    create: async ({ input, ctx }) => {
      if (!input.firstMailbox && !input.postmasterTo) err("BAD_REQUEST", "MAIL_POSTMASTER_TARGET_REQUIRED");
      const domain = input.domain;
      const env = getEnv();
      if (env.MAIL_HOSTNAME === domain) err("BAD_REQUEST", "MAIL_DOMAIN_IS_HOSTNAME");
      const fm = input.firstMailbox;
      if (fm && input.maxQuotaMb > 0 && fm.quotaMb > input.maxQuotaMb) err("PRECONDITION_FAILED", "MAIL_DOMAIN_QUOTA");
      const passwordHash = fm ? await hashMailPassword(fm.password) : null;
      const key = generateDkimKey();
      const selector = "dkim";
      let row: DomainRow;
      try {
        row = await getDb().transaction(async (tx) => {
          // Een admin is vertrouwd: zijn domeinen gelden meteen als geverifieerd.
          const [d] = await tx.insert(schema.mailDomains).values({ domain, description: input.description, maxMailboxes: input.maxMailboxes, maxQuotaMb: input.maxQuotaMb, verifiedAt: new Date() }).returning();
          const target = fm ? `${fm.localPart}@${domain}` : input.postmasterTo!;
          if (fm) await tx.insert(schema.mailMailboxes).values({ domainId: d!.id, localPart: fm.localPart, address: target, name: fm.name, passwordHash: passwordHash!, quotaMb: fm.quotaMb });
          else await validateTargets(tx, `postmaster@${domain}`, [target]);
          for (const lp of SYSTEM_LOCAL_PARTS) {
            if (fm?.localPart === lp) continue;
            await tx.insert(schema.mailAliases).values({ domainId: d!.id, address: `${lp}@${domain}`, goto: target });
          }
          await tx.insert(schema.mailDkimKeys).values({ domainId: d!.id, selector, privateKeyEnc: encrypt(key.privateKeyPem), publicKey: key.publicKey, active: true });
          return d!;
        });
      } catch (e) {
        if (isUnique(e)) err("CONFLICT", "MAIL_DOMAIN_EXISTS");
        throw e;
      }
      // De sleutel staat in de database; lukt het nu niet bij de daemon, dan zet mail.enable hem later neer.
      let dkimPushed = true;
      await pushDkim(domain, selector, key.privateKeyPem).catch((e) => {
        dkimPushed = false;
        console.warn(`[mail] dkim ${domain}: ${(e as Error).message}`);
      });
      await log(ctx, "domain.create", { id: row.id, domain, firstMailbox: fm ? `${fm.localPart}@${domain}` : null, postmasterTo: fm ? null : input.postmasterTo, dkimPushed }, ADMIN, row.id);
      return domainDetail(row);
    },

    update: async ({ input, ctx }) => {
      const before = await domainRow(input.id);
      const row = await getDb().transaction(async (tx) => {
        const d = await domainRow(input.id, tx, true);
        const next = { ...d, ...Object.fromEntries(Object.entries({ description: input.description, maxMailboxes: input.maxMailboxes, maxQuotaMb: input.maxQuotaMb, active: input.active, ownerUserId: input.ownerUserId }).filter(([, v]) => v !== undefined)) } as DomainRow;
        const [u] = await tx.select({ n: count(), q: sum(schema.mailMailboxes.quotaMb) }).from(schema.mailMailboxes).where(eq(schema.mailMailboxes.domainId, d.id));
        if (next.maxMailboxes > 0 && Number(u?.n ?? 0) > next.maxMailboxes) err("PRECONDITION_FAILED", "MAIL_MAILBOX_LIMIT");
        if (next.maxQuotaMb > 0 && Number(u?.q ?? 0) > next.maxQuotaMb) err("PRECONDITION_FAILED", "MAIL_DOMAIN_QUOTA");
        if (next.ownerUserId !== d.ownerUserId && next.ownerUserId !== null) {
          const [user] = await tx.select({ id: schema.users.id, emergency: schema.users.isEmergency }).from(schema.users).where(eq(schema.users.id, next.ownerUserId));
          if (!user || user.emergency) err("NOT_FOUND", "USER_NOT_FOUND");
          // Het hele domein (met inhoud) moet in de quota van de nieuwe eigenaar passen.
          const [al] = await tx
            .select({ n: count() })
            .from(schema.mailAliases)
            .where(and(eq(schema.mailAliases.domainId, d.id), sql`${schema.mailAliases.address} not like 'postmaster@%' and ${schema.mailAliases.address} not like 'abuse@%'`));
          // Lijsten tellen als alias.
          const [ls] = await tx.select({ n: count() }).from(schema.mailLists).where(eq(schema.mailLists.domainId, d.id));
          await assertOwnerRoom(tx, next.ownerUserId, { domains: 1, mailboxes: Number(u?.n ?? 0), aliases: Number(al?.n ?? 0) + Number(ls?.n ?? 0), storageMb: Number(u?.q ?? 0) });
          // De nieuwe eigenaar is geen domeinbeheerder meer van zijn eigen domein.
          await tx.delete(schema.mailDomainAdmins).where(and(eq(schema.mailDomainAdmins.domainId, d.id), eq(schema.mailDomainAdmins.userId, next.ownerUserId)));
        }
        const [r] = await tx
          .update(schema.mailDomains)
          .set({ description: next.description, maxMailboxes: next.maxMailboxes, maxQuotaMb: next.maxQuotaMb, active: next.active, ownerUserId: next.ownerUserId })
          .where(eq(schema.mailDomains.id, d.id))
          .returning();
        return r!;
      });
      const changes = Object.fromEntries(Object.entries(input).filter(([k, v]) => k !== "id" && v !== undefined));
      await log(ctx, "domain.update", { id: row.id, domain: row.domain, changes, ...(input.ownerUserId !== undefined && input.ownerUserId !== before.ownerUserId ? { fromOwner: before.ownerUserId, toOwner: row.ownerUserId } : {}) }, ADMIN, row.id);
      return withUsage(row);
    },

    markVerified: async ({ input, ctx }) => {
      const d = await domainRow(input.id);
      if (d.verifiedAt) return withUsage(d);
      const [row] = await getDb().update(schema.mailDomains).set({ verifiedAt: new Date() }).where(eq(schema.mailDomains.id, d.id)).returning();
      const dkimPushed = await pushActiveDkim(row!);
      await log(ctx, "domain.mark_verified", { id: d.id, domain: d.domain, ownerUserId: d.ownerUserId, dkimPushed }, ADMIN, d.id);
      return withUsage(row!);
    },

    rotateDkim: async ({ input, ctx }) => {
      const d = await domainRow(input.id);
      const existing = (await getDb().select({ s: schema.mailDkimKeys.selector }).from(schema.mailDkimKeys).where(eq(schema.mailDkimKeys.domainId, d.id))).map((r) => r.s);
      const selector = input.selector ?? nextSelector(existing);
      if (existing.includes(selector)) err("CONFLICT", "MAIL_DKIM_SELECTOR_EXISTS");
      const key = generateDkimKey();
      // Eerst de daemon (alleen voor actieve, geverifieerde domeinen): mislukt dat, dan blijft alles bij het oude.
      if (d.verifiedAt) await pushDkim(d.domain, selector, key.privateKeyPem);
      const now = new Date();
      await getDb().transaction(async (tx) => {
        await tx.update(schema.mailDkimKeys).set({ active: false, rotatedAt: now }).where(and(eq(schema.mailDkimKeys.domainId, d.id), eq(schema.mailDkimKeys.active, true)));
        await tx.insert(schema.mailDkimKeys).values({ domainId: d.id, selector, privateKeyEnc: encrypt(key.privateKeyPem), publicKey: key.publicKey, active: true });
      });
      await log(ctx, "domain.rotate_dkim", { id: d.id, domain: d.domain, selector }, ADMIN, d.id);
      return dnsView(await domainRow(d.id));
    },

    applyDns: async ({ input, ctx }) => {
      requireMailHostname();
      const d = await domainRow(input.id);
      const cf = await cloudflareFor(d.domain);
      if (!cf) {
        const any = await getDb().select({ id: schema.dnsProviders.id }).from(schema.dnsProviders).limit(1);
        err("PRECONDITION_FAILED", any.length ? "MAIL_ZONE_NOT_FOUND" : "MAIL_NO_DNS_PROVIDER");
      }
      const { provider, zone } = cf!;
      // Mail uitgezet met "records weghalen": dan zet het panel niets (eerst mail.enable).
      if (!(await mailDnsActive())) err("PRECONDITION_FAILED", "MAIL_DNS_OFF");
      // Zoals de automatische koppeling (./dns-auto.ts), maar botsende records worden vervangen.
      const r = await syncDomainDns(d, { replace: true });
      const [fresh] = await getDb().select({ a: schema.mailDomains.dnsAuto }).from(schema.mailDomains).where(eq(schema.mailDomains.id, d.id));
      if (fresh?.a?.error?.startsWith("CLOUDFLARE_ERROR")) err("BAD_GATEWAY", fresh.a.error);
      await log(ctx, "domain.apply_dns", { id: d.id, domain: d.domain, zone: zone.name, providerId: provider.id, set: r.set, replaced: r.replaced }, ADMIN, d.id);
      return checkDomainDns(await domainRow(d.id));
    },

    activity: async ({ input }) => {
      await domainRow(input.id);
      return domainActivity(input.id, input.cursor, input.limit);
    },

    // Maildomein uit een domein dat al in het panel staat: ./suggestions.ts.
    replaceDnsConflicts: ({ input, ctx }) => replaceDnsConflicts(ctx, ADMIN, input.id, (d) => dnsView(d)),
  },

  domainSuggestions: ({ input }) => adminSuggestions(input.userId),
  domainAdmins: domainAdminsAdmin,
  mailboxes: adminShared.mailboxes,
  aliases: adminShared.aliases,
  lists: adminShared.lists,

  quotas: {
    get: async ({ input }) => {
      await requireUser(input.userId);
      return quotaOverview(input.userId, totalUsedBytes);
    },
    set: async ({ input, ctx }) => {
      const { userId, ...q } = input;
      await requireUser(userId);
      await notifyAccessChange(userId); // uitgangspunt vastleggen (ook voor beheerders van zojuist)
      const [prev] = await getDb().select().from(schema.mailUserQuotas).where(eq(schema.mailUserQuotas.userId, userId));
      await getDb()
        .insert(schema.mailUserQuotas)
        .values({ userId, ...q })
        .onConflictDoUpdate({ target: schema.mailUserQuotas.userId, set: { ...q, updatedAt: new Date() } });
      const from = prev ? { enabled: prev.enabled, maxDomains: prev.maxDomains, maxMailboxes: prev.maxMailboxes, maxAliases: prev.maxAliases, maxStorageMb: prev.maxStorageMb } : null;
      await log(ctx, "quota.set", { targetUserId: userId, from, to: q, usage: await ownerUsage(getDb(), userId) });
      await notifyAccessChange(userId);
      return quotaOverview(userId, totalUsedBytes);
    },
    clear: async ({ input, ctx }) => {
      await requireUser(input.userId);
      await notifyAccessChange(input.userId);
      const gone = await getDb().delete(schema.mailUserQuotas).where(eq(schema.mailUserQuotas.userId, input.userId)).returning({ id: schema.mailUserQuotas.userId });
      if (gone.length) await log(ctx, "quota.clear", { targetUserId: input.userId });
      await notifyAccessChange(input.userId);
      return quotaOverview(input.userId, totalUsedBytes);
    },
  },

  queue: {
    list: async () => {
      const d = await mailDaemon();
      const r = await daemonCall(() => d.mailQueue());
      return (r.items ?? []).map((i) => {
        const at = new Date(i.arrival_time);
        return { queueId: i.queue_id, sender: i.sender, recipients: i.recipients ?? [], size: i.size, arrivalTime: Number.isNaN(at.getTime()) ? new Date(0) : at, reason: i.reason ?? null };
      });
    },
    flush: async ({ ctx }) => {
      const d = await mailDaemon();
      await daemonCall(() => d.flushQueue());
      await log(ctx, "queue.flush", {});
      return ok;
    },
    delete: async ({ input, ctx }) => {
      const d = await mailDaemon();
      try {
        await d.deleteQueueItem(input.queueId);
      } catch (e) {
        if (e instanceof DaemonHttpError && e.status === 404) err("NOT_FOUND", "MAIL_QUEUE_ITEM_NOT_FOUND");
        throw toTrpcError(e);
      }
      await log(ctx, "queue.delete", { queueId: input.queueId });
      return ok;
    },
  },
};

async function requireUser(id: number) {
  const [u] = await getDb().select({ id: schema.users.id, emergency: schema.users.isEmergency }).from(schema.users).where(eq(schema.users.id, id));
  if (!u || u.emergency) err("NOT_FOUND", "USER_NOT_FOUND");
}

// ---------- klant (myMail.*) ----------

/** Met MAIL_HOSTNAME en een eigen mailquota of een beheerd domein (access.ts); daarna beperkt tot eigen en beheerde domeinen. */
const customerShared = sharedProcedures(customerScope);

export const myMail: Omit<Implementation["myMail"], "dmarc" | "tlsrpt" | "imports" | "backups"> = {
  ...quarantineCustomer,
  ...securityCustomer,
  quota: async ({ ctx }) => {
    const o = await quotaOverview(ctx.session!.userId, totalUsedBytes);
    return o.enabled ? o : null;
  },
  access: ({ ctx }) => myMailAccess(ctx.session!.userId),
  domainAdmins: domainAdminsCustomer,

  domains: {
    ...customerShared.domains,

    create: async ({ input, ctx }) => {
      const scope = await customerScope(ctx);
      const userId = scope.userId!;
      // Een domein toevoegen kan alleen met een eigen mailquota (niet als alleen domeinbeheerder).
      if (!scope.ownMail) err("FORBIDDEN", "MAIL_NOT_ENABLED");
      const domain = input.domain;
      assertDomainAllowed(domain);
      // Al bewezen (eigen zone, webdomein of maildomein, of een zone met de rol beheren): meteen actief, geen TXT-stap.
      const covered = await mailCoveredFor(ctx, userId, domain);
      const key = generateDkimKey();
      let row: DomainRow;
      try {
        row = await getDb().transaction(async (tx) => {
          await assertOwnerRoom(tx, userId, { domains: 1 });
          const [taken] = await tx.select({ id: schema.mailDomains.id }).from(schema.mailDomains).where(eq(schema.mailDomains.domain, domain));
          if (taken) err("CONFLICT", "MAIL_DOMAIN_TAKEN");
          const [d] = await tx.insert(schema.mailDomains).values({ domain, description: input.description, ownerUserId: userId, verifyToken: newVerifyToken(), verifiedAt: covered ? new Date() : null }).returning();
          // De sleutel staat klaar; hij gaat pas na de verificatie naar de daemon.
          await tx.insert(schema.mailDkimKeys).values({ domainId: d!.id, selector: "dkim", privateKeyEnc: encrypt(key.privateKeyPem), publicKey: key.publicKey, active: true });
          return d!;
        });
      } catch (e) {
        if (isUnique(e)) err("CONFLICT", "MAIL_DOMAIN_TAKEN");
        throw e;
      }
      const dkimPushed = covered ? await pushActiveDkim(row) : false;
      await log(ctx, "domain.create", { id: row.id, domain, ...(covered ? { verified: true, covered: true, dkimPushed } : {}) }, scope, row.id, "owner");
      return domainDetail(row);
    },

    verify: async ({ input, ctx }) => {
      const scope = await customerScope(ctx);
      const d = await domainRow(input.id, getDb(), false, scope, "dns");
      const r = await verifyDomain(d, scope);
      if (!d.verifiedAt) await log(ctx, "domain.verify", { id: d.id, domain: d.domain, verified: r.verified, status: r.view.verification?.status ?? "ok", dkimPushed: r.dkimPushed }, scope, d.id);
      return r.view;
    },

    activity: async ({ input, ctx }) => {
      // Eigenaar of volledige beheerder (recht `admins`).
      await domainRow(input.id, getDb(), false, await customerScope(ctx), "admins");
      return domainActivity(input.id, input.cursor, input.limit);
    },

    replaceDnsConflicts: async ({ input, ctx }) => {
      const scope = await customerScope(ctx);
      return replaceDnsConflicts(ctx, scope, input.id, (d) => dnsView(d, scope));
    },
  },

  domainSuggestions: ({ ctx }) => userSuggestions(ctx),
  mailboxes: customerShared.mailboxes,
  aliases: customerShared.aliases,
  lists: customerShared.lists,
};
