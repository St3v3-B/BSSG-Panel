/**
 * dns.* en admin.dnsServer.* (contract: packages/api/trpc-contract.ts, schema's: dns-schemas.ts). Zie docs/dns.md.
 */
import type { Ctx, DnsServerStatus, Implementation } from "@panel/api";
import { absName, normZone, validateRrset } from "@panel/api";
import { TRPCError } from "@trpc/server";
import { and, asc, eq, inArray, isNull, sql } from "drizzle-orm";
import { logActivity } from "../activity";
import { activityPage } from "../activity-query";
import { DaemonClient, DaemonHttpError, toTrpcError } from "../daemon";
import { getDb, schema } from "../db";
import { checkOwnership, coveredForOwner } from "../domain-verify";
import { scheduleAfterCheck, scheduleVerified, SYSTEM_CTX } from "../auto-verify";
import type { DnsLookup } from "../lib/dns";
import { getEnv } from "../env";
import { nameserverOrder } from "../dns-nameservers";
import { isFullAdmin } from "../servers-data";
import { apiKeyOf } from "../apikey";
import { canEditRecord, requireZone, zoneAccess, type ZoneRow } from "./access";
import { dnsMembers } from "./members";
import { assertZoneRoom, dnsAccessFor, dnsAccessOf, hasAnyZoneRole, lockZoneOwner, readDnsAccessSettings, writeDnsAccessSettings } from "./quota";
import { ensurePdnsDatabase } from "./bootstrap";
import { checkZone, storedCheck } from "./check";
import { importZone } from "./import";
import { applyTransferAcl, catalogZone, ensureCatalogZone, ensurePrimaryRow, listNameservers, registerWithNameservers, toApiNameserver } from "./nameservers";
import { nameserverOverview, saveNameservers } from "./ns-admin";
import { pdns } from "./pdns";
import { userWriteConflict } from "./plan";
import { assertDnsEnabled, dnsConfigured, isDnsEnabled, setDnsEnabled } from "./state";
import { activateZone, deactivateZone, managedAtName, syncAllZones, syncZone, toZone, userContents, withPdns, zoneDetail } from "./zones";

const ok = { ok: true as const };
const under = (host: string, zone: string) => host === zone || host.endsWith(`.${zone}`);

async function log(ctx: Ctx, z: Pick<ZoneRow, "id" | "name">, action: string, metadata: Record<string, unknown> = {}) {
  await logActivity({ action: `dns.${action}`, userId: ctx.session?.userId ?? null, dnsZoneId: z.id, metadata: { zone: z.name, ...metadata }, ip: ctx.ip, ctx });
}

async function fresh(id: number): Promise<ZoneRow> {
  const [z] = await getDb().select().from(schema.dnsZones).where(eq(schema.dnsZones.id, id));
  if (!z) throw new TRPCError({ code: "NOT_FOUND", message: "DNS_ZONE_NOT_FOUND" });
  return z;
}

/** Zone actief maken en de panelrecords zetten; een fout bij de sync staat daarna in syncError (geen exceptie). */
async function activateAndSync(z: ZoneRow): Promise<void> {
  await withPdns(() => activateZone(z));
  await syncZone(z).catch((e) => console.warn(`[dns] sync ${z.name}: ${(e as Error).message}`));
}

/** Namen die alleen een admin als zone mag aanmaken: het panel- en nodedomein, en de catalog zone. */
async function reservedName(name: string): Promise<boolean> {
  const e = getEnv();
  const nodes = (await getDb().select({ fqdn: schema.nodes.fqdn }).from(schema.nodes)).map((n) => n.fqdn.toLowerCase());
  const reserved = [e.PANEL_DOMAIN, e.NODE_DOMAIN, ...nodes, (await catalogZone()).replace(/\.$/, ""), ...(e.MAIL_HOSTNAME ? [e.MAIL_HOSTNAME] : [])].filter(Boolean);
  return reserved.some((r) => under(r, name) || under(name, r));
}

