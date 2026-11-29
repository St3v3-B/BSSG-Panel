/**
 * Automatische hersteltests van volledige backups (docs/backups.md, "Automatic restore tests").
 *
 * Per locatie (s3_targets.verify_interval_days, null = globaal `backup_verify_interval_days`, standaard 7) kiest het
 * panel een willekeurige van de recentste voltooide volledige backups en laat de node van die server hem testen
 * (`POST /api/servers/{uuid}/backups/{id}/verify`): downloaden, SHA-256, ontsleutelen, volledig uitpakken in een
 * wegwerpcontainer zonder netwerk, dumps controleren of laden. Het resultaat komt via
 * `POST /api/remote/backups/{id}/verify` bij de backup (verify_status/verified_at/verify_error/verify_details), in het
 * realtime-kanaal (`backup.changed`) en bij een fout als melding (`backup_verify_failed`). De daemon controleert SHA-256
 * én (als bekend) MD5 van het object.
 *
 * Incrementele backups (restic): per repository (server_backup_settings.last_check_at, zelfde interval als de
 * locatie) `restic check --read-data-subset=<n>%` (setting `backup_restic_check_percent`, standaard 5) plus een
 * proefherstel van een klein willekeurig bestand uit de laatste snapshot
 * (`POST /api/servers/{uuid}/restic/backups/{id}/check`); het resultaat komt bij die snapshot, net als hierboven.
 * Mailbackups: ./mail/backup-verify.ts (zelfde instellingen per locatie en globaal).
 */
import type { BackupSecurity } from "@panel/api";
import { TRPCError } from "@trpc/server";
import { and, desc, eq, inArray, isNotNull, lt } from "drizzle-orm";
import { logActivity } from "./activity";
import { backupIdentity, verifySettings } from "./backup-security";
import { toVerification } from "./backup-verify-format";
import { DaemonHttpError, daemonFor, toTrpcError } from "./daemon";
import { getDb, schema } from "./db";
import { s3Credentials } from "./lib/s3";
import { existingRepo, repoCredentials } from "./backups-restic";
import { mailVerifyTick } from "./mail/backup-verify";
import { notify, targetForServer } from "./notify";
import { publish } from "./realtime/bus";

type BackupRow = typeof schema.backups.$inferSelect;
type NodeRow = typeof schema.nodes.$inferSelect;

/** Uit de recentste zoveel voltooide backups wordt er één gekozen. */
export const VERIFY_CANDIDATES = 10;
/** Zonder rapport zo lang: mislukt. */
export const VERIFY_STALE_MS = 7 * 3_600_000;
/** De tik draait hooguit zo vaak (de scheduler tikt elke 15 s). */
const TICK_EVERY_MS = 10 * 60_000;

/** Start een hersteltest van een backup (incrementeel: van de repository, met deze snapshot). CONFLICT NOT_VERIFIABLE / VERIFY_BUSY; daemonfouten gooien (de oude status blijft). */
export async function startVerification(b: BackupRow, o: { userId: number | null; reason: "schedule" | "manual" }): Promise<void> {
  if (b.kind === "incremental") return startResticCheck(b, o);
  if (b.kind !== "full" || b.status !== "completed" || !b.sha256 || !b.s3TargetId) throw new TRPCError({ code: "CONFLICT", message: "NOT_VERIFIABLE" });
  const db = getDb();
  const [r] = await db
    .select({ s: schema.servers, n: schema.nodes, t: schema.s3Targets })
    .from(schema.servers)
    .innerJoin(schema.nodes, eq(schema.nodes.id, schema.servers.nodeId))
    .innerJoin(schema.s3Targets, eq(schema.s3Targets.id, b.s3TargetId))
    .where(eq(schema.servers.id, b.serverId));
  if (!r) throw new TRPCError({ code: "PRECONDITION_FAILED", message: "S3_TARGET_GONE" });
  const encrypted = b.encryption === "age";
  const { loadDatabases } = await verifySettings();
  const prev = { verifyStatus: b.verifyStatus, verifiedAt: b.verifiedAt, verifyError: b.verifyError, verifyDetails: b.verifyDetails };
  const now = new Date();
  await db.update(schema.backups).set({ verifyStatus: "running", verifiedAt: now, verifyError: null, verifyDetails: null }).where(eq(schema.backups.id, b.id));
  try {
    await (
      daemonFor(r.n).verifyBackup(r.s.uuid, b.id, {
        s3: s3Credentials(r.t),
        key: b.s3Key,
        sha256: b.sha256!,
        ...(b.md5 ? { md5: b.md5 } : {}),
        ...(b.sizeBytes ? { size_bytes: b.sizeBytes } : {}),
        encrypted,
        ...(encrypted ? { identity: await backupIdentity(b.encryptionKeyId) } : {}),
        load_databases: loadDatabases && b.includesDatabases,
      })
    );
  } catch (e) {
    await db.update(schema.backups).set(prev).where(eq(schema.backups.id, b.id));
    if (e instanceof DaemonHttpError && e.status === 409) throw new TRPCError({ code: "CONFLICT", message: "VERIFY_BUSY" });
    throw toTrpcError(e);
  }
  await db.update(schema.s3Targets).set({ lastVerifyAt: now }).where(eq(schema.s3Targets.id, r.t.id));
  await logActivity({ action: "server.backup.verify", userId: o.userId, serverId: b.serverId, metadata: { id: b.id, name: b.name, reason: o.reason } });
  publish({ type: "backup.changed", uuid: r.s.uuid }, { kind: "server", uuid: r.s.uuid, need: "backup" });
}

