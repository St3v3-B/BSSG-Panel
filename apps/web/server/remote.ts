/**
 * Remote-API (daemon → panel, packages/api/panel-remote.yaml).
 * Authenticatie: Bearer <node-token>; de node wordt gevonden via sha256(token).
 */
import { schedulePortCheckAfterStart } from "./port-check";
import { limitPerIp, REMOTE_BAD_TOKEN_PER_IP } from "./http-limits";
import { publish } from "./realtime/bus";
import { handleVerifyReport } from "./backup-verify";
import { crashTarget } from "./alarms";
import { randomBytes } from "node:crypto";
import { hash as argonHash, verify as argonVerify } from "@node-rs/argon2";
import { ALL_PERMISSIONS, type ServerStatus } from "@panel/api";
import { and, eq, inArray, ne, sql } from "drizzle-orm";
import { z } from "zod";
import { logActivity } from "./activity";
import { pruneBackups, thawWorld } from "./backups";
import { ensureBooted } from "./boot";
import { getDb, schema } from "./db";
import { safeEqual, sha256 } from "./lib/crypto";
import { jwks } from "./lib/jwt";
import { registerNodeDatabaseHost } from "./node-database";
import { applyReportedRole } from "./node-role";
import { notify, targetForServer } from "./notify";
import { findProblems } from "./problem-help";
import { getLimiter } from "./lib/ratelimit";
import { logImageUpdate, remoteImageSettings, storeImageReport } from "./image-updates";
import { fetchServerByUuid, sftpUsername } from "./servers-data";
import { getTerminalEnabled } from "./settings";
import { applyServerState } from "./node-cache";
import { relayConfigFor, storeRelayReport } from "./relay";
import { npmConfigFor, storeNpmReport } from "./npm";
import { dnsConfigFor, enrollNode, storeDnsReport } from "./dns-secondary";
import { finishDeploy, runPendingRedeploy } from "./deploy";
import { ingestPlayerEvents, recordStateTransition } from "./player-activity";
import { reportError } from "./observability/errors";

type NodeRow = typeof schema.nodes.$inferSelect;

export const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });
export const error = (status: number, code: string, message?: string) => json(status, { error: code, ...(message ? { message } : {}) });
export const noContent = () => new Response(null, { status: 204 });

export async function authenticateNode(req: Request): Promise<NodeRow | null> {
  const m = /^Bearer\s+(\S+)$/i.exec(req.headers.get("authorization") ?? "");
  if (!m) return null;
  const [node] = await getDb().select().from(schema.nodes).where(eq(schema.nodes.tokenHash, sha256(m[1]!)));
  return node ?? null;
}

/** Wrapper: boot afwachten, node authenticeren, fouten als JSON. */
export function remoteHandler<P>(fn: (req: Request, node: NodeRow, params: P) => Promise<Response>) {
  return async (req: Request, ctx: { params: Promise<P> }): Promise<Response> => {
    try {
      await ensureBooted();
      const node = await authenticateNode(req);
      if (!node) {
        // Alleen ongeldige tokens tellen (per IP); een geldige node wordt nooit begrensd.
        const limited = await limitPerIp(req, "remote-bad-token", REMOTE_BAD_TOKEN_PER_IP);
        return limited ?? error(401, "unauthorized", "unknown node token");
      }
      return await fn(req, node, await ctx.params);
    } catch (e) {
      console.error(`[remote] ${new URL(req.url).pathname}:`, e);
      return error(500, "internal");
    }
  };
}

async function body<T extends z.ZodType>(req: Request, s: T): Promise<z.output<T> | null> {
  try {
    const r = s.safeParse(await req.json());
    return r.success ? r.data : null;
  } catch {
    return null;
  }
}

const Uuid = z.string().uuid();
const DaemonState = z.enum(["installing", "install_failed", "offline", "starting", "online", "stopping", "disk_exceeded", "sleeping"]);

