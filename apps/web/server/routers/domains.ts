/**
 * domains.*: routes via de daemon (PUT/DELETE /api/routes/{host}), DNS-check via 1.1.1.1 en
 * 8.8.8.8. Lezen: elke toegang tot de server; wijzigen en checken: domain.manage.
 */
import type { Ctx, DaemonRoute, DnsCheck, Implementation, SslStatus } from "@panel/api";
import { TRPCError } from "@trpc/server";
import { and, asc, eq, isNull } from "drizzle-orm";
import { logActivity } from "../activity";
import { call, DaemonHttpError, daemonFor, toTrpcError, type NodeRef } from "../daemon";
import { notifySslFailed } from "../monitor";
import { getDb, schema } from "../db";
import { getEnv } from "../env";
import { decrypt } from "../lib/crypto";
import { CloudflareError, setARecord, setSrvRecord, zoneFor } from "../lib/cloudflare";
import { checkDomain, checkMinecraftDomain, type DnsLookup } from "../lib/dns";
import { zonesOrThrow } from "./dns-providers";
import { domainsChanged, httpEntry, httpIp, nodeIp, sslStatuses } from "../relay";
import { fetchServerByUuid, isFullAdmin, requireServer, type ServerAccess, type ServerBundle } from "../servers-data";
import { activationOf, nextCheckAt, scheduleAfterCheck, scheduleVerified, sinceOf } from "../auto-verify";
import { checkOwnership, coveredForOwner, domainVerifyValue, pendingUnder, verificationOf } from "../domain-verify";
import { ownDnsChallenge } from "../dns/acme";
import { dnsTouch, zoneForHostname } from "../dns/zones";
import { checkZone } from "../dns/check";

type DomainRow = typeof schema.domains.$inferSelect;
const ok = { ok: true as const };

const toDomain = (d: DomainRow, serverUuid: string, ownerId: number) => ({
  id: d.id,
  serverUuid,
  hostname: d.hostname,
  protocol: (d.protocol === "minecraft" ? "minecraft" : "http") as "http" | "minecraft",
  targetPort: d.targetPort,
  redirectTo: d.redirectTo,
  wildcard: d.wildcard,
  dnsProviderId: d.dnsProviderId,
  sslStatus: d.sslStatus,
  dnsStatus: d.dnsStatus,
  lastCheckedAt: d.lastCheckedAt,
  verifiedAt: d.verifiedAt,
  verification: verificationOf(d, ownerId),
  readOnly: d.readOnly,
  activation: activationOf(d, (d.verifyCheck as { status?: "ok" | "missing" | "wrong" } | null)?.status),
});

export { toDomain };

async function domainById(ctx: Ctx, id: number, need: "any" | "domain.manage", mutates = false) {
  const [r] = await getDb()
    .select({ d: schema.domains, uuid: schema.servers.uuid })
    .from(schema.domains)
    .innerJoin(schema.servers, eq(schema.servers.id, schema.domains.serverId))
    .where(eq(schema.domains.id, id));
  if (!r) throw new TRPCError({ code: "NOT_FOUND", message: "DOMAIN_NOT_FOUND" });
  return { d: r.d, a: await requireServer(ctx, r.uuid, need, { mutates }) };
}

/** Caddy leidt wildcard af uit de host: `*.<hostname>`. */
export const routeHost = (d: Pick<DomainRow, "hostname" | "wildcard">) => (d.wildcard ? `*.${d.hostname}` : d.hostname);

