/**
 * Delen van een DNS-zone (`dns.members.*`, tabblad Delen): de eigenaar of een admin geeft een bestaande gebruiker een rol
 * (manage, read, mail). Een e-mailadres zonder account gaat via `invites.create` (../sharing.ts). Leden hebben geen eigen
 * DNS-toegang nodig; ze delen niet verder, verwijderen de zone niet en zetten DNSSEC niet uit (rollen in ./access.ts).
 */
import type { Ctx, DnsZoneMember, DnsZoneMemberRole, Implementation } from "@panel/api";
import { TRPCError } from "@trpc/server";
import { and, asc, eq } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { logActivity } from "../activity";
import { forbidApiKey } from "../apikey";
import { getDb, schema } from "../db";
import { resolveUser } from "../routers/subusers";
import { userPublic } from "../servers-data";
import { memberRole, requireZone, type ZoneRow } from "./access";
import { assertDnsEnabled } from "./state";

const ok = { ok: true as const };
const adder = alias(schema.users, "adder");

async function log(ctx: Ctx, z: Pick<ZoneRow, "id" | "name">, action: string, metadata: Record<string, unknown>) {
  await logActivity({ action: `dns.member.${action}`, userId: ctx.session!.userId, dnsZoneId: z.id, metadata: { zone: z.name, ...metadata }, ip: ctx.ip, ctx });
}

async function rows(zoneId: number, userId?: number): Promise<DnsZoneMember[]> {
  const r = await getDb()
    .select({ m: schema.dnsZoneMembers, user: schema.users, adder: { name: adder.name, loginUsername: adder.loginUsername } })
    .from(schema.dnsZoneMembers)
    .innerJoin(schema.users, eq(schema.users.id, schema.dnsZoneMembers.userId))
    .leftJoin(adder, eq(adder.id, schema.dnsZoneMembers.addedBy))
    .where(userId ? and(eq(schema.dnsZoneMembers.zoneId, zoneId), eq(schema.dnsZoneMembers.userId, userId)) : eq(schema.dnsZoneMembers.zoneId, zoneId))
    .orderBy(asc(schema.dnsZoneMembers.createdAt), asc(schema.users.id));
  return r.map((x) => ({
    user: userPublic({ ...x.user, name: x.user.name ?? x.user.loginUsername }),
    role: x.m.role as DnsZoneMemberRole,
    addedBy: x.adder ? (x.adder.name ?? x.adder.loginUsername) : null,
    createdAt: x.m.createdAt,
  }));
}

export const dnsMembers: Implementation["dns"]["members"] = {
  list: async ({ input, ctx }) => {
    await assertDnsEnabled();
    const { z } = await requireZone(ctx, input.id, "manage", { write: false });
    return rows(z.id);
  },

  add: async ({ input, ctx }) => {
    forbidApiKey(ctx);
    await assertDnsEnabled();
    // Alleen eigenaar of admin, en niet op een alleen-lezen zone.
    const { z } = await requireZone(ctx, input.id, "manage");
    // Geen lege accounts voor onbekende Discord-ID's: delen is met bestaande gebruikers (of per e-mail).
    const u = await resolveUser(input.who, { createUnknownDiscordId: false, rejectEmail: true });
    if (u.id === z.ownerUserId) throw new TRPCError({ code: "BAD_REQUEST", message: "IS_OWNER" });
    const r = await getDb().insert(schema.dnsZoneMembers).values({ zoneId: z.id, userId: u.id, role: input.role, addedBy: ctx.session!.userId }).onConflictDoNothing().returning();
    if (!r.length) throw new TRPCError({ code: "CONFLICT", message: "ALREADY_MEMBER" });
    await log(ctx, z, "add", { memberId: u.id, role: input.role });
    return (await rows(z.id, u.id))[0]!;
  },

  update: async ({ input, ctx }) => {
    forbidApiKey(ctx);
    await assertDnsEnabled();
    const { z } = await requireZone(ctx, input.id, "manage");
    const r = await getDb()
      .update(schema.dnsZoneMembers)
      .set({ role: input.role })
      .where(and(eq(schema.dnsZoneMembers.zoneId, z.id), eq(schema.dnsZoneMembers.userId, input.userId)))
      .returning();
    if (!r.length) throw new TRPCError({ code: "NOT_FOUND", message: "MEMBER_NOT_FOUND" });
    await log(ctx, z, "update", { memberId: input.userId, role: input.role });
    return (await rows(z.id, input.userId))[0]!;
  },

  remove: async ({ input, ctx }) => {
    forbidApiKey(ctx);
    await assertDnsEnabled();
    // Ook op een alleen-lezen zone: stoppen met delen mag altijd.
    const { z } = await requireZone(ctx, input.id, "manage", { write: false });
    const r = await getDb().delete(schema.dnsZoneMembers).where(and(eq(schema.dnsZoneMembers.zoneId, z.id), eq(schema.dnsZoneMembers.userId, input.userId))).returning();
    if (!r.length) throw new TRPCError({ code: "NOT_FOUND", message: "MEMBER_NOT_FOUND" });
    await log(ctx, z, "remove", { memberId: input.userId, role: r[0]!.role });
    return ok;
  },

  leave: async ({ input, ctx }) => {
    forbidApiKey(ctx);
    await assertDnsEnabled();
    const [z] = await getDb().select().from(schema.dnsZones).where(eq(schema.dnsZones.id, input.id));
    const uid = ctx.session!.userId;
    if (!z || !(await memberRole(uid, z.id))) throw new TRPCError({ code: "NOT_FOUND", message: "NOT_A_MEMBER" });
    await getDb().delete(schema.dnsZoneMembers).where(and(eq(schema.dnsZoneMembers.zoneId, z.id), eq(schema.dnsZoneMembers.userId, uid)));
    await log(ctx, z, "leave", { memberId: uid });
    return ok;
  },
};
