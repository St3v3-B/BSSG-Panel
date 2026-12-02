/** Servers ophalen met alles wat ServerSummary/ServerDetail nodig heeft, plus rechten. */
import { ALL_PERMISSIONS, type ImageUpdateInfo, type Ctx, type Permission, type ServerDetail, type ServerNetwork, type ServerStatus, type ServerSummary, type UserPublic } from "@panel/api";
import { TRPCError } from "@trpc/server";
import { and, asc, desc, eq, inArray, ne, type SQL } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { apiKeyOf, keyAllowsServer } from "./apikey";
import { getDb, schema } from "./db";
import { maintenanceOut } from "./node-maintenance";
import { getNodesLive, resolveStatus } from "./node-cache";
import { closedPortsOf } from "./port-check-cache";
import { getImageUpdateSettings } from "./settings";
import { mapServerPorts, templateSleepCapable } from "./spec";

type UserRow = typeof schema.users.$inferSelect;

export function userPublic(u: Pick<UserRow, "id" | "discordId" | "name" | "avatarUrl">): UserPublic {
  return { id: u.id, discordId: u.discordId ?? "000000000000000", name: u.name, avatarUrl: u.avatarUrl };
}

const owner = alias(schema.users, "owner");

export async function fetchServers(where: SQL | undefined, opts: { orderBy?: "name" | "id_desc"; limit?: number } = {}) {
  const db = getDb();
  let q = db
    .select({ server: schema.servers, owner, node: schema.nodes })
    .from(schema.servers)
    .innerJoin(owner, eq(owner.id, schema.servers.ownerId))
    .innerJoin(schema.nodes, eq(schema.nodes.id, schema.servers.nodeId))
    .where(where)
    .$dynamic();
  q = opts.orderBy === "id_desc" ? q.orderBy(desc(schema.servers.id)) : q.orderBy(asc(schema.servers.name), asc(schema.servers.id));
  if (opts.limit) q = q.limit(opts.limit);
  const base = await q;
  // Templates apart (één keer per template, niet per server meegejoind): een template is ~10 KB (YAML, installscript,
  // variabelen), dus bij honderden servers scheelt dat megabytes per lijst. servers.template_id is NOT NULL met FK.
  const tplIds = [...new Set(base.map((r) => r.server.templateId))];
  const tpls = tplIds.length ? await db.select().from(schema.templates).where(inArray(schema.templates.id, tplIds)) : [];
  const tplBy = new Map(tpls.map((t) => [t.id, t]));
  const rows = base.filter((r) => tplBy.has(r.server.templateId)).map((r) => ({ ...r, template: tplBy.get(r.server.templateId)! }));
  const ids = rows.map((r) => r.server.id);
  const allocs = ids.length
    ? await db.select().from(schema.allocations).where(inArray(schema.allocations.serverId, ids)).orderBy(asc(schema.allocations.port))
    : [];
  const doms = ids.length
    ? await db.select({ serverId: schema.domains.serverId, hostname: schema.domains.hostname, verifiedAt: schema.domains.verifiedAt, protocol: schema.domains.protocol }).from(schema.domains).where(inArray(schema.domains.serverId, ids)).orderBy(asc(schema.domains.id))
    : [];
  // Pakket (abonnement dat nog loopt) per server, voor de markering in Mijn servers.
  const plansOf = ids.length
    ? await db
        .select({ serverId: schema.subscriptionServers.serverId, subscriptionId: schema.subscriptions.id, name: schema.plans.name })
        .from(schema.subscriptionServers)
        .innerJoin(schema.subscriptions, eq(schema.subscriptions.id, schema.subscriptionServers.subscriptionId))
        .innerJoin(schema.plans, eq(schema.plans.id, schema.subscriptions.planId))
        .where(and(inArray(schema.subscriptionServers.serverId, ids), ne(schema.subscriptions.status, "canceled")))
    : [];
  const planBy = new Map(plansOf.map((p) => [p.serverId!, { subscriptionId: p.subscriptionId, name: p.name }]));
  const defaultImagePolicy = (await getImageUpdateSettings()).defaultPolicy;
  // Eén keer groeperen (niet per server de hele lijst filteren: dat is kwadratisch bij honderden servers).
  const allocsBy = new Map<number, typeof allocs>();
  for (const a of allocs) if (a.serverId !== null) (allocsBy.get(a.serverId) ?? allocsBy.set(a.serverId, []).get(a.serverId)!).push(a);
  const domsBy = new Map<number, string[]>();
  for (const d of doms) if (d.serverId !== null) (domsBy.get(d.serverId) ?? domsBy.set(d.serverId, []).get(d.serverId)!).push(d.hostname);
  // HTTP-domeinen die nog op hun verificatie wachten (indicator op "Mijn servers").
  const pendingBy = new Map<number, string[]>();
  for (const d of doms) if (d.serverId !== null && !d.verifiedAt && d.protocol !== "minecraft") (pendingBy.get(d.serverId) ?? pendingBy.set(d.serverId, []).get(d.serverId)!).push(d.hostname);
  return rows.map((r) => ({
    ...r,
    defaultImagePolicy,
    allocations: (allocsBy.get(r.server.id) ?? []).sort((a, b) => Number(b.isPrimary) - Number(a.isPrimary) || a.port - b.port),
    domains: domsBy.get(r.server.id) ?? [],
    pendingDomains: pendingBy.get(r.server.id) ?? [],
    plan: planBy.get(r.server.id) ?? null,
  }));
}