async function serverOnNode(uuid: string, node: NodeRow) {
  if (!Uuid.safeParse(uuid).success) return null;
  const [s] = await getDb()
    .select()
    .from(schema.servers)
    .where(and(eq(schema.servers.uuid, uuid), eq(schema.servers.nodeId, node.id)));
  return s ?? null;
}

// ---------- handlers ----------

export const getJwtKey = remoteHandler(async () => json(200, await jwks()));

export const nodeHello = remoteHandler(async (req, node) => {
  const b = await body(req, z.object({ version: z.string().max(100), disk_quota_mode: z.enum(["soft", "xfs"]), has_mariadb: z.boolean().optional(), node_role: z.enum(["full", "dns"]).optional() }));
  if (!b) return error(400, "bad_request");
  await getDb().update(schema.nodes).set({ daemonVersion: b.version, diskQuotaMode: b.disk_quota_mode, lastSeenAt: new Date() }).where(eq(schema.nodes.id, node.id));
  const role = await applyReportedRole(node, b.node_role);
  if (b.has_mariadb && role !== "dns") await registerNodeDatabaseHost(node);
  return noContent();
});

export const reportInstall = remoteHandler<{ uuid: string }>(async (req, node, { uuid }) => {
  const b = await body(req, z.object({ successful: z.boolean(), error: z.string().nullish() }));
  if (!b) return error(400, "bad_request");
  const s = await serverOnNode(uuid, node);
  if (!s) return error(404, "not_found");
  // Starten na de installatie doet de daemon zelf (start_on_install in de spec).
  await getDb()
    .update(schema.servers)
    .set(b.successful ? { installedAt: new Date(), status: s.status === "installing" || s.status === "install_failed" ? "offline" : s.status } : { status: "install_failed" })
    .where(eq(schema.servers.id, s.id));
  const [after] = await getDb().select({ status: schema.servers.status, installedAt: schema.servers.installedAt }).from(schema.servers).where(eq(schema.servers.id, s.id));
  if (after) await applyServerState(node.id, uuid, after.status, after.installedAt).catch(() => {});
  await logActivity({
    action: b.successful ? "server.install.completed" : "server.install.failed",
    serverId: s.id,
    metadata: b.successful ? {} : { error: b.error?.slice(0, 2000) ?? null },
  });
  if (!b.successful) await notifyServer(s.id, { kind: "install_failed", error: b.error ?? "unknown error" });
  return noContent();
});

export const reportStatus = remoteHandler<{ uuid: string }>(async (req, node, { uuid }) => {
  const b = await body(req, z.object({ state: DaemonState }));
  if (!b) return error(400, "bad_request");
  const s = await serverOnNode(uuid, node);
  if (!s) return error(404, "not_found");
  await getDb().update(schema.servers).set({ status: b.state as ServerStatus }).where(eq(schema.servers.id, s.id));
  await applyServerState(node.id, uuid, b.state as ServerStatus).catch(() => {});
  await recordStateTransition(s.id, s.status, b.state).catch((e) => console.error("[remote] server event:", e));
  // Net gestart: poorten van buitenaf testen (best effort, cache voor de waarschuwing in het overzicht).
  if (b.state === "online" && s.status !== "online") schedulePortCheckAfterStart(uuid);
  return noContent();
});

const PlayerEvents = z.object({
  events: z
    .array(
      z.object({
        type: z.enum(["join", "leave", "stopped"]),
        at: z.coerce.date(),
        name: z.string().max(64).optional(),
        player_uuid: z.string().max(64).optional(),
        reason: z.enum(["leave", "server_stop", "sleep", "crash"]).optional(),
      }),
    )
    .max(100),
});

/** Speleractiviteit uit de console (zie player-activity.ts). */
export const reportPlayers = remoteHandler<{ uuid: string }>(async (req, node, { uuid }) => {
  const b = await body(req, PlayerEvents);
  if (!b || b.events.some((e) => Number.isNaN(e.at.getTime()))) return error(400, "bad_request");
  const s = await serverOnNode(uuid, node);
  if (!s) return error(404, "not_found");
  await ingestPlayerEvents(s.id, b.events);
  return noContent();
});

