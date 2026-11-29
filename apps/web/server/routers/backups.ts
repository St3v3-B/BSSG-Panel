/** backups.* (backup.create / backup.restore) en admin.s3Targets.*. */
import type { Ctx, Implementation } from "@panel/api";
import { TRPCError } from "@trpc/server";
import { and, asc, count, desc, eq, inArray } from "drizzle-orm";
import { logActivity } from "../activity";
import { databaseCredentials, deleteBackup, localLocationDaemon, startBackup, toBackup } from "../backups";
import { DaemonHttpError, call, daemonFor, toTrpcError } from "../daemon";
import { getDb, schema } from "../db";
import { decrypt, encrypt } from "../lib/crypto";
import { isS3, presignGet, s3Credentials, testTarget, supportsIncremental } from "../lib/s3";
import { backupIdentity, backupSecurityStatus, createRecoveryKey, deleteBackupKey, rotateBackupKey, updateBackupSecurity } from "../backup-security";
import { pickBackupToVerify, pickSnapshotToCheck, recentVerifications, startVerification } from "../backup-verify";
import { pickMailItemToVerify, recentMailVerifications, startMailVerification } from "../mail/backup-verify";
import { backupLocationMissing } from "@panel/api";
import { createHash } from "node:crypto";
import { isFullAdmin, requireServer, type ServerAccess } from "../servers-data";
import { assertPlanBackupRoom } from "../billing/plans";
import { cleanPath, existingRepo, repoCredentials, restoreDirName, settingsRow, toSettings, updateSettings } from "../backups-restic";

const ok = { ok: true as const };
const uid = (ctx: Ctx) => ctx.session!.userId;
type BackupRow = typeof schema.backups.$inferSelect;
type S3Row = typeof schema.s3Targets.$inferSelect;

/** Backup op id, met servercontrole voor `need`. */
async function backupFor(ctx: Ctx, id: number, need: "backup.create" | "backup.restore") {
  const [row] = await getDb()
    .select({ b: schema.backups, uuid: schema.servers.uuid })
    .from(schema.backups)
    .innerJoin(schema.servers, eq(schema.servers.id, schema.backups.serverId))
    .where(eq(schema.backups.id, id));
  if (!row) throw new TRPCError({ code: "NOT_FOUND", message: "BACKUP_NOT_FOUND" });
  const a = await requireServer(ctx, row.uuid, need);
  return { b: row.b, a, uuid: row.uuid };
}

async function targetOf(b: BackupRow): Promise<S3Row> {
  const [t] = b.s3TargetId ? await getDb().select().from(schema.s3Targets).where(eq(schema.s3Targets.id, b.s3TargetId)) : [];
  if (!t) throw new TRPCError({ code: "PRECONDITION_FAILED", message: "S3_TARGET_GONE" });
  return t;
}

const ACTIVE = ["pending", "running", "restoring"] as const;
const hasAny = (a: ServerAccess) => a.permissions.includes("backup.create") || a.permissions.includes("backup.restore");