/** `onNode`: de node waar de route komt als dat (nog) niet die uit de database is (verhuizen). */
export async function routeFor(d: Pick<DomainRow, "hostname" | "targetPort" | "redirectTo" | "wildcard" | "dnsProviderId"> & { readOnly?: boolean }, serverUuid: string, onNode?: { isLocal: boolean }): Promise<DaemonRoute> {
  let dns_challenge: DaemonRoute["dns_challenge"] = null;
  if (d.wildcard) {
    const [p] = d.dnsProviderId ? await getDb().select().from(schema.dnsProviders).where(eq(schema.dnsProviders.id, d.dnsProviderId)) : [];
    if (p) dns_challenge = { provider: "cloudflare", api_token: decrypt(p.apiTokenEnc) };
    else {
      // Eigen DNS (docs/dns.md): de zone staat op de eigen nameservers en is van dezelfde eigenaar → DNS-01 via het panel.
      const [s] = await getDb()
        .select({ ownerId: schema.servers.ownerId, isLocal: schema.nodes.isLocal })
        .from(schema.servers)
        .innerJoin(schema.nodes, eq(schema.nodes.id, schema.servers.nodeId))
        .where(eq(schema.servers.uuid, serverUuid));
      dns_challenge = s ? await ownDnsChallenge(d.hostname, s.ownerId, { isLocal: onNode?.isLocal ?? s.isLocal }) : null;
      if (!dns_challenge) throw new TRPCError({ code: "BAD_REQUEST", message: "WILDCARD_NEEDS_DNS_PROVIDER" });
    }
  }
  return { host: routeHost(d), server_uuid: serverUuid, port: d.targetPort, redirect_to: d.redirectTo, wildcard: d.wildcard, dns_challenge, read_only: !!d.readOnly };
}

/** Namen die applyDns mag aanraken: de hostnaam, `*.hostnaam` (wildcard) en de Minecraft-SRV. */
export function nameAllowed(name: string, d: Pick<DomainRow, "hostname" | "wildcard">, zoneName: string): boolean {
  const inZone = d.hostname === zoneName || d.hostname.endsWith(`.${zoneName}`);
  return inZone && (name === d.hostname || (d.wildcard && name === `*.${d.hostname}`) || name === `_minecraft._tcp.${d.hostname}`);
}

/**
 * IP's: `nodeIp` = het directe IP van de node (gamepoorten, Minecraft A/SRV); `httpIp` = de HTTP(S)-ingang
 * (webdomeinen): het IP van de relay-node als de node via een relay loopt, anders hetzelfde als nodeIp.
 */
export { httpIp, nodeIp, resetNodeIpCache } from "../relay";

export const isMc = (d: Pick<DomainRow, "protocol">) => d.protocol === "minecraft";
const primaryPort = (a: ServerAccess) => a.bundle.allocations[0]?.port ?? null;

/**
 * Poort voor de Minecraft-SRV: die van de server zelf, behalve als het domein een forced host is van de
 * Velocity-proxy waar deze server achter hangt; dan wijst de SRV naar de proxy (zelfde node, dus zelfde IP).
 */
export async function mcPort(d: Pick<DomainRow, "hostname">, a: ServerAccess): Promise<number | null> {
  const [fh] = await getDb()
    .select({ proxyId: schema.networkForcedHosts.proxyServerId })
    .from(schema.networkForcedHosts)
    .where(and(eq(schema.networkForcedHosts.hostname, d.hostname), eq(schema.networkForcedHosts.backendServerId, a.bundle.server.id)));
  if (fh) {
    const [p] = await getDb().select({ port: schema.allocations.port }).from(schema.allocations).where(and(eq(schema.allocations.serverId, fh.proxyId), eq(schema.allocations.isPrimary, true)));
    if (p) return p.port;
  }
  return primaryPort(a);
}

async function runCheck(d: DomainRow, a: ServerAccess): Promise<DnsCheck> {
  // Minecraft gaat direct naar de node; HTTP(S) naar de ingang (relay-node of de node zelf).
  const ip = isMc(d) ? await nodeIp(a.bundle.node) : await httpIp(a.bundle.node);
  const port = isMc(d) ? await mcPort(d, a) : null;
  const r = isMc(d) && port ? await checkMinecraftDomain(d.hostname, ip, port) : await checkDomain(d.hostname, ip);
  const checkedAt = new Date();
  // Eigen DNS: delegatie, serial op alle nameservers en DNSSEC van de zone erbij (docs/dns.md).
  const zone = await zoneForHostname(d.hostname).catch(() => null);
  const ownDns = zone ? await checkZone(zone).catch(() => null) : null;
  const result: DnsCheck = { domainId: d.id, records: r.records, nameservers: r.nameservers, provider: ownDns ? "own" : r.provider, warnings: r.warnings, checkedAt, ownDns };
  await getDb()
    .update(schema.domains)
    .set({ dnsStatus: r.dnsStatus, lastCheck: { ...result, checkedAt: checkedAt.toISOString() }, lastCheckedAt: checkedAt })
    .where(eq(schema.domains.id, d.id));
  return result;
}