// ---------- image-updates ----------

export const getImageUpdateSettings = remoteHandler(async () => json(200, await remoteImageSettings()));

export const reportImages = remoteHandler(async (req, node) => {
  const b = await body(
    req,
    z.object({
      servers: z.array(z.object({ uuid: Uuid, update_available: z.boolean(), reinstall_required: z.boolean(), checked_at: z.string().datetime({ offset: true }) }).passthrough()).max(5000),
    }),
  );
  if (!b) return error(400, "bad_request");
  // Alleen servers van deze node.
  const mine = new Set((await getDb().select({ uuid: schema.servers.uuid }).from(schema.servers).where(eq(schema.servers.nodeId, node.id))).map((r) => r.uuid));
  await storeImageReport(b.servers.filter((s) => mine.has(s.uuid)));
  return noContent();
});

export const reportImageUpdate = remoteHandler<{ uuid: string }>(async (req, node, { uuid }) => {
  const b = await body(
    req,
    z.object({ successful: z.boolean(), mode: z.enum(["auto", "manual"]), from_image_id: z.string().nullish(), to_image_id: z.string().nullish(), error: z.string().nullish() }),
  );
  if (!b) return error(400, "bad_request");
  const s = await serverOnNode(uuid, node);
  if (!s) return error(404, "not_found");
  if (b.successful) await getDb().update(schema.servers).set({ imageUpdateAvailable: false, imageReinstallRequired: false }).where(eq(schema.servers.id, s.id));
  await logImageUpdate(s.id, b);
  return noContent();
});

/** Melding voor een server (webhooks van server, eigenaar en admin). Gooit nooit. */
async function notifyServer(serverId: number, e: Parameters<typeof notify>[0]): Promise<void> {
  let target = await targetForServer(serverId).catch(() => null);
  // Crash = het offline-alarm van de server; de eigenaar kan het per server uitzetten (het admin-kanaal blijft).
  if (target && e.kind === "server_crashed") target = await crashTarget(target, serverId).catch(() => target);
  if (target) await notify(e, target);
}

const Event = z.object({
  type: z.enum(["crashed", "disk_warning", "disk_exceeded"]),
  exit_code: z.number().int().nullish(),
  oom: z.boolean().optional(),
  log_tail: z.array(z.string().max(2000)).max(30).optional(),
  crash_report: z.string().max(5000).nullish(),
  restart: z.enum(["restarted", "gave_up", "disabled"]).optional(),
  restart_attempt: z.number().int().min(0).optional(),
  disk_bytes: z.number().int().min(0).optional(),
  disk_limit_bytes: z.number().int().min(0).optional(),
});

export const reportEvent = remoteHandler<{ uuid: string }>(async (req, node, { uuid }) => {
  const b = await body(req, Event);
  if (!b) return error(400, "bad_request");
  const s = await serverOnNode(uuid, node);
  if (!s) return error(404, "not_found");
  if (b.type === "crashed") {
    const restart = b.restart ?? "disabled";
    const problems = findProblems({ lines: [...(b.crash_report ?? "").split("\n"), ...(b.log_tail ?? [])], oom: b.oom, exitCode: b.exit_code });
    await logActivity({ action: "server.crashed", serverId: s.id, metadata: { exitCode: b.exit_code ?? null, oom: b.oom ?? false, restart, attempt: b.restart_attempt ?? 0, ...(problems.length ? { problems } : {}) } });
    await notifyServer(s.id, { kind: "server_crashed", exitCode: b.exit_code ?? null, oom: b.oom ?? false, logTail: b.log_tail ?? [], crashReport: b.crash_report ?? null, restart, attempt: b.restart_attempt ?? 0 });
  } else {
    await notifyServer(s.id, { kind: b.type, usedBytes: b.disk_bytes ?? 0, limitBytes: b.disk_limit_bytes ?? 0 });
  }
  return noContent();
});