/** Hersteltest van de restic-repository van de server van b, met een proefherstel uit snapshot b. */
async function startResticCheck(b: BackupRow, o: { userId: number | null; reason: "schedule" | "manual" }): Promise<void> {
  if (b.status !== "completed" || !b.snapshotId) throw new TRPCError({ code: "CONFLICT", message: "NOT_VERIFIABLE" });
  const db = getDb();
  const [r] = await db.select({ s: schema.servers, n: schema.nodes }).from(schema.servers).innerJoin(schema.nodes, eq(schema.nodes.id, schema.servers.nodeId)).where(eq(schema.servers.id, b.serverId));
  if (!r) throw new TRPCError({ code: "NOT_FOUND", message: "SERVER_NOT_FOUND" });
  const repo = await existingRepo(b.serverId, b.s3TargetId);
  const { resticCheckPercent } = await verifySettings();
  const prev = { verifyStatus: b.verifyStatus, verifiedAt: b.verifiedAt, verifyError: b.verifyError, verifyDetails: b.verifyDetails };
  const now = new Date();
  await db.update(schema.backups).set({ verifyStatus: "running", verifiedAt: now, verifyError: null, verifyDetails: { kind: "restic", read_data_percent: resticCheckPercent } }).where(eq(schema.backups.id, b.id));
  try {
    await daemonFor(r.n).resticCheck(r.s.uuid, b.id, { ...repoCredentials(repo), snapshot_id: b.snapshotId, read_data_percent: resticCheckPercent });
  } catch (e) {
    await db.update(schema.backups).set(prev).where(eq(schema.backups.id, b.id));
    if (e instanceof DaemonHttpError && e.status === 409) throw new TRPCError({ code: "CONFLICT", message: "VERIFY_BUSY" });
    throw toTrpcError(e);
  }
  await db.update(schema.serverBackupSettings).set({ lastCheckAt: now }).where(eq(schema.serverBackupSettings.serverId, b.serverId));
  await logActivity({ action: "server.backup.verify", userId: o.userId, serverId: b.serverId, metadata: { id: b.id, name: b.name, reason: o.reason, kind: "restic", readDataPercent: resticCheckPercent } });
  publish({ type: "backup.changed", uuid: r.s.uuid }, { kind: "server", uuid: r.s.uuid, need: "backup" });
}

/**
 * Een repository die aan de beurt is (op locatie s3TargetId, of overal) en de laatste voltooide snapshot daarin.
 * null = geen. `due` false: elke repository met een snapshot (handmatig).
 */
