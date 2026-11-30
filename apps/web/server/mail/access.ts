/**
 * Toegang tot maildomeinen: admin (alles), eigenaar (zijn eigen domeinen) en domeinbeheerders (mail.domain_admins, met
 * rechten per domein; zie packages/api/mail-admins-schemas.ts). Alle `mail.*`/`myMail.*`-procedures lopen via deze
 * helpers, zodat de controle op één plek staat:
 *
 * - `visibleDomains(scope, need)`: SQL-voorwaarde op mail.domains (lijsten, joins);
 * - `mailDomainAccess(scope, domainId, need)`: één domein met de rol en rechten van de aanroeper. Geen toegang tot het
 *   domein → NOT_FOUND (zoals een onbekend id); wel toegang maar zonder dit recht → FORBIDDEN `MAIL_DOMAIN_PERMISSION`;
 *   verwijderen als beheerder → FORBIDDEN `MAIL_OWNER_ONLY`;
 * - `assertNeed(scope, domain, need)`: hetzelfde voor een domein dat al via een join gevonden is (mailbox, alias, …).
 *
 * `need`: een recht, `view` (elke beheerder van het domein: domein en mailboxen zien) of `owner` (alleen eigenaar/admin).
 * Een eigenaar zonder eigen mailquota (ownMail false) ziet zijn domeinen niet meer, net als voorheen; als beheerder van
 * andermans domein heeft hij geen eigen quota nodig: wat hij aanmaakt telt voor de quota van de eigenaar.
 *
 * Beheer vervalt met de eigenaar: heeft de eigenaar geen mail meer (ownerHasMailSql in ./quota.ts), dan zijn de beheerders
 * van dat domein gepauzeerd en hebben ze er geen toegang meer toe (NOT_FOUND, zoals een vreemde). De rijen in
 * mail.domain_admins blijven staan; krijgt de eigenaar zijn mail terug, dan werken ze weer. Een domein zonder eigenaar
 * (van het panel) pauzeert nooit.
 */
import { MAIL_DOMAIN_PERMISSIONS, type Ctx, type MailDomainAccess, type MailDomainPermission, type MailDomainRole } from "@panel/api";
import { TRPCError } from "@trpc/server";
import { and, eq, inArray, or, sql, type SQL } from "drizzle-orm";
import { logActivity } from "../activity";
import { getDb, schema } from "../db";
import { getEnv } from "../env";
import { effectiveQuota, ownerHasMailSql } from "./quota";

type Db = ReturnType<typeof getDb>;
type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];
type DomainRow = typeof schema.mailDomains.$inferSelect;

/** Wie handelt: admin (`userId: null`, alles) of een gebruiker. `ownMail` = eigen mailquota met enabled (zie boven). */
export type Scope = { userId: number | null; ownMail?: boolean };
export const ADMIN: Scope = { userId: null };
export type Need = MailDomainPermission | "view" | "owner";

const D = schema.mailDomains;
const A = schema.mailDomainAdmins;
const ALL = [...MAIL_DOMAIN_PERMISSIONS];

const err = (code: TRPCError["code"], message: string): never => {
  throw new TRPCError({ code, message });
};

/** Alleen bekende rechten, in vaste volgorde, zonder dubbele. */
export const normPermissions = (p: readonly string[]): MailDomainPermission[] => ALL.filter((x) => p.includes(x));

/**
 * Domeinen die deze scope ziet met `need` (undefined = alles, admin). Eigen domeinen (met eigen mail) altijd; beheerde
 * domeinen bij `view` altijd en anders alleen met dat recht; `owner` alleen eigen domeinen.
 */
export function visibleDomains(scope: Scope, need: Need = "view"): SQL | undefined {
  if (scope.userId === null) return undefined;
  const own = scope.ownMail === false ? sql`false` : eq(D.ownerUserId, scope.userId);
  if (need === "owner") return own;
  const perm = need === "view" ? sql`` : sql` and ${need} = any(${A.permissions})`;
  return or(own, sql`(exists (select 1 from ${A} where ${A.domainId} = ${D.id} and ${A.userId} = ${scope.userId}${perm}) and ${ownerHasMailSql(D.ownerUserId)})`);
}