// ---------- backups ----------

/** Backup op id, alleen als de server op deze node staat. */
async function backupOnNode(id: string, node: NodeRow) {
  const n = Number(id);
  if (!Number.isInteger(n) || n < 1) return null;
  const [r] = await getDb()
    .select({ b: schema.backups, s: schema.servers })
    .from(schema.backups)
    .innerJoin(schema.servers, eq(schema.servers.id, schema.backups.serverId))
    .where(and(eq(schema.backups.id, n), eq(schema.servers.nodeId, node.id)));
  return r ?? null;
}

export const reportBackup = remoteHandler<{ backup_id: string }>(async (req, node, { backup_id }) => {
  const b = await body(
    req,
    z.object({
      successful: z.boolean(),
      sha256: z.string().regex(/^[a-f0-9]{64}$/).nullish(),
      // MD5 over dezelfde bytes (oudere daemons sturen hem niet).
      md5: z.string().regex(/^[a-f0-9]{32}$/).nullish(),
      size_bytes: z.number().int().min(0).nullish(),
      error: z.string().nullish(),
      // incrementeel (restic)
      snapshot_id: z.string().regex(/^[a-f0-9]{64}$/).nullish(),
      added_bytes: z.number().int().min(0).nullish(),
      forgotten_snapshots: z.array(z.string().regex(/^[a-f0-9]{8,64}$/)).max(10_000).nullish(),
      pruned: z.boolean().nullish(),
    }),
  );
  if (!b) return error(400, "bad_request");
  const r = await backupOnNode(backup_id, node);
  if (!r) return error(404, "not_found");
  const incremental = r.b.kind === "incremental";
  if (b.successful && (incremental ? !b.snapshot_id : !b.sha256)) return error(400, "bad_request");
  await getDb()
    .update(schema.backups)
    .set(
      !b.successful
        ? { status: "failed", error: b.error?.slice(0, 2000) ?? "unknown error", completedAt: new Date() }
        : incremental
          ? { status: "completed", snapshotId: b.snapshot_id, sizeBytes: b.size_bytes ?? null, addedBytes: b.added_bytes ?? null, error: null, completedAt: new Date() }
          : { status: "completed", sha256: b.sha256, md5: b.md5 ?? null, sizeBytes: b.size_bytes ?? null, error: null, completedAt: new Date() },
    )
    .where(eq(schema.backups.id, r.b.id));
  if (b.successful && incremental) {
    // Door het retentiebeleid vergeten snapshots: hun rijen weg (nooit de nieuwe).
    const gone = (b.forgotten_snapshots ?? []).filter((id) => id !== b.snapshot_id);
    if (gone.length) {
      await getDb()
        .delete(schema.backups)
        .where(and(eq(schema.backups.serverId, r.s.id), eq(schema.backups.kind, "incremental"), inArray(schema.backups.snapshotId, gone), ne(schema.backups.id, r.b.id)));
      await logActivity({ action: "server.backup.prune", serverId: r.s.id, metadata: { kind: "incremental", snapshots: gone.length } });
    }
    if (b.pruned) await getDb().update(schema.serverBackupSettings).set({ lastPruneAt: new Date() }).where(eq(schema.serverBackupSettings.serverId, r.s.id));
  }
  await logActivity({
    action: b.successful ? "server.backup.completed" : b.error === "cancelled" ? "server.backup.cancelled" : "server.backup.failed",
    serverId: r.s.id,
    metadata: b.successful ? { id: r.b.id, sizeBytes: b.size_bytes ?? null } : { id: r.b.id, error: b.error?.slice(0, 2000) ?? null },
  });
  publish({ type: "backup.changed", uuid: r.s.uuid }, { kind: "server", uuid: r.s.uuid, need: "backup" });
  const bundle = await fetchServerByUuid(r.s.uuid);
  if (bundle) await thawWorld(bundle);
  if (b.successful) {
    await pruneBackups(r.s.id);
    await notifyServer(r.s.id, { kind: "backup_completed", name: r.b.name, sizeBytes: b.size_bytes ?? null });
  } else if (b.error !== "cancelled") await notifyServer(r.s.id, { kind: "backup_failed", name: r.b.name, error: b.error ?? "unknown error" }); // afgebroken door de gebruiker: geen melding
  return noContent();
});

