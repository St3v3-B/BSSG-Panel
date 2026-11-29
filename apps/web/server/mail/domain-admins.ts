/**
 * Domeinbeheerders (`myMail.domainAdmins.*`, `mail.domainAdmins.*`), `myMail.access` (navigatie) en het activiteitenlog
 * per maildomein. Beheren mag de eigenaar, een volledige beheerder (recht `admins`) en een admin; een beheerder mag zichzelf
 * altijd verwijderen (het domein verlaten), maar zijn eigen rechten niet wijzigen. Rechten en rollen: ./access.ts.
 * De beheerder krijgt een melding (`mail_access`) als hij wordt toegevoegd, zijn rechten veranderen of hij verwijderd wordt.
 */
import type { Ctx, Implementation, MailDomainActivityPage, MailDomainAdmin, MailDomainPermission, MailDomainRole, MyMailAccess } from "@panel/api";
import { MailDomainRole as RoleSchema } from "@panel/api";
import { TRPCError } from "@trpc/server";
import { and, asc, desc, eq, lt, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { getDb, schema } from "../db";
import { getEnv } from "../env";
import { notify } from "../notify";
import { resolveUser } from "../routers/subusers";
import { userPublic } from "../servers-data";
import { ADMIN, customerScope, logMail, mailDomainAccess, managedCount, normPermissions, type Scope } from "./access";
import { effectiveQuota } from "./quota";

type DomainRow = typeof schema.mailDomains.$inferSelect;
const A = schema.mailDomainAdmins;
const err = (code: TRPCError["code"], message: string): never => {
  throw new TRPCError({ code, message });
};
const addedBy = alias(schema.users, "added_by");

async function adminRows(domainId: number, userId?: number): Promise<MailDomainAdmin[]> {
  const rows = await getDb()
    .select({ a: A, u: schema.users, by: { id: addedBy.id, name: addedBy.name } })
    .from(A)
    .innerJoin(schema.users, eq(schema.users.id, A.userId))
    .leftJoin(addedBy, eq(addedBy.id, A.createdBy))
    .where(and(eq(A.domainId, domainId), userId === undefined ? undefined : eq(A.userId, userId)))
    .orderBy(asc(A.createdAt), asc(A.userId));
  return rows.map((r) => ({ domainId: r.a.domainId, user: userPublic(r.u), permissions: normPermissions(r.a.permissions), addedBy: r.by?.id ? { id: r.by.id, name: r.by.name } : null, createdAt: r.a.createdAt }));
}

async function actorName(ctx: Ctx): Promise<string | null> {
  const id = ctx.session?.userId;
  if (!id) return null;
  const [u] = await getDb().select({ n: schema.users.name }).from(schema.users).where(eq(schema.users.id, id));
  return u?.n ?? null;
}

async function tell(ctx: Ctx, userId: number, d: DomainRow, change: "added" | "updated" | "removed", permissions: MailDomainPermission[]) {
  await notify({ kind: "mail_access", change, domain: d.domain, domainId: d.id, permissions, by: await actorName(ctx) }, { server: null, hooks: [], admin: false, users: [userId] });
}

function procedures(scopeOf: (ctx: Ctx) => Promise<Scope>): Implementation["mail"]["domainAdmins"] {
  return {
    list: async ({ input, ctx }) => {
      await mailDomainAccess(await scopeOf(ctx), input.domainId, "admins");
      return adminRows(input.domainId);
    },

    invite: async ({ input, ctx }) => {
      const scope = await scopeOf(ctx);
      const { domain: d } = await mailDomainAccess(scope, input.domainId, "admins");
      const u = await resolveUser(input.who);
      if (u.isEmergency) err("NOT_FOUND", "USER_NOT_FOUND");
      if (u.id === d.ownerUserId) err("BAD_REQUEST", "MAIL_DOMAIN_ADMIN_IS_OWNER");
      const permissions = normPermissions(input.permissions);
      const inserted = await getDb()
        .insert(A)
        .values({ domainId: d.id, userId: u.id, permissions, createdBy: ctx.session?.userId ?? null })
        .onConflictDoNothing()
        .returning();
      if (!inserted.length) err("CONFLICT", "MAIL_DOMAIN_ADMIN_EXISTS");
      await logMail(ctx, scope, "domain_admin.invite", { domain: d.domain, targetUserId: u.id, targetName: u.name, permissions }, d.id);
      await tell(ctx, u.id, d, "added", permissions);
      return (await adminRows(d.id, u.id))[0]!;
    },

    update: async ({ input, ctx }) => {
      const scope = await scopeOf(ctx);
      const { domain: d } = await mailDomainAccess(scope, input.domainId, "admins");
      if (scope.userId !== null && input.userId === scope.userId) err("BAD_REQUEST", "MAIL_DOMAIN_ADMIN_SELF");
      const [before] = await getDb().select().from(A).where(and(eq(A.domainId, d.id), eq(A.userId, input.userId)));
      if (!before) err("NOT_FOUND", "MAIL_DOMAIN_ADMIN_NOT_FOUND");
      const permissions = normPermissions(input.permissions);
      await getDb().update(A).set({ permissions }).where(and(eq(A.domainId, d.id), eq(A.userId, input.userId)));
      await logMail(ctx, scope, "domain_admin.update", { domain: d.domain, targetUserId: input.userId, from: normPermissions(before!.permissions), to: permissions }, d.id);
      await tell(ctx, input.userId, d, "updated", permissions);
      return (await adminRows(d.id, input.userId))[0]!;
    },

    remove: async ({ input, ctx }) => {
      const scope = await scopeOf(ctx);
      // Zichzelf verwijderen (het domein verlaten) mag elke beheerder; anderen alleen met het recht `admins`.
      const self = scope.userId !== null && input.userId === scope.userId;
      const { domain: d, access } = await mailDomainAccess(scope, input.domainId, self ? "view" : "admins");
      const gone = await getDb().delete(A).where(and(eq(A.domainId, d.id), eq(A.userId, input.userId))).returning();
      if (!gone.length) err("NOT_FOUND", "MAIL_DOMAIN_ADMIN_NOT_FOUND");
      await logMail(ctx, scope, "domain_admin.remove", { domain: d.domain, targetUserId: input.userId, self }, d.id, access.role);
      if (!self) await tell(ctx, input.userId, d, "removed", []);
      return { ok: true as const };
    },
  };
}

export const domainAdminsAdmin = procedures(async () => ADMIN);
export const domainAdminsCustomer = procedures(customerScope);

/** Activiteitenlog van een domein (toegang al gecontroleerd door de aanroeper), nieuwste eerst. */
export async function domainActivity(domainId: number, cursor: number | undefined, limit: number): Promise<MailDomainActivityPage> {
  const L = schema.activityLog;
  const rows = await getDb()
    .select({ l: L, name: schema.users.name })
    .from(L)
    .leftJoin(schema.users, eq(schema.users.id, L.userId))
    .where(and(eq(L.mailDomainId, domainId), cursor ? lt(L.id, cursor) : undefined))
    .orderBy(desc(L.id))
    .limit(limit + 1);
  const items = rows.slice(0, limit).map((r) => {
    const { role, method: _m, apiKeyId: _k, apiKeyName: _n, ...metadata } = (r.l.metadata ?? {}) as Record<string, unknown>;
    const parsed = RoleSchema.safeParse(role);
    return {
      id: r.l.id,
      action: r.l.action,
      user: r.l.userId ? { id: r.l.userId, name: r.name ?? null } : null,
      role: parsed.success ? (parsed.data as MailDomainRole) : null,
      metadata,
      at: r.l.at,
    };
  });
  return { items, nextCursor: rows.length > limit ? items.at(-1)!.id : null };
}

/** myMail.access: of de pagina Mail er is (zie het contract). Gooit niet. */
export async function myMailAccess(userId: number): Promise<MyMailAccess> {
  const ownMail = !!getEnv().MAIL_HOSTNAME && !!(await effectiveQuota(getDb(), userId)).limits;
  const managed = getEnv().MAIL_HOSTNAME ? await managedCount(userId) : 0;
  const [o] = await getDb().select({ n: sql<number>`count(*)::int` }).from(schema.mailDomains).where(eq(schema.mailDomains.ownerUserId, userId));
  return { enabled: ownMail || managed > 0, ownMail, ownedDomains: ownMail ? Number(o?.n ?? 0) : 0, managedDomains: managed };
}