const FULL = (role: MailDomainRole): MailDomainAccess => ({ role, permissions: [...ALL], canDelete: true });
/** Toegang van een admin (mail.*). */
export const ADMIN_ACCESS: MailDomainAccess = FULL("admin");

/** Rol en rechten op een domein (null = geen toegang). */
export async function accessOf(scope: Scope, d: Pick<DomainRow, "id" | "ownerUserId">, db: Db | Tx = getDb()): Promise<MailDomainAccess | null> {
  if (scope.userId === null) return FULL("admin");
  if (d.ownerUserId === scope.userId && scope.ownMail !== false) return FULL("owner");
  const [r] = await db
    .select({ p: A.permissions })
    .from(A)
    .innerJoin(D, eq(D.id, A.domainId))
    .where(and(eq(A.domainId, d.id), eq(A.userId, scope.userId), ownerHasMailSql(D.ownerUserId)));
  return r ? { role: "manager", permissions: normPermissions(r.p), canDelete: false } : null;
}

/** Zoals accessOf, voor een lijst domeinen in één query. */
export async function accessMap(scope: Scope, rows: Array<Pick<DomainRow, "id" | "ownerUserId">>): Promise<Map<number, MailDomainAccess>> {
  const out = new Map<number, MailDomainAccess>();
  if (scope.userId === null) {
    for (const r of rows) out.set(r.id, FULL("admin"));
    return out;
  }
  const managed = rows.filter((r) => !(r.ownerUserId === scope.userId && scope.ownMail !== false)).map((r) => r.id);
  const perms = managed.length
    ? new Map(
        (
          await getDb()
            .select({ id: A.domainId, p: A.permissions })
            .from(A)
            .innerJoin(D, eq(D.id, A.domainId))
            .where(and(eq(A.userId, scope.userId), inArray(A.domainId, managed), ownerHasMailSql(D.ownerUserId)))
        ).map((r) => [r.id, r.p]),
      )
    : new Map<number, string[]>();
  for (const r of rows) {
    if (!managed.includes(r.id)) out.set(r.id, FULL("owner"));
    else if (perms.has(r.id)) out.set(r.id, { role: "manager", permissions: normPermissions(perms.get(r.id)!), canDelete: false });
  }
  return out;
}

/** Mag deze toegang `need`? */
export function allows(a: MailDomainAccess | null, need: Need): boolean {
  if (!a) return false;
  if (need === "view") return true;
  if (need === "owner") return a.role !== "manager";
  return a.permissions.includes(need);
}

function requireNeed(a: MailDomainAccess | null, need: Need, notFound: string): MailDomainAccess {
  if (!a) err("NOT_FOUND", notFound);
  if (!allows(a, need)) err("FORBIDDEN", need === "owner" ? "MAIL_OWNER_ONLY" : "MAIL_DOMAIN_PERMISSION");
  return a!;
}

/** Controle voor een domein dat al gevonden is (bv. via de mailbox): NOT_FOUND `notFound` of FORBIDDEN. */
export async function assertNeed(scope: Scope, d: Pick<DomainRow, "id" | "ownerUserId">, need: Need, notFound = "MAIL_DOMAIN_NOT_FOUND", db: Db | Tx = getDb()): Promise<MailDomainAccess> {
  return requireNeed(await accessOf(scope, d, db), need, notFound);
}

/** Eén domein met toegangscontrole (zie boven). `lock` = select … for update (binnen een transactie). */
export async function mailDomainAccess(scope: Scope, domainId: number, need: Need, opts: { tx?: Db | Tx; lock?: boolean } = {}): Promise<{ domain: DomainRow; access: MailDomainAccess }> {
  const db = opts.tx ?? getDb();
  const q = db.select().from(D).where(and(eq(D.id, domainId), visibleDomains(scope, "view")));
  const [d] = opts.lock ? await q.for("update") : await q;
  if (!d) err("NOT_FOUND", "MAIL_DOMAIN_NOT_FOUND");
  return { domain: d!, access: requireNeed(await accessOf(scope, d!, db), need, "MAIL_DOMAIN_NOT_FOUND") };
}