export const backups: Implementation["backups"] = {
  list: async ({ input, ctx }) => {
    const a = await requireServer(ctx, input.uuid, "any");
    if (!hasAny(a)) throw new TRPCError({ code: "FORBIDDEN", message: "MISSING_PERMISSION: backup.create" });
    const rows = await getDb().select().from(schema.backups).where(eq(schema.backups.serverId, a.bundle.server.id)).orderBy(desc(schema.backups.id));
    return rows.map((r) => toBackup(r, input.uuid));
  },

  create: async ({ input, ctx }) => {
    const a = await requireServer(ctx, input.uuid, "backup.create");
    if (!isFullAdmin(ctx)) await assertPlanBackupRoom(a.bundle.server.id);
    const row = await startBackup(a.bundle, { name: input.name, includeDatabases: input.includeDatabases, userId: uid(ctx), kind: input.kind });
    return toBackup(row, input.uuid);
  },

  restore: async ({ input, ctx }) => {
    const { b, a, uuid } = await backupFor(ctx, input.id, "backup.restore");
    const incremental = b.kind === "incremental";
    if (b.status !== "completed" || !(incremental ? b.snapshotId : b.sha256)) throw new TRPCError({ code: "CONFLICT", message: "BACKUP_NOT_COMPLETED" });
    const target = await targetOf(b);
    const repo = incremental ? await existingRepo(b.serverId, b.s3TargetId) : null;
    const databases = b.includesDatabases ? await databaseCredentials(b.serverId) : [];
    await getDb().update(schema.backups).set({ status: "restoring", error: null }).where(eq(schema.backups.id, b.id));
    try {
      if (repo) await call(() => daemonFor(a.bundle.node).restoreResticBackup(uuid, b.id, { ...repoCredentials(repo), snapshot_id: b.snapshotId!, databases }));
      else {
        // Versleuteld: de privésleutel alleen voor dit verzoek (en alleen dan); oude backups zonder.
        const enc = b.encryption === "age" ? { encrypted: true, identity: await backupIdentity(b.encryptionKeyId) } : {};
        await call(() => daemonFor(a.bundle.node).restoreBackup(uuid, b.id, { s3: s3Credentials(target), key: b.s3Key, sha256: b.sha256!, ...(b.md5 ? { md5: b.md5 } : {}), databases, ...enc }));
      }
    } catch (e) {
      await getDb().update(schema.backups).set({ status: "completed" }).where(eq(schema.backups.id, b.id));
      throw e;
    }
    await logActivity({ action: "server.backup.restore", userId: uid(ctx), serverId: b.serverId, metadata: { id: b.id, name: b.name }, ip: ctx.ip, ctx });
    return ok;
  },

  delete: async ({ input, ctx }) => {
    const { b } = await backupFor(ctx, input.id, "backup.create");
    if (b.status === "pending" || b.status === "running" || b.status === "restoring") throw new TRPCError({ code: "CONFLICT", message: "BACKUP_BUSY" });
    await deleteBackup(b);
    await logActivity({ action: "server.backup.delete", userId: uid(ctx), serverId: b.serverId, metadata: { id: b.id, name: b.name }, ip: ctx.ip, ctx });
    return ok;
  },

  downloadUrl: async ({ input, ctx }) => {
    const { b, uuid } = await backupFor(ctx, input.id, "backup.restore");
    if (b.status !== "completed" && b.status !== "restoring") throw new TRPCError({ code: "CONFLICT", message: "BACKUP_NOT_COMPLETED" });
    if (b.kind === "incremental") throw new TRPCError({ code: "CONFLICT", message: "NOT_DOWNLOADABLE" });
    const encrypted = b.encryption === "age";
    // De versleutelde bytes (age) alleen voor een admin; de gebruiker krijgt een ontsleutelde tar.zst via het panel.
    const raw = encrypted && input.encrypted;
    if (raw && !isFullAdmin(ctx)) throw new TRPCError({ code: "FORBIDDEN", message: "NOT_ADMIN" });
    const target = await targetOf(b);
    const seconds = 600;
    const filename = `${uuid.slice(0, 8)}-backup-${b.id}.tar.zst${raw ? ".age" : ""}`;
    // S3 onversleuteld (of de versleutelde variant): presigned URL rechtstreeks naar de bucket. Versleuteld, en SFTP/FTP/SMB:
    // het panel streamt via de lokale daemon (sessie-cookie), die bij een versleutelde backup onderweg ontsleutelt.
    const url = isS3(target) && (!encrypted || raw) ? await presignGet(target, b.s3Key, seconds, filename) : `/api/backups/${b.id}/download${raw ? "?encrypted=1" : ""}`;
    await logActivity({ action: "server.backup.download", userId: uid(ctx), serverId: b.serverId, metadata: { id: b.id, ...(encrypted ? { decrypted: !raw } : {}) }, ip: ctx.ip, ctx });
    return { url, expiresAt: new Date(Date.now() + seconds * 1000) };
  },

  progress: async ({ input, ctx }) => {
    const a = await requireServer(ctx, input.uuid, "any");
    if (!hasAny(a)) throw new TRPCError({ code: "FORBIDDEN", message: "MISSING_PERMISSION: backup.create" });
    // Alleen de daemon vragen als er volgens de database iets loopt.
    const [active] = await getDb()
      .select({ id: schema.backups.id })
      .from(schema.backups)
      .where(and(eq(schema.backups.serverId, a.bundle.server.id), inArray(schema.backups.status, ACTIVE)))
      .limit(1);
    if (!active) return null;
    let p;
    try {
      p = await daemonFor(a.bundle.node).backupProgress(input.uuid);
    } catch {
      return null; // node onbereikbaar of oude daemon: de UI valt terug op "loopt"
    }
    if (!p) return null;
    return {
      backupId: p.backup_id,
      operation: p.operation,
      phase: p.phase,
      bytes: p.bytes,
      totalBytes: p.total_bytes,
      percent: Math.max(0, Math.min(100, p.percent)),
      etaSeconds: p.eta_seconds ?? null,
      startedAt: new Date(p.started_at),
      cancellable: p.cancellable,
    };
  },

  cancel: async ({ input, ctx }) => {
    const [row] = await getDb().select({ status: schema.backups.status }).from(schema.backups).where(eq(schema.backups.id, input.id));
    const restoring = row?.status === "restoring";
    const { b, a, uuid } = await backupFor(ctx, input.id, restoring ? "backup.restore" : "backup.create");
    if (!(ACTIVE as readonly string[]).includes(b.status)) throw new TRPCError({ code: "CONFLICT", message: "BACKUP_NOT_RUNNING" });
    try {
      await daemonFor(a.bundle.node).cancelBackup(uuid, b.id);
    } catch (e) {
      if (e instanceof DaemonHttpError && e.status === 404 && e.code === "not_running") throw new TRPCError({ code: "CONFLICT", message: "BACKUP_NOT_RUNNING" });
      if (e instanceof DaemonHttpError && e.status === 409) throw new TRPCError({ code: "CONFLICT", message: "BACKUP_NOT_CANCELLABLE" });
      throw toTrpcError(e);
    }
    await logActivity({ action: restoring ? "server.backup.restore.cancel" : "server.backup.cancel", userId: uid(ctx), serverId: b.serverId, metadata: { id: b.id, name: b.name }, ip: ctx.ip, ctx });
    return ok;
  },

  // ---------- incrementeel (restic) ----------

  settings: async ({ input, ctx }) => {
    const a = await requireServer(ctx, input.uuid, "any");
    if (!hasAny(a)) throw new TRPCError({ code: "FORBIDDEN", message: "MISSING_PERMISSION: backup.create" });
    return toSettings(await settingsRow(a.bundle.server.id));
  },

  updateSettings: async ({ input, ctx }) => {
    const a = await requireServer(ctx, input.uuid, "backup.create");
    const out = await updateSettings(a.bundle.server.id, input.defaultKind, input.retention);
    await logActivity({ action: "server.backup.settings", userId: uid(ctx), serverId: a.bundle.server.id, metadata: { defaultKind: input.defaultKind, ...input.retention }, ip: ctx.ip, ctx });
    return out;
  },

  browse: async ({ input, ctx }) => {
    const { b, a, uuid } = await backupFor(ctx, input.id, "backup.restore");
    if (b.kind !== "incremental") throw new TRPCError({ code: "CONFLICT", message: "NOT_INCREMENTAL" });
    if ((b.status !== "completed" && b.status !== "restoring") || !b.snapshotId) throw new TRPCError({ code: "CONFLICT", message: "BACKUP_NOT_COMPLETED" });
    const path = cleanPath(input.path);
    const repo = await existingRepo(b.serverId, b.s3TargetId);
    const r = await call(() => daemonFor(a.bundle.node).resticLs(uuid, { ...repoCredentials(repo), snapshot_id: b.snapshotId!, path: `/${path}` }));
    return {
      path,
      entries: r.entries.map((e) => ({ name: e.name, path: e.path, type: e.type, sizeBytes: e.size, modifiedAt: e.mtime && !e.mtime.startsWith("0001-") ? new Date(e.mtime) : null })),
      truncated: r.truncated,
    };
  },

  restoreFiles: async ({ input, ctx }) => {
    const { b, a, uuid } = await backupFor(ctx, input.id, "backup.restore");
    if (b.kind !== "incremental") throw new TRPCError({ code: "CONFLICT", message: "NOT_INCREMENTAL" });
    if (b.status !== "completed" || !b.snapshotId) throw new TRPCError({ code: "CONFLICT", message: "BACKUP_NOT_COMPLETED" });
    const paths = [...new Set(input.paths.map(cleanPath))];
    if (paths.some((p) => p === "")) throw new TRPCError({ code: "BAD_REQUEST", message: "INVALID_PATH" });
    const dir = input.destination === "subdir" ? restoreDirName() : null;
    const repo = await existingRepo(b.serverId, b.s3TargetId);
    await getDb().update(schema.backups).set({ status: "restoring", error: null }).where(eq(schema.backups.id, b.id));
    try {
      await call(() => daemonFor(a.bundle.node).restoreResticBackup(uuid, b.id, { ...repoCredentials(repo), snapshot_id: b.snapshotId!, databases: [], paths, ...(dir ? { destination: dir } : {}) }));
    } catch (e) {
      await getDb().update(schema.backups).set({ status: "completed" }).where(eq(schema.backups.id, b.id));
      throw e;
    }
    await logActivity({ action: "server.backup.restore_files", userId: uid(ctx), serverId: b.serverId, metadata: { id: b.id, name: b.name, paths: paths.slice(0, 20), count: paths.length, directory: dir }, ip: ctx.ip, ctx });
    return { ok: true as const, directory: dir ? `/${dir}` : null };
  },
};


