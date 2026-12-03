/**
 * Mock-implementatie van het hele contract, in-memory. panel-ui bouwt hiertegen
 * (`pnpm dev` start het panel met PANEL_MOCK=1).
 *
 * De mock doet alsof je ingelogd bent als admin "sanne" met 2FA aan; zet
 * MOCK_ROLE=user, MOCK_ROLE=pending of MOCK_ROLE=anonymous om de andere schermen te zien.
 */
import { TRPCError } from "@trpc/server";
import { ALL_PERMISSIONS } from "../schemas";
import { bedrockPlatform, suggestBackendName } from "../network";
import type * as s from "../schemas";
import type { Implementation, SessionCtx } from "../trpc-builder";
import { contentProfile } from "../content";
import { BLUEMAP_PORT } from "../schemas";
import { defaultLimitsFor } from "../default-limits";
import * as data from "./data";
import { mockHistory, mockSparkline } from "./stats";
import { createNotifyMock } from "./notify";
import { createBillingMock } from "./billing";
import { createPlayersMock } from "./players";
import { createPlayerActivityMock } from "./player-activity";
import { createCloneMock } from "./clone";
import { createHostopsMock } from "./hostops";
import { createDeployMock } from "./deploy";
import { createMailMock } from "./mail";
import { createDnsMock } from "./dns";
import { createPublishMock } from "./publish";
import { createSetupMock } from "./setup";
import { createRealtimeUiMock } from "./realtime-ui";
import { createDisasterRecoveryMock } from "./disaster-recovery";
import { createObservabilityMock } from "./observability";
import { createSystemStatusMock } from "./system-status";

const MOCK_HITS: s.ContentHit[] = [
  { source: "modrinth", projectId: "fabric-api", name: "Fabric API", description: "Core API for Fabric mods", author: "modmuss50", downloads: 100000000, iconUrl: null, url: "https://modrinth.com/mod/fabric-api" },
  { source: "modrinth", projectId: "lithium", name: "Lithium", description: "Server optimisation", author: "jellysquid3", downloads: 50000000, iconUrl: null, url: "https://modrinth.com/mod/lithium" },
  { source: "hangar", projectId: "ViaVersion", name: "ViaVersion", description: "Allow newer clients", author: "ViaVersion", downloads: 9000000, iconUrl: null, url: "https://hangar.papermc.io/ViaVersion/ViaVersion" },
];

export type MockRole = "admin" | "user" | "pending" | "anonymous";

const upnpMock = new Map<number, s.UpnpSettings>();
const upnpMockOf = (id: number): s.NodeUpnpStatus => {
  const settings = upnpMock.get(id) ?? { enabled: false, games: true, sftp: true, web: true, mail: false };
  const on = settings.enabled;
  return {
    supported: true, settings, state: on ? "ok" : "off", error: null, lanIp: on ? "192.168.1.20" : null, gateway: on ? "192.168.1.1" : null, externalIp: on ? "203.0.113.10" : null, doubleNat: false, leftover: 0, checkedAt: on ? new Date() : null,
    ports: on && settings.sftp ? [{ port: 2022, proto: "tcp", kind: "sftp", serverName: null, state: "open", error: null }] : [],
  };
};
/** NPM-instellingen per node in de mock (zonder geheimen). */
const npmMock = new Map<number, NonNullable<s.NodeNpmStatus["settings"]>>();
function npmStatusOf(n: s.Node): s.NodeNpmStatus {
  const settings = npmMock.get(n.id) ?? null;
  return {
    settings,
    report: settings
      ? {
          state: "ok", error: null, version: "2.17.1", proxyHosts: 4, managedHosts: 2, conflicts: [],
          hosts: [{ host: n.fqdn, ssl: "active", error: null }], httpMode: "npm", reportedAt: new Date(),
        }
      : null,
    modeCommand: n.isLocal ? "sudo bash deploy/install.sh --http-mode npm" : `curl -fsSL https://panel.test/join | sudo bash -s -- --http-mode ${settings ? "npm" : "direct"}`,
  };
}

/** Secundaire nameservers in de mock (per node-id). */
const nodeDnsMock = new Map<number, { enabled: boolean; hostname: string; ipv4: string | null; ipv6: string | null; gen: number; rotatedAt: Date }>();
function dnsStatusOf(n: s.Node): s.NodeDnsStatus {
  const r = nodeDnsMock.get(n.id);
  const now = new Date();
  const primary = { id: 1, hostname: "ns1.panel.test", role: "primary" as const, nodeId: 1, nodeName: "node1", ipv4: "192.0.2.1", ipv6: null, enabled: true, health: "ok" as const, reportedAt: null, zones: 3, behind: 0 };
  const secs = [...nodeDnsMock.entries()].map(([id, x]) => ({ id: 10 + id, hostname: x.hostname, role: "secondary" as const, nodeId: id, nodeName: `node${id}`, ipv4: x.ipv4, ipv6: x.ipv6, enabled: x.enabled, health: (x.enabled ? "ok" : "disabled") as s.DnsHealth, reportedAt: x.enabled ? now : null, zones: 3, behind: 0 }));
  const list = [primary, ...secs];
  const on = list.filter((x) => x.enabled);
  const warnings: s.NodeDnsStatus["warnings"] = [];
  if (on.length < 2) warnings.push({ kind: "single_nameserver", message: "Only one nameserver: if it fails, all your domains stop resolving." });
  else if (new Set(on.map((x) => x.ipv4?.split(".").slice(0, 3).join("."))).size === 1) warnings.push({ kind: "same_network", message: "All nameservers are in the same /24 network." });
  const zones = r?.enabled
    ? ["example.test.", "shop.test.", "panel.test."].map((name, i) => ({ name, serial: 2026112900 + i, primarySerial: 2026112900 + i, inSync: true, lastTransferAt: new Date(now.getTime() - 3_600_000), lastRefreshAt: new Date(now.getTime() - 60_000), lagSince: null, error: null }))
    : [];
  return {
    available: !n.isLocal, enabled: r?.enabled ?? false, hostname: r?.hostname ?? null, suggestedHostname: r?.hostname ?? `ns${nodeDnsMock.size + 2}.panel.test`,
    ipv4: r?.ipv4 ?? null, ipv6: r?.ipv6 ?? null, nodeIpv4: "198.51.100.20",
    tsig: r ? { name: `panel-ns-node${n.id}-g${r.gen}.`, algorithm: "hmac-sha256", rotatedAt: r.rotatedAt } : null,
    health: r ? (r.enabled ? "ok" : "disabled") : "disabled",
    report: r?.enabled ? { running: true, error: null, errors: [], reportedAt: now } : null,
    zones, portCheck: null, nsDomain: "panel.test", catalog: "catalog.invalid.", lagMinutes: 15, nameservers: list,
    glue: on.flatMap((x) => [...(x.ipv4 ? [{ hostname: x.hostname, type: "A" as const, value: x.ipv4, auto: false }] : []), ...(x.ipv6 ? [{ hostname: x.hostname, type: "AAAA" as const, value: x.ipv6, auto: false }] : [])]),
    warnings,
  };
}

export function mockSession(role: MockRole = (process.env.MOCK_ROLE as MockRole) || "admin"): SessionCtx | null {
  if (role === "anonymous") return null;
  return {
    sessionId: "mock-session",
    userId: role === "user" ? 2 : 1,
    discordId: role === "user" ? "100000000000000002" : "100000000000000001",
    isAdmin: role === "admin",
    isOwner: role === "admin",
    isEmergency: false,
    blocked: false,
    totpEnabled: role !== "user",
    totpVerified: role === "admin",
  };
}

const ok = { ok: true as const };
// ---- domeinverificatie ----
/** Versie en label zoals een release ze in de image bakt (auth.branding). */
const MOCK_VERSION = "0.9.0";
const MOCK_STAGE = "beta";
const MOCK_VERIFY_VALUE = "bssg-verify=mock-token-0123456789ab";
/** Automatische verificatie: net toegevoegd, gecontroleerd, volgende controle over een minuut. */
const mockPending = (now = new Date()): s.DomainActivation => ({ state: "pending", since: now, lastCheckAt: now, nextCheckAt: new Date(now.getTime() + 60_000), lastResult: "missing", expiresAt: new Date(now.getTime() + 14 * 86_400_000) });
const mockVerification = (hostname: string): s.DomainVerification => ({
  name: `_bssg-verify.${hostname.replace(/^\*\./, "").split(".").slice(-2).join(".")}`,
  value: MOCK_VERIFY_VALUE,
  status: "unchecked",
  actual: [],
  checkedAt: null,
});
const clone = <T>(v: T): T => structuredClone(v);
const notFound = (what: string): never => {
  throw new TRPCError({ code: "NOT_FOUND", message: what });
};