/** De rij met de zone opnieuw ophalen en het detail teruggeven. */
async function detailOf(ctx: Ctx, id: number) {
  const z = await fresh(id);
  const acc = await zoneAccess(ctx, z);
  if (!acc) throw new TRPCError({ code: "NOT_FOUND", message: "DNS_ZONE_NOT_FOUND" });
  return zoneDetail(z, acc.role, acc.shared);
}

/**
 * Wat "Nu controleren" doet, ook voor de automatische taak (../auto-verify.ts): het TXT-record via de publieke resolvers
 * (de zone staat dan nog niet op de eigen nameservers, dus het record staat bij de oude provider), of gedekt door een
 * geverifieerde naam van dezelfde eigenaar. Klopt het, dan verified_at (alleen als hij nog null is: idempotent), de zone
 * naar PowerDNS en de panelrecords. `true` = deze aanroep heeft hem geverifieerd.
 */
export async function verifyZoneRow(z: ZoneRow, o: { force?: boolean; ctx: Ctx; auto?: boolean; lookup?: DnsLookup; now?: Date }): Promise<boolean> {
  const now = o.now ?? new Date();
  const covered = !!o.force || (await coveredForOwner(z.ownerUserId, z.name));
  const c = covered ? { status: "ok" as const, actual: [], checkedAt: now.toISOString() } : await checkOwnership(z.name, z.ownerUserId, o.lookup);
  const db = getDb();
  if (c.status !== "ok") {
    await db
      .update(schema.dnsZones)
      .set({ verifyCheck: c, ...scheduleAfterCheck(z, now, !o.auto) })
      .where(and(eq(schema.dnsZones.id, z.id), isNull(schema.dnsZones.verifiedAt)));
    if (!o.auto) await log(o.ctx, z, "zone.verify", { status: c.status });
    return false;
  }
  const [upd] = await db
    .update(schema.dnsZones)
    .set({ verifiedAt: now, verifyCheck: c, ...scheduleVerified(now) })
    .where(and(eq(schema.dnsZones.id, z.id), isNull(schema.dnsZones.verifiedAt)))
    .returning();
  if (!upd) return false; // een andere aanroep was eerder
  await activateAndSync(upd);
  await log(o.ctx, z, "zone.verify", { status: "ok", forced: !!o.force, covered, ...(o.auto ? { auto: true } : {}) });
  return true;
}

/**
 * Automatische taak: één zone controleren zoals de knop. Alleen als eigen DNS aan staat en de eigenaar nog toegang heeft
 * (een alleen-lezen zone mag ook de knop niet verifiëren); anders gewoon volgens schema later opnieuw.
 */
export async function autoVerifyZone(id: number, o: { now: Date; lookup?: DnsLookup }): Promise<boolean> {
  const [z] = await getDb().select().from(schema.dnsZones).where(eq(schema.dnsZones.id, id));
  if (!z || z.verifiedAt) return false;
  const access = (await dnsAccessFor([z.ownerUserId])).get(z.ownerUserId);
  if (!(await isDnsEnabled()) || !access?.access.allowed) {
    await getDb().update(schema.dnsZones).set(scheduleAfterCheck(z, o.now, false)).where(eq(schema.dnsZones.id, z.id));
    return false;
  }
  return verifyZoneRow(z, { ctx: SYSTEM_CTX, auto: true, lookup: o.lookup, now: o.now });
}

const recordError = (code: string) => new TRPCError({ code: "BAD_REQUEST", message: `DNS_RECORD_INVALID: ${code}` });