export const reportRestore = remoteHandler<{ backup_id: string }>(async (req, node, { backup_id }) => {
  const b = await body(req, z.object({ successful: z.boolean(), error: z.string().nullish() }));
  if (!b) return error(400, "bad_request");
  const r = await backupOnNode(backup_id, node);
  if (!r) return error(404, "not_found");
  // De backup zelf blijft goed, ook als het herstel mislukte.
  await getDb().update(schema.backups).set({ status: "completed", error: b.successful ? null : (b.error?.slice(0, 2000) ?? "restore failed") }).where(eq(schema.backups.id, r.b.id));
  await logActivity({
    action: b.successful ? "server.backup.restore.completed" : "server.backup.restore.failed",
    serverId: r.s.id,
    metadata: b.successful ? { id: r.b.id } : { id: r.b.id, error: b.error?.slice(0, 2000) ?? null },
  });
  publish({ type: "backup.changed", uuid: r.s.uuid }, { kind: "server", uuid: r.s.uuid, need: "backup" });
  return noContent();
});

/** Resultaat van een hersteltest (panel-remote.yaml, reportBackupVerify). */
export const reportBackupVerify = remoteHandler<{ backup_id: string }>(async (req, node, { backup_id }) => {
  const b = await body(
    req,
    z.object({
      successful: z.boolean(),
      error: z.string().max(5000).nullish(),
      kind: z.enum(["full", "restic"]).optional(),
      encrypted: z.boolean().optional(),
      object_bytes: z.number().int().min(0).optional(),
      md5_checked: z.boolean().optional(),
      // restic check + proefherstel
      snapshot_id: z.string().regex(/^[a-f0-9]{8,64}$/).optional(),
      read_data_percent: z.number().int().min(0).max(100).optional(),
      sample_file: z.string().max(4096).optional(),
      sample_bytes: z.number().int().min(0).optional(),
      cancelled: z.boolean().optional(),
      files: z.number().int().min(0).optional(),
      dirs: z.number().int().min(0).optional(),
      symlinks: z.number().int().min(0).optional(),
      bytes: z.number().int().min(0).optional(),
      databases: z
        .array(z.object({ name: z.string().max(64), ok: z.boolean(), bytes: z.number().int().min(0).optional(), loaded: z.boolean().optional(), tables: z.number().int().min(0).optional(), error: z.string().max(2000).optional() }))
        .max(1000)
        .nullish(),
      duration_ms: z.number().int().min(0).optional(),
    }),
  );
  if (!b) return error(400, "bad_request");
  const n = Number(backup_id);
  if (!Number.isInteger(n) || n < 1 || !(await handleVerifyReport(n, node, b))) return error(404, "not_found");
  return noContent();
});

// ---------- git-deploy ----------

const DeployReportBody = z.object({
  status: z.enum(["succeeded", "failed", "cancelled"]),
  error: z.string().max(5000).nullish(),
  commit: z.object({ sha: z.string().max(64), author: z.string().max(500), message: z.string().max(2000), date: z.string().nullish() }).nullish(),
  log_tail: z.array(z.string().max(4000)).max(2000),
  duration_ms: z.number().int().min(0).optional(),
});

export const reportDeploy = remoteHandler<{ deploy_id: string }>(async (req, node, { deploy_id }) => {
  const b = await body(req, DeployReportBody);
  if (!b) return error(400, "bad_request");
  const n = Number(deploy_id);
  if (!Number.isInteger(n) || n < 1) return error(404, "not_found");
  const [r] = await getDb()
    .select({ d: schema.deploys, s: schema.servers })
    .from(schema.deploys)
    .innerJoin(schema.servers, eq(schema.servers.id, schema.deploys.serverId))
    .where(and(eq(schema.deploys.id, n), eq(schema.servers.nodeId, node.id)));
  if (!r) return error(404, "not_found");
  await finishDeploy(r.d, r.s, b);
  const bundle = await fetchServerByUuid(r.s.uuid);
  if (bundle) await runPendingRedeploy(bundle);
  return noContent();
});