/** Maakt een verse mock met eigen state (handig in tests). */
export function createMock(): Implementation {
  const err = (code: "CONFLICT", message: string): never => {
    throw new TRPCError({ code, message });
  };
  const backupSecurity: s.BackupSecurity = {
    encryptionEnabled: true,
    publicKey: "age1mockpanelkeymockpanelkeymockpanelkeymockpanelkeymockpane",
    keys: [
      { id: 2, publicKey: "age1mockpanelkeymockpanelkeymockpanelkeymockpanelkeymockpane", fingerprint: "4be1c0a9f2d3e871", createdAt: new Date("2026-10-01T09:00:00Z"), retiredAt: null, active: true, backups: 12, mailBackups: 30 },
      { id: 1, publicKey: "age1mockoldkeymockoldkeymockoldkeymockoldkeymockoldkeymockold", fingerprint: "91aa07d34c6e5b20", createdAt: new Date("2026-03-14T09:00:00Z"), retiredAt: new Date("2026-10-01T09:00:00Z"), active: false, backups: 3, mailBackups: 0 },
    ],
    recoveryKey: null,
    verifyIntervalDays: 7,
    verifyLoadDatabases: true,
    resticCheckPercent: 5,
    recentVerifications: [],
    recentMailVerifications: [],
  };
  const mockBackupSettings = new Map<string, s.BackupSettings>();
  const backupSettings = (uuid: string): s.BackupSettings => {
    let v = mockBackupSettings.get(uuid);
    if (!v) mockBackupSettings.set(uuid, (v = { defaultKind: "full", retention: { keepLast: 10, keepDaily: 7, keepWeekly: 4 }, lastPruneAt: null, repositoryCreated: false }));
    return v;
  };
  const db = {
    users: clone(data.users),
    servers: clone(data.servers),
    nodes: clone(data.nodes),
    templates: clone(data.templates),
    allocations: clone(data.allocations),
    portChecks: new Map<string, s.PortCheckResult>(),
    domains: clone(data.domains),
    files: clone(data.files),
    fileContents: clone(data.fileContents),
    backups: clone(data.backups),
    schedules: clone(data.schedules),
    activity: clone(data.activity),
    /** Proxy-uuid → backends (de eerste is de standaardserver); alleen servers met template "Velocity" zijn een proxy. */
    networks: new Map<string, Array<{ serverUuid: string; name: string }>>(),
    /** Proxy-uuid → forced hosts. */
    forcedHosts: new Map<string, s.ForcedHost[]>(),
    content: [] as Array<s.InstalledContent & { serverUuid: string }>,
    countdowns: new Map<string, s.RestartCountdownStatus>(),
    bluemap: new Map<string, number>(),
    curseforgeKey: false,
    /** Rondleiding per gebruiker en deel. */
    tours: new Map<number, Map<s.TourId, s.TourProgress>>(),
    subusers: [] as Array<{ serverUuid: string; userId: number; permissions: s.Permission[]; createdAt: Date }>,
    resourceInvites: [] as Array<{ key: string; invite: s.ResourceInvite }>,
    apiKeys: [] as s.ApiKey[],
    terminalDisabled: new Set<string>(),
    phpSettings: new Map<string, s.PhpSettings>(),
    admins: ["100000000000000001"],
    settings: { panelName: "Harbor Panel", logoUrl: null, accentColor: "#22c55e", defaultLimits: { cpuPct: 200, ramMb: 4096, swapMb: 0, diskMb: 20_000 }, defaultLimitsByType: { game: { cpuPct: 200, ramMb: 4096, swapMb: 0, diskMb: 20_000 }, web: { cpuPct: 50, ramMb: 512, swapMb: 0, diskMb: 5_120 } }, imageUpdates: { defaultPolicy: "notify", windowStart: "04:00", windowEnd: "05:00" }, sleepMotd: { promo: "&e⚡ &fJoin to wake it up &8• &7Hosted on &b&lHarbor Panel", showLogoIcon: true, seedLogoIcon: true }, activityRetentionDays: 90, terminalEnabled: true } as s.Settings,
    totpEnabled: new Map<number, boolean>([[1, true]]),
    /** Backup-login per gebruiker (standaard uit). */
    passwordLogins: new Map<number, { username: string; updatedAt: Date; setByAdmin: boolean }>(),
    /** Passkeys per gebruiker. */
    passkeys: new Map<number, s.Passkey[]>([[1, [{ id: 1, name: "MacBook Touch ID", createdAt: new Date("2026-11-21T10:00:00Z"), lastUsedAt: new Date("2026-11-27T08:30:00Z"), transports: ["internal", "hybrid"], backedUp: true }]]]),
    quotas: new Map<number, s.QuotaInput>([[2, { maxRamMb: 4096, maxDiskMb: 50_000, maxCpuPct: 300, maxServers: 3, maxDatabases: 2, templateIds: null, nodeIds: null, maxPortsPerServer: 2 }]]),
    webhooks: new Map<string, s.WebhookStatus>(),
    notif: new Map<string, s.ServerNotifications>(),
    /** Open uitnodiging per gebruiker (verloopt op). */
    invites: new Map<number, Date>(),
    /** Gebruikers met een tijdelijk wachtwoord. */
    mustChange: new Set<number>(),
    /** users.is_admin (admins zonder Discord-ID). */
    adminFlags: new Set<number>(),
    /** Gebruikers die Discord ontkoppeld (true) of in de mock gekoppeld (false) hebben. */
    discordLink: new Map<number, boolean>(),
    /** Vraag na het inloggen: "Niet meer vragen" en "Later" (deze sessie). */
    promptDismissed: new Set<number>(),
    promptSnoozed: new Set<number>(),
    nextId: 1000,
  };
  const hookStatus = (url: string | null | undefined): s.WebhookStatus => (url ? { set: true, hint: `…${url.slice(-4)}` } : { set: false, hint: null });
  const id = () => ++db.nextId;
  const user = (uid: number) => db.users.find((u) => u.id === uid) ?? notFound("user");
  const srv = (uuid: string) => db.servers.find((x) => x.uuid === uuid) ?? notFound("server");
  const summary = (x: (typeof db.servers)[number], uid: number): s.ServerSummary => {
    const { permissions: _p, allocations: _a, variables: _v, node: _n, sftp: _s, installedAt: _i, createdAt: _c, ownerId, ...rest } = x;
    return { ...rest, isOwner: ownerId === uid };
  };
  const mockBedrock = (uuid: string) => {
    const x = srv(uuid);
    const slug = x.templateSlug;
    const mode = slug === "velocity" ? ("proxy" as const) : ("standalone" as const);
    const a = db.allocations.find((a) => a.serverUuid === uuid && a.role === "bedrock");
    return {
      supported: !!bedrockPlatform(slug),
      mode,
      enabled: !!a,
      address: a ? a.ip : null,
      port: a?.port ?? null,
      allocationId: a?.id ?? null,
      freeAllocations: db.allocations.filter((f) => f.serverUuid === null).map((f) => ({ id: f.id, ip: f.ip, port: f.port })),
    };
  };
  const mockBluemap = (uuid: string): s.BlueMapStatus => {
    const x = srv(uuid);
    const ok = ["paper", "folia", "fabric"].includes(x.templateSlug);
    const dom = db.domains.find((d) => d.id === db.bluemap.get(uuid)) ?? null;
    return { supported: ok, reason: ok ? null : "NOT_SUPPORTED", enabled: db.bluemap.has(uuid), version: db.bluemap.has(uuid) ? "5.4" : null, domain: dom, url: dom?.verifiedAt ? `https://${dom.hostname}/` : null, port: BLUEMAP_PORT };
  };
  /** Nep-installatie: na een paar seconden klaar (gestopt, of gestart als dat gevraagd was). */
  const finishInstall = (x: { status: s.ServerStatus }, start = true) => {
    const t = setTimeout(() => {
      if (x.status === "installing") x.status = start ? "online" : "offline";
    }, Number(process.env.MOCK_INSTALL_MS ?? 6000));
    (t as { unref?: () => void }).unref?.();
  };
  const isMcProxy = (x: (typeof db.servers)[number]) => x.templateName === "Velocity";
  const network = (x: (typeof db.servers)[number]): s.ServerNetwork => {
    if (isMcProxy(x)) {
      const members = (db.networks.get(x.uuid) ?? []).map((m, i) => {
        const b = srv(m.serverUuid);
        return { serverUuid: b.uuid, serverName: b.name, name: m.name, isDefault: i === 0, address: b.primaryAddress };
      });
      const inNet = new Set([x.uuid, ...members.map((m) => m.serverUuid)]);
      const forcedHostSuggestions = db.domains.filter((d) => d.protocol === "minecraft" && inNet.has(d.serverUuid)).map((d) => ({ hostname: d.hostname, serverUuid: d.serverUuid }));
      return { role: "proxy", members, proxy: null, connectAddress: x.primaryAddress, forcedHosts: db.forcedHosts.get(x.uuid) ?? [], forcedHostSuggestions };
    }
    for (const [p, list] of db.networks) if (list.some((m) => m.serverUuid === x.uuid)) return { role: "backend", members: [], proxy: { uuid: p, name: srv(p).name }, connectAddress: null, forcedHosts: [], forcedHostSuggestions: [] };
    return { role: "none", members: [], proxy: null, connectAddress: null, forcedHosts: [], forcedHostSuggestions: [] };
  };
  const detail = (x: (typeof db.servers)[number], uid: number): s.ServerDetail => {
    const { ownerId, ...rest } = x;
    const sub = db.subusers.find((u) => u.serverUuid === x.uuid && u.userId === uid);
    const serverAllowed = !db.terminalDisabled.has(x.uuid);
    const terminal = { serverAllowed, globalEnabled: db.settings.terminalEnabled, enabled: serverAllowed && db.settings.terminalEnabled && !x.suspended };
    return { ...rest, network: network(x), terminal, isOwner: ownerId === uid, permissions: ownerId === uid || uid === 1 ? [...ALL_PERMISSIONS] : (sub?.permissions ?? []) };
  };
  const me = (session: SessionCtx): s.Me => ({
    user: user(session.userId),
    isAdmin: session.isAdmin,
    isOwner: session.isOwner,
    isEmergency: false,
    totpEnabled: session.totpEnabled,
    totpVerified: session.totpVerified,
    passwordChangeRequired: false,
  });
  const uid = (ctx: { session: SessionCtx | null }) => ctx.session!.userId;
  const fakeStats = (x: (typeof db.servers)[number]): s.Stats => ({
    cpuPct: 20 + Math.random() * 60,
    memoryBytes: x.limits.ramMb * 1024 * 1024 * (0.4 + Math.random() * 0.2),
    memoryLimitBytes: x.limits.ramMb * 1024 * 1024,
    networkRxBytes: 1_200_000,
    networkTxBytes: 3_400_000,
    diskBytes: 4_200_000_000,
    diskLimitBytes: x.limits.diskMb * 1024 * 1024,
    uptimeMs: 3_600_000,
  });
  const adminUser = (u: s.UserPublic): s.AdminUser => ({
    ...u,
    blocked: false,
    isAdmin: db.admins.includes(u.discordId) || db.adminFlags.has(u.id),
    totpEnabled: db.totpEnabled.get(u.id) ?? false,
    createdAt: new Date("2026-11-20T09:00:00Z"),
    lastLoginAt: u.name ? new Date("2026-11-26T08:00:00Z") : null,
    serverCount: db.servers.filter((x) => x.ownerId === u.id).length,
    passwordLogin: db.passwordLogins.has(u.id) && !db.invites.has(u.id),
    loginUsername: db.passwordLogins.get(u.id)?.username ?? null,
    hasDiscord: !u.discordId.startsWith("000"),
    passkeyCount: db.passkeys.get(u.id)?.length ?? 0,
    isOwner: u.discordId === "100000000000000001",
    email: null,
    inviteExpiresAt: db.invites.get(u.id) ?? null,
    passwordChangeRequired: db.mustChange.has(u.id),
    dns: dnsMock.users.summary(u.id),
  });
  const mockInvite = (userId: number, emailed: boolean): s.InviteLink => {
    const expiresAt = new Date(Date.now() + 72 * 3_600_000);
    db.invites.set(userId, expiresAt);
    return { url: `http://panel.test/invite/mock-invite-${userId}-abcdefghijklmnop`, expiresAt, emailed, emailError: null };
  };
  const pwStatus = (userId: number): s.PasswordLoginStatus => {
    const p = db.passwordLogins.get(userId);
    return p ? { enabled: true, username: p.username, updatedAt: p.updatedAt, setByAdmin: p.setByAdmin } : { enabled: false, username: null, updatedAt: null, setByAdmin: false };
  };
  const setPw = (userId: number, username: string, setByAdmin: boolean) => {
    if ([...db.passwordLogins].some(([k, v]) => k !== userId && v.username === username)) throw new TRPCError({ code: "CONFLICT", message: "USERNAME_TAKEN" });
    db.passwordLogins.set(userId, { username, updatedAt: new Date(), setByAdmin });
    return pwStatus(userId);
  };
  // ---- inlogmethoden ----
  const discordLinked = (userId: number) => {
    const v = db.discordLink.get(userId);
    return v === undefined ? !user(userId).discordId.startsWith("000") : !v;
  };
  const loginMethods = (userId: number): s.LoginMethods => {
    const linked = discordLinked(userId);
    const password = db.passwordLogins.has(userId);
    const passkeys = db.passkeys.get(userId)?.length ?? 0;
    const discordId = user(userId).discordId;
    const unlinkBlockedBy: s.LoginMethods["discord"]["unlinkBlockedBy"] = !linked
      ? null
      : discordId === "100000000000000001"
        ? "OWNER_DISCORD"
        : !password && passkeys === 0
          ? "LAST_LOGIN_METHOD"
          : null;
    const prompt: s.LoginMethods["prompt"] =
      db.promptDismissed.has(userId) || db.promptSnoozed.has(userId) || (linked && password) ? null : !linked ? "link_discord" : "create_password";
    return {
      discord: { available: true, linked, discordId: linked ? discordId : null, unlinkBlockedBy },
      password: { enabled: password, username: db.passwordLogins.get(userId)?.username ?? null },
      passkeys,
      prompt,
    };
  };
  // ---- passkeys ----
  const pkOptions = (): s.PasskeyOptions => ({ challenge: `mock-${id()}`, rpId: "panel.test", timeout: 300_000, userVerification: "required", allowCredentials: [] });
  const pkList = (userId: number) => db.passkeys.get(userId) ?? [];
  const pkFind = (userId: number, pid: number) => {
    const p = pkList(userId).find((x) => x.id === pid);
    if (!p) throw new TRPCError({ code: "NOT_FOUND", message: "PASSKEY_NOT_FOUND" });
    return p;
  };
  const usageOf = (uid: number): s.QuotaUsage => {
    const own = db.servers.filter((x) => x.ownerId === uid);
    return { ramMb: own.reduce((a, x) => a + x.limits.ramMb, 0), diskMb: own.reduce((a, x) => a + x.limits.diskMb, 0), cpuPct: own.reduce((a, x) => a + x.limits.cpuPct, 0), servers: own.length, databases: 0 };
  };
  const overview = (uid: number): s.QuotaOverview | null => {
    const q = db.quotas.get(uid);
    if (!q) return null;
    return {
      quota: q,
      usage: usageOf(uid),
      templates: db.templates.filter((t) => !q.templateIds || q.templateIds.includes(t.id)).map((t) => ({ id: t.id, slug: t.slug, name: t.name, type: t.type, description: t.description, variables: t.variables.filter((v) => v.userEditable), ports: t.ports, recommended: t.recommended })),
      nodes: db.nodes.filter((n) => !q.nodeIds || q.nodeIds.includes(n.id)).map((n) => ({ id: n.id, name: n.name, supportsDomains: n.supportsDomains })),
    };
  };
  const nodeHealth = (n: s.Node): s.NodeHealth => ({
    nodeId: n.id,
    online: true,
    version: "0.1.0-mock",
    commit: n.isLocal ? "15efeda0b1c2d3e4f5061728394a5b6c7d8e9f01" : "0badc0de",
    outdated: !n.isLocal,
    diskQuotaMode: n.diskQuotaMode,
    cpuCount: 6,
    memoryTotalBytes: 8 * 1024 ** 3,
    memoryUsedBytes: 3.1 * 1024 ** 3,
    diskTotalBytes: 296 * 1024 ** 3,
    diskFreeBytes: 273 * 1024 ** 3,
    serverCount: db.servers.length,
    error: null,
  });
  const dnsCheck = (domainId: number): s.DnsCheck => ({
    domainId,
    records: [
      { type: "A", name: "@", expected: "203.0.113.10", actual: [], status: "missing" },
      { type: "CNAME", name: "www", expected: "harbor-panel.test", actual: [], status: "missing" },
    ],
    nameservers: ["ns1.transip.nl", "ns2.transip.eu"],
    provider: "transip",
    warnings: [],
    checkedAt: new Date(),
  });
  const pageOf = <T>(items: T[], limit: number) => ({ items: items.slice(0, limit), nextCursor: items.length > limit ? String(limit) : null });
  const signed = (path: string) => ({ url: `https://node1.test${path}?token=mock`, expiresAt: new Date(Date.now() + 10 * 60_000) });
  const database = (dbId: number, serverUuid: string, name: string): s.Database => ({
    id: dbId, serverUuid, hostId: 1, hostName: "mariadb", host: "203.0.113.10", port: 3306, name: `s${dbId}_${name}`, username: `u${dbId}_${name}`.slice(0, 32), password: "mock-password", adminerUrl: "https://adminer.test",
  });
  const appJobs: s.AppJob[] = [];
  const mockJob = (uuid: string, appId: string, adminUser: string | null): s.AppJob => {
    const steps = ["download", "verify", "extract", "database", "configure", "finish"].map((key) => ({ key, status: "done" as const }));
    const job: s.AppJob = {
      id: id(), serverUuid: uuid, appId, appName: ({ wordpress: "WordPress", grav: "Grav", nextcloud: "Nextcloud" } as Record<string, string>)[appId] ?? appId, status: "succeeded", steps, errorCode: null, error: null,
      result: { version: "6.8", siteUrl: "https://mock.example.test", adminUrl: "https://mock.example.test/wp-admin/", adminUsername: adminUser, adminPassword: adminUser ? "mock-admin-password" : null, databaseName: "mock_db", notes: [] },
      startedAt: new Date(), finishedAt: new Date(),
    };
    appJobs.unshift(job);
    return job;
  };
  const mockRecoveryCodes = () => Array.from({ length: 10 }, (_, i) => `mock${i}-abcde`);
  let mockSessions: s.SessionInfo[] = [
    { id: "00000000-0000-4000-8000-000000000001", userAgent: "Mozilla/5.0 (X11; Linux x86_64) Firefox/130.0", ip: "203.0.113.5", createdAt: new Date(Date.now() - 86400_000), lastSeenAt: new Date(), current: true },
    { id: "00000000-0000-4000-8000-000000000002", userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0) Safari/604.1", ip: "198.51.100.7", createdAt: new Date(Date.now() - 5 * 86400_000), lastSeenAt: new Date(Date.now() - 3600_000), current: false },
  ];
  const databases: s.Database[] = [database(1, data.servers[2]!.uuid, "wordpress")];
  const nm = createNotifyMock({
    servers: db.servers,
    branding: () => ({ panelName: db.settings.panelName, logoUrl: db.settings.logoUrl, accentColor: db.settings.accentColor, version: MOCK_VERSION, stage: MOCK_STAGE }),
    uid: (ctx) => ctx.session!.userId,
    nextId: id,
  });

  const billing = createBillingMock({
    user,
    id,
    templates: () => db.templates,
    servers: () => db.servers,
    deleteServer: (uuid) => void (db.servers = db.servers.filter((x) => x.uuid !== uuid)),
    createServer: (o) => {
      const t = db.templates.find((x) => x.id === o.templateId) ?? notFound("template");
      const base = db.servers.find((x) => x.type === t.type) ?? db.servers[0]!;
      const uuid = crypto.randomUUID();
      const x = { ...clone(base), uuid, shortId: uuid.slice(0, 8), name: o.name, ownerId: o.ownerId, owner: user(o.ownerId), templateName: t.name, templateSlug: t.slug, status: "installing" as const, limits: o.limits, suspended: null };
      db.servers.push(x);
      return x;
    },
  });
  const cm = createCloneMock({
    servers: () => db.servers,
    addServer: (from, o) => {
      const base = db.servers.find((x) => x.uuid === from.uuid)!;
      db.servers.push({ ...clone(base), uuid: o.uuid, shortId: o.uuid.slice(0, 8), name: o.name, ownerId: o.ownerId, owner: user(o.ownerId), status: "installing" as const, limits: o.limits, suspended: null });
    },
    removeServer: (uuid) => void (db.servers = db.servers.filter((x) => x.uuid !== uuid)),
    user,
    id,
    freeAllocations: () => db.allocations.filter((a) => a.serverUuid === null).length,
    quota: overview,
  });
  const hostops = createHostopsMock({ nodes: () => db.nodes, servers: () => db.servers, users: () => db.users, templates: () => db.templates, id });
  const deploy = createDeployMock({ servers: () => db.servers, nextId: id, userName: (uid) => db.users.find((u) => u.id === uid)?.name ?? null });
  const publish = createPublishMock({ servers: () => db.servers, id, clone: (o) => cm.servers.clone(o), hostOf: (uuid) => db.domains.find((x) => x.serverUuid === uuid && !x.redirectTo)?.hostname ?? null });
  const rt = createRealtimeUiMock({ servers: () => db.servers, users: () => db.users, databases: () => databases, domains: () => db.domains, backups: () => db.backups, nextId: id });
  const sm = createSetupMock({ recoveryCodes: () => mockRecoveryCodes() });
  const obs = createObservabilityMock({
    servers: () => db.servers,
    domains: () => db.domains,
    allocations: () => db.allocations,
    nodes: () => db.nodes,
    uid,
    isAdmin: (ctx) => !!ctx.session?.isAdmin,
    nextId: id,
  });
  const sysStatus = createSystemStatusMock({ nodes: () => db.nodes });
  const dnsMock = createDnsMock({ id, user: (uid) => db.users.find((u) => u.id === uid) ?? null, userName: (uid) => db.users.find((u) => u.id === uid)?.name ?? null, isAdmin: (uid) => { const u = db.users.find((x) => x.id === uid); return !!u && (db.admins.includes(u.discordId) || db.adminFlags.has(u.id)); } });
  return {
    dns: dnsMock.dns,
    uptime: obs.uptime,
    deploy,
    setup: sm.setup,
    ...createMailMock({ id, userName: (uid) => db.users.find((u) => u.id === uid)?.name ?? null, users: () => db.users }),
    publish,
    auth: {
      me: ({ ctx }) => (ctx.session ? me(ctx.session) : null),
      branding: () => ({ panelName: db.settings.panelName, logoUrl: db.settings.logoUrl, accentColor: db.settings.accentColor, version: MOCK_VERSION, stage: MOCK_STAGE }),
      discordLoginUrl: () => ({ url: "/?mock-login=1" }),
      verifyTotp: ({ input }) => {
        if (input.code !== "123456") throw new TRPCError({ code: "BAD_REQUEST", message: "INVALID_CODE (mock: use 123456)" });
        return { ...ok, recoveryCodesLeft: null };
      },
      emergencyLogin: () => ok,
      passwordLogin: ({ input }) => {
        if (![...db.passwordLogins.values()].some((p) => p.username === input.username)) throw new TRPCError({ code: "UNAUTHORIZED", message: "INVALID_CREDENTIALS" });
        return ok;
      },
      passkeyLoginOptions: () => pkOptions(),
      passkeyLogin: () => ok,
      passkeyVerifyOptions: ({ ctx }) => {
        if (pkList(uid(ctx)).length === 0) throw new TRPCError({ code: "PRECONDITION_FAILED", message: "NO_PASSKEYS" });
        return pkOptions();
      },
      passkeyVerify: () => ok,
      logout: () => ok,
      verifyEmail: nm.verifyEmail,
      inviteInfo: ({ input }) => {
        if (!input.token.startsWith("mock-invite-")) throw new TRPCError({ code: "BAD_REQUEST", message: "INVALID_INVITE" });
        const admin = input.token.includes("admin");
        return { username: admin ? "nieuwe.admin" : "nieuwe.gebruiker", displayName: admin ? "Nieuwe admin" : "Nieuwe gebruiker", isAdmin: admin, totp: admin ? ("setup" as const) : ("none" as const), expiresAt: new Date(Date.now() + 48 * 3_600_000) };
      },
      inviteTotpSetup: () => ({ secret: "JBSWY3DPEHPK3PXP", otpauthUrl: "otpauth://totp/Harbor%20Panel:nieuwe.admin?secret=JBSWY3DPEHPK3PXP&issuer=Harbor%20Panel" }),
      acceptInvite: ({ input }) => {
        if (!input.token.startsWith("mock-invite-")) throw new TRPCError({ code: "BAD_REQUEST", message: "INVALID_INVITE" });
        const admin = input.token.includes("admin");
        if (admin && input.code !== "123456") throw new TRPCError({ code: "BAD_REQUEST", message: "INVALID_CODE (mock: use 123456)" });
        return { ok: true as const, recoveryCodes: admin ? mockRecoveryCodes() : null };
      },
      changeRequiredPassword: () => ok,
    },
    account: {
      get: ({ ctx }) => me(ctx.session!),
      totpSetup: () => ({ secret: "JBSWY3DPEHPK3PXP", otpauthUrl: "otpauth://totp/Harbor%20Panel:sanne?secret=JBSWY3DPEHPK3PXP&issuer=Harbor%20Panel" }),
      totpEnable: ({ input, ctx }) => {
        if (input.code !== "123456") throw new TRPCError({ code: "BAD_REQUEST", message: "INVALID_CODE (mock: use 123456)" });
        db.totpEnabled.set(uid(ctx), true);
        return { ...ok, recoveryCodes: mockRecoveryCodes() };
      },
      recoveryCodesStatus: () => ({ remaining: 10, total: 10 }),
      regenerateRecoveryCodes: ({ input }) => {
        if (input.code !== "123456") throw new TRPCError({ code: "BAD_REQUEST", message: "INVALID_CODE (mock: use 123456)" });
        return { recoveryCodes: mockRecoveryCodes() };
      },
      sessions: () => mockSessions.slice(),
      revokeSession: ({ input }) => {
        const i = mockSessions.findIndex((x) => x.id === input.id && !x.current);
        if (i >= 0) mockSessions.splice(i, 1);
        return ok;
      },
      revokeOtherSessions: () => {
        const n = mockSessions.filter((x) => !x.current).length;
        mockSessions = mockSessions.filter((x) => x.current);
        return { revoked: n };
      },
      totpDisable: ({ ctx }) => (db.totpEnabled.set(uid(ctx), false), ok),
      apiKeys: () => db.apiKeys,
      createApiKey: ({ input }) => {
        const k: s.ApiKey = { id: id(), name: input.name, prefix: "pk_mock1", permissions: input.permissions, serverUuids: input.serverUuids, lastUsedAt: null, expiresAt: input.expiresAt, createdAt: new Date() };
        db.apiKeys.push(k);
        return { key: "pk_mock1_" + "x".repeat(40), apiKey: k };
      },
      revokeApiKey: ({ input }) => ((db.apiKeys = db.apiKeys.filter((k) => k.id !== input.id)), ok),
      setSftpPassword: () => ok,
      passwordLogin: ({ ctx }) => pwStatus(uid(ctx)),
      setPasswordLogin: ({ input, ctx }) => {
        if ((db.totpEnabled.get(uid(ctx)) ?? false) && input.code !== "123456") throw new TRPCError({ code: "BAD_REQUEST", message: "INVALID_CODE (mock: use 123456)" });
        return setPw(uid(ctx), input.username, false);
      },
      disablePasswordLogin: ({ ctx }) => (db.passwordLogins.delete(uid(ctx)), pwStatus(uid(ctx))),
      loginMethods: ({ ctx }) => loginMethods(uid(ctx)),
      discordLinkUrl: ({ input, ctx }) => {
        if (discordLinked(uid(ctx))) throw new TRPCError({ code: "CONFLICT", message: "DISCORD_LINK_EXISTS" });
        if ((db.totpEnabled.get(uid(ctx)) ?? false) && input.code !== "123456") throw new TRPCError({ code: "BAD_REQUEST", message: "INVALID_CODE (mock: use 123456)" });
        // Geen echte OAuth in de mock: meteen gekoppeld, terug naar het account.
        db.discordLink.set(uid(ctx), false);
        return { url: "/account?discordLink=linked" };
      },
      unlinkDiscord: ({ ctx }) => {
        const m = loginMethods(uid(ctx));
        if (!m.discord.linked) throw new TRPCError({ code: "BAD_REQUEST", message: "NOT_LINKED" });
        if (m.discord.unlinkBlockedBy) throw new TRPCError({ code: "FORBIDDEN", message: m.discord.unlinkBlockedBy });
        db.discordLink.set(uid(ctx), true);
        return loginMethods(uid(ctx));
      },
      dismissLoginPrompt: ({ input, ctx }) => ((input.forever ? db.promptDismissed : db.promptSnoozed).add(uid(ctx)), ok),
      passkeys: {
        list: ({ ctx }) => pkList(uid(ctx)),
        registerOptions: () => pkOptions(),
        register: ({ input, ctx }) => {
          const p: s.Passkey = { id: id(), name: input.name, createdAt: new Date(), lastUsedAt: null, transports: ["internal"], backedUp: false };
          db.passkeys.set(uid(ctx), [...pkList(uid(ctx)), p]);
          return p;
        },
        rename: ({ input, ctx }) => Object.assign(pkFind(uid(ctx), input.id), { name: input.name }),
        delete: ({ input, ctx }) => (pkFind(uid(ctx), input.id), db.passkeys.set(uid(ctx), pkList(uid(ctx)).filter((x) => x.id !== input.id)), ok),
      },
      webhook: () => db.webhooks.get("user") ?? { set: false, hint: null },
      setWebhook: ({ input }) => {
        const w = hookStatus(input.url);
        db.webhooks.set("user", w);
        return w;
      },
      testWebhook: () => ok,
      quota: ({ ctx }) => overview(uid(ctx)),
      tours: ({ ctx }) => [...(db.tours.get(uid(ctx))?.values() ?? [])],
      saveTour: ({ input, ctx }) => {
        if (input.tour === "admin" && uid(ctx) !== 1) throw new TRPCError({ code: "FORBIDDEN", message: "NOT_ADMIN" });
        const m = db.tours.get(uid(ctx)) ?? new Map<s.TourId, s.TourProgress>();
        const prev = m.get(input.tour);
        const p: s.TourProgress = { tour: input.tour, version: Math.max(prev?.version ?? 0, input.version), status: input.status, updatedAt: new Date() };
        m.set(input.tour, p);
        db.tours.set(uid(ctx), m);
        return p;
      },
      resetTour: ({ input, ctx }) => {
        const m = db.tours.get(uid(ctx));
        if (m) input.tour ? m.delete(input.tour) : m.clear();
        return ok;
      },
      ...nm.account,
      push: rt.push,
    },
    search: rt.search,
    usage: rt.usage,
    inbox: nm.inbox,
    statusPages: nm.statusPages,
    servers: {
      create: ({ input, ctx }) => {
        const u = uid(ctx);
        const o = overview(u);
        if (!o) throw new TRPCError({ code: "FORBIDDEN", message: "NO_QUOTA" });
        const tpl = o.templates.find((t) => t.id === input.templateId) ?? (() => { throw new TRPCError({ code: "FORBIDDEN", message: "TEMPLATE_NOT_ALLOWED" }); })();
        if (o.usage.servers + 1 > o.quota.maxServers) throw new TRPCError({ code: "PRECONDITION_FAILED", message: "QUOTA_EXCEEDED: servers" });
        for (const [k, max, used] of [["ram", o.quota.maxRamMb, o.usage.ramMb + input.limits.ramMb], ["disk", o.quota.maxDiskMb, o.usage.diskMb + input.limits.diskMb], ["cpu", o.quota.maxCpuPct, o.usage.cpuPct + input.limits.cpuPct]] as const)
          if (used > max) throw new TRPCError({ code: "PRECONDITION_FAILED", message: `QUOTA_EXCEEDED: ${k}` });
        const base = db.servers.find((x) => x.type === tpl.type) ?? db.servers[0]!;
        const full = db.templates.find((t) => t.id === tpl.id)!;
        const uuid = crypto.randomUUID();
        let allocs: s.Allocation[] = [];
        if (tpl.type === "game") {
          allocs = db.allocations.filter((a) => a.nodeId === input.nodeId && !a.serverUuid).slice(0, input.ports);
          if (allocs.length < input.ports) throw new TRPCError({ code: "PRECONDITION_FAILED", message: "NO_FREE_ALLOCATIONS" });
          allocs.forEach((a, i) => Object.assign(a, { serverUuid: uuid, primary: i === 0 }));
        }
        const x = {
          ...clone(base), uuid, shortId: uuid.slice(0, 8), name: input.name, ownerId: u, owner: user(u), status: "installing" as const, limits: { ...input.limits, swapMb: 0 },
          templateName: full.name, templateSlug: full.slug, allocations: allocs, primaryAddress: allocs[0] ? `${allocs[0].ip}:${allocs[0].port}` : null,
          variables: full.variables.map((v) => ({ ...v, value: input.variables[v.key] ?? v.default })),
          sleep: { supported: ["paper", "folia", "fabric"].includes(full.slug), enabled: false, idleMinutes: 10 },
        };
        db.servers.push(x);
        finishInstall(x);
        return detail(x, u);
      },
      updateOwnLimits: ({ input }) => ((srv(input.uuid).limits = { ...input.limits, swapMb: 0 }), ok),
      deleteOwn: ({ input }) => {
        const x = srv(input.uuid);
        if (x.name !== input.confirmName) throw new TRPCError({ code: "BAD_REQUEST", message: "NAME_MISMATCH" });
        db.servers = db.servers.filter((y) => y !== x);
        return ok;
      },
      list: ({ input, ctx }) => {
        const u = uid(ctx);
        if (input?.all) {
          if (u !== 1) throw new TRPCError({ code: "FORBIDDEN", message: "NOT_ADMIN" });
          return db.servers.map((x) => summary(x, u));
        }
        return db.servers.filter((x) => x.ownerId === u || db.subusers.some((su) => su.serverUuid === x.uuid && su.userId === u)).map((x) => summary(x, u));
      },
      get: ({ input, ctx }) => {
        const x = srv(input.uuid);
        const u = uid(ctx);
        if (x.ownerId !== u && u !== 1 && !db.subusers.some((su) => su.serverUuid === x.uuid && su.userId === u)) throw new TRPCError({ code: "NOT_FOUND", message: "server" });
        return detail(x, u);
      },
      stats: ({ input }) => {
        const x = srv(input.uuid);
        return x.status === "online" || x.status === "starting" ? fakeStats(x) : null;
      },
      statsHistory: ({ input, ctx }) => {
        const x = srv(input.uuid);
        const u = uid(ctx);
        if (x.ownerId !== u && u !== 1 && !db.subusers.some((su) => su.serverUuid === x.uuid && su.userId === u)) throw new TRPCError({ code: "NOT_FOUND", message: "server" });
        return mockHistory(x, input.range);
      },
      statsSparklines: ({ input, ctx }) => {
        const u = uid(ctx);
        const out: Record<string, s.StatsSparkline> = {};
        for (const x of db.servers) {
          if (!input.uuids.includes(x.uuid)) continue;
          if (x.ownerId !== u && u !== 1 && !db.subusers.some((su) => su.serverUuid === x.uuid && su.userId === u)) continue;
          out[x.uuid] = mockSparkline(x);
        }
        return out;
      },
      power: ({ input }) => {
        const x = srv(input.uuid);
        x.status = input.action === "stop" || input.action === "kill" ? "offline" : "online";
        return ok;
      },
      sendCommand: () => ok,
      consoleToken: ({ input }) => ({ token: "mock.jwt.token", socketUrl: `wss://node1.test/api/servers/${input.uuid}/ws`, expiresAt: new Date(Date.now() + 10 * 60_000) }),
      terminalToken: ({ input }) => {
        const x = srv(input.uuid);
        if (!db.settings.terminalEnabled || db.terminalDisabled.has(x.uuid)) throw new TRPCError({ code: "FORBIDDEN", message: "TERMINAL_DISABLED" });
        return { token: "mock.terminal.token", socketUrl: `wss://node1.test/api/servers/${input.uuid}/terminal`, expiresAt: new Date(Date.now() + 10 * 60_000) };
      },
      rename: ({ input }) => ((srv(input.uuid).name = input.name), ok),
      updateVariables: ({ input }) => {
        const x = srv(input.uuid);
        for (const v of x.variables) if (v.key in input.variables) v.value = input.variables[v.key]!;
        return ok;
      },
      reinstall: ({ input }) => ((srv(input.uuid).status = "installing"), finishInstall(srv(input.uuid), false), ok),
      notifications: ({ input }) => db.notif.get(input.uuid) ?? { webhook: { set: false, hint: null }, autoRestart: false, autoRestartMax: 3 },
      updateNotifications: ({ input }) => {
        const prev = db.notif.get(input.uuid) ?? { webhook: { set: false, hint: null }, autoRestart: false, autoRestartMax: 3 };
        const n = { webhook: input.webhookUrl === undefined ? prev.webhook : hookStatus(input.webhookUrl), autoRestart: input.autoRestart, autoRestartMax: input.autoRestartMax };
        db.notif.set(input.uuid, n);
        return n;
      },
      testWebhook: () => ok,
      updateSleep: ({ input }) => ((srv(input.uuid).sleep = { ...srv(input.uuid).sleep, enabled: input.enabled, idleMinutes: input.idleMinutes }), ok),
      updateImagePolicy: ({ input }) => {
        const iu = srv(input.uuid).imageUpdate;
        srv(input.uuid).imageUpdate = { ...iu, policy: input.policy, effectivePolicy: input.policy ?? db.settings.imageUpdates.defaultPolicy };
        return ok;
      },
      updateImageNow: ({ input }) => ((srv(input.uuid).imageUpdate = { ...srv(input.uuid).imageUpdate, available: false, reinstallRequired: false }), ok),
      activity: ({ input }) => pageOf(db.activity.filter((a) => a.serverUuid === input.uuid), input.limit),
      problems: ({ input }) => (srv(input.uuid), { crashedAt: null, exitCode: null, problems: [] }),
      portCheck: ({ input }) => db.portChecks.get(input.uuid) ?? null,
      checkPorts: ({ input }) => {
        const x = srv(input.uuid);
        const running = x.status === "online" || x.status === "sleeping";
        // Voorbeeld: de primaire poort open, extra poorten dicht (thuis-node zonder port-forward).
        const ports: s.PortCheckEntry[] = x.allocations.flatMap((a, i) =>
          (a.protocol === "both" ? (["tcp", "udp"] as const) : ([a.protocol] as const)).map((protocol) => ({
            port: a.port, protocol, role: a.role, label: a.label,
            state: !running ? ("unknown" as const) : protocol === "udp" && a.role !== "bedrock" ? ("unknown" as const) : i === 0 ? ("open" as const) : ("closed" as const),
            reason: !running ? null : protocol === "udp" && a.role !== "bedrock" ? ("no_reply" as const) : i === 0 ? null : ("timeout" as const),
            host: "203.0.113.10", forwardTo: "192.168.1.20", latencyMs: running && i === 0 ? 23 : null,
          })),
        );
        const r: s.PortCheckResult = { vantage: running ? { kind: "panel", nodeName: null } : null, unavailable: !x.allocations.length ? "NO_PORTS" : running ? null : "SERVER_OFFLINE", lanIp: "192.168.1.20", behindNat: true, ports, checkedAt: new Date() };
        db.portChecks.set(input.uuid, r);
        x.closedPorts = ports.filter((p) => p.state === "closed").map((p) => `${p.port}/${p.protocol.toUpperCase()}`);
        return r;
      },
      bedrock: ({ input }) => mockBedrock(input.uuid),
      setBedrock: ({ input }) => {
        const x = srv(input.uuid);
        if (!bedrockPlatform(x.templateSlug)) throw new TRPCError({ code: "BAD_REQUEST", message: "BEDROCK_NOT_SUPPORTED" });
        if (!input.enabled) {
          const a = db.allocations.find((a) => a.serverUuid === x.uuid && a.role === "bedrock");
          if (a) Object.assign(a, { serverUuid: null, role: "game" });
          return mockBedrock(input.uuid);
        }
        const free = db.allocations.find((a) => a.serverUuid === null && (input.allocationId ? a.id === input.allocationId : true));
        if (!free) throw new TRPCError({ code: "PRECONDITION_FAILED", message: "NO_FREE_ALLOCATIONS" });
        Object.assign(free, { serverUuid: x.uuid, role: "bedrock" });
        return mockBedrock(input.uuid);
      },
      networkCandidates: ({ input }) => {
        if (!isMcProxy(srv(input.uuid))) throw new TRPCError({ code: "BAD_REQUEST", message: "NOT_A_PROXY" });
        return db.servers
          .filter((x) => ["Paper", "Folia", "Fabric"].includes(x.templateName))
          .map((x) => {
            const taken = [...db.networks].find(([p, l]) => p !== input.uuid && l.some((m) => m.serverUuid === x.uuid));
            return { uuid: x.uuid, name: x.name, templateName: x.templateName, address: x.primaryAddress, ownerName: x.owner.name, suggestedName: suggestBackendName(x.name), takenBy: taken ? srv(taken[0]).name : null };
          });
      },
      updateNetwork: ({ input }) => {
        const p = srv(input.uuid);
        if (!isMcProxy(p)) throw new TRPCError({ code: "BAD_REQUEST", message: "NOT_A_PROXY" });
        const before = db.networks.get(input.uuid) ?? [];
        const sorted = [...input.members].sort((a, b) => Number(b.isDefault) - Number(a.isDefault));
        db.networks.set(input.uuid, sorted.map((m) => ({ serverUuid: m.serverUuid, name: m.name })));
        const fh = input.forcedHosts ?? db.forcedHosts.get(input.uuid) ?? [];
        if (new Set(fh.map((f) => f.hostname)).size !== fh.length) throw new TRPCError({ code: "BAD_REQUEST", message: "FORCED_HOST_DUPLICATE" });
        if (input.forcedHosts?.some((f) => !sorted.some((m) => m.serverUuid === f.serverUuid))) throw new TRPCError({ code: "BAD_REQUEST", message: "FORCED_HOST_NOT_MEMBER" });
        db.forcedHosts.set(input.uuid, fh.filter((f) => sorted.some((m) => m.serverUuid === f.serverUuid)));
        const removed = before.filter((m) => !sorted.some((n) => n.serverUuid === m.serverUuid));
        return {
          servers: [
            { uuid: p.uuid, name: p.name, role: "proxy" as const, restarted: false, reloaded: input.restart, error: null },
            ...sorted.map((m) => ({ uuid: m.serverUuid, name: srv(m.serverUuid).name, role: "backend" as const, restarted: input.restart, reloaded: false, error: null })),
            ...removed.map((m) => ({ uuid: m.serverUuid, name: srv(m.serverUuid).name, role: "removed" as const, restarted: input.restart, reloaded: false, error: null })),
          ],
        };
      },
      ...cm.servers,
    },
    players: createPlayersMock({ server: srv }),
    playerActivity: createPlayerActivityMock({ server: srv }),
    content: {
      info: ({ input }) => {
        const p = contentProfile(srv(input.uuid).templateName.toLowerCase());
        return p
          ? { supported: true, kind: p.kind, directory: p.directory, loaders: p.loaders, sources: p.sources, gameVersion: p.versionVar === "MINECRAFT_VERSION" ? "1.21.5" : null, modpacks: p.modpacks, curseforgeEnabled: db.curseforgeKey }
          : { supported: false, kind: null, directory: null, loaders: [], sources: [], gameVersion: null, modpacks: false, curseforgeEnabled: false };
      },
      search: ({ input }) => {
        if (input.source === "curseforge" && !db.curseforgeKey) throw new TRPCError({ code: "PRECONDITION_FAILED", message: "CURSEFORGE_DISABLED" });
        if (input.modpacks && input.source === "curseforge") return { hits: [{ source: "curseforge" as const, projectId: "123456", name: "Forge-free Pack", description: "A Fabric modpack on CurseForge", author: "someone", downloads: 5000, iconUrl: null, url: "https://www.curseforge.com/minecraft/modpacks/forge-free-pack" }], total: 1 };
        if (input.modpacks) return { hits: [{ source: "modrinth" as const, projectId: "cool-pack", name: "Cool Pack", description: "A Fabric modpack", author: "someone", downloads: 1000, iconUrl: null, url: "https://modrinth.com/modpack/cool-pack" }], total: 1 };
        const hits = MOCK_HITS.filter((h) => h.source === input.source && h.name.toLowerCase().includes(input.query.toLowerCase()));
        return { hits, total: hits.length };
      },
      resolve: ({ input }) => {
        const hit = MOCK_HITS.find((h) => h.source === input.source && h.projectId === input.projectId) ?? notFound("project");
        const dep = MOCK_HITS.find((h) => h.projectId === "fabric-api" && h.projectId !== input.projectId);
        return {
          hit, versionId: input.versionId ?? "v2", versionNumber: "2.0.0", filename: `${hit.projectId}-2.0.0.jar`, size: 1234,
          dependencies: dep ? [{ projectId: dep.projectId, name: dep.name, installed: db.content.some((c) => c.serverUuid === input.uuid && c.projectId === dep.projectId) }] : [],
        };
      },
      install: ({ input }) => {
        const hit = MOCK_HITS.find((h) => h.source === input.source && h.projectId === input.projectId) ?? notFound("project");
        const dir = contentProfile(srv(input.uuid).templateName.toLowerCase());
        const row = { serverUuid: input.uuid, id: db.content.length + 1, source: input.source, projectId: hit.projectId, name: hit.name, versionId: input.versionId ?? "v2", versionNumber: "2.0.0", filename: `${hit.projectId}-2.0.0.jar`, kind: dir?.kind ?? "plugin", installedAt: new Date() } as const;
        db.content.push({ ...row });
        return [row].map(({ serverUuid: _u, ...r }) => r);
      },
      list: ({ input }) => db.content.filter((c) => c.serverUuid === input.uuid).map(({ serverUuid: _u, ...r }) => r),
      checkUpdates: ({ input }) => db.content.filter((c) => c.serverUuid === input.uuid && c.versionId === "v1").map((c) => ({ id: c.id, versionId: "v2", versionNumber: "2.0.0" })),
      update: ({ input }) => {
        const c = db.content.find((x) => x.id === input.id && x.serverUuid === input.uuid) ?? notFound("content");
        Object.assign(c, { versionId: "v2", versionNumber: "2.0.0" });
        const { serverUuid: _u, ...r } = c;
        return r;
      },
      uninstall: ({ input }) => ((db.content = db.content.filter((c) => !(c.id === input.id && c.serverUuid === input.uuid))), ok),
      importModpack: ({ input }) =>
        input.source.type === "curseforge"
          ? { name: "Forge-free Pack", minecraftVersion: "1.21.5", loaderVersion: "0.16.14", filesInstalled: 40, filesSkipped: 2, overridesApplied: 9, reinstalled: true, serverPack: false, notDownloadable: [{ name: "Some Locked Mod", filename: "locked-1.0.jar", path: "mods/locked-1.0.jar", url: "https://www.curseforge.com/minecraft/mc-mods/locked/files/1" }] }
          : { name: "Mock pack", minecraftVersion: "1.21.5", loaderVersion: "0.16.14", filesInstalled: 12, filesSkipped: 3, overridesApplied: 5, reinstalled: true, serverPack: false, notDownloadable: [] },
      templateVersions: ({ input, ctx }) => {
        const t = db.templates.find((x) => x.id === input.templateId) ?? notFound("template");
        if (uid(ctx) !== 1) {
          const o = overview(uid(ctx));
          if (!o) throw new TRPCError({ code: "FORBIDDEN", message: "NO_QUOTA" });
          if (!o.templates.some((x) => x.id === t.id)) throw new TRPCError({ code: "FORBIDDEN", message: "TEMPLATE_NOT_ALLOWED" });
        }
        const mc = [{ id: "1.21.5", stable: true }, { id: "1.21.4", stable: true }, { id: "1.21.3", stable: true }, { id: "1.21.4-rc1", stable: false }];
        if (t.slug === "fabric") return { variables: { version: "MINECRAFT_VERSION", build: null, loader: "LOADER_VERSION" }, versions: mc.filter((v) => v.stable), builds: [], loaderVersions: [{ id: "0.16.14", stable: true }, { id: "0.16.13", stable: true }] };
        if (t.slug === "velocity") return { variables: { version: "VELOCITY_VERSION", build: "BUILD", loader: null }, versions: [{ id: "3.4.0-SNAPSHOT", stable: true }, { id: "3.3.0-SNAPSHOT", stable: true }], builds: input.minecraftVersion && input.minecraftVersion !== "latest" ? ["500", "499"] : [], loaderVersions: [] };
        if (t.slug === "paper" || t.slug === "folia") return { variables: { version: "MINECRAFT_VERSION", build: "BUILD", loader: null }, versions: mc, builds: input.minecraftVersion && input.minecraftVersion !== "latest" ? ["120", "119"] : [], loaderVersions: [] };
        return { variables: { version: null, build: null, loader: null }, versions: [], builds: [], loaderVersions: [] };
      },
      searchModpacks: ({ input, ctx }) => {
        if (uid(ctx) !== 1 && !overview(uid(ctx))) throw new TRPCError({ code: "FORBIDDEN", message: "NO_QUOTA" });
        if (input.source === "curseforge" && !db.curseforgeKey) throw new TRPCError({ code: "PRECONDITION_FAILED", message: "CURSEFORGE_DISABLED" });
        const all: s.ContentHit[] =
          input.source === "curseforge"
            ? [{ source: "curseforge", projectId: "123456", name: "Forge-free Pack", description: "A Fabric modpack on CurseForge", author: "someone", downloads: 5000, iconUrl: null, url: "https://www.curseforge.com/minecraft/modpacks/forge-free-pack" }]
            : [
                { source: "modrinth", projectId: "cool-pack", name: "Cool Pack", description: "A Fabric modpack", author: "someone", downloads: 1000, iconUrl: null, url: "https://modrinth.com/modpack/cool-pack" },
                { source: "modrinth", projectId: "fabulously-optimized", name: "Fabulously Optimized", description: "Performance pack", author: "robotkoer", downloads: 9_000_000, iconUrl: null, url: "https://modrinth.com/modpack/fabulously-optimized" },
              ];
        const hits = all.filter((h) => h.name.toLowerCase().includes(input.query.trim().toLowerCase()));
        return { hits, total: hits.length };
      },
      versionOptions: () => ({
        variables: { version: "MINECRAFT_VERSION", build: "BUILD", loader: null },
        versions: [{ id: "1.21.5", stable: true }, { id: "1.21.4", stable: true }, { id: "1.21.3", stable: true }, { id: "1.21.4-rc1", stable: false }],
        builds: ["120", "119"],
        loaderVersions: [],
      }),
    },
    files: {
      list: ({ input }) => (input.path === "/" ? db.files : []),
      read: ({ input }) => {
        const c = db.fileContents[input.path] ?? notFound("file");
        return { content: c, size: c.length };
      },
      write: ({ input }) => ((db.fileContents[input.path] = input.content), ok),
      mkdir: () => ok,
      rename: () => ok,
      delete: () => ok,
      compress: ({ input }) => ({
        archive: { name: "archive.tar.gz", path: `${input.root.replace(/\/$/, "")}/archive.tar.gz`, isDirectory: false, isSymlink: false, size: 1024, mode: "-rw-r--r--", mimeType: "application/gzip", modifiedAt: new Date() },
      }),
      decompress: () => ok,
      uploadUrl: ({ input }) => signed(`/api/servers/${input.uuid}/files/upload`),
      downloadUrl: ({ input }) => signed(`/api/servers/${input.uuid}/files/download`),
      search: ({ input }) => {
        const q = input.query.toLowerCase();
        const results = input.content
          ? Object.entries(db.fileContents).flatMap(([path, text]) => {
              const matches = text.split("\n").flatMap((line, i) => (line.toLowerCase().includes(q) ? [{ line: i + 1, text: line }] : [])).slice(0, 5);
              const entry = db.files.find((f) => f.path === path);
              return entry && matches.length ? [{ entry, matches }] : [];
            })
          : db.files.filter((f) => f.path.startsWith(input.path) && f.name.toLowerCase().includes(q)).map((entry) => ({ entry, matches: [] }));
        return { results: results.slice(0, input.limit), truncated: results.length > input.limit, timedOut: false };
      },
      chmod: ({ input }) => {
        const rwx = (d: number) => `${d & 4 ? "r" : "-"}${d & 2 ? "w" : "-"}${d & 1 ? "x" : "-"}`;
        const str = (m: string) => m.slice(-3).split("").map((c) => rwx(Number(c))).join("");
        let changed = 0;
        for (const f of db.files) {
          if (!input.paths.includes(f.path)) continue;
          f.mode = (f.isDirectory ? "d" : "-") + str(f.isDirectory ? (input.dirMode ?? input.mode) : input.mode);
          changed++;
        }
        return { changed };
      },
      move: ({ input }) => {
        if (input.paths.some((p) => input.destination === p || input.destination.startsWith(`${p}/`))) throw new TRPCError({ code: "BAD_REQUEST", message: "destination inside source" });
        db.files = db.files.filter((f) => !input.paths.includes(f.path));
        return ok;
      },
      archiveUrl: ({ input }) => signed(`/api/servers/${input.uuid}/files/archive`),
      sftpDetails: ({ input }) => srv(input.uuid).sftp,
    },
    domains: {
      list: ({ input }) => db.domains.filter((x) => x.serverUuid === input.uuid),
      add: ({ input }) => {
        // Domeinverificatie: een nieuw domein is ongeverifieerd (de mock doet alsof de gebruiker geen admin is).
        const dom: s.Domain = { id: id(), serverUuid: input.uuid, hostname: input.hostname, protocol: input.protocol, targetPort: input.targetPort, redirectTo: input.redirectTo, wildcard: input.wildcard, dnsProviderId: input.dnsProviderId, sslStatus: "pending", dnsStatus: "unchecked", lastCheckedAt: null, verifiedAt: null, verification: mockVerification(input.hostname), readOnly: false, activation: mockPending() };
        db.domains.push(dom);
        return dom;
      },
      update: ({ input }) => {
        const dom = db.domains.find((x) => x.id === input.id) ?? notFound("domain");
        Object.assign(dom, { targetPort: input.targetPort, redirectTo: input.redirectTo });
        return dom;
      },
      remove: ({ input }) => ((db.domains = db.domains.filter((x) => x.id !== input.id)), ok),
      check: ({ input }) => dnsCheck(input.id),
      lastCheck: ({ input }) => dnsCheck(input.id),
      applyDns: ({ input }) => ({ ...dnsCheck(input.id), records: dnsCheck(input.id).records.map((r) => ({ ...r, actual: r.expected ? [r.expected] : [], status: "ok" as const })) }),
      target: () => ({ ip: "203.0.113.10", nodeFqdn: "node1.test" }),
      // ---- domeinverificatie: de mock vindt het record altijd ----
      verify: ({ input }) => {
        const dom = db.domains.find((x) => x.id === input.id) ?? notFound("domain");
        if (dom.verifiedAt === null) Object.assign(dom, { verifiedAt: new Date(), verification: null, sslStatus: "issuing", activation: { ...mockPending(), state: "active", nextCheckAt: null, lastResult: "ok", expiresAt: null } });
        return dom;
      },
      verificationValue: () => ({ value: MOCK_VERIFY_VALUE }),
    },
    databases: {
      list: ({ input }) => databases.filter((x) => x.serverUuid === input.uuid),
      create: ({ input }) => {
        const x = database(id(), input.uuid, input.name);
        databases.push(x);
        return x;
      },
      resetPassword: ({ input }) => {
        const x = databases.find((y) => y.id === input.id) ?? notFound("database");
        x.password = "nieuw-mock-password";
        return x;
      },
      delete: () => ok,
      phpMyAdminInfo: () => ({ visible: databases.length > 0, hasRemoteDatabases: false, hostIds: [...new Set(databases.map((d) => d.hostId))] }),
      phpMyAdminUrl: () => ({ url: "https://panel.test/phpmyadmin/signon.php?token=mock" }),
    },
    apps: {
      catalog: () => [
        { id: "wordpress", name: "WordPress", description: "The most popular CMS and blog platform.", homepage: "https://wordpress.org", requiresDatabase: true, supportsAdmin: true, downloadMb: 35, compatible: true, incompatibleReason: null },
        { id: "grav", name: "Grav", description: "Fast flat-file CMS without a database.", homepage: "https://getgrav.org", requiresDatabase: false, supportsAdmin: false, downloadMb: 23, compatible: true, incompatibleReason: null },
        { id: "nextcloud", name: "Nextcloud", description: "Your own cloud storage, calendar and contacts.", homepage: "https://nextcloud.com", requiresDatabase: true, supportsAdmin: true, downloadMb: 296, compatible: true, incompatibleReason: null },
      ],
      check: () => ({ publicEmpty: true, entries: 1 }),
      install: ({ input }) => mockJob(input.uuid, input.appId, input.admin?.username ?? null),
      job: ({ input }) => appJobs.find((j) => j.id === input.id) ?? notFound("job"),
      jobs: ({ input }) => appJobs.filter((j) => j.serverUuid === input.uuid),
    },
    backups: {
      list: ({ input }) => db.backups.filter((b) => b.serverUuid === input.uuid),
      create: ({ input }) => {
        const b: s.Backup = { id: id(), serverUuid: input.uuid, name: input.name ?? `backup ${new Date().toISOString().slice(0, 10)}`, sizeBytes: null, sha256: null, md5: null, status: "running", includesDatabases: input.includeDatabases, error: null, createdAt: new Date(), completedAt: null, kind: input.kind ?? backupSettings(input.uuid).defaultKind, snapshotId: null, addedBytes: null, encrypted: (input.kind ?? backupSettings(input.uuid).defaultKind) === "full" && backupSecurity.encryptionEnabled, lockedUntil: null, verification: null };
        db.backups.push(b);
        return b;
      },
      restore: () => ok,
      delete: ({ input }) => ((db.backups = db.backups.filter((b) => b.id !== input.id)), ok),
      downloadUrl: ({ input }) => ({ url: input.encrypted ? `https://s3.test/backups/${input.id}.tar.zst.age` : `/api/backups/${input.id}/download`, expiresAt: new Date(Date.now() + 10 * 60_000) }),
      // Nep-voortgang: een backup duurt 60 s over 512 MB en is daarna klaar.
      progress: ({ input }) => {
        const b = db.backups.find((x) => x.serverUuid === input.uuid && (x.status === "running" || x.status === "pending" || x.status === "restoring"));
        if (!b) return null;
        const total = 512 * 1024 * 1024;
        const elapsed = Date.now() - b.createdAt.getTime();
        if (elapsed >= 60_000) {
          Object.assign(b, b.kind === "incremental" ? { status: "completed", sizeBytes: total, addedBytes: 12 * 1024 * 1024, snapshotId: "c".repeat(64), completedAt: new Date() } : { status: "completed", sizeBytes: total / 2, sha256: "f".repeat(64), completedAt: new Date() });
          return null;
        }
        const frac = elapsed / 60_000;
        const restore = b.status === "restoring";
        return { backupId: b.id, operation: restore ? "restore" : "backup", phase: restore ? "downloading" : "archiving", bytes: Math.round(total * frac), totalBytes: total, percent: Math.min(99, Math.floor(frac * 100)), etaSeconds: elapsed > 1000 ? Math.round((60_000 - elapsed) / 1000) : null, startedAt: b.createdAt, cancellable: true };
      },
      cancel: ({ input }) => {
        const b = db.backups.find((x) => x.id === input.id) ?? notFound("backup");
        if (b.status === "restoring") b.status = "completed";
        else Object.assign(b, { status: "failed", error: "cancelled", completedAt: new Date() });
        return ok;
      },
      // ---------- incrementeel (restic) ----------
      settings: ({ input }) => backupSettings(input.uuid),
      updateSettings: ({ input }) => {
        const cur = backupSettings(input.uuid);
        Object.assign(cur, { defaultKind: input.defaultKind, retention: input.retention });
        return cur;
      },
      browse: ({ input }) => {
        const dir = input.path.replace(/^\/+|\/+$/g, "");
        return { path: dir, entries: (SNAPSHOT_TREE[dir] ?? []).map((e) => ({ ...e, path: dir ? `${dir}/${e.name}` : e.name, modifiedAt: new Date("2026-11-27T03:00:00Z") })), truncated: false };
      },
      restoreFiles: ({ input }) => ({ ok: true as const, directory: input.destination === "subdir" ? `/restore-${new Date().toISOString().slice(0, 16).replace(/[T:]/g, "-")}` : null }),
    },
    schedules: {
      list: ({ input }) => db.schedules.filter((x) => x.serverUuid === input.uuid),
      create: ({ input }) => {
        const { uuid, ...rest } = input;
        const x: s.Schedule = { id: id(), serverUuid: uuid, ...rest, countdown: rest.action === "restart" ? rest.countdown : null, lastRunAt: null, nextRunAt: new Date(Date.now() + 86_400_000), lastResult: null, lastOutput: null };
        db.schedules.push(x);
        return x;
      },
      update: ({ input }) => {
        const x = db.schedules.find((y) => y.id === input.id) ?? notFound("schedule");
        const { id: _id, ...rest } = input;
        Object.assign(x, rest);
        return x;
      },
      delete: ({ input }) => ((db.schedules = db.schedules.filter((x) => x.id !== input.id)), ok),
      runNow: () => ok,
    },
    restarts: {
      status: ({ input }) => db.countdowns.get(input.uuid) ?? null,
      start: ({ input }) => {
        srv(input.uuid);
        if (db.countdowns.has(input.uuid)) throw new TRPCError({ code: "CONFLICT", message: "COUNTDOWN_RUNNING" });
        const w = [...input.countdown.warnings].sort((a, b) => b - a);
        const now = Date.now();
        const st: s.RestartCountdownStatus = { restartAt: new Date(now + w[0]! * 1000), warnings: w, nextWarningAt: w[1] !== undefined ? new Date(now + (w[0]! - w[1]) * 1000) : null, scheduleId: null, startedAt: new Date(now) };
        db.countdowns.set(input.uuid, st);
        return st;
      },
      cancel: ({ input }) => {
        if (!db.countdowns.delete(input.uuid)) notFound("countdown");
        return ok;
      },
    },
    bluemap: {
      status: ({ input }) => mockBluemap(input.uuid),
      enable: ({ input }) => {
        const x = srv(input.uuid);
        if (!["paper", "folia", "fabric"].includes(x.templateSlug)) throw new TRPCError({ code: "BAD_REQUEST", message: "BLUEMAP_NOT_SUPPORTED" });
        const dom: s.Domain = { id: id(), serverUuid: input.uuid, hostname: input.hostname, protocol: "http", targetPort: BLUEMAP_PORT, redirectTo: null, wildcard: false, dnsProviderId: null, sslStatus: "pending", dnsStatus: "unchecked", lastCheckedAt: null, verifiedAt: null, verification: mockVerification(input.hostname), readOnly: true };
        db.domains.push(dom);
        db.bluemap.set(input.uuid, dom.id);
        return mockBluemap(input.uuid);
      },
      disable: ({ input }) => {
        const did = db.bluemap.get(input.uuid);
        db.domains = db.domains.filter((d) => d.id !== did);
        db.bluemap.delete(input.uuid);
        return mockBluemap(input.uuid);
      },
    },
    siteSettings: {
      php: ({ input }) => {
        srv(input.uuid);
        const defaults: s.PhpSettings = { memoryLimitMb: 256, uploadMaxMb: 64, maxExecutionTime: 120, maxInputVars: 3000, displayErrors: false, timezone: "Europe/Amsterdam", opcache: true, disabledExtensions: [] };
        return { settings: db.phpSettings.get(input.uuid) ?? defaults, defaults, managed: db.phpSettings.has(input.uuid), ramLimitMb: 1024, extensions: ["gd", "intl", "exif", "mysqli"] };
      },
      updatePhp: ({ input }) => (db.phpSettings.set(input.uuid, input.settings), ok),
    },
    subusers: {
      list: ({ input }) => db.subusers.filter((x) => x.serverUuid === input.uuid).map((x) => ({ user: user(x.userId), permissions: x.permissions, createdAt: x.createdAt })),
      invite: ({ input }) => {
        let u = db.users.find((x) => x.discordId === input.who || x.name === input.who);
        if (!u) {
          if (!/^\d{15,21}$/.test(input.who)) throw new TRPCError({ code: "NOT_FOUND", message: "unknown username" });
          u = { id: id(), discordId: input.who, name: null, avatarUrl: null };
          db.users.push(u);
        }
        const su = { serverUuid: input.uuid, userId: u.id, permissions: input.permissions, createdAt: new Date() };
        db.subusers.push(su);
        return { user: u, permissions: su.permissions, createdAt: su.createdAt };
      },
      update: ({ input }) => {
        const su = db.subusers.find((x) => x.serverUuid === input.uuid && x.userId === input.userId) ?? notFound("subuser");
        su.permissions = input.permissions;
        return { user: user(su.userId), permissions: su.permissions, createdAt: su.createdAt };
      },
      remove: ({ input }) => ((db.subusers = db.subusers.filter((x) => !(x.serverUuid === input.uuid && x.userId === input.userId))), ok),
    },
    // Uitnodigen per e-mail: een open uitnodiging per adres; token "mocktoken…" werkt op /invite/r/<token>.
    invites: {
      info: ({ input }) => {
        if (!input.token.startsWith("mock")) throw new TRPCError({ code: "BAD_REQUEST", message: "INVALID_INVITE" });
        const x = db.servers[0]!;
        return { kind: "server", resourceName: x.name, serverType: x.type, invitedBy: "sanne", email: "nieuw@example.test", permissions: ["console.read", "files.read"], dnsRole: null, expiresAt: new Date(Date.now() + 6 * 86_400_000) };
      },
      accept: () => ({ ok: true as const, kind: "server" as const, href: `/servers/${db.servers[0]!.uuid}` }),
      acceptNew: ({ input }) => {
        if (input.username === "bezet") throw new TRPCError({ code: "CONFLICT", message: "USERNAME_TAKEN" });
        return { ok: true as const, kind: "server" as const, href: `/servers/${db.servers[0]!.uuid}` };
      },
      list: ({ input }) => {
        const key = input.resource.kind === "server" ? `s:${input.resource.uuid}` : `z:${input.resource.zoneId}`;
        return db.resourceInvites.filter((x) => x.key === key).map((x) => x.invite);
      },
      create: ({ input }) => {
        const key = input.resource.kind === "server" ? `s:${input.resource.uuid}` : `z:${input.resource.zoneId}`;
        if (db.resourceInvites.some((x) => x.key === key && x.invite.email === input.email)) throw new TRPCError({ code: "CONFLICT", message: "ALREADY_INVITED" });
        const now = new Date();
        const invite: s.ResourceInvite = { id: id(), email: input.email, permissions: input.resource.kind === "server" ? input.permissions : [], dnsRole: input.resource.kind === "dns_zone" ? (input.dnsRole ?? "read") : null, invitedBy: "sanne", expiresAt: new Date(now.getTime() + 7 * 86_400_000), sentAt: now, expired: false, createdAt: now };
        db.resourceInvites.push({ key, invite });
        return { ok: true as const, email: input.email, expiresAt: invite.expiresAt };
      },
      resend: ({ input }) => {
        const r = db.resourceInvites.find((x) => x.invite.id === input.id) ?? notFound("invite");
        r.invite = { ...r.invite, sentAt: new Date(), expiresAt: new Date(Date.now() + 7 * 86_400_000), expired: false };
        return { ok: true as const, email: r.invite.email, expiresAt: r.invite.expiresAt };
      },
      update: ({ input }) => {
        const r = db.resourceInvites.find((x) => x.invite.id === input.id) ?? notFound("invite");
        r.invite = { ...r.invite, permissions: input.permissions ?? r.invite.permissions, dnsRole: input.dnsRole ?? r.invite.dnsRole };
        return r.invite;
      },
      revoke: ({ input }) => ((db.resourceInvites = db.resourceInvites.filter((x) => x.invite.id !== input.id)), ok),
    },
    billing: billing.user,
    admin: {
      monitoring: obs.monitoring,
      systemStatus: sysStatus.systemStatus,
      errors: obs.errors,
      ...billing.admin,
      ...cm.admin,
      usage: rt.adminUsage,
      maintenance: hostops.maintenance,
      importer: hostops.importer,
      dashboard: () => ({
        nodes: db.nodes.map(nodeHealth),
        alerts: [{ kind: "install_failed", message: "Installation of harbor-panel.test is still running", at: new Date(), serverUuid: data.servers[2]!.uuid, nodeId: 1 }],
        serverCount: db.servers.length,
        userCount: db.users.length,
      }),
      updates: {
        summary: () => ({
          panelCommit: "15efeda0b1c2d3e4f5061728394a5b6c7d8e9f01",
          panelUpdates: 2,
          latest: { sha: "a1b2c3d4e5f60718293a4b5c6d7e8f9012345678", date: "2026-11-27T09:00:00+01:00", message: "ui: Updates-pagina" },
          outdatedNodes: db.nodes.filter((n) => !n.isLocal).map((n) => ({ id: n.id, name: n.name, isLocal: false, commit: "0badc0de" })),
          checkedAt: new Date("2026-11-27T10:05:00+01:00"),
          currentVersion: "0.1.504",
          latestVersion: "0.1.506",
        }),
        status: () => ({
          enabled: true,
          current: { sha: "15efeda0b1c2d3e4f5061728394a5b6c7d8e9f01", date: "2026-11-26T20:00:00+01:00", message: "perf: geen optimistische 'starting' bij start van een server die al draait" },
          daemonVersion: "0.1.0-dev",
          daemonCommit: "15efeda0b1c2d3e4f5061728394a5b6c7d8e9f01",
          available: [
            { sha: "a1b2c3d4e5f60718293a4b5c6d7e8f9012345678", date: "2026-11-27T09:00:00+01:00", message: "ui: Updates-pagina", author: "Sanne", ci: "success" },
            { sha: "b2c3d4e5f60718293a4b5c6d7e8f901234567890", date: "2026-11-27T10:00:00+01:00", message: "daemon: panel-upgrade endpoints", author: "Sanne", ci: "pending" },
          ],
          upgrade: null,
          logTail: "",
          canUpgrade: true,
          error: null,
          githubRepo: "harbor-panel/Harbor-Panel",
          currentVersion: "0.1.504",
          latestVersion: "0.1.506",
          behind: 2,
          upToDate: false,
          checkedAt: new Date("2026-11-27T10:05:00+01:00"),
        }),
        start: () => ({ unit: "panel-upgrade-20261127T100000Z" }),
        setEnabled: () => ok,
        nodes: () => ({
          panelVersion: "0.9.8",
          panelCommit: "15efeda0b1c2d3e4f5061728394a5b6c7d8e9f01",
          settings: { auto: true, window: { start: "03:00", end: "05:00" } },
          inWindow: false,
          manualCommand: "curl -fsSL https://panel.test/join | sudo bash -s -- --update 0.9.8",
          nodes: [
            ...db.nodes.filter((n) => n.isLocal).map((n) => ({ id: n.id, name: n.name, isLocal: true, online: true, commit: "15efeda0b1c2d3e4f5061728394a5b6c7d8e9f01", outdated: false, support: "local" as const, run: null })),
            {
              id: 902, name: "node2", isLocal: false, online: true, commit: "0badc0de", outdated: true, support: "yes" as const,
              run: { state: "rolled_back" as const, from: "0badc0de", to: "0.9.8", step: "rollback", error: "the new daemon did not come online within 180 s", logTail: "== health\n== rollback", trigger: "auto" as const, startedAt: new Date("2026-11-28T03:00:00+01:00"), finishedAt: new Date("2026-11-28T03:04:00+01:00") },
            },
            { id: 903, name: "um650", isLocal: false, online: true, commit: "0ldc0de1", outdated: true, support: "no" as const, run: null },
          ],
        }),
        updateNode: () => ({ state: "running", from: "0badc0de", to: "0.9.8", step: "queued", error: null, logTail: "", trigger: "manual", startedAt: new Date(), finishedAt: null }),
        updateAllNodes: () => ({ started: db.nodes.filter((n) => !n.isLocal).map((n) => n.id), skipped: [] }),
        setNodeSettings: () => ok,
      },
      imageUpdates: {
        list: () => db.servers.map((x) => ({ uuid: x.uuid, name: x.name, type: x.type, status: x.status, templateName: x.templateName, nodeName: x.nodeName, image: x.type === "web" ? "serversideup/php:8.3-fpm-nginx-alpine" : "eclipse-temurin:25-jre", imageUpdate: x.imageUpdate })),
        checkNow: () => ok,
      },
      nodes: {
        list: () => db.nodes,
        get: ({ input }) => {
          const n = db.nodes.find((x) => x.id === input.id) ?? notFound("node");
          return { ...n, health: nodeHealth(n) };
        },
        create: ({ input }) => {
          const n: s.Node = { id: id(), ...input, role: input.role ?? "full", diskQuotaMode: null, isLocal: false, publicIp: null, joinState: null, httpRelayNodeId: null, httpMode: "direct" };
          db.nodes.push(n);
          return { node: n, token: "mock-node-token", installCommand: `curl -fsSL https://panel.test/install-node.sh | bash -s -- --panel https://panel.test --token mock-node-token` };
        },
        update: ({ input }) => {
          const n = db.nodes.find((x) => x.id === input.id) ?? notFound("node");
          Object.assign(n, { ...input, role: input.role ?? n.role });
          return n;
        },
        delete: ({ input }) => ((db.nodes = db.nodes.filter((x) => x.id !== input.id)), ok),
        regenerateToken: () => ({ token: "mock-node-token-2", installCommand: "curl -fsSL https://panel.test/install-node.sh | bash" }),
        createJoin: ({ input }) => {
          const n: s.Node = {
            id: id(), name: input.name, fqdn: input.fqdn ?? `${input.name}.panel.test`, daemonPort: input.daemonPort, sftpPort: input.sftpPort, maxRamMb: input.maxRamMb, maxDiskMb: input.maxDiskMb,
            s3TargetId: input.s3TargetId, diskQuotaMode: null, isLocal: false, supportsDomains: input.supportsDomains, publicPort: input.publicPort ?? (input.supportsDomains ? 443 : 8443), publicIp: null, joinState: "waiting",
            httpRelayNodeId: input.httpRelayNodeId, httpMode: input.httpRelayNodeId ? "relay" : "direct", role: input.role,
          };
          db.nodes.push(n);
          return { node: n, joinCommand: "curl -fsSL https://panel.test/join | sudo bash -s -- mock-join-code", expiresAt: new Date(Date.now() + 3_600_000) };
        },
        joinCommand: () => ({ joinCommand: "curl -fsSL https://panel.test/join | sudo bash -s -- mock-join-code-2", expiresAt: new Date(Date.now() + 3_600_000) }),
        joinStatus: ({ input }) => {
          const n = db.nodes.find((x) => x.id === input.id) ?? notFound("node");
          return {
            state: n.joinState, message: null, ip: n.publicIp,
            dns: { mode: "manual" as const, record: { type: "A" as const, name: n.fqdn, value: n.publicIp }, resolvedIp: null, ok: false },
            daemonConnected: false, certificateOk: false, allocationsCreated: 0, codeExpiresAt: new Date(Date.now() + 3_600_000), codeUsed: false,
          };
        },
        checkReachability: ({ input }) => {
          const n = db.nodes.find((x) => x.id === input.id) ?? notFound("node");
          const npm = n.httpMode === "npm";
          const p = { fqdn: n.fqdn, target: "172.17.0.1:8088", port: "8088", status: "502", server: "openresty" };
          return {
            fqdn: n.fqdn, httpMode: n.httpMode, expectedIp: n.publicIp ?? "203.0.113.20", ok: false, checkedAt: new Date(),
            checks: <s.NodeCheck[]>[
              { id: "dns" as const, status: "ok" as const, code: "dns_ok", params: { fqdn: n.fqdn, type: "A", expected: n.publicIp ?? "203.0.113.20", found: n.publicIp ?? "203.0.113.20" }, detail: `${n.fqdn} A ok` },
              npm
                ? { id: "http" as const, status: "fail" as const, code: "npm_not_forwarded", params: p, detail: `NPM does not forward ${n.fqdn} to 172.17.0.1:8088` }
                : { id: "http" as const, status: "fail" as const, code: "http_unreachable", params: { fqdn: n.fqdn, port: "80", error: "ECONNREFUSED" }, detail: "port 80 unreachable" },
              { id: "https" as const, status: "skip" as const, code: npm ? "npm_not_forwarded" : "https_unreachable", params: { ...p, port: "443", error: "ECONNREFUSED" }, detail: "See http." },
            ],
          };
        },
        dnsPreview: ({ input }) => {
          const fqdn = (input.fqdn?.trim() || `${input.name.toLowerCase().replace(/[^a-z0-9]+/g, "-") || "node"}.panel.test`).toLowerCase();
          return { fqdn, via: fqdn.endsWith(".panel.test") ? ("own_dns" as const) : ("manual" as const), zone: fqdn.endsWith(".panel.test") ? "panel.test" : null };
        },
        updateDaemon: () => ok,
        uninstallCommand: () => ({ command: "curl -fsSL https://panel.test/join | sudo bash -s -- --uninstall" }),
        setHttpRelay: ({ input }) => {
          const n = db.nodes.find((x) => x.id === input.id) ?? notFound("node");
          n.httpRelayNodeId = input.relayNodeId;
          n.httpMode = input.relayNodeId ? "relay" : "direct";
          const relay = db.nodes.find((x) => x.id === input.relayNodeId);
          return { node: n, dns: [{ name: n.fqdn, type: "A" as const, value: relay ? "203.0.113.10" : n.publicIp, managed: false, applied: null, error: null, ok: null }] };
        },
        relayStatus: ({ input }) => {
          const n = db.nodes.find((x) => x.id === input.id) ?? notFound("node");
          const relayed = n.httpRelayNodeId !== null;
          return {
            relayNodeId: n.httpRelayNodeId,
            httpIp: relayed ? "203.0.113.10" : n.publicIp,
            tunnel: relayed ? { connected: true, latencyMs: 12.5, lastError: null, lastErrorAt: null, connectedAt: new Date(Date.now() - 3_600_000), reconnects: 0, httpMode: "relay" as const, reportedAt: new Date() } : null,
            edge: relayed ? { connected: true, latencyMs: 12.1, lastError: null, hosts: [n.fqdn] } : null,
            dns: [{ name: n.fqdn, type: "A" as const, value: relayed ? "203.0.113.10" : n.publicIp, managed: false, applied: null, error: null, ok: null }],
            candidates: db.nodes.filter((x) => x.id !== n.id && x.supportsDomains && x.publicPort === 443 && x.httpRelayNodeId === null).map((x) => ({ id: x.id, name: x.name, fqdn: x.fqdn })),
            clients: db.nodes.filter((x) => x.httpRelayNodeId === n.id).map((x) => ({ id: x.id, name: x.name, fqdn: x.fqdn })),
            modeCommand: n.isLocal ? null : `curl -fsSL https://panel.test/join | sudo bash -s -- --http-mode ${relayed ? "relay" : "direct"}`,
          };
        },
        npmStatus: ({ input }) => npmStatusOf(db.nodes.find((x) => x.id === input.id) ?? notFound("node")),
        setNpm: ({ input }) => {
          const n = db.nodes.find((x) => x.id === input.id) ?? notFound("node");
          if (input.settings) {
            const prev = npmMock.get(n.id);
            const { password, cloudflareToken, ...rest } = input.settings;
            npmMock.set(n.id, { ...rest, hasPassword: !!password || !!prev?.hasPassword, hasCloudflareToken: cloudflareToken === undefined ? !!prev?.hasCloudflareToken : cloudflareToken !== "" });
            n.httpMode = "npm";
          } else {
            npmMock.delete(n.id);
            n.httpMode = "direct";
          }
          return npmStatusOf(n);
        },
        testNpm: ({ input }) =>
          input.password === "wrong"
            ? { state: "login_failed" as const, error: "NPM answered 401: Invalid email or password", version: "2.17.1", proxyHosts: 0, managedHosts: 0 }
            : { state: "ok" as const, error: null, version: "2.17.1", proxyHosts: 4, managedHosts: npmMock.has(input.id) ? 2 : 0 },
        dnsStatus: ({ input }) => dnsStatusOf(db.nodes.find((x) => x.id === input.id) ?? notFound("node")),
        setDns: ({ input }) => {
          const n = db.nodes.find((x) => x.id === input.id) ?? notFound("node");
          const cur = nodeDnsMock.get(n.id);
          nodeDnsMock.set(n.id, { enabled: input.enabled, hostname: input.hostname, ipv4: input.ipv4, ipv6: input.ipv6, gen: cur?.gen ?? 1, rotatedAt: cur?.rotatedAt ?? new Date() });
          return dnsStatusOf(n);
        },
        rotateDnsTsig: ({ input }) => {
          const n = db.nodes.find((x) => x.id === input.id) ?? notFound("node");
          const cur = nodeDnsMock.get(n.id);
          if (cur) nodeDnsMock.set(n.id, { ...cur, gen: cur.gen + 1, rotatedAt: new Date() });
          return dnsStatusOf(n);
        },
        checkDnsPort: () => ({ udp: true, tcp: true, error: null, checkedAt: new Date() }),
        upnp: ({ input }) => upnpMockOf(input.id),
        setUpnp: ({ input }) => {
          upnpMock.set(input.id, input.settings);
          return upnpMockOf(input.id);
        },
        checkSftpPort: () => ({ vantage: { kind: "node", nodeName: "node2" }, unavailable: null, lanIp: "192.168.1.20", behindNat: true, ports: [{ port: 2022, protocol: "tcp", role: "sftp", label: null, state: "open", reason: null, host: "203.0.113.10", forwardTo: "192.168.1.20", latencyMs: 18 }], checkedAt: new Date() }),
      },
      allocations: {
        list: ({ input }) => db.allocations.filter((a) => a.nodeId === input.nodeId),
        create: ({ input }) => {
          let created = 0;
          for (const part of input.ports.split(",")) {
            const [a, b] = part.split("-").map((p) => Number(p.trim()));
            for (let p = a!; p <= (b ?? a!); p++) {
              db.allocations.push({ id: id(), nodeId: input.nodeId, ip: input.ip, port: p, serverUuid: null, primary: false, role: "game", protocol: input.protocol, label: null });
              created++;
            }
          }
          return { created };
        },
        delete: ({ input }) => ((db.allocations = db.allocations.filter((a) => a.id !== input.id)), ok),
      },
      servers: {
        list: ({ input, ctx }) => pageOf(db.servers.filter((x) => !input.search || x.name.toLowerCase().includes(input.search.toLowerCase())).map((x) => summary(x, uid(ctx))), input.limit),
        create: ({ input, ctx }) => {
          const t = db.templates.find((x) => x.id === input.templateId) ?? notFound("template");
          const owner = user(input.ownerId);
          const uuid = crypto.randomUUID();
          const allocs = input.allocationIds.map((aid) => db.allocations.find((a) => a.id === aid)).filter((a): a is s.Allocation => !!a);
          allocs.forEach((a, i) => Object.assign(a, { serverUuid: uuid, primary: i === 0, ...(t.ports[i] ? { protocol: t.ports[i].protocol, label: t.ports[i].name } : {}) }));
          const x = {
            uuid, shortId: uuid.slice(0, 8), name: input.name, type: t.type, status: "installing" as const, templateName: t.name, templateSlug: t.slug, nodeName: "node1",
            primaryAddress: allocs[0] ? `${allocs[0].ip}:${allocs[0].port}` : null, limits: input.limits ?? defaultLimitsFor(db.settings.defaultLimitsByType, t.type, t.recommended), isOwner: false, owner, ownerId: owner.id,
            permissions: [], allocations: allocs,
            variables: t.variables.map((v) => ({ ...v, value: input.variables[v.key] ?? v.default })),
            node: { id: 1, name: "node1", fqdn: "node1.test", supportsDomains: true }, sftp: { host: "node1.test", port: 2022, username: `${owner.name ?? owner.discordId}.${uuid.slice(0, 8)}` },
            suspended: null, network: { role: "none" as const, members: [], proxy: null, connectAddress: null, forcedHosts: [], forcedHostSuggestions: [] },
            domainsAllowed: t.type === "web",
            sleep: { supported: t.slug === "paper", enabled: false, idleMinutes: 10 },
            imageUpdate: { policy: null, effectivePolicy: db.settings.imageUpdates.defaultPolicy, available: false, reinstallRequired: false, checkedAt: null },
            installedAt: null, createdAt: new Date(),
          };
          db.servers.push(x);
          finishInstall(x, input.startOnInstall);
          return detail(x, uid(ctx));
        },
        updateLimits: ({ input }) => ((srv(input.uuid).limits = input.limits), ok),
        updateOwner: ({ input }) => {
          const x = srv(input.uuid);
          x.ownerId = input.ownerId;
          x.owner = user(input.ownerId);
          return ok;
        },
        updateAllocations: () => ok,
        delete: ({ input }) => ((db.servers = db.servers.filter((x) => x.uuid !== input.uuid)), ok),
        transfer: () => ({ ok: true as const, dns: { switched: [], manual: [], notPropagated: [] }, warnings: [] }),
        transferStatus: () => null,
        setDomainsAllowed: ({ input }) => (((srv(input.uuid) as { domainsAllowed?: boolean }).domainsAllowed = input.allowed), ok),
        setTerminalAllowed: ({ input }) => (srv(input.uuid), input.allowed ? db.terminalDisabled.delete(input.uuid) : db.terminalDisabled.add(input.uuid), ok),
        setSuspended: ({ input }) => {
          const x = srv(input.uuid);
          (x as { suspended: s.ServerSummary["suspended"] }).suspended = input.suspended ? { reason: input.reason, at: new Date() } : null;
          if (input.suspended) x.status = "offline";
          return ok;
        },
        changeTemplate: ({ input }) => {
          const t = db.templates.find((y) => y.id === input.templateId) ?? notFound("template");
          srv(input.uuid).templateName = t.name;
          if (input.reinstall) (srv(input.uuid).status = "installing"), finishInstall(srv(input.uuid), false);
          return ok;
        },
      },
      templates: {
        list: () => db.templates.map(({ yaml: _y, variables: _v, ...t }) => t),
        get: ({ input }) => db.templates.find((t) => t.id === input.id) ?? notFound("template"),
        create: ({ input }) => {
          const t: s.TemplateDetail = { id: id(), slug: `mock-${db.nextId}`, name: "New template", type: "game", version: 1, description: null, serverCount: 0, yaml: input.yaml, variables: [], ports: [], recommended: null };
          db.templates.push(t);
          return t;
        },
        update: ({ input }) => {
          const t = db.templates.find((x) => x.id === input.id) ?? notFound("template");
          t.yaml = input.yaml;
          t.version++;
          return t;
        },
        delete: ({ input }) => ((db.templates = db.templates.filter((t) => t.id !== input.id)), ok),
        fromEgg: ({ input }) => ({ yaml: `# Converted from egg\nschema: 1\nslug: egg-example\nname: Example\ntype: game\n`, errors: [], notes: [`${input.text.length} characters read (mock)`] }),
        validate: ({ input }) => (input.yaml.includes("schema: 1") ? { ok: true, errors: [] } : { ok: false, errors: ["schema: verwacht 1"] }),
      },
      users: {
        list: ({ input }) => pageOf(db.users.filter((u) => !input.search || (u.name ?? u.discordId).includes(input.search)).map(adminUser), input.limit),
        get: ({ input }) => adminUser(user(input.id)),
        revokeSessions: () => ({ revoked: 1 }),
        create: ({ input }) => {
          const u = { id: id(), discordId: input.discordId, name: null, avatarUrl: null };
          db.users.push(u);
          return adminUser(u);
        },
        createAccount: ({ input }) => {
          if ([...db.passwordLogins.values()].some((p) => p.username === input.username)) throw new TRPCError({ code: "CONFLICT", message: "USERNAME_TAKEN" });
          const u = { id: id(), discordId: input.discordId ?? "000000000000000", name: input.displayName, avatarUrl: null };
          db.users.push(u);
          db.passwordLogins.set(u.id, { username: input.username, updatedAt: new Date(), setByAdmin: true });
          if (input.role === "admin") db.adminFlags.add(u.id);
          if (input.quota) db.quotas.set(u.id, input.quota);
          if (input.access === "password") {
            db.mustChange.add(u.id);
            return { user: adminUser(u), invite: null, temporaryPassword: { username: input.username, password: "mock-Tijdelijk-1234" } };
          }
          return { user: adminUser(u), invite: mockInvite(u.id, input.sendEmail && !!input.email), temporaryPassword: null };
        },
        setAdmin: ({ input }) => {
          const u = user(input.id);
          if (u.discordId === "100000000000000001") throw new TRPCError({ code: "FORBIDDEN", message: "CANNOT_DEMOTE_OWNER" });
          if (input.admin) db.adminFlags.add(u.id);
          else {
            db.adminFlags.delete(u.id);
            db.admins = db.admins.filter((d) => d !== u.discordId);
          }
          return ok;
        },
        invite: ({ input }) => {
          user(input.id);
          if (input.username) db.passwordLogins.set(input.id, { username: input.username, updatedAt: new Date(), setByAdmin: true });
          return mockInvite(input.id, input.sendEmail);
        },
        revokeInvite: ({ input }) => ({ revoked: db.invites.delete(input.id) ? 1 : 0 }),
        temporaryPassword: ({ input }) => {
          user(input.id);
          const username = input.username ?? db.passwordLogins.get(input.id)?.username ?? `user${input.id}`;
          db.passwordLogins.set(input.id, { username, updatedAt: new Date(), setByAdmin: true });
          db.mustChange.add(input.id);
          return { username, password: "mock-Tijdelijk-1234" };
        },
        setBlocked: () => ok,
        resetTotp: ({ input }) => (db.totpEnabled.set(input.id, false), ok),
        getPasswordLogin: ({ input }) => (user(input.id), pwStatus(input.id)),
        setPasswordLogin: ({ input }) => (user(input.id), { password: "mock-Wachtwoord-1234", status: setPw(input.id, input.username, true) }),
        disablePasswordLogin: ({ input }) => (user(input.id), db.passwordLogins.delete(input.id), pwStatus(input.id)),
        passkeys: ({ input }) => (user(input.id), pkList(input.id)),
        deletePasskeys: ({ input }) => {
          user(input.id);
          const deleted = pkList(input.id).length;
          db.passkeys.delete(input.id);
          return { deleted };
        },
        getQuota: ({ input }) => db.quotas.get(input.id) ?? null,
        getDnsAccess: dnsMock.users.getDnsAccess,
        setDnsZones: dnsMock.users.setDnsZones,
        setQuota: ({ input }) => {
          const { id: uidIn, ...q } = input;
          db.quotas.set(uidIn, q);
          return ok;
        },
        clearQuota: ({ input }) => (db.quotas.delete(input.id), ok),
      },
      quotas: {
        usage: ({ input }) => pageOf(db.users.map((u) => ({ user: u, quota: db.quotas.get(u.id) ?? null, usage: usageOf(u.id) })), input.limit),
      },
      admins: {
        list: () =>
          db.admins.map((discordId) => ({ discordId, user: db.users.find((u) => u.discordId === discordId) ?? null, addedBy: null, addedAt: new Date("2026-11-20T09:00:00Z"), isOwner: discordId === "100000000000000001" })),
        add: ({ input }) => (db.admins.includes(input.discordId) || db.admins.push(input.discordId), ok),
        remove: ({ input }) => {
          if (input.discordId === "100000000000000001") throw new TRPCError({ code: "FORBIDDEN", message: "OWNER" });
          db.admins = db.admins.filter((x) => x !== input.discordId);
          return ok;
        },
      },
      databaseHosts: {
        list: () => [{ id: 1, name: "mariadb", host: "203.0.113.10", port: 3306, adminUser: "panel", nodeId: 1, daemonManaged: false, databaseCount: databases.length }],
        create: ({ input }) => ({ id: id(), name: input.name, host: input.host, port: input.port, adminUser: input.adminUser, nodeId: input.nodeId, daemonManaged: false, databaseCount: 0 }),
        update: ({ input }) => ({ id: input.id, name: input.name ?? "mariadb", host: input.host ?? "203.0.113.10", port: input.port ?? 3306, adminUser: input.adminUser ?? "panel", nodeId: input.nodeId ?? 1, daemonManaged: false, databaseCount: 0 }),
        delete: () => ok,
        test: () => ({ ok: true, error: null }),
      },
      s3Targets: (() => {
        type Loc = ReturnType<Implementation["admin"]["s3Targets"]["list"]> extends infer R ? (R extends Array<infer X> ? X : never) : never;
        const blank = { host: null, port: null, username: null, path: null, share: null, domain: null, ftpTls: false, hostKeyFingerprint: null, objectLockMode: null, objectLockDays: 0, verifyIntervalDays: null, lastVerifyAt: null };
        const locs: Loc[] = [
          { id: 1, name: "Unraid", kind: "s3", endpoint: "http://unraid.test:9000", bucket: "panel-backups", region: "us-east-1", pathStyle: true, accessKeyPreview: "AKIA", ...blank, supportsIncremental: true },
          { id: 2, name: "NAS (SMB)", kind: "smb", endpoint: "", bucket: "", region: "us-east-1", pathStyle: true, accessKeyPreview: "", ...blank, host: "nas.panel.test", username: "backup", share: "backups", path: "panel", supportsIncremental: true },
        ];
        const fromInput = (idv: number, i: Partial<Parameters<Implementation["admin"]["s3Targets"]["create"]>[0]["input"]>, prev?: Loc): Loc => {
          const kind = i.kind ?? prev?.kind ?? "s3";
          return {
            ...(prev ?? { ...blank, endpoint: "", bucket: "", region: "us-east-1", pathStyle: true, accessKeyPreview: "" }),
            id: idv,
            name: i.name ?? prev?.name ?? "Backups",
            kind,
            endpoint: i.endpoint ?? prev?.endpoint ?? "",
            bucket: i.bucket ?? prev?.bucket ?? "",
            accessKeyPreview: i.accessKey ? i.accessKey.slice(0, 4) : (prev?.accessKeyPreview ?? ""),
            host: i.host ?? prev?.host ?? null,
            port: i.port ?? prev?.port ?? null,
            username: i.username ?? prev?.username ?? null,
            path: i.path ?? prev?.path ?? null,
            share: i.share ?? prev?.share ?? null,
            domain: i.domain ?? prev?.domain ?? null,
            ftpTls: i.ftpTls ?? prev?.ftpTls ?? false,
            objectLockMode: i.objectLockMode !== undefined ? i.objectLockMode : (prev?.objectLockMode ?? null),
            objectLockDays: i.objectLockDays ?? prev?.objectLockDays ?? 0,
            verifyIntervalDays: i.verifyIntervalDays !== undefined ? i.verifyIntervalDays : (prev?.verifyIntervalDays ?? null),
            lastVerifyAt: prev?.lastVerifyAt ?? null,
            supportsIncremental: !(i.objectLockMode ?? prev?.objectLockMode),
          };
        };
        return {
          list: () => locs,
          create: ({ input }) => {
            const l = fromInput(id(), input);
            locs.push(l);
            return l;
          },
          update: ({ input }) => {
            const i = locs.findIndex((l) => l.id === input.id);
            const l = fromInput(input.id, input, locs[i]);
            if (i >= 0) locs[i] = l;
            return l;
          },
          delete: () => ok,
          test: ({ input }) => {
            const l = locs.find((x) => x.id === input.id);
            if (l?.kind === "sftp" && !l.hostKeyFingerprint) l.hostKeyFingerprint = "SHA256:mockmockmockmockmockmockmockmockmockmockmo";
            return { ok: true, error: null, hostKeyFingerprint: l?.hostKeyFingerprint ?? null, objectLock: l?.objectLockMode ? true : null };
          },
        };
      })(),
      backupSecurity: {
        get: () => backupSecurity,
        update: ({ input }) => Object.assign(backupSecurity, Object.fromEntries(Object.entries(input).filter(([, v]) => v !== undefined))),
        createRecoveryKey: ({ input }) => {
          if (backupSecurity.recoveryKey && !input.replace) err("CONFLICT", "RECOVERY_KEY_EXISTS");
          const secretKey = "AGE-SECRET-KEY-1MOCKMOCKMOCKMOCKMOCKMOCKMOCKMOCKMOCKMOCKMOCKMOCKMOCKMOCKMOCK";
          const publicKey = "age1mockmockmockmockmockmockmockmockmockmockmockmockmockmockmo";
          const createdAt = new Date();
          backupSecurity.recoveryKey = { publicKey, createdAt };
          return { secretKey, publicKey, createdAt, identityFile: `# Panel backup recovery key\n# created: ${createdAt.toISOString()}\n# public key: ${publicKey}\n${secretKey}\n` };
        },
        rotateKey: () => {
          const now = new Date();
          const nid = Math.max(0, ...backupSecurity.keys.map((k) => k.id)) + 1;
          const publicKey = `age1mockrotated${String(nid).padStart(3, "0")}`.padEnd(62, "q");
          backupSecurity.keys = [
            { id: nid, publicKey, fingerprint: nid.toString(16).padStart(16, "0"), createdAt: now, retiredAt: null, active: true, backups: 0, mailBackups: 0 },
            ...backupSecurity.keys.map((k) => (k.active ? { ...k, active: false, retiredAt: now } : k)),
          ];
          backupSecurity.publicKey = publicKey;
          return backupSecurity;
        },
        deleteKey: ({ input }) => {
          const k = backupSecurity.keys.find((x) => x.id === input.id);
          if (!k) throw new TRPCError({ code: "NOT_FOUND", message: "KEY_NOT_FOUND" });
          if (k.active) err("CONFLICT", "KEY_ACTIVE");
          if (k.backups + k.mailBackups > 0) err("CONFLICT", "KEY_IN_USE");
          backupSecurity.keys = backupSecurity.keys.filter((x) => x.id !== input.id);
          return backupSecurity;
        },
        verifyNow: ({ input }) => {
          const kind = input.kind === "incremental" ? "incremental" : "full";
          if (input.kind === "mail") {
            if (!input.backupId) err("CONFLICT", "NO_BACKUP_TO_VERIFY");
            return { backupId: input.backupId!, kind: "mail" as const };
          }
          const b = (input.backupId ? db.backups.find((x) => x.id === input.backupId) : db.backups.find((x) => x.status === "completed" && x.kind === kind)) ?? err("CONFLICT", "NO_BACKUP_TO_VERIFY");
          b.verification = { status: "running", at: new Date(), error: null, files: null, bytes: null, databases: [], durationMs: null, kind: b.kind === "incremental" ? "restic" : "full", md5Checked: null, readDataPercent: b.kind === "incremental" ? backupSecurity.resticCheckPercent : null, sampleFile: null };
          return { backupId: b.id, kind: b.kind === "incremental" ? ("incremental" as const) : ("full" as const) };
        },
      },
      panelBackups: createDisasterRecoveryMock({ targets: () => [{ id: 1, name: "Unraid" }, { id: 2, name: "NAS (SMB)" }] }),
      dnsServer: dnsMock.dnsServer,
      dnsProviders: {
        list: () => [{ id: 1, type: "cloudflare" as const, name: "Cloudflare", zones: [{ id: "z1", name: "harbor-panel.test" }] }],
        create: ({ input }) => ({ id: id(), type: input.type, name: input.name, zones: [] }),
        delete: () => ok,
        refreshZones: ({ input }) => ({ id: input.id, type: "cloudflare" as const, name: "Cloudflare", zones: [{ id: "z1", name: "harbor-panel.test" }] }),
      },
      activity: {
        search: ({ input }) =>
          pageOf(db.activity.filter((a) => (!input.userId || a.user?.id === input.userId) && (!input.serverUuid || a.serverUuid === input.serverUuid) && (!input.action || a.action.startsWith(input.action))), input.limit),
      },
      notifications: {
        get: () => db.webhooks.get("admin") ?? { set: false, hint: null },
        set: ({ input }) => {
          const w = hookStatus(input.url);
          db.webhooks.set("admin", w);
          return w;
        },
        test: () => ok,
      },
      smtp: nm.smtp,
      settings: {
        get: () => db.settings,
        update: ({ input }) => {
          // Zoals het panel: `defaultLimits` is de oude naam voor de gamestandaard; de nieuwe wint.
          const { defaultLimits, defaultLimitsByType, ...rest } = input;
          const game = defaultLimitsByType?.game ?? defaultLimits ?? db.settings.defaultLimitsByType.game;
          const web = defaultLimitsByType?.web ?? db.settings.defaultLimitsByType.web;
          return Object.assign(db.settings, rest, { defaultLimits: game, defaultLimitsByType: { game, web } });
        },
        ...sm.settings,
        curseforge: () => ({ keySet: db.curseforgeKey }),
        setCurseforge: ({ input }) => ((db.curseforgeKey = input.apiKey !== null), { keySet: db.curseforgeKey }),
      },
    },
  };
}

export const mockImplementation = createMock();

// ---------- incrementele backups (mock) ----------
type MockEntry = Omit<s.SnapshotEntry, "path" | "modifiedAt">;
const SNAPSHOT_TREE: Record<string, MockEntry[]> = {
  "": [
    { name: "plugins", type: "dir", sizeBytes: 0 },
    { name: "world", type: "dir", sizeBytes: 0 },
    { name: "server.properties", type: "file", sizeBytes: 1200 },
  ],
  world: [
    { name: "region", type: "dir", sizeBytes: 0 },
    { name: "level.dat", type: "file", sizeBytes: 4096 },
  ],
  "world/region": [
    { name: "r.0.0.mca", type: "file", sizeBytes: 8_388_608 },
    { name: "r.0.1.mca", type: "file", sizeBytes: 6_291_456 },
  ],
  plugins: [{ name: "EssentialsX.jar", type: "file", sizeBytes: 3_145_728 }],
};
