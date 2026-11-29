/**
 * Mailhosting voor klanten: effectieve quota (override ?? pakketten ?? geen), verbruik, afdwingen (met een lock per
 * eigenaar, zodat gelijktijdige aanvragen de grens niet samen overschrijden), verboden domeinnamen en de
 * eigendomsverificatie met een TXT-record.
 */
import { randomBytes } from "node:crypto";
import type { MailQuotaLimits, MailQuotaOverview, MailQuotaUsage, MailVerification } from "@panel/api";
import { TRPCError } from "@trpc/server";
import { and, eq, inArray, sql, type AnyColumn, type SQL } from "drizzle-orm";
import { getDb, schema } from "../db";
import { getEnv } from "../env";

type Db = ReturnType<typeof getDb>;
type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

/** Statussen van een abonnement waarbij de mail van het pakket geldt. */
export const LIVE_SUBSCRIPTIONS = ["active", "past_due"] as const;
/** Verplichte adressen (RFC 2142) die het panel zelf maakt; tellen niet mee voor de aliasquota. */
export const SYSTEM_LOCAL_PARTS = ["postmaster", "abuse"] as const;
const isSystemAddress = (address: string) => SYSTEM_LOCAL_PARTS.some((lp) => address.startsWith(`${lp}@`));

const LOCK_NS = 4242100;

/** Serialiseert alle quotawijzigingen van één eigenaar (binnen een transactie). */
export async function lockOwner(tx: Tx, userId: number): Promise<void> {
  await tx.execute(sql`select pg_advisory_xact_lock(${LOCK_NS}, ${userId})`);
}

export interface Effective {
  source: MailQuotaOverview["source"];
  limits: MailQuotaLimits | null;
  override: (MailQuotaLimits & { enabled: boolean }) | null;
  plan: MailQuotaLimits | null;
}

export async function effectiveQuota(db: Db | Tx, userId: number): Promise<Effective> {
  const [o] = await db.select().from(schema.mailUserQuotas).where(eq(schema.mailUserQuotas.userId, userId));
  const [p] = await db
    .select({
      d: sql<number>`coalesce(sum(${schema.plans.mailDomains}), 0)::int`,
      m: sql<number>`coalesce(sum(${schema.plans.mailMailboxes}), 0)::int`,
      a: sql<number>`coalesce(sum(${schema.plans.mailAliases}), 0)::int`,
      s: sql<number>`coalesce(sum(${schema.plans.mailStorageMb}), 0)::int`,
    })
    .from(schema.subscriptions)
    .innerJoin(schema.plans, eq(schema.plans.id, schema.subscriptions.planId))
    .where(and(eq(schema.subscriptions.userId, userId), inArray(schema.subscriptions.status, [...LIVE_SUBSCRIPTIONS])));
  const plan = p && p.d > 0 ? { maxDomains: p.d, maxMailboxes: p.m, maxAliases: p.a, maxStorageMb: p.s } : null;
  const override = o ? { enabled: o.enabled, maxDomains: o.maxDomains, maxMailboxes: o.maxMailboxes, maxAliases: o.maxAliases, maxStorageMb: o.maxStorageMb } : null;
  if (override) {
    const { enabled, ...limits } = override;
    return { source: "override", limits: enabled ? limits : null, override, plan };
  }
  return { source: plan ? "plan" : "none", limits: plan, override: null, plan };
}

/**
 * SQL: heeft deze eigenaar (kolom of expressie met een user-id) mail volgens dezelfde regel als effectiveQuota: een eigen
 * instelling beslist met `enabled`, anders minstens één lopend abonnement met maildomeinen in het pakket. Geen
 * eigenaar (null: domein van het panel) telt als wel. Gebruikt door ./access.ts: zonder mail van de eigenaar zijn de
 * domeinbeheerders van zijn domeinen gepauzeerd.
 */