export type ServerBundle = Awaited<ReturnType<typeof fetchServers>>[number];

export async function fetchServerByUuid(uuid: string): Promise<ServerBundle | null> {
  const [b] = await fetchServers(eq(schema.servers.uuid, uuid));
  return b ?? null;
}

export const autoRestartOf = (s: ServerBundle["server"]) => ({ enabled: s.autoRestart, max: s.autoRestartMax });
export const sleepOf = (s: ServerBundle["server"]) => ({ enabled: s.sleepEnabled, idleMinutes: s.sleepIdleMinutes, name: s.name });

export function limitsOf(s: ServerBundle["server"]) {
  return { cpuPct: s.cpuPct, ramMb: s.ramMb, swapMb: s.swapMb, diskMb: s.diskMb };
}

export const imagePolicyOf = (s: ServerBundle["server"]) =>
  s.imageUpdatePolicy === "auto" || s.imageUpdatePolicy === "notify" || s.imageUpdatePolicy === "off" ? s.imageUpdatePolicy : null;

export function imageInfo(b: ServerBundle): ImageUpdateInfo {
  const s = b.server;
  const policy = imagePolicyOf(s);
  return {
    policy,
    effectivePolicy: policy ?? b.defaultImagePolicy,
    available: s.imageUpdateAvailable,
    reinstallRequired: s.imageReinstallRequired,
    checkedAt: s.imageCheckedAt,
  };
}

export function toSummary(b: ServerBundle, viewerId: number, status?: ServerStatus, lastSeenAt?: Date | null): ServerSummary {
  const primary = b.allocations[0];
  return {
    uuid: b.server.uuid,
    shortId: b.server.uuid.slice(0, 8),
    name: b.server.name,
    type: b.server.type,
    status: status ?? b.server.status,
    templateName: b.template.name,
    templateSlug: b.template.slug,
    nodeName: b.node.name,
    primaryAddress: b.server.type === "web" ? (b.domains[0] ?? null) : primary ? `${primary.ip}:${primary.port}` : null,
    limits: limitsOf(b.server),
    isOwner: b.server.ownerId === viewerId,
    owner: userPublic(b.owner),
    suspended: b.server.suspendedAt ? { reason: b.server.suspendedReason, at: b.server.suspendedAt } : null,
    imageUpdate: imageInfo(b),
    lastSeenAt: lastSeenAt ?? null,
    maintenance: maintenanceOut(b.node.maintenance),
    pendingDomains: b.pendingDomains,
    plan: b.plan,
    closedPorts: closedPortsOf(b.server.uuid),
  };
}