export const domains: Implementation["domains"] = {
  list: async ({ input, ctx }) => {
    const a = await requireServer(ctx, input.uuid, "any");
    const db = getDb();
    const rows = await db.select().from(schema.domains).where(eq(schema.domains.serverId, a.bundle.server.id)).orderBy(asc(schema.domains.id));
    // SSL-status live uit de daemon; onbereikbaar → laatst bekende.
    if (rows.some((d) => !isMc(d))) {
      try {
        const routes = await sslStatuses(a.bundle.node, 2000);
        const ssl = new Map(routes.map((r) => [r.host, r.ssl_status as SslStatus]));
        for (const d of rows.filter((d) => !isMc(d) && d.verifiedAt)) {
          const st = ssl.get(routeHost(d));
          if (st && st !== d.sslStatus) {
            const was = d.sslStatus;
            d.sslStatus = st;
            await db.update(schema.domains).set({ sslStatus: st }).where(eq(schema.domains.id, d.id));
            if (st === "failed" && was !== "failed") void notifySslFailed(a.bundle.server.id, d.hostname);
          }
        }
      } catch {
        /* daemon weg: DB-status */
      }
    }
    return rows.map((d) => toDomain(d, input.uuid, a.bundle.server.ownerId));
  },

  add: async ({ input, ctx }) => {
    const a = await requireServer(ctx, input.uuid, "domain.manage", { mutates: true });
    return addDomain(ctx, a, input);
  },

  update: async ({ input, ctx }) => {
    const { d, a } = await domainById(ctx, input.id, "domain.manage", true);
    if (input.redirectTo && input.redirectTo === d.hostname) throw new TRPCError({ code: "BAD_REQUEST", message: "REDIRECT_TO_SELF" });
    if (isMc(d)) throw new TRPCError({ code: "BAD_REQUEST", message: "MINECRAFT_DOMAIN_OPTIONS" });
    if (a.bundle.server.type !== "web" && input.targetPort === null && !input.redirectTo) throw new TRPCError({ code: "BAD_REQUEST", message: "PORT_REQUIRED" });
    const next = { ...d, targetPort: input.targetPort, redirectTo: input.redirectTo };
    // Ongeverifieerd: alleen de DB; de route komt bij domains.verify.
    const route = await routeFor(next, a.bundle.server.uuid);
    const res = d.verifiedAt ? await call(() => daemonFor(a.bundle.node).putRoute(route)) : null;
    const [row] = await getDb()
      .update(schema.domains)
      .set({ targetPort: input.targetPort, redirectTo: input.redirectTo, ...(res?.ssl_status ? { sslStatus: res.ssl_status as SslStatus } : {}) })
      .where(eq(schema.domains.id, d.id))
      .returning();
    await logActivity({ action: "server.domain.update", userId: ctx.session!.userId, serverId: a.bundle.server.id, metadata: { hostname: d.hostname, targetPort: input.targetPort, redirectTo: input.redirectTo }, ip: ctx.ip, ctx });
    return toDomain(row!, a.bundle.server.uuid, a.bundle.server.ownerId);
  },

  remove: async ({ input, ctx }) => {
    const { d, a } = await domainById(ctx, input.id, "domain.manage", true);
    if (!isMc(d) && d.verifiedAt) {
      try {
        await daemonFor(a.bundle.node).deleteRoute(routeHost(d));
      } catch (e) {
        if (!(e instanceof DaemonHttpError && e.status === 404)) throw toTrpcError(e);
      }
    }
    await getDb().delete(schema.domains).where(eq(schema.domains.id, d.id));
    if (!isMc(d) && d.verifiedAt) await domainsChanged(a.bundle.node);
    await logActivity({ action: "server.domain.remove", userId: ctx.session!.userId, serverId: a.bundle.server.id, metadata: { hostname: d.hostname }, ip: ctx.ip, ctx });
    await dnsTouch(d.hostname);
    return ok;
  },

  check: async ({ input, ctx }) => {
    const { d, a } = await domainById(ctx, input.id, "domain.manage");
    return runCheck(d, a);
  },

  lastCheck: async ({ input, ctx }) => {
    const { d } = await domainById(ctx, input.id, "any");
    if (!d.lastCheck) return null;
    const c = d.lastCheck as DnsCheck & { checkedAt: string; ownDns?: (NonNullable<DnsCheck["ownDns"]> & { checkedAt: string }) | null };
    return { ...c, checkedAt: new Date(c.checkedAt), ownDns: c.ownDns ? { ...c.ownDns, checkedAt: new Date(c.ownDns.checkedAt) } : null };
  },

  /** Zet A-records (zonder proxy) via de gekoppelde Cloudflare-provider en checkt daarna. */
  applyDns: async ({ input, ctx }) => {
    const { d, a } = await domainById(ctx, input.id, "domain.manage", true);
    if (!d.dnsProviderId) throw new TRPCError({ code: "PRECONDITION_FAILED", message: "NO_DNS_PROVIDER" });
    if (!d.verifiedAt) throw new TRPCError({ code: "PRECONDITION_FAILED", message: "DOMAIN_UNVERIFIED" });
    // Een provider is alleen door een admin te koppelen (zie `add`); dit is een tweede slot voor
    // rijen die op een andere manier een provider kregen. Niet-admins mogen alleen met een
    // door een admin gekoppelde provider werken, en nooit voor de panel-/node-domeinen.
    const env = getEnv();
    if (!isFullAdmin(ctx) && [env.PANEL_DOMAIN, env.NODE_DOMAIN].some((x) => x && (d.hostname === x || d.hostname.endsWith(`.${x}`)))) {
      throw new TRPCError({ code: "FORBIDDEN", message: "DNS_RESERVED_HOSTNAME" });
    }
    const [p] = await getDb().select().from(schema.dnsProviders).where(eq(schema.dnsProviders.id, d.dnsProviderId));
    if (!p) throw new TRPCError({ code: "PRECONDITION_FAILED", message: "NO_DNS_PROVIDER" });
    const token = decrypt(p.apiTokenEnc);
    let zone = zoneFor(p.zones, d.hostname);
    if (!zone) {
      const zones = await zonesOrThrow(token);
      await getDb().update(schema.dnsProviders).set({ zones }).where(eq(schema.dnsProviders.id, p.id));
      zone = zoneFor(zones, d.hostname);
    }
    if (!zone) throw new TRPCError({ code: "PRECONDITION_FAILED", message: "ZONE_NOT_FOUND" });
    const ip = isMc(d) ? await nodeIp(a.bundle.node) : await httpIp(a.bundle.node);
    const names = d.wildcard ? [d.hostname, `*.${d.hostname}`] : [d.hostname];
    const srvName = `_minecraft._tcp.${d.hostname}`;
    // Alleen records met precies deze namen, in een zone die de hostnaam bevat.
    for (const n of [...names, srvName]) if (!nameAllowed(n, d, zone.name)) throw new TRPCError({ code: "FORBIDDEN", message: "DNS_NAME_NOT_ALLOWED" });
    const changes: Record<string, unknown> = {};
    try {
      for (const n of names) changes[n] = await setARecord(token, zone.id, n, ip);
      const port = isMc(d) ? await mcPort(d, a) : null;
      if (isMc(d) && port) changes[srvName] = await setSrvRecord(token, zone.id, srvName, port, d.hostname);
    } catch (e) {
      if (e instanceof CloudflareError) throw new TRPCError({ code: "BAD_GATEWAY", message: `CLOUDFLARE_ERROR: ${e.message}` });
      throw e;
    }
    await logActivity({ action: "server.domain.apply_dns", userId: ctx.session!.userId, serverId: a.bundle.server.id, metadata: { hostname: d.hostname, zone: zone.name, ip, changes }, ip: ctx.ip, ctx });
    return runCheck(d, a);
  },

  target: async ({ input, ctx }) => {
    const a = await requireServer(ctx, input.uuid, "any");
    // Websites/HTTP-domeinen: de HTTP(S)-ingang (bij een relay het IP van de relay-node); Minecraft direct.
    const entry = await httpEntry(a.bundle.node);
    const ip = await httpIp(a.bundle.node);
    if (entry.id === a.bundle.node.id) return { ip, nodeFqdn: a.bundle.node.fqdn };
    return { ip, nodeFqdn: a.bundle.node.fqdn, gameIp: await nodeIp(a.bundle.node).catch(() => undefined), relayFqdn: entry.fqdn };
  },

  // ---- domeinverificatie ----

  verify: async ({ input, ctx }) => {
    const { d, a } = await domainById(ctx, input.id, "domain.manage", true);
    const ownerId = a.bundle.server.ownerId;
    if (input.force && !isFullAdmin(ctx)) throw new TRPCError({ code: "FORBIDDEN", message: "ADMIN_ONLY" });
    if (d.verifiedAt) return toDomain(d, a.bundle.server.uuid, ownerId);
    await verifyWebDomain(d, a.bundle, { force: input.force, userId: ctx.session!.userId, ctx });
    const [cur] = await getDb().select().from(schema.domains).where(eq(schema.domains.id, d.id));
    return toDomain(cur!, a.bundle.server.uuid, ownerId);
  },

  verificationValue: async ({ input, ctx }) => {
    const a = await requireServer(ctx, input.uuid, "domain.manage");
    return { value: domainVerifyValue(a.bundle.server.ownerId) };
  },
};