export function ownerHasMailSql(owner: AnyColumn | SQL): SQL {
  const Q = schema.mailUserQuotas;
  const S = schema.subscriptions;
  const P = schema.plans;
  const live = sql.join(LIVE_SUBSCRIPTIONS.map((s) => sql`${s}`), sql`, `);
  return sql`(${owner} is null or coalesce(
    (select ${Q.enabled} from ${Q} where ${Q.userId} = ${owner}),
    (select coalesce(sum(${P.mailDomains}), 0) > 0 from ${S} join ${P} on ${P.id} = ${S.planId} where ${S.userId} = ${owner} and ${S.status}::text in (${live}))
  ))`;
}

/** Verbruik van een eigenaar (alle eigen domeinen, ook ongeverifieerde). */
export async function ownerUsage(db: Db | Tx, userId: number): Promise<Omit<MailQuotaUsage, "storageUsedBytes">> {
  const [r] = await db.execute<{ domains: number; mailboxes: number; storage: number; aliases: number }>(sql`
    select
      (select count(*)::int from mail.domains d where d.owner_user_id = ${userId}) as domains,
      (select count(*)::int from mail.mailboxes m join mail.domains d on d.id = m.domain_id where d.owner_user_id = ${userId}) as mailboxes,
      (select coalesce(sum(m.quota_mb), 0)::int from mail.mailboxes m join mail.domains d on d.id = m.domain_id where d.owner_user_id = ${userId}) as storage,
      (select count(*)::int from mail.aliases a join mail.domains d on d.id = a.domain_id
        where d.owner_user_id = ${userId} and a.address not like 'postmaster@%' and a.address not like 'abuse@%')
      + (select count(*)::int from mail.lists l join mail.domains d on d.id = l.domain_id where d.owner_user_id = ${userId}) as aliases`);
  return { domains: Number(r?.domains ?? 0), mailboxes: Number(r?.mailboxes ?? 0), aliases: Number(r?.aliases ?? 0), storageAllocatedMb: Number(r?.storage ?? 0) };
}

export interface Growth {
  domains?: number;
  mailboxes?: number;
  aliases?: number;
  storageMb?: number;
}

/**
 * Past de groei in de quota van de eigenaar? Neemt eerst de lock (dus aanroepen binnen de transactie die daarna
 * schrijft). Alleen wat groeit wordt getoetst: krimpen mag altijd, ook boven een verlaagde quota.
 */
export async function assertOwnerRoom(tx: Tx, userId: number, g: Growth): Promise<void> {
  await lockOwner(tx, userId);
  const { limits } = await effectiveQuota(tx, userId);
  const u = await ownerUsage(tx, userId);
  const over = (add: number | undefined, used: number, max: number | undefined) => !!add && add > 0 && used + add > (max ?? 0);
  if (over(g.domains, u.domains, limits?.maxDomains)) throw new TRPCError({ code: "PRECONDITION_FAILED", message: "MAIL_QUOTA_DOMAINS" });
  if (over(g.mailboxes, u.mailboxes, limits?.maxMailboxes)) throw new TRPCError({ code: "PRECONDITION_FAILED", message: "MAIL_QUOTA_MAILBOXES" });
  if (over(g.aliases, u.aliases, limits?.maxAliases)) throw new TRPCError({ code: "PRECONDITION_FAILED", message: "MAIL_QUOTA_ALIASES" });
  if (over(g.storageMb, u.storageAllocatedMb, limits?.maxStorageMb)) throw new TRPCError({ code: "PRECONDITION_FAILED", message: "MAIL_QUOTA_STORAGE" });
}

/** Telt dit aliasadres mee voor de aliasquota? */
export const countsAsAlias = (address: string) => !isSystemAddress(address);

/** Mail is beschikbaar voor deze gebruiker (MAIL_HOSTNAME gezet en een quota met enabled), anders FORBIDDEN `MAIL_NOT_ENABLED`. */
export async function requireMyMail(userId: number): Promise<MailQuotaLimits> {
  if (!getEnv().MAIL_HOSTNAME) throw new TRPCError({ code: "FORBIDDEN", message: "MAIL_NOT_ENABLED" });
  const { limits } = await effectiveQuota(getDb(), userId);
  if (!limits) throw new TRPCError({ code: "FORBIDDEN", message: "MAIL_NOT_ENABLED" });
  return limits;
}