export async function pickSnapshotToCheck(o: { s3TargetId?: number; due?: { now: Date; daysFor: (targetId: number) => number } } = {}, rnd: () => number = Math.random): Promise<BackupRow | null> {
  const db = getDb();
  const repos = (await db.select().from(schema.serverBackupSettings).where(isNotNull(schema.serverBackupSettings.resticS3TargetId))).filter((r) => {
    if (!r.resticPasswordEnc || (o.s3TargetId && r.resticS3TargetId !== o.s3TargetId)) return false;
    if (!o.due) return true;
    const days = o.due.daysFor(r.resticS3TargetId!);
    return days > 0 && (!r.lastCheckAt || o.due.now.getTime() - r.lastCheckAt.getTime() >= days * 86_400_000);
  });
  const shuffled = repos.map((r) => ({ r, k: rnd() })).sort((a, b) => a.k - b.k).map((x) => x.r);
  for (const repo of shuffled) {
    const [b] = await db
      .select()
      .from(schema.backups)
      .where(and(eq(schema.backups.serverId, repo.serverId), eq(schema.backups.kind, "incremental"), eq(schema.backups.status, "completed"), isNotNull(schema.backups.snapshotId)))
      .orderBy(desc(schema.backups.id))
      .limit(1);
    if (b) return b;
  }
  return null;
}

/** Een willekeurige van de recentste voltooide volledige backups op de locatie (null = geen). */
export async function pickBackupToVerify(s3TargetId: number, rnd: () => number = Math.random): Promise<BackupRow | null> {
  const rows = await getDb()
    .select()
    .from(schema.backups)
    .where(and(eq(schema.backups.s3TargetId, s3TargetId), eq(schema.backups.kind, "full"), eq(schema.backups.status, "completed"), isNotNull(schema.backups.sha256)))
    .orderBy(desc(schema.backups.id))
    .limit(VERIFY_CANDIDATES);
  if (!rows.length) return null;
  return rows[Math.min(rows.length - 1, Math.floor(rnd() * rows.length))]!;
}

let lastTick = 0;

/** Vervallen hersteltests starten (één per locatie per interval) en vastgelopen tests afsluiten. */
export async function verifyTick(now = new Date(), o: { force?: boolean } = {}): Promise<number> {
  if (!o.force && now.getTime() - lastTick < TICK_EVERY_MS) return 0;
  lastTick = now.getTime();
  const db = getDb();
  // Geen rapport gekomen (daemon herstart tijdens de test): mislukt.
  const stale = await db
    .update(schema.backups)
    .set({ verifyStatus: "failed", verifyError: "no report from the node" })
    .where(and(eq(schema.backups.verifyStatus, "running"), lt(schema.backups.verifiedAt, new Date(now.getTime() - VERIFY_STALE_MS))))
    .returning();
  for (const b of stale) await verificationFailed(b, "no report from the node");

  const { intervalDays } = await verifySettings();
  const targets = await db.select().from(schema.s3Targets);
  const daysFor = (id: number) => targets.find((t) => t.id === id)?.verifyIntervalDays ?? intervalDays;
  let started = 0;
  for (const t of targets) {
    const days = t.verifyIntervalDays ?? intervalDays;
    if (days <= 0) continue;
    if (t.lastVerifyAt && now.getTime() - t.lastVerifyAt.getTime() < days * 86_400_000) continue;
    const b = await pickBackupToVerify(t.id);
    if (!b) continue;
    try {
      await startVerification(b, { userId: null, reason: "schedule" });
      started++;
    } catch (e) {
      // Node bezig of onbereikbaar: de volgende tik probeert het opnieuw (hooguit eens per 10 minuten).
      console.warn(`[backups] restore test of backup ${b.id} not started:`, e instanceof Error ? e.message : e);
    }
  }
  // Incrementeel: één repository die aan de beurt is per tik (willekeurig gekozen; de daemon doet er één tegelijk per
  // node). Bezig of onbereikbaar: een volgende tik probeert het opnieuw.
  const snap = await pickSnapshotToCheck({ due: { now, daysFor } });
  if (snap) {
    try {
      await startResticCheck(snap, { userId: null, reason: "schedule" });
      started++;
    } catch (e) {
      console.warn(`[backups] repository check of server ${snap.serverId} not started:`, e instanceof Error ? e.message : e);
    }
  }
  // Mailbackups: per locatie, zelfde interval.
  started += await mailVerifyTick(now, daysFor, targets).catch((e) => {
    console.warn("[mail] restore test tick:", e instanceof Error ? e.message : e);
    return 0;
  });
  return started;
}

/** Voor tests. */
export function resetVerifyTick(): void {
  lastTick = 0;
}