// ---------- SFTP ----------

/**
 * Mislukte logins per IP en per (gebruikersnaam, IP). Bewust niet per gebruikersnaam alleen:
 * dan kan iedereen die `<naam>.<shortId>` kent de echte gebruiker buitensluiten.
 */
export const SFTP_LIMITS = { perIp: 30, perUserIp: 10, windowSeconds: 600 };

/** Hash van een willekeurig wachtwoord: een onbekende gebruiker kost even veel Argon2-werk als een fout wachtwoord. */
let dummyHash: Promise<string> | null = null;
/** Aantal Argon2-controles bij SFTP-logins (alleen voor de test op gelijke duur: elke poging hoort er precies één te doen). */
export const sftpArgonChecks = { n: 0 };

async function dummyArgon(password: string): Promise<void> {
  sftpArgonChecks.n++;
  dummyHash ??= argonHash(randomBytes(32).toString("hex"));
  try {
    await argonVerify(await dummyHash, password);
  } catch {
    /* niets */
  }
}

const forbidden = () => error(403, "forbidden", "onjuiste gegevens");

/** Rechten van een gebruiker op een server via SFTP: eigenaar alles, subuser zijn eigen rechten. */
async function sftpCandidates(serverId: number, ownerId: number) {
  const db = getDb();
  const owner = await db.select().from(schema.users).where(eq(schema.users.id, ownerId));
  const subs = await db
    .select({ user: schema.users, permissions: schema.subusers.permissions })
    .from(schema.subusers)
    .innerJoin(schema.users, eq(schema.users.id, schema.subusers.userId))
    .where(eq(schema.subusers.serverId, serverId));
  return [
    ...owner.map((user) => ({ user, permissions: [...ALL_PERMISSIONS] as string[] })),
    ...subs.map((s) => ({ user: s.user, permissions: s.permissions.filter((p) => (ALL_PERMISSIONS as readonly string[]).includes(p)) })),
  ];
}

async function checkSftpPassword(userId: number, serverId: number, password: string, perms: string[], work: { argon: boolean }): Promise<string[] | null> {
  const db = getDb();
  const [cred] = await db
    .select()
    .from(schema.sftpCredentials)
    .where(and(eq(schema.sftpCredentials.userId, userId), eq(schema.sftpCredentials.serverId, serverId)));
  if (cred) {
    work.argon = true;
    sftpArgonChecks.n++;
    try {
      if (await argonVerify(cred.passwordHash, password)) return perms;
    } catch {
      /* ongeldige hash */
    }
  }
  // API-sleutel: rechten = doorsnede van sleutel en gebruiker.
  if (password.length < 16) return null;
  const [key] = await db
    .select()
    .from(schema.apiKeys)
    .where(and(eq(schema.apiKeys.prefix, password.slice(0, 8)), eq(schema.apiKeys.userId, userId)));
  if (!key || !safeEqual(key.hash, sha256(password))) return null;
  if (key.expiresAt && key.expiresAt.getTime() <= Date.now()) return null;
  // Sleutel beperkt tot andere servers: geen login op deze.
  if (key.serverIds?.length && !key.serverIds.includes(serverId)) return null;
  await db.update(schema.apiKeys).set({ lastUsedAt: new Date() }).where(eq(schema.apiKeys.id, key.id));
  return perms.filter((p) => key.permissions.includes(p));
}