/** Overzicht voor de klant en de admin; `storageUsedBytes` via de daemon (best effort). */
export async function quotaOverview(userId: number, usedBytes: (addresses: string[]) => Promise<number | null>): Promise<MailQuotaOverview> {
  const db = getDb();
  const eff = await effectiveQuota(db, userId);
  const u = await ownerUsage(db, userId);
  const addrs = await db
    .select({ a: schema.mailMailboxes.address })
    .from(schema.mailMailboxes)
    .innerJoin(schema.mailDomains, eq(schema.mailDomains.id, schema.mailMailboxes.domainId))
    .where(eq(schema.mailDomains.ownerUserId, userId));
  const mailHostname = getEnv().MAIL_HOSTNAME ?? null;
  return {
    enabled: !!mailHostname && !!eff.limits,
    source: eff.source,
    limits: eff.limits,
    override: eff.override,
    plan: eff.plan,
    usage: { ...u, storageUsedBytes: addrs.length ? await usedBytes(addrs.map((r) => r.a)) : 0 },
    mailHostname,
  };
}

// ---------- verboden domeinen ----------

/** Bekende freemail-/grote providers: die kan een klant nooit bewijzen, maar we weigeren ze ook meteen. */
export const FREEMAIL_DOMAINS = [
  "gmail.com", "googlemail.com", "google.com", "outlook.com", "hotmail.com", "hotmail.nl", "hotmail.co.uk", "live.com", "live.nl", "msn.com",
  "microsoft.com", "yahoo.com", "yahoo.co.uk", "ymail.com", "rocketmail.com", "aol.com", "icloud.com", "me.com", "mac.com", "apple.com",
  "proton.me", "protonmail.com", "protonmail.ch", "pm.me", "tutanota.com", "tuta.io", "gmx.com", "gmx.net", "gmx.de", "web.de",
  "mail.com", "yandex.com", "yandex.ru", "mail.ru", "zoho.com", "fastmail.com", "hey.com", "qq.com", "163.com", "126.com",
  "ziggo.nl", "kpnmail.nl", "planet.nl", "home.nl", "xs4all.nl", "telenet.be", "skynet.be", "t-online.de", "orange.fr", "free.fr",
];

const isOrUnder = (domain: string, base: string) => domain === base || domain.endsWith(`.${base}`);

/** Panel-, node- en maildomein (en hun subdomeinen) en freemail → BAD_REQUEST `MAIL_DOMAIN_FORBIDDEN`. */
export function assertDomainAllowed(domain: string): void {
  const env = getEnv();
  const own = [env.PANEL_DOMAIN, env.NODE_DOMAIN, env.MAIL_HOSTNAME].filter((x): x is string => !!x).map((x) => x.toLowerCase());
  if (own.some((b) => isOrUnder(domain, b)) || FREEMAIL_DOMAINS.some((b) => isOrUnder(domain, b))) {
    throw new TRPCError({ code: "BAD_REQUEST", message: "MAIL_DOMAIN_FORBIDDEN" });
  }
}

// ---------- verificatie ----------

export const VERIFY_PREFIX = "bssg-verify=";
export const verifyName = (domain: string) => `_bssg-verify.${domain}`;
export const verifyValue = (token: string) => `${VERIFY_PREFIX}${token}`;
export const newVerifyToken = () => randomBytes(18).toString("base64url");

/** Beoordeelt de TXT-records op `_bssg-verify.<domein>`. */
export function judgeVerification(token: string, actual: string[]): MailVerification["status"] {
  const ours = actual.filter((x) => x.trim().startsWith(VERIFY_PREFIX));
  if (ours.some((x) => x.trim() === verifyValue(token))) return "ok";
  return ours.length ? "wrong" : "missing";
}

/** Ongeverifieerde klantdomeinen zo lang bewaren; daarna ruimt de uurlijkse taak ze op (geen squatting). */
export const UNVERIFIED_TTL_MS = 7 * 24 * 3_600_000;