export const dnsRouter: Implementation["dns"] = {
  status: async ({ ctx }) => {
    if (!(await isDnsEnabled())) return { enabled: false, nameservers: [], access: null };
    const uid = ctx.session!.userId;
    const { access } = await dnsAccessOf(uid);
    return {
      enabled: true,
      nameservers: (await listNameservers({ enabledOnly: true })).map(toApiNameserver),
      access: { ...access, hasZones: isFullAdmin(ctx) || (await hasAnyZoneRole(uid, !!apiKeyOf(ctx))) },
    };
  },

  zones: {
    list: async ({ ctx }) => {
      await assertDnsEnabled();
      const db = getDb();
      const all = await db.select().from(schema.dnsZones).orderBy(asc(schema.dnsZones.name));
      const out = [];
      for (const z of all) {
        const acc = await zoneAccess(ctx, z);
        if (acc) out.push({ z, role: acc.role, shared: acc.shared });
      }
      const ids = [...new Set(out.map((x) => x.z.ownerUserId))];
      const names = new Map((ids.length ? await db.select({ id: schema.users.id, name: schema.users.name }).from(schema.users).where(inArray(schema.users.id, ids)) : []).map((u) => [u.id, u.name]));
      const access = await dnsAccessFor(ids);
      return out.map(({ z, role, shared }) => toZone(z, role, names.get(z.ownerUserId) ?? null, role !== "admin" && !access.get(z.ownerUserId)?.access.allowed, shared));
    },

    create: async ({ input, ctx }) => {
      await assertDnsEnabled();
      const admin = isFullAdmin(ctx);
      if (input.ownerUserId && !admin) throw new TRPCError({ code: "FORBIDDEN", message: "ADMIN_ONLY" });
      const ownerId = input.ownerUserId ?? ctx.session!.userId;
      const name = normZone(input.name);
      const db = getDb();
      if (input.ownerUserId) {
        const [u] = await db.select({ id: schema.users.id }).from(schema.users).where(eq(schema.users.id, ownerId));
        if (!u) throw new TRPCError({ code: "NOT_FOUND", message: "USER_NOT_FOUND" });
      }
      // Toegang en limiet (dns/quota.ts); een volledige admin mag altijd, ook voor een ander. Opnieuw bij het invoegen (lock).
      if (!admin) await assertZoneRoom(ownerId);
      if (!admin && (await reservedName(name))) throw new TRPCError({ code: "FORBIDDEN", message: "DNS_ZONE_RESERVED" });
      // Een geverifieerde zone van een ander erboven of eronder: bezet (anders kan een beheerder van die zone het bewijs zetten).
      const others = await db.select().from(schema.dnsZones);
      if (!admin && others.some((o) => o.name !== name && o.ownerUserId !== ownerId && o.verifiedAt && (under(name, o.name) || under(o.name, name)))) {
        throw new TRPCError({ code: "CONFLICT", message: "DNS_ZONE_TAKEN" });
      }
      let verified = admin || (await coveredForOwner(ownerId, name));
      const check = verified ? null : await checkOwnership(name, ownerId);
      if (check?.status === "ok") verified = true;
      const dup = others.find((o) => o.name === name);
      // Geverifieerd of van dezelfde eigenaar: bezet. Een ongeverifieerde claim van een ander wijkt voor wie het bewijs levert.
      if (dup && (dup.verifiedAt || dup.ownerUserId === ownerId || !verified)) throw new TRPCError({ code: "CONFLICT", message: "DNS_ZONE_TAKEN" });
      const [z] = await db.transaction(async (tx) => {
        if (!admin) {
          await lockZoneOwner(tx, ownerId);
          await assertZoneRoom(ownerId, tx);
        }
        if (dup) await tx.delete(schema.dnsZones).where(eq(schema.dnsZones.id, dup.id));
        return tx.insert(schema.dnsZones).values({ name, ownerUserId: ownerId, verifiedAt: verified ? new Date() : null, verifyCheck: check }).returning();
      });
      if (verified) await activateAndSync(z!);
      await log(ctx, z!, "zone.create", { verified, ownerUserId: ownerId, ...(dup ? { takenOverFrom: dup.ownerUserId } : {}) });
      return detailOf(ctx, z!.id);
    },

    get: async ({ input, ctx }) => {
      await assertDnsEnabled();
      const { z, role, shared } = await requireZone(ctx, input.id);
      return zoneDetail(z, role, shared);
    },

    verify: async ({ input, ctx }) => {
      await assertDnsEnabled();
      const { z } = await requireZone(ctx, input.id, "manage");
      if (input.force && !isFullAdmin(ctx)) throw new TRPCError({ code: "FORBIDDEN", message: "ADMIN_ONLY" });
      if (z.verifiedAt) return detailOf(ctx, z.id);
      await verifyZoneRow(z, { force: input.force, ctx });
      return detailOf(ctx, z.id);
    },

    delete: async ({ input, ctx }) => {
      await assertDnsEnabled();
      // Ook alleen-lezen (eigenaar zonder toegang): verwijderen mag altijd.
      const { z } = await requireZone(ctx, input.id, "manage", { write: false });
      if (z.verifiedAt) await withPdns(() => deactivateZone(z));
      await getDb().delete(schema.dnsZones).where(eq(schema.dnsZones.id, z.id));
      await log(ctx, z, "zone.delete");
      return ok;
    },

    update: async ({ input, ctx }) => {
      await assertDnsEnabled();
      const { z } = await requireZone(ctx, input.id, "manage");
      const patch: Partial<ZoneRow> = {};
      if (input.defaultTtl !== undefined) patch.defaultTtl = input.defaultTtl;
      if (input.dnssec !== undefined) patch.dnssec = input.dnssec;
      if (!Object.keys(patch).length) return detailOf(ctx, z.id);
      const [upd] = await getDb().update(schema.dnsZones).set(patch).where(eq(schema.dnsZones.id, z.id)).returning();
      if (upd!.verifiedAt && input.dnssec !== undefined && input.dnssec !== z.dnssec) {
        await withPdns(async () => {
          await pdns().updateZone(`${normZone(z.name)}.`, { dnssec: input.dnssec });
          await pdns().notify(`${normZone(z.name)}.`).catch(() => {});
        });
      }
      if (upd!.verifiedAt && input.defaultTtl !== undefined) await syncZone(upd!).catch(() => {});
      await log(ctx, z, "zone.update", patch as Record<string, unknown>);
      return detailOf(ctx, z.id);
    },

    sync: async ({ input, ctx }) => {
      await assertDnsEnabled();
      // Alleen panelrecords: werkt ook op een alleen-lezen zone (de automatische records blijven bijgewerkt).
      const { z } = await requireZone(ctx, input.id, "records", { write: false });
      if (!z.verifiedAt) throw new TRPCError({ code: "PRECONDITION_FAILED", message: "DNS_ZONE_UNVERIFIED" });
      await withPdns(() => syncZone(z));
      return detailOf(ctx, z.id);
    },

    check: async ({ input, ctx }) => {
      await assertDnsEnabled();
      const { z, role } = await requireZone(ctx, input.id, "read", { write: false });
      // Controleren hoort bij beheren; alleen lezen (lid met `read`) bekijkt de laatste uitslag.
      if (role === "viewer") throw new TRPCError({ code: "FORBIDDEN", message: "DNS_READ_ONLY_ROLE" });
      return checkZone(z);
    },

    lastCheck: async ({ input, ctx }) => {
      await assertDnsEnabled();
      const { z } = await requireZone(ctx, input.id);
      return storedCheck(z);
    },

    export: async ({ input, ctx }) => {
      await assertDnsEnabled();
      const { z, role } = await requireZone(ctx, input.id);
      if (role === "mail") throw new TRPCError({ code: "FORBIDDEN", message: "DNS_RECORD_NOT_ALLOWED" });
      if (!z.verifiedAt) throw new TRPCError({ code: "PRECONDITION_FAILED", message: "DNS_ZONE_UNVERIFIED" });
      const raw = await withPdns(() => pdns().exportZone(`${normZone(z.name)}.`));
      // Zonder DNSSEC-records (die maakt de nieuwe provider zelf).
      const lines = raw.split("\n").filter((l) => l.trim() && !/\s(RRSIG|NSEC|NSEC3|NSEC3PARAM|DNSKEY|CDS|CDNSKEY)\s/.test(l));
      return { filename: `${normZone(z.name)}.zone`, text: `; ${normZone(z.name)} (export ${new Date().toISOString()})\n$ORIGIN ${normZone(z.name)}.\n${lines.join("\n")}\n` };
    },

    import: async ({ input, ctx }) => {
      await assertDnsEnabled();
      const { z, role } = await requireZone(ctx, input.id, "records");
      if (!z.verifiedAt) throw new TRPCError({ code: "PRECONDITION_FAILED", message: "DNS_ZONE_UNVERIFIED" });
      const r = await importZone(z, role, input);
      if (!input.dryRun) await log(ctx, z, "zone.import", { source: input.source.kind, ...(input.source.kind === "axfr" ? { server: input.source.server } : {}), added: r.added, replaced: r.replaced, skipped: r.skipped.length });
      return r;
    },

    activity: async ({ input, ctx }) => {
      await assertDnsEnabled();
      const { z } = await requireZone(ctx, input.id, "manage", { write: false });
      return activityPage(eq(schema.activityLog.dnsZoneId, z.id), input);
    },
  },

  records: {
    set: async ({ input, ctx }) => {
      await assertDnsEnabled();
      const { z, role, shared } = await requireZone(ctx, input.zoneId, "records");
      if (!z.verifiedAt) throw new TRPCError({ code: "PRECONDITION_FAILED", message: "DNS_ZONE_UNVERIFIED" });
      const zone = normZone(z.name);
      const v = validateRrset(zone, input);
      if (!v.ok) throw recordError(v.index !== undefined ? `${v.error}@${v.index}` : v.error);
      if (!canEditRecord(role, zone, input.name, input.type)) throw new TRPCError({ code: "FORBIDDEN", message: "DNS_RECORD_NOT_ALLOWED" });
      const prevFqdn = input.previous ? absName(input.previous.name, zone) : null;
      const moving = !!input.previous && (prevFqdn !== v.fqdn || input.previous.type !== input.type);
      if (moving && (!prevFqdn || !canEditRecord(role, zone, input.previous!.name, input.previous!.type))) throw new TRPCError({ code: "FORBIDDEN", message: "DNS_RECORD_NOT_ALLOWED" });
      const conflict = userWriteConflict(input.type, v.fqdn, v.contents, await managedAtName(z.id, v.fqdn));
      if (conflict) throw new TRPCError({ code: "CONFLICT", message: `DNS_RECORD_MANAGED: ${conflict}` });
      await withPdns(async () => {
        const cur = await userContents(z.id, zone, v.fqdn, input.type);
        const managed = cur.managed.map((m) => m.content);
        const next = [...new Set([...managed, ...v.contents])];
        const changes: Parameters<ReturnType<typeof pdns>["patchRrsets"]>[1] = [];
        if (moving) {
          const old = await userContents(z.id, zone, prevFqdn!, input.previous!.type);
          const keep = old.managed.map((m) => m.content);
          changes.push(keep.length ? { name: prevFqdn!, type: input.previous!.type, ttl: old.ttl ?? input.ttl, changetype: "REPLACE", records: keep.map((c) => ({ content: c, disabled: false })) } : { name: prevFqdn!, type: input.previous!.type, changetype: "DELETE" });
        }
        changes.push({ name: v.fqdn, type: input.type, ttl: input.ttl, changetype: "REPLACE", records: next.map((c) => ({ content: c, disabled: false })) });
        await pdns().patchRrsets(`${zone}.`, changes);
        // NOTIFY meteen: de secundaires halen de nieuwe serial binnen seconden op.
        await pdns().notify(`${zone}.`).catch(() => {});
      });
      await log(ctx, z, "record.set", { name: input.name, type: input.type, ttl: input.ttl, values: input.values.length, ...(moving ? { previous: input.previous } : {}) });
      return zoneDetail(await fresh(z.id), role, shared);
    },

    delete: async ({ input, ctx }) => {
      await assertDnsEnabled();
      const { z, role, shared } = await requireZone(ctx, input.zoneId, "records");
      if (!z.verifiedAt) throw new TRPCError({ code: "PRECONDITION_FAILED", message: "DNS_ZONE_UNVERIFIED" });
      const zone = normZone(z.name);
      const fqdn = absName(input.name, zone);
      if (!fqdn) throw recordError("invalid_name");
      if (!canEditRecord(role, zone, input.name, input.type)) throw new TRPCError({ code: "FORBIDDEN", message: "DNS_RECORD_NOT_ALLOWED" });
      await withPdns(async () => {
        const cur = await userContents(z.id, zone, fqdn, input.type);
        const keep = cur.managed.map((m) => m.content);
        if (!cur.user.length) return;
        await pdns().patchRrsets(`${zone}.`, [keep.length ? { name: fqdn, type: input.type, ttl: cur.ttl ?? 60, changetype: "REPLACE", records: keep.map((c) => ({ content: c, disabled: false })) } : { name: fqdn, type: input.type, changetype: "DELETE" }]);
        await pdns().notify(`${zone}.`).catch(() => {});
      });
      await log(ctx, z, "record.delete", { name: input.name, type: input.type });
      return zoneDetail(await fresh(z.id), role, shared);
    },
  },

  members: dnsMembers,
};