export const sftpAuth = remoteHandler(async (req, node) => {
  const b = await body(req, z.object({ username: z.string().min(1).max(200), password: z.string().min(1).max(1000), ip: z.string().max(100) }));
  if (!b) return error(400, "bad_request");
  const username = b.username.toLowerCase();
  const limiter = getLimiter();
  const ipKey = `sftp:ip:${b.ip}`;
  const userKey = `sftp:user:${username}:${b.ip}`;
  if ((await limiter.get(ipKey)) >= SFTP_LIMITS.perIp || (await limiter.get(userKey)) >= SFTP_LIMITS.perUserIp) {
    return error(429, "rate_limited", "te veel pogingen");
  }
  const work = { argon: false };
  const fail = async (reason: string, serverId?: number) => {
    // Onbekende gebruiker of geen SFTP-wachtwoord: toch één Argon2-controle (zelfde duur).
    if (!work.argon) await dummyArgon(b.password);
    await limiter.hit(ipKey, SFTP_LIMITS.windowSeconds);
    await limiter.hit(userKey, SFTP_LIMITS.windowSeconds);
    await logActivity({ action: "server.sftp.failed", serverId: serverId ?? null, metadata: { username, reason }, ip: b.ip });
    return forbidden();
  };

  const dot = username.lastIndexOf(".");
  const shortId = username.slice(dot + 1);
  if (dot <= 0 || !/^[0-9a-f]{8}$/.test(shortId)) return fail("format");
  const srvs = await getDb()
    .select()
    .from(schema.servers)
    .where(and(eq(schema.servers.nodeId, node.id), sql`${schema.servers.uuid}::text like ${`${shortId}%`}`));
  for (const srv of srvs) {
    for (const c of await sftpCandidates(srv.id, srv.ownerId)) {
      if (sftpUsername(c.user.name, c.user.discordId, srv.uuid) !== username) continue;
      const perms = await checkSftpPassword(c.user.id, srv.id, b.password, c.permissions, work);
      if (!perms) continue;
      if (c.user.blocked) return fail("blocked", srv.id);
      if (!perms.includes("files.read")) return fail("no_files_read", srv.id);
      // Opgeschort: geen SFTP, ook niet met een API-sleutel (admins gebruiken het paneel).
      if (srv.suspendedAt) return fail("suspended", srv.id);
      await limiter.reset(userKey);
      await logActivity({ action: "server.sftp.login", userId: c.user.id, serverId: srv.id, ip: b.ip });
      // SSH-shell (recht terminal) alleen als de admin de terminal globaal en voor deze server toestaat.
      const shell = srv.terminalAllowed && (await getTerminalEnabled());
      return json(200, { server_uuid: srv.uuid, user_id: String(c.user.id), permissions: shell ? perms : perms.filter((p) => p !== "terminal") });
    }
  }
  return fail("invalid", srvs[0]?.id);
});

// ---------- HTTP(S)-relay ----------

export const getRelayConfig = remoteHandler(async (_req, node) => json(200, await relayConfigFor(node)));

export const reportRelayStatus = remoteHandler(async (req, node) => {
  const b = await body(
    req,
    z.object({
      edge_node_id: z.number().int(),
      connected: z.boolean(),
      connected_at: z.string().max(40).nullable().optional(),
      latency_ms: z.number().nullable().optional(),
      last_error: z.string().max(2000).nullable().optional(),
      last_error_at: z.string().max(40).nullable().optional(),
      reconnects: z.number().int().min(0).optional(),
      http_mode: z.enum(["direct", "relay", "npm"]).optional(),
    }),
  );
  if (!b) return error(400, "bad_request");
  // Alleen meldingen over de relay die het panel heeft toegewezen.
  if (b.edge_node_id !== node.httpRelayNodeId) return noContent();
  await storeRelayReport(node, { ...b, http_mode: b.http_mode === "npm" ? undefined : b.http_mode });
  return noContent();
});

// ---------- Nginx Proxy Manager ----------

export const getNpmConfig = remoteHandler(async (_req, node) => json(200, npmConfigFor(node)));