// ---------- admin.s3Targets (backuplocaties: S3, SFTP, FTP, SMB) ----------

/** Vingerafdruk (SHA256:…, zoals ssh-keygen -l) van een authorized_keys-regel. */
export function hostKeyFingerprint(line: string | null | undefined): string | null {
  const b64 = line?.trim().split(/\s+/)[1];
  if (!b64) return null;
  return `SHA256:${createHash("sha256").update(Buffer.from(b64, "base64")).digest("base64").replace(/=+$/, "")}`;
}

const out = (t: S3Row) => ({
  id: t.id,
  name: t.name,
  kind: (t.kind ?? "s3") as "s3" | "sftp" | "ftp" | "smb",
  endpoint: t.endpoint,
  bucket: t.bucket,
  region: t.region,
  pathStyle: t.pathStyle,
  accessKeyPreview: isS3(t) ? decrypt(t.accessKeyEnc).slice(0, 4) : "",
  host: t.host ?? null,
  port: t.port ?? null,
  username: t.username ?? null,
  path: t.path ?? null,
  share: t.share ?? null,
  domain: t.domain ?? null,
  ftpTls: t.ftpTls,
  hostKeyFingerprint: hostKeyFingerprint(t.hostKey),
  supportsIncremental: supportsIncremental(t),
  objectLockMode: t.objectLockMode === "governance" || t.objectLockMode === "compliance" ? (t.objectLockMode as "governance" | "compliance") : null,
  objectLockDays: t.objectLockDays,
  verifyIntervalDays: t.verifyIntervalDays,
  lastVerifyAt: t.lastVerifyAt,
});