/** SFTP-gebruikersnaam `<naam>.<shortId>`; de naam in kleine letters zonder rare tekens. */
export function sftpUsername(name: string | null, discordId: string | null, uuid: string): string {
  const base = (name ?? discordId ?? "user").toLowerCase().replace(/[^a-z0-9_-]+/g, "").slice(0, 32) || (discordId ?? "user");
  return `${base}.${uuid.slice(0, 8)}`;
}

export function toDetail(
  b: ServerBundle,
  viewer: { id: number; name: string | null; discordId: string | null },
  permissions: Permission[],
  storedVariables: Record<string, string>,
  live?: { status?: ServerStatus; installedAt?: Date | null; lastSeenAt?: Date | null },
  network?: ServerNetwork,
  terminalGlobal = true,
): ServerDetail {
  const ports = mapServerPorts(b.template, b.allocations);
  return {
    ...toSummary(b, viewer.id, live?.status, live?.lastSeenAt),
    permissions,
    allocations: b.allocations.map((a, i) => {
      // Protocol en rol zoals de template de poort beschrijft (zelfde koppeling als in de ServerSpec).
      const m = ports.allocations.find((p) => p.ip === a.ip && p.port === a.port);
      return { id: a.id, nodeId: a.nodeId, ip: a.ip, port: a.port, serverUuid: b.server.uuid, primary: i === 0, role: a.id === b.server.bedrockAllocationId ? "bedrock" as const : "game" as const, protocol: m?.protocol ?? a.protocol, label: m?.name ?? null };
    }),
    variables: b.template.variables.map((v) => ({
      key: v.key,
      name: v.name,
      description: v.description ?? null,
      value: storedVariables[v.key] ?? v.default,
      default: v.default,
      userEditable: v.user_editable,
      pattern: v.pattern ?? null,
    })),
    node: { id: b.node.id, name: b.node.name, fqdn: b.node.fqdn, supportsDomains: b.node.supportsDomains },
    sftp: { host: b.node.fqdn, port: b.node.sftpPort, username: sftpUsername(viewer.name, viewer.discordId, b.server.uuid) },
    domainsAllowed: b.server.type === "web" || (b.server.domainsAllowed && b.node.supportsDomains),
    sleep: { supported: templateSleepCapable(b.template), enabled: b.server.sleepEnabled, idleMinutes: b.server.sleepIdleMinutes },
    network: network ?? { role: "none", members: [], proxy: null, connectAddress: null, forcedHosts: [], forcedHostSuggestions: [] },
    terminal: { enabled: terminalGlobal && b.server.terminalAllowed && !b.server.suspendedAt, serverAllowed: b.server.terminalAllowed, globalEnabled: terminalGlobal },
    installedAt: live?.installedAt !== undefined ? live.installedAt : b.server.installedAt,
    createdAt: b.server.createdAt,
  };
}

export async function serverVariables(serverId: number): Promise<Record<string, string>> {
  const rows = await getDb().select().from(schema.serverVariables).where(eq(schema.serverVariables.serverId, serverId));
  return Object.fromEntries(rows.map((r) => [r.key, r.value]));
}

// ---------- rechten ----------

/** Volledige admin: in admin_discord_ids én TOTP aan én geverifieerd (zoals het admin-niveau). */
export function isFullAdmin(ctx: Ctx): boolean {
  const s = ctx.session;
  return !!s && s.isAdmin && s.totpEnabled && s.totpVerified;
}

/** Centrale controle voor opgeschorte servers: FORBIDDEN `SUSPENDED` tenzij volledige admin. */
export function isSuspendedFor(ctx: Ctx, bundle: ServerBundle): boolean {
  return !!bundle.server.suspendedAt && !isFullAdmin(ctx);
}
export function assertNotSuspended(ctx: Ctx, bundle: ServerBundle): void {
  if (isSuspendedFor(ctx, bundle)) {
    // Opgeschort door de facturatie: een eigen melding (betalen of opnieuw afsluiten helpt).
    const r = bundle.server.suspendedReason;
    throw new TRPCError({ code: "FORBIDDEN", message: r === "BILLING_UNPAID" || r === "BILLING_OVERDUE" || r === "SUBSCRIPTION_ENDED" ? `SUSPENDED_${r}` : "SUSPENDED" });
  }
}