/** Ids (en namen) van de domeinen die de scope met `need` ziet; null = admin (alles). */
export async function domainsWith(scope: Scope, need: Need): Promise<Array<{ id: number; domain: string }> | null> {
  if (scope.userId === null) return null;
  return getDb().select({ id: D.id, domain: D.domain }).from(D).where(visibleDomains(scope, need));
}

/** Aantal domeinen dat deze gebruiker beheert (als domeinbeheerder), zonder de gepauzeerde (eigenaar zonder mail). */
export async function managedCount(userId: number): Promise<number> {
  const [r] = await getDb()
    .select({ n: sql<number>`count(*)::int` })
    .from(A)
    .innerJoin(D, eq(D.id, A.domainId))
    .where(and(eq(A.userId, userId), ownerHasMailSql(D.ownerUserId)));
  return Number(r?.n ?? 0);
}

/**
 * Klantkant (myMail.*): MAIL_HOSTNAME gezet en een eigen mailquota met enabled óf domeinbeheerder van minstens één domein
 * dat niet gepauzeerd is, anders FORBIDDEN `MAIL_NOT_ENABLED`.
 */
export async function customerScope(ctx: Ctx): Promise<Scope> {
  const userId = ctx.session!.userId;
  if (!getEnv().MAIL_HOSTNAME) err("FORBIDDEN", "MAIL_NOT_ENABLED");
  const ownMail = !!(await effectiveQuota(getDb(), userId)).limits;
  if (!ownMail && (await managedCount(userId)) === 0) err("FORBIDDEN", "MAIL_NOT_ENABLED");
  return { userId, ownMail };
}

/** Rol van de handelende gebruiker op het domein (voor het log). */
async function roleFor(scope: Scope, domainId: number): Promise<MailDomainRole | null> {
  if (scope.userId === null) return "admin";
  const [d] = await getDb().select({ id: D.id, ownerUserId: D.ownerUserId }).from(D).where(eq(D.id, domainId));
  if (!d) return null;
  return (await accessOf(scope, d))?.role ?? null;
}

/**
 * Activiteitenlog van de mailmodule: `admin.mail.<actie>` voor admins, `mail.<actie>` aan de klantkant. Met `domainId`
 * komt de regel in het log van dat domein (activity_log.mail_domain_id) met de rol (owner/manager/admin) in de metadata.
 * `role` meegeven als het domein al weg is.
 */
export async function logMail(ctx: Ctx, scope: Scope, action: string, metadata: Record<string, unknown>, domainId?: number | null, role?: MailDomainRole | null): Promise<void> {
  const r = domainId ? (role ?? (await roleFor(scope, domainId).catch(() => null))) : scope.userId === null ? "admin" : null;
  await logActivity({
    action: `${scope.userId === null ? "admin.mail" : "mail"}.${action}`,
    userId: ctx.session?.userId ?? null,
    mailDomainId: domainId ?? null,
    metadata: r ? { ...metadata, role: r } : metadata,
    ip: ctx.ip,
    ctx,
  });
  // Na een wijziging aan een maildomein (aanmaken, verifiëren, DKIM, MTA-STS, verwijderen) de mailrecords bijwerken: in de
  // zone op de eigen DNS (docs/dns.md) en in een gekoppelde Cloudflare-zone (./dns-auto.ts). Verwijderd: alleen de records
  // van het panel weg.
  if (DNS_ACTIONS.has(action) && typeof metadata.domain === "string") await import("./dns-auto").then((m) => m.syncDomainDnsByName(metadata.domain as string)).catch(() => {});
}

const DNS_ACTIONS = new Set(["domain.create", "domain.verify", "domain.delete", "domain.rotate_dkim", "domain.mta_sts", "domain.update", "domain.mark_verified"]);