// ---------- admin.dnsServer ----------

class PdnsDaemonClient extends DaemonClient {
  enable() {
    return this.request<void>("POST", "/api/pdns/enable", undefined, 600_000);
  }
  disable() {
    return this.request<void>("POST", "/api/pdns/disable", undefined, 180_000);
  }
}

async function localDaemon(): Promise<PdnsDaemonClient> {
  const env = getEnv();
  const [n] = await getDb().select({ id: schema.nodes.id }).from(schema.nodes).where(eq(schema.nodes.isLocal, true));
  return new PdnsDaemonClient({ nodeId: n?.id ?? 0, baseUrl: env.DAEMON_URL, token: env.NODE_TOKEN });
}

export async function dnsServerStatus(): Promise<DnsServerStatus> {
  const enabled = await isDnsEnabled();
  let reachable = false;
  let version: string | null = null;
  let error: string | null = null;
  if (enabled && getEnv().PDNS_API_KEY) {
    try {
      version = (await pdns().server()).version ?? null;
      reachable = true;
    } catch (e) {
      error = (e as Error).message;
    }
  }
  const rows = await getDb().select().from(schema.dnsNameservers).orderBy(...nameserverOrder);
  const [{ n } = { n: 0 }] = (await getDb().execute(sql`select count(*)::int as n from dns_zones`)) as unknown as Array<{ n: number }>;
  return {
    enabled,
    configured: dnsConfigured(),
    reachable,
    version,
    zones: Number(n),
    catalogZone: (await catalogZone()).replace(/\.$/, ""),
    primaryHostname: rows.find((r) => r.role === "primary")?.hostname ?? getEnv().DNS_PRIMARY_HOSTNAME ?? null,
    nameservers: rows.map((r) => ({
      ...toApiNameserver({ hostname: r.hostname, ipv4: r.ipv4, ipv6: r.ipv6, role: r.role as "primary" | "secondary", health: r.health } as Parameters<typeof toApiNameserver>[0]),
      enabled: r.enabled,
      nodeId: r.role === "primary" ? null : r.nodeId,
      lastSeenAt: r.status?.reportedAt ? new Date(r.status.reportedAt) : null,
    })),
    error,
    access: await readDnsAccessSettings(),
  };
}

