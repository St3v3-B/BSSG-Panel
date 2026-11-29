/**
 * Melding aan domeinbeheerders als hun toegang gepauzeerd of hersteld wordt (docs/mail.md, "Domeinbeheerders").
 *
 * Beheer vervalt met de eigenaar (./access.ts): heeft de eigenaar geen mail meer (zijn eigen instelling staat uit, of
 * hij heeft geen lopend pakket met mail), dan zijn zijn domeinbeheerders gepauzeerd; krijgt hij zijn mail terug, dan
 * werken ze weer. Dat gebeurt zonder dat er iets aan de beheerders zelf verandert, dus houdt deze taak per eigenaar
 * bij wat hij de vorige keer had (mail.owner_access) en meldt een overgang aan elke beheerder van elk van zijn
 * domeinen (`mail_access` met `paused` of `resumed`, alleen naar die gebruiker).
 *
 * Aangeroepen vanuit mailTick (elke scheduler-tik) en direct na een wijziging van de mailquota door een admin. De
 * eerste keer dat een eigenaar gezien wordt is alleen het uitgangspunt (geen melding). Een overgang wordt met een
 * voorwaardelijke update geclaimd, zodat twee processen hem niet allebei melden.
 */
import { and, eq, inArray, isNotNull, sql } from "drizzle-orm";
import { getDb, schema } from "../db";
import { notify } from "../notify";
import { normPermissions } from "./access";
import { ownerHasMailSql } from "./quota";

const D = schema.mailDomains;
const A = schema.mailDomainAdmins;
const O = schema.mailOwnerAccess;

export interface AccessTickResult {
  paused: number[];
  resumed: number[];
}

/** Vergelijkt de mail van elke eigenaar met domeinbeheerders met de vorige keer en meldt overgangen. */
export async function domainAdminAccessTick(onlyOwners?: number[]): Promise<AccessTickResult> {
  const db = getDb();
  const out: AccessTickResult = { paused: [], resumed: [] };
  if (onlyOwners && !onlyOwners.length) return out;
  const owners = await db
    .selectDistinct({ userId: D.ownerUserId, hasMail: sql<boolean>`${ownerHasMailSql(D.ownerUserId)}` })
    .from(D)
    .innerJoin(A, eq(A.domainId, D.id))
    .where(and(isNotNull(D.ownerUserId), onlyOwners ? inArray(D.ownerUserId, onlyOwners) : undefined));
  if (!owners.length) return out;
  const known = new Map((await db.select().from(O).where(inArray(O.userId, owners.map((o) => o.userId!)))).map((r) => [r.userId, r.hasMail]));
  for (const o of owners) {
    const userId = o.userId!;
    const has = !!o.hasMail;
    if (!known.has(userId)) {
      await db.insert(O).values({ userId, hasMail: has }).onConflictDoNothing();
      continue;
    }
    if (known.get(userId) === has) continue;
    // Claimen: alleen wie de oude waarde nog ziet, meldt.
    const claimed = await db.update(O).set({ hasMail: has, changedAt: new Date() }).where(and(eq(O.userId, userId), eq(O.hasMail, !has))).returning({ userId: O.userId });
    if (!claimed.length) continue;
    (has ? out.resumed : out.paused).push(userId);
    const rows = await db
      .select({ domainId: D.id, domain: D.domain, adminId: A.userId, permissions: A.permissions })
      .from(A)
      .innerJoin(D, eq(D.id, A.domainId))
      .where(eq(D.ownerUserId, userId));
    for (const r of rows) {
      await notify(
        { kind: "mail_access", change: has ? "resumed" : "paused", domain: r.domain, domainId: r.domainId, permissions: normPermissions(r.permissions), by: null },
        { server: null, hooks: [], admin: false, users: [r.adminId] },
      );
    }
  }
  return out;
}