export interface WebVerifyOpts {
  /** Admin: zonder bewijs. */
  force?: boolean;
  /** Wie het deed (null = de automatische taak). */
  userId: number | null;
  ctx?: Ctx;
  /** Door de taak (./auto-verify.ts): geen log bij een mislukte controle, fouten gooien als gewone Error. */
  auto?: boolean;
  lookup?: DnsLookup;
  now?: Date;
}

/**
 * Wat "Nu controleren" doet, ook voor de automatische taak: bewijs zoeken (admin-force, een geverifieerde bovenliggende
 * naam van dezelfde eigenaar, of het TXT-record), dan dit domein en de ongeverifieerde hostnamen eronder op dezelfde
 * server verifiëren (alleen rijen met `verified_at is null`, dus idempotent als knop en taak tegelijk lopen), routes
 * (certificaat), relay, eigen DNS en het activiteitenlog. `verified` = deze aanroep heeft dit domein geverifieerd.
 */
export async function verifyWebDomain(d: DomainRow, bundle: ServerBundle, o: WebVerifyOpts): Promise<{ verified: boolean; status: "ok" | "missing" | "wrong" }> {
  const ownerId = bundle.server.ownerId;
  const now = o.now ?? new Date();
  const db = getDb();
  const covered = !!o.force || (await coveredForOwner(ownerId, d.hostname));
  const c = covered ? { status: "ok" as const, actual: [], checkedAt: now.toISOString() } : await checkOwnership(d.hostname, ownerId, o.lookup);
  if (c.status !== "ok") {
    await db
      .update(schema.domains)
      .set({ verifyCheck: c, ...scheduleAfterCheck(d, now, !o.auto) })
      .where(and(eq(schema.domains.id, d.id), isNull(schema.domains.verifiedAt)));
    if (!o.auto) await logActivity({ action: "server.domain.verify", userId: o.userId, serverId: bundle.server.id, metadata: { hostname: d.hostname, status: c.status }, ip: o.ctx?.ip ?? null, ctx: o.ctx });
    return { verified: false, status: c.status };
  }
  // Dit domein plus de ongeverifieerde hostnamen eronder op dezelfde server (www, subdomeinen). Hostnamen op andere
  // servers van de eigenaar zijn daarna gedekt (coveredForOwner) en slagen bij hun eigen controle zonder record.
  const rows = (await pendingUnder(ownerId, d.hostname)).filter((r) => r.d.serverId === d.serverId);
  const done: string[] = [];
  let routed = false;
  for (const { d: r } of rows) {
    const [upd] = await db
      .update(schema.domains)
      .set({ verifiedAt: now, verifyCheck: c, ...scheduleVerified(now) })
      .where(and(eq(schema.domains.id, r.id), isNull(schema.domains.verifiedAt)))
      .returning();
    if (!upd) continue;
    if (!isMc(upd)) {
      // Nu pas de route (en dus het certificaat). Mislukt het, dan terug naar ongeverifieerd zodat verify opnieuw kan.
      try {
        const res = await daemonFor(bundle.node).putRoute(await routeFor(upd, bundle.server.uuid));
        if (res?.ssl_status) await db.update(schema.domains).set({ sslStatus: res.ssl_status as SslStatus }).where(eq(schema.domains.id, upd.id));
        routed = true;
      } catch (e) {
        await db.update(schema.domains).set({ verifiedAt: null, autoVerifyNextAt: nextCheckAt(sinceOf(upd), now) }).where(eq(schema.domains.id, upd.id));
        if (upd.id === d.id) throw o.auto ? e : toTrpcError(e);
        continue;
      }
    }
    done.push(upd.hostname);
  }
  if (routed) await domainsChanged(bundle.node);
  if (!done.length) return { verified: false, status: "ok" }; // een andere aanroep was eerder
  await logActivity({
    action: "server.domain.verify",
    userId: o.userId,
    serverId: bundle.server.id,
    metadata: { hostname: d.hostname, status: "ok", forced: !!o.force, covered, verified: done, ...(o.auto ? { auto: true } : {}) },
    ip: o.ctx?.ip ?? null,
    ctx: o.ctx,
  });
  await dnsTouch(d.hostname);
  return { verified: done.includes(d.hostname), status: "ok" };
}

