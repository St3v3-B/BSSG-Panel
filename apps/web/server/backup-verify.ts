/**
 * Automatische hersteltests van volledige backups (docs/backups.md, "Automatic restore tests").
 *
 * Per locatie (s3_targets.verify_interval_days, null = globaal `backup_verify_interval_days`, standaard 7) kiest het
 * panel een willekeurige van de recentste voltooide volledige backups en laat de node van die server hem testen
 * (`POST /api/servers/{uuid}/backups/{id}/verify`): downloaden, SHA-256, ontsleutelen, volledig uitpakken in een
 * wegwerpcontainer zonder netwerk, dumps controleren of laden. Het resultaat komt via
 * `POST /api/remote/backups/{id}/verify` bij de backup (verify_status/verified_at/verify_error/verify_details), in het
 * realtime-kanaal (`backup.changed`) en bij een fout als melding (`backup_verify_failed`).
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

/** Start een hersteltest van een backup. CONFLICT NOT_VERIFIABLE / VERIFY_BUSY; daemonfouten gooien (de oude status blijft). */
export async function startVerification(b: BackupRow, o: { userId: number | null; reason: "schedule" | "manual" }): Promise<void> {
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
        ...(b.sizeBytes ? { size_bytes: b.sizeBytes } : {}),
        encrypted,
        ...(encrypted ? { identity: await backupIdentity() } : {}),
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
  encrypted?: boolean;
  object_bytes?: number;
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
    metadata: { id: backupId, name: row.b.name, files: r.files ?? null, bytes: r.bytes ?? null, durationMs: r.duration_ms ?? null, ...(error ? { error } : {}) },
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