/** Wacht tot de PowerDNS-API antwoordt (na het starten van de containers). */
async function waitForPdns(ms: number): Promise<void> {
  const deadline = Date.now() + ms;
  for (;;) {
    try {
      await pdns().server();
      return;
    } catch (e) {
      if (Date.now() > deadline) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: `DNS_UNREACHABLE: ${(e as Error).message}` });
      await new Promise((r) => setTimeout(r, 1000));
    }
  }
}

/** Bij de start van het panel (boot) als eigen DNS aan staat: database, primaire, catalog zone. Best effort. */
export async function bootDns(): Promise<void> {
  registerWithNameservers();
  if (!(await isDnsEnabled()) || !dnsConfigured()) {
    // Ook met eigen DNS uit: bestaat de primaire al (er zijn secundaires), dan de env-waarden overnemen zoals afgesproken
    // (een lege IP vullen, of DNS_PRIMARY_OVERRIDE), zodat de secundaires hun configuratie krijgen zodra hij aan gaat.
    const [any] = await getDb().select({ id: schema.dnsNameservers.id }).from(schema.dnsNameservers).limit(1);
    if (any) await ensurePrimaryRow().catch((e) => console.warn(`[dns] primary row: ${(e as Error).message}`));
    return;
  }
  const env = getEnv();
  await ensurePdnsDatabase(env.DATABASE_URL, env.PDNS_DB_PASSWORD!);
  const changed = await ensurePrimaryRow();
  try {
    await ensureCatalogZone();
    if (changed) {
      const { nameserversChanged } = await import("../dns-nameservers");
      await nameserversChanged();
    }
  } catch (e) {
    console.warn(`[dns] PowerDNS not reachable at start: ${(e as Error).message}`);
  }
}