async function targetById(id: number): Promise<S3Row> {
  const [t] = await getDb().select().from(schema.s3Targets).where(eq(schema.s3Targets.id, id));
  if (!t) throw new TRPCError({ code: "NOT_FOUND", message: "S3_TARGET_NOT_FOUND" });
  return t;
}

const missing = (fields: string[]) => new TRPCError({ code: "BAD_REQUEST", message: `LOCATION_INCOMPLETE: ${fields.join(", ")}` });
const cleanPathField = (p: string | null | undefined) => (p ? p.replace(/\/+$/, "") || "/" : null);

export const s3Targets: Implementation["admin"]["s3Targets"] = {
  list: async () => (await getDb().select().from(schema.s3Targets).orderBy(asc(schema.s3Targets.id))).map(out),

  create: async ({ input, ctx }) => {
    const s3 = input.kind === "s3";
    const [t] = await getDb()
      .insert(schema.s3Targets)
      .values({
        name: input.name,
        kind: input.kind,
        endpoint: s3 ? input.endpoint!.replace(/\/+$/, "") : "",
        bucket: s3 ? input.bucket! : "",
        region: input.region,
        pathStyle: input.pathStyle,
        accessKeyEnc: encrypt(s3 ? input.accessKey! : ""),
        secretKeyEnc: encrypt(s3 ? input.secretKey! : ""),
        ...(s3
          ? {}
          : {
              host: input.host!,
              port: input.port ?? null,
              username: input.username!,
              passwordEnc: encrypt(input.password!),
              path: cleanPathField(input.path),
              share: input.kind === "smb" ? input.share! : null,
              domain: input.kind === "smb" ? input.domain || null : null,
              ftpTls: input.kind === "ftp" && input.ftpTls,
            }),
        ...(s3 && input.objectLockMode ? { objectLockMode: input.objectLockMode, objectLockDays: input.objectLockDays! } : {}),
        ...(input.verifyIntervalDays !== undefined ? { verifyIntervalDays: input.verifyIntervalDays } : {}),
      })
      .returning();
    await logActivity({ action: "admin.s3_target.create", userId: uid(ctx), metadata: { id: t!.id, name: t!.name, kind: t!.kind }, ip: ctx.ip, ctx });
    return out(t!);
  },

  update: async ({ input, ctx }) => {
    const { id, accessKey, secretKey, password, endpoint, kind, path, ...rest } = input;
    const cur = await targetById(id);
    const set: Partial<typeof schema.s3Targets.$inferInsert> = { ...rest };
    if (kind) set.kind = kind;
    if (endpoint) set.endpoint = endpoint.replace(/\/+$/, "");
    if (accessKey) set.accessKeyEnc = encrypt(accessKey);
    if (secretKey) set.secretKeyEnc = encrypt(secretKey);
    if (password) set.passwordEnc = encrypt(password);
    if (path !== undefined) set.path = cleanPathField(path);
    // Andere server of soort: de vastgelegde SFTP-host-sleutel geldt niet meer (opnieuw testen).
    if ((set.host !== undefined && set.host !== cur.host) || (set.port !== undefined && set.port !== cur.port) || (kind && kind !== cur.kind)) set.hostKey = null;
    // Object lock uitzetten: retentie op 0 (al geüploade backups houden hun eigen vergrendeling).
    if (set.objectLockMode === null) set.objectLockDays = 0;
    const merged = { ...cur, ...set };
    // Een vergrendelde bucket kan geen restic-repository dragen: niet aanzetten als die er al is.
    if (merged.objectLockMode && !cur.objectLockMode) {
      const [repo] = await getDb().select({ n: count() }).from(schema.serverBackupSettings).where(eq(schema.serverBackupSettings.resticS3TargetId, id));
      if (Number(repo?.n ?? 0) > 0) throw new TRPCError({ code: "CONFLICT", message: "LOCATION_HAS_INCREMENTAL" });
    }
    const need = backupLocationMissing({
      kind: merged.kind as "s3" | "sftp" | "ftp" | "smb",
      endpoint: merged.endpoint,
      bucket: merged.bucket,
      accessKey: merged.kind === "s3" ? decrypt(merged.accessKeyEnc) : null,
      secretKey: merged.kind === "s3" ? decrypt(merged.secretKeyEnc) : null,
      host: merged.host,
      username: merged.username,
      password: merged.passwordEnc ? "set" : null,
      share: merged.share,
      objectLockMode: merged.objectLockMode as "governance" | "compliance" | null,
      objectLockDays: merged.objectLockDays,
    });
    if (need.length) throw missing(need);
    const [t] = Object.keys(set).length ? await getDb().update(schema.s3Targets).set(set).where(eq(schema.s3Targets.id, id)).returning() : [cur];
    await logActivity({ action: "admin.s3_target.update", userId: uid(ctx), metadata: { id, fields: Object.keys(input).filter((k) => k !== "id") }, ip: ctx.ip, ctx });
    return out(t!);
  },

  delete: async ({ input, ctx }) => {
    const t = await targetById(input.id);
    const [used] = await getDb().select({ n: count() }).from(schema.backups).where(eq(schema.backups.s3TargetId, t.id));
    if (Number(used?.n ?? 0) > 0) throw new TRPCError({ code: "CONFLICT", message: "S3_TARGET_IN_USE" });
    await getDb().delete(schema.s3Targets).where(eq(schema.s3Targets.id, t.id)); // nodes.s3_target_id wordt null
    await logActivity({ action: "admin.s3_target.delete", userId: uid(ctx), metadata: { id: t.id, name: t.name }, ip: ctx.ip, ctx });
    return ok;
  },

  test: async ({ input, ctx }) => {
    const t = await targetById(input.id);
    const r = await testTarget(t, localLocationDaemon);
    // SFTP: de host-sleutel bij de eerste geslaagde test vastleggen (trust on first use); daarna moet hij gelijk blijven.
    if (r.ok && t.kind === "sftp" && !t.hostKey && r.hostKey) {
      await getDb().update(schema.s3Targets).set({ hostKey: r.hostKey }).where(eq(schema.s3Targets.id, t.id));
      await logActivity({ action: "admin.s3_target.host_key", userId: uid(ctx), metadata: { id: t.id, fingerprint: r.hostKeyFingerprint }, ip: ctx.ip, ctx });
    }
    return { ok: r.ok, error: r.error, hostKeyFingerprint: r.hostKeyFingerprint ?? hostKeyFingerprint(t.hostKey), objectLock: r.objectLock ?? null };
  },
};