async function verificationFailed(b: BackupRow, error: string): Promise<void> {
  const target = await targetForServer(b.serverId).catch(() => null);
  if (target) await notify({ kind: "backup_verify_failed", name: b.name, error }, target);
}

export interface VerifyReport {
  successful: boolean;
  error?: string | null;
  kind?: "full" | "restic";
  encrypted?: boolean;
  object_bytes?: number;
  md5_checked?: boolean;
  snapshot_id?: string;
  read_data_percent?: number;
  sample_file?: string;
  sample_bytes?: number;
  cancelled?: boolean;
  files?: number;
  dirs?: number;
  symlinks?: number;
  bytes?: number;
  databases?: { name: string; ok: boolean; bytes?: number; loaded?: boolean; tables?: number; error?: string }[] | null;
  duration_ms?: number;
}

/** Rapport van de daemon verwerken (remote-route). Geeft false als de backup niet bij deze node hoort. */
export async function handleVerifyReport(backupId: number, node: NodeRow, r: VerifyReport): Promise<boolean> {
  const db = getDb();
  const [row] = await db
    .select({ b: schema.backups, s: schema.servers })
    .from(schema.backups)
    .innerJoin(schema.servers, eq(schema.servers.id, schema.backups.serverId))
    .where(and(eq(schema.backups.id, backupId), eq(schema.servers.nodeId, node.id)));
  if (!row) return false;
  if (r.kind === "restic" && r.cancelled) {
    // Afgebroken door een backup of herstel: geen uitslag; de repository komt bij de volgende tik weer aan de beurt.
    await db.update(schema.backups).set({ verifyStatus: null, verifiedAt: null, verifyError: null, verifyDetails: null }).where(and(eq(schema.backups.id, backupId), eq(schema.backups.verifyStatus, "running")));
    await db.update(schema.serverBackupSettings).set({ lastCheckAt: null }).where(eq(schema.serverBackupSettings.serverId, row.s.id));
    publish({ type: "backup.changed", uuid: row.s.uuid }, { kind: "server", uuid: row.s.uuid, need: "backup" });
    return true;
  }
  const error = r.successful ? null : (r.error ?? "restore test failed").slice(0, 2000);
  const { successful: _s, error: _e, ...details } = r;
  const [u] = await db
    .update(schema.backups)
    .set({ verifyStatus: r.successful ? "ok" : "failed", verifiedAt: new Date(), verifyError: error, verifyDetails: details as Record<string, unknown> })
    .where(eq(schema.backups.id, backupId))
    .returning();
  await logActivity({
    action: r.successful ? "server.backup.verify.ok" : "server.backup.verify.failed",
    serverId: row.s.id,
    metadata: { id: backupId, name: row.b.name, ...(r.kind === "restic" ? { kind: "restic", readDataPercent: r.read_data_percent ?? null, sampleFile: r.sample_file ?? null } : { files: r.files ?? null, bytes: r.bytes ?? null, md5Checked: r.md5_checked ?? null }), durationMs: r.duration_ms ?? null, ...(error ? { error } : {}) },
  });
  publish({ type: "backup.changed", uuid: row.s.uuid }, { kind: "server", uuid: row.s.uuid, need: "backup" });
  if (!r.successful && u) await verificationFailed(u, error!);
  return true;
}

/** De laatste hersteltesten (voor admin.backupSecurity.get). */
export async function recentVerifications(limit = 10): Promise<BackupSecurity["recentVerifications"]> {
  const rows = await getDb()
    .select({ b: schema.backups, sname: schema.servers.name, suuid: schema.servers.uuid, tname: schema.s3Targets.name })
    .from(schema.backups)
    .innerJoin(schema.servers, eq(schema.servers.id, schema.backups.serverId))
    .leftJoin(schema.s3Targets, eq(schema.s3Targets.id, schema.backups.s3TargetId))
    .where(inArray(schema.backups.verifyStatus, ["running", "ok", "failed"]))
    .orderBy(desc(schema.backups.verifiedAt))
    .limit(limit);
  return rows.map((r) => ({ backupId: r.b.id, serverUuid: r.suuid, serverName: r.sname, backupName: r.b.name, locationName: r.tname ?? null, verification: toVerification(r.b)! }));
}