export interface ServerAccess {
  bundle: ServerBundle;
  isOwner: boolean;
  /** Eigenaar of volledige admin: mag eigenaarsacties. */
  canManage: boolean;
  isSubuser: boolean;
  permissions: Permission[];
}

export async function accessFor(ctx: Ctx, bundle: ServerBundle): Promise<ServerAccess> {
  const a = await baseAccess(ctx, bundle);
  const key = apiKeyOf(ctx);
  if (!key || (!a.canManage && !a.isSubuser)) return a;
  // Sleutel beperkt tot andere servers: alsof de gebruiker er geen toegang toe heeft.
  if (!keyAllowsServer(ctx, bundle.server.id)) return { ...a, canManage: false, isSubuser: false, permissions: [] };
  // API-sleutel: geen eigenaarsacties, rechten = doorsnede van sleutel en gebruiker.
  return { ...a, canManage: false, isSubuser: true, permissions: a.permissions.filter((p) => key.permissions.includes(p)) };
}

async function baseAccess(ctx: Ctx, bundle: ServerBundle): Promise<ServerAccess> {
  const uid = ctx.session!.userId;
  const isOwner = bundle.server.ownerId === uid;
  if (isOwner || isFullAdmin(ctx)) return { bundle, isOwner, canManage: true, isSubuser: false, permissions: [...ALL_PERMISSIONS] };
  const [sub] = await getDb()
    .select({ permissions: schema.subusers.permissions })
    .from(schema.subusers)
    .where(and(eq(schema.subusers.serverId, bundle.server.id), eq(schema.subusers.userId, uid)));
  const perms = (sub?.permissions ?? []).filter((p): p is Permission => (ALL_PERMISSIONS as readonly string[]).includes(p));
  return { bundle, isOwner, canManage: false, isSubuser: !!sub, permissions: perms };
}

/**
 * Server opzoeken en recht controleren.
 * - `"any"`: eigenaar, admin of subuser (met welk recht dan ook)
 * - `"owner"`: eigenaar of admin
 * - een Permission: dat recht
 * Bestaat niet → NOT_FOUND; geen toegang → FORBIDDEN.
 */
export async function requireServer(ctx: Ctx, uuid: string, need: Permission | "any" | "owner", opts: { mutates?: boolean } = {}): Promise<ServerAccess> {
  const bundle = await fetchServerByUuid(uuid);
  if (!bundle) throw new TRPCError({ code: "NOT_FOUND", message: "SERVER_NOT_FOUND" });
  const a = await accessFor(ctx, bundle);
  if (!a.canManage && !a.isSubuser) throw new TRPCError({ code: "FORBIDDEN", message: "NO_ACCESS" });
  // Opgeschort: wijzigen mag alleen een volledige admin (lezen blijft kunnen).
  if (opts.mutates) assertNotSuspended(ctx, bundle);
  if (need === "any") return a;
  if (need === "owner") {
    if (!a.canManage) throw new TRPCError({ code: "FORBIDDEN", message: "OWNER_ONLY" });
    return a;
  }
  if (!a.permissions.includes(need)) throw new TRPCError({ code: "FORBIDDEN", message: `MISSING_PERMISSION: ${need}` });
  return a;
}

// ---------- live status (uit de cache van de node-monitor, nooit een daemon-aanroep) ----------

export interface LiveView { status: ServerStatus; lastSeenAt: Date | null; installedAt: Date | null }

/** Status per server-uuid uit de cache; node onbekend -> DB-status, node te lang weg -> `unknown`. */
export async function liveViews(rows: ServerBundle[]): Promise<Map<string, LiveView>> {
  const lives = await getNodesLive(rows.map((b) => b.node.id));
  const now = Date.now();
  return new Map(rows.map((b) => [b.server.uuid, resolveStatus(lives.get(b.node.id) ?? null, b.server.uuid, b.server.status, now)]));
}