// ---------- admin.backupSecurity (versleuteling, herstelsleutel, hersteltests) ----------

export const backupSecurity: Implementation["admin"]["backupSecurity"] = {
  get: async () => backupSecurityStatus(await recentVerifications(), await recentMailVerifications()),

  update: async ({ input, ctx }) => {
    await updateBackupSecurity(input);
    await logActivity({ action: "admin.backup_security.update", userId: uid(ctx), metadata: { ...input }, ip: ctx.ip, ctx });
    return backupSecurityStatus(await recentVerifications(), await recentMailVerifications());
  },

  createRecoveryKey: async ({ input, ctx }) => {
    const k = await createRecoveryKey(input.replace);
    // Alleen de publieke helft in het log.
    await logActivity({ action: "admin.backup_security.recovery_key", userId: uid(ctx), metadata: { publicKey: k.publicKey, replaced: input.replace }, ip: ctx.ip, ctx });
    return k;
  },

  rotateKey: async ({ ctx }) => {
    const k = await rotateBackupKey();
    await logActivity({ action: "admin.backup_security.rotate_key", userId: uid(ctx), metadata: { id: k.id, publicKey: k.publicKey, previousId: k.previousId }, ip: ctx.ip, ctx });
    return backupSecurityStatus(await recentVerifications(), await recentMailVerifications());
  },

  deleteKey: async ({ input, ctx }) => {
    const k = await deleteBackupKey(input.id);
    await logActivity({ action: "admin.backup_security.delete_key", userId: uid(ctx), metadata: { id: input.id, publicKey: k.publicKey }, ip: ctx.ip, ctx });
    return backupSecurityStatus(await recentVerifications(), await recentMailVerifications());
  },

  verifyNow: async ({ input, ctx }) => {
    const db = getDb();
    const shuffledTargets = async () => (await db.select({ id: schema.s3Targets.id }).from(schema.s3Targets)).map((r) => r.id).sort(() => Math.random() - 0.5);
    if (input.kind === "mail") {
      // Mailbackup: één mailbox-object (backupId = backup-item) of een willekeurige recente.
      let item: typeof schema.mailBackupItems.$inferSelect | null = null;
      if (input.backupId) {
        const [row] = await db.select().from(schema.mailBackupItems).where(eq(schema.mailBackupItems.id, input.backupId));
        item = row ?? null;
        if (!item) throw new TRPCError({ code: "NOT_FOUND", message: "BACKUP_NOT_FOUND" });
      } else {
        for (const id of input.s3TargetId ? [input.s3TargetId] : await shuffledTargets()) if ((item = await pickMailItemToVerify(id))) break;
      }
      if (!item || item.status !== "completed" || !item.sha256) throw new TRPCError({ code: "CONFLICT", message: "NO_BACKUP_TO_VERIFY" });
      await startMailVerification(item, { userId: uid(ctx), reason: "manual" });
      return { backupId: item.id, kind: "mail" as const };
    }
    let b: BackupRow | null = null;
    if (input.backupId) {
      const [row] = await db.select().from(schema.backups).where(eq(schema.backups.id, input.backupId));
      b = row ?? null;
      if (!b) throw new TRPCError({ code: "NOT_FOUND", message: "BACKUP_NOT_FOUND" });
    } else if (input.kind === "incremental") {
      b = await pickSnapshotToCheck(input.s3TargetId ? { s3TargetId: input.s3TargetId } : {});
    } else if (input.s3TargetId) {
      b = await pickBackupToVerify(input.s3TargetId);
    } else {
      for (const id of await shuffledTargets()) if ((b = await pickBackupToVerify(id))) break;
    }
    const verifiable = b && b.status === "completed" && (b.kind === "incremental" ? !!b.snapshotId : b.kind === "full" && !!b.sha256);
    if (!b || !verifiable) throw new TRPCError({ code: "CONFLICT", message: "NO_BACKUP_TO_VERIFY" });
    await startVerification(b, { userId: uid(ctx), reason: "manual" });
    return { backupId: b.id, kind: b.kind === "incremental" ? ("incremental" as const) : ("full" as const) };
  },
};