export const reportNpmStatus = remoteHandler(async (req, node) => {
  const b = await body(
    req,
    z.object({
      http_mode: z.string().max(20).optional(),
      configured: z.boolean().optional(),
      caddy_addr: z.string().max(300).nullable().optional(),
      forward: z.string().max(300).nullable().optional(),
      state: z.string().max(40),
      error: z.string().max(4000).nullable().optional(),
      version: z.string().max(100).nullable().optional(),
      proxy_hosts: z.number().int().min(0).optional(),
      managed_hosts: z.number().int().min(0).optional(),
      conflicts: z.array(z.string().max(300)).max(1000).nullable().optional(),
      hosts: z.array(z.object({ host: z.string().max(300), ssl: z.string().max(20), error: z.string().max(4000).nullable().optional() }).passthrough()).max(2000).nullable().optional(),
      checked_at: z.string().max(40).nullable().optional(),
    }),
  );
  if (!b) return error(400, "bad_request");
  await storeNpmReport(node, b);
  return noContent();
});

// ---------- secundaire nameserver (zie ./dns-secondary) ----------

export const getDnsConfig = remoteHandler(async (_req, node) => json(200, await dnsConfigFor(node)));

const isoOrNull = z.string().max(40).nullable().optional();
export const reportDnsStatus = remoteHandler(async (req, node) => {
  const b = await body(
    req,
    z.object({
      enabled: z.boolean(),
      configured: z.boolean().optional(),
      running: z.boolean(),
      tsig_key_name: z.string().max(260).optional(),
      error: z.string().max(4000).nullable().optional(),
      zones: z
        .array(
          z.object({
            name: z.string().min(1).max(260),
            serial: z.number().int().min(0).max(4294967295).nullable(),
            catalog: z.boolean().optional(),
            last_transfer_at: isoOrNull,
            last_refresh_at: isoOrNull,
            expires_in_s: z.number().int().nullable().optional(),
            error: z.string().max(4000).nullable().optional(),
          }),
        )
        .max(20000)
        .nullable(),
      errors: z.array(z.string().max(4000)).max(200).nullable().optional(),
      checked_at: isoOrNull,
    }),
  );
  if (!b) return error(400, "bad_request");
  await storeDnsReport(node, { ...b, zones: b.zones ?? [], errors: b.errors ?? [] });
  return noContent();
});

export const enrollDns = remoteHandler(async (req, node) => {
  const raw = await req.text().catch(() => "");
  let parsed: unknown = {};
  try {
    parsed = raw ? JSON.parse(raw) : {};
  } catch {
    return error(400, "bad_request");
  }
  const r = z.object({ ipv4: z.ipv4().optional(), ipv6: z.ipv6().optional() }).safeParse(parsed);
  if (!r.success) return error(400, "bad_request");
  const out = await enrollNode(node, r.data);
  if (out === "local") return error(409, "dns_local_is_primary", "the panel machine runs the primary nameserver");
  return json(200, out);
});

// ---------- fouten van de daemon (foutenoverzicht) ----------

const NodeErrors = z.object({
  errors: z
    .array(
      z.object({
        kind: z.string().min(1).max(64),
        message: z.string().min(1).max(1000),
        server_uuid: z.string().uuid().optional(),
        count: z.number().int().min(1).max(1_000_000),
        first_at: z.string().datetime({ offset: true }),
        last_at: z.string().datetime({ offset: true }),
      }),
    )
    .max(200),
});

export const reportNodeErrors = remoteHandler(async (req, node) => {
  const b = await body(req, NodeErrors);
  if (!b) return error(400, "bad_request");
  for (const e of b.errors) {
    // Een server_uuid telt alleen als die server op deze node staat.
    const s = e.server_uuid ? await serverOnNode(e.server_uuid, node) : null;
    await reportError({ source: "daemon", kind: e.kind, message: e.message, count: e.count, at: new Date(e.last_at), nodeId: node.id, serverId: s?.id ?? null, link: s ? `/servers/${s.uuid}` : `/admin/nodes/${node.id}` });
  }
  return noContent();
});