/** Automatische taak: één webdomein controleren zoals de knop. */
export async function autoVerifyWebDomain(id: number, o: { now: Date; lookup?: DnsLookup }): Promise<{ verified: boolean; uuid: string | null }> {
  const [r] = await getDb()
    .select({ d: schema.domains, uuid: schema.servers.uuid })
    .from(schema.domains)
    .innerJoin(schema.servers, eq(schema.servers.id, schema.domains.serverId))
    .where(eq(schema.domains.id, id));
  if (!r || r.d.verifiedAt) return { verified: false, uuid: r?.uuid ?? null };
  const bundle = await fetchServerByUuid(r.uuid);
  if (!bundle) return { verified: false, uuid: null };
  const res = await verifyWebDomain(r.d, bundle, { userId: null, auto: true, lookup: o.lookup, now: o.now });
  return { verified: res.verified, uuid: r.uuid };
}

/** Bij het verwijderen van een server: alle routes weg (best effort). */
export async function removeServerRoutes(serverId: number, node: NodeRef): Promise<void> {
  const rows = await getDb().select().from(schema.domains).where(eq(schema.domains.serverId, serverId));
  for (const d of rows.filter((d) => !isMc(d) && d.verifiedAt)) await daemonFor(node).deleteRoute(routeHost(d)).catch(() => {});
  // De rijen gaan daarna weg met de server; de relay haalt de nieuwe set zelf binnen een minuut op.
  if (rows.some((d) => !isMc(d))) void domainsChanged(node).catch(() => {});
}