// ---------- download van SFTP/FTP/SMB-backups (route /api/backups/[id]/download) ----------

const HTTP_OF: Record<string, number> = { UNAUTHORIZED: 401, FORBIDDEN: 403, NOT_FOUND: 404, CONFLICT: 409, PRECONDITION_FAILED: 412, TOO_MANY_REQUESTS: 429 };

/**
 * Streamt een backup via de lokale daemon. Zelfde controles als backups.downloadUrl (sessie, recht backup.restore,
 * voltooid, geen incrementele backup). Een versleutelde backup komt ontsleuteld (de daemon krijgt de sleutel voor dit
 * verzoek), ook van S3; `?encrypted=1` geeft de versleutelde bytes (alleen admins). Onversleuteld van S3: presigned URL.
 */
export async function streamBackupDownload(req: Request, id: number, ctxFor: (req: Request) => Promise<Ctx>): Promise<Response> {
  try {
    const ctx = await ctxFor(req);
    if (!ctx.session) throw new TRPCError({ code: "UNAUTHORIZED" });
    const { b, uuid } = await backupFor(ctx, id, "backup.restore");
    if (b.status !== "completed" && b.status !== "restoring") throw new TRPCError({ code: "CONFLICT", message: "BACKUP_NOT_COMPLETED" });
    if (b.kind === "incremental") throw new TRPCError({ code: "CONFLICT", message: "NOT_DOWNLOADABLE" });
    const target = await targetOf(b);
    const encrypted = b.encryption === "age";
    const raw = encrypted && new URL(req.url).searchParams.get("encrypted") === "1";
    if (raw && !isFullAdmin(ctx)) throw new TRPCError({ code: "FORBIDDEN", message: "NOT_ADMIN" });
    if (isS3(target) && (!encrypted || raw)) throw new TRPCError({ code: "CONFLICT", message: "USE_PRESIGNED_URL" });
    const decrypt = encrypted && !raw ? { identity: await backupIdentity(b.encryptionKeyId), encrypted: true } : undefined;
    // De daemon controleert SHA-256 en MD5 onderweg; klopt er iets niet, dan breekt de download af.
    const res = await (await localLocationDaemon()).downloadBackupObject(s3Credentials(target), b.s3Key, req.signal, decrypt, { sha256: b.sha256, md5: b.md5 });
    await logActivity({ action: "server.backup.download", userId: uid(ctx), serverId: b.serverId, metadata: { id: b.id, ...(encrypted ? { decrypted: !raw } : {}) }, ip: ctx.ip, ctx });
    const headers = new Headers({
      "content-type": raw ? "application/octet-stream" : "application/zstd",
      "content-disposition": `attachment; filename="${uuid.slice(0, 8)}-backup-${b.id}.tar.zst${raw ? ".age" : ""}"`,
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
    });
    // Ontsleuteld is de lengte vooraf onbekend (de daemon stuurt dan geen Content-Length).
    const len = res.headers.get("content-length");
    if (len && !decrypt) headers.set("content-length", len);
    return new Response(res.body, { status: 200, headers });
  } catch (e) {
    const err: TRPCError = e instanceof TRPCError ? e : (toTrpcError(e) as TRPCError);
    return new Response(JSON.stringify({ error: err.message || err.code }), { status: HTTP_OF[err.code] ?? 502, headers: { "content-type": "application/json" } });
  }
}