export const dnsServerRouter: Implementation["admin"]["dnsServer"] = {
  status: () => dnsServerStatus(),

  setEnabled: async ({ input, ctx }) => {
    const env = getEnv();
    if (input.enabled) {
      if (!dnsConfigured()) throw new TRPCError({ code: "PRECONDITION_FAILED", message: "DNS_NOT_CONFIGURED" });
      await ensurePdnsDatabase(env.DATABASE_URL, env.PDNS_DB_PASSWORD!);
      try {
        await (await localDaemon()).enable();
      } catch (e) {
        if (e instanceof DaemonHttpError && e.code === "dns_not_configured") throw new TRPCError({ code: "PRECONDITION_FAILED", message: "DNS_NOT_CONFIGURED" });
        if (e instanceof DaemonHttpError && e.code === "port_53_in_use") throw new TRPCError({ code: "PRECONDITION_FAILED", message: "DNS_PORT_IN_USE" });
        throw toTrpcError(e);
      }
      await setDnsEnabled(true);
      await ensurePrimaryRow();
      await waitForPdns(60_000);
      await withPdns(() => ensureCatalogZone());
      await applyTransferAcl().catch(() => {});
      await syncAllZones().catch(() => {});
    } else {
      try {
        await (await localDaemon()).disable();
      } catch (e) {
        throw toTrpcError(e);
      }
      await setDnsEnabled(false);
    }
    await logActivity({ action: input.enabled ? "admin.dns_server.enable" : "admin.dns_server.disable", userId: ctx.session!.userId, metadata: {}, ip: ctx.ip, ctx });
    return dnsServerStatus();
  },

  syncAll: async ({ ctx }) => {
    await assertDnsEnabled();
    const acl = await applyTransferAcl().catch(() => ({ errors: 1 }));
    const r = await syncAllZones();
    await logActivity({ action: "admin.dns_server.sync", userId: ctx.session!.userId, metadata: { ...r }, ip: ctx.ip, ctx });
    return { zones: r.zones, errors: r.errors + (acl.errors ?? 0) };
  },

  nameservers: () => nameserverOverview(),

  setAccess: async ({ input, ctx }) => {
    const prev = await readDnsAccessSettings();
    await writeDnsAccessSettings(input);
    await logActivity({ action: "admin.dns_server.access", userId: ctx.session!.userId, metadata: { from: prev, to: input }, ip: ctx.ip, ctx });
    return dnsServerStatus();
  },

  saveNameservers: async ({ input, ctx }) => {
    const r = await saveNameservers(input);
    if (r.changes.length) await logActivity({ action: "admin.dns_server.nameservers", userId: ctx.session!.userId, metadata: { changes: r.changes, errors: r.overview.errors.length }, ip: ctx.ip, ctx });
    return r.overview;
  },
};