/**
 * Domein toevoegen voor een server waarvoor `domain.manage` al gecontroleerd is (ook gebruikt door BlueMap,
 * met `readOnly`). Zelfde regels als domains.add: domeinen toegestaan, verificatie, bezette namen.
 */
export async function addDomain(
  ctx: Ctx,
  a: ServerAccess,
  input: { uuid: string; hostname: string; protocol: "http" | "minecraft"; targetPort: number | null; redirectTo: string | null; wildcard: boolean; dnsProviderId: number | null },
  opts: { readOnly?: boolean } = {},
) {
  const isWeb = a.bundle.server.type === "web";
  if (!a.bundle.node.supportsDomains) throw new TRPCError({ code: "FORBIDDEN", message: "NODE_HAS_NO_DOMAINS" });
  if (isWeb && input.protocol !== "http") throw new TRPCError({ code: "BAD_REQUEST", message: "PROTOCOL_NOT_ALLOWED" });
  if (!isWeb && !a.bundle.server.domainsAllowed) throw new TRPCError({ code: "FORBIDDEN", message: "DOMAINS_NOT_ALLOWED" });
  const mc = input.protocol === "minecraft";
  if (mc) {
    if (input.targetPort !== null || input.redirectTo || input.wildcard || input.hostname.startsWith("*.")) throw new TRPCError({ code: "BAD_REQUEST", message: "MINECRAFT_DOMAIN_OPTIONS" });
    if (primaryPort(a) === null) throw new TRPCError({ code: "PRECONDITION_FAILED", message: "NO_ALLOCATION" });
    const [existing] = await getDb().select({ id: schema.domains.id }).from(schema.domains).where(and(eq(schema.domains.serverId, a.bundle.server.id), eq(schema.domains.protocol, "minecraft")));
    if (existing) throw new TRPCError({ code: "CONFLICT", message: "MINECRAFT_DOMAIN_EXISTS" });
  } else if (!isWeb && input.targetPort === null && !input.redirectTo) {
    throw new TRPCError({ code: "BAD_REQUEST", message: "PORT_REQUIRED" });
  }
  // "*.x" als hostnaam betekent wildcard op x; opgeslagen zonder "*.".
  const wildcard = input.wildcard || input.hostname.startsWith("*.");
  const hostname = input.hostname.toLowerCase().replace(/^\*\./, "");
  // DNS-providers (het Cloudflare-token van de beheerder) mag alleen een volledige admin koppelen.
  if (input.dnsProviderId && !isFullAdmin(ctx)) throw new TRPCError({ code: "FORBIDDEN", message: "DNS_PROVIDER_ADMIN_ONLY" });
  if (input.dnsProviderId) {
    const [p] = await getDb().select({ id: schema.dnsProviders.id }).from(schema.dnsProviders).where(eq(schema.dnsProviders.id, input.dnsProviderId));
    if (!p) throw new TRPCError({ code: "NOT_FOUND", message: "DNS_PROVIDER_NOT_FOUND" });
  }
  if (input.redirectTo && input.redirectTo === hostname) throw new TRPCError({ code: "BAD_REQUEST", message: "REDIRECT_TO_SELF" });
  // Domeinverificatie: admin vertrouwd; anders al gedekt door een geverifieerde naam van dezelfde eigenaar, of het
  // TXT-record staat er al (de waarde is vooraf op te vragen met verificationValue).
  const ownerId = a.bundle.server.ownerId;
  let verified = isFullAdmin(ctx) || (await coveredForOwner(ownerId, hostname));
  const check = verified ? null : await checkOwnership(hostname, ownerId);
  if (check?.status === "ok") verified = true;
  const [dup] = await getDb()
    .select({ id: schema.domains.id, verifiedAt: schema.domains.verifiedAt, ownerId: schema.servers.ownerId, serverId: schema.servers.id })
    .from(schema.domains)
    .innerJoin(schema.servers, eq(schema.servers.id, schema.domains.serverId))
    .where(eq(schema.domains.hostname, hostname));
  let takenOver: number | null = null;
  if (dup) {
    // Een geverifieerde claim, of een eigen: bezet. Een ongeverifieerde claim van een ander wijkt voor wie het bewijs levert.
    if (dup.verifiedAt || dup.ownerId === ownerId) throw new TRPCError({ code: "CONFLICT", message: "DOMAIN_TAKEN" });
    if (!verified) throw new TRPCError({ code: "CONFLICT", message: "DOMAIN_TAKEN" });
    takenOver = dup.serverId;
    await getDb().delete(schema.domains).where(and(eq(schema.domains.id, dup.id), isNull(schema.domains.verifiedAt)));
  }
  const fields = { hostname, protocol: input.protocol, targetPort: input.targetPort, redirectTo: input.redirectTo, wildcard, dnsProviderId: input.dnsProviderId, readOnly: !!opts.readOnly };
  // Minecraft: geen Caddy-route, alleen DNS (A + SRV). Ongeverifieerd: nog niets bij de daemon.
  const route = mc ? null : await routeFor(fields, input.uuid); // valideert ook (wildcard zonder provider)
  const res = route && verified ? await call(() => daemonFor(a.bundle.node).putRoute(route)) : null;
  const [row] = await getDb()
    .insert(schema.domains)
    .values({ serverId: a.bundle.server.id, ...fields, sslStatus: (res?.ssl_status as SslStatus) ?? "pending", verifiedAt: verified ? new Date() : null, verifyCheck: check, autoVerifyLastAt: check ? new Date() : null })
    .returning();
  // Loopt de node via een relay, dan moet die de nieuwe hostnaam doorsturen (en het certificaat halen).
  if (!mc && verified) await domainsChanged(a.bundle.node);
  await logActivity({ action: "server.domain.add", userId: ctx.session!.userId, serverId: a.bundle.server.id, metadata: { hostname, redirectTo: input.redirectTo, protocol: input.protocol, verified, ...(takenOver ? { takenOverFromServerId: takenOver } : {}) }, ip: ctx.ip, ctx });
  // Eigen DNS: A/AAAA (en SRV) van dit domein meteen in de zone.
  await dnsTouch(hostname);
  return toDomain(row!, input.uuid, ownerId);
}
