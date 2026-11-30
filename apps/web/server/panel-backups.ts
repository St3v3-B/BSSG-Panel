/**
 * Disaster recovery: panelbackups (docs/disaster-recovery.md, contract admin.panelBackups).
 *
 * - Herstelsleutel: age-X25519 (lib/age-keys.ts). In settings `panel_dr_key` staat alleen de publieke sleutel
 *   (recipient) + vingerafdruk; de sleutel zelf geeft generateKey één keer terug.
 * - Maken: de lokale daemon draait deploy/panel-backup.sh --stream en versleutelt + uploadt naar een backuplocatie
 *   (PUT /api/panel-backups/{id}). Het panel vraagt de status op (list, overview en elke scheduler-tik).
 * - Schema en bewaren: settings `panel_dr_settings` (cron in Europe/Amsterdam, locatie, `keep`); na een voltooide
 *   backup gaan de oudste voltooide boven `keep` van de locatie (archief + .sha256 + .md5) en uit de tabel.
 */
import type { DaemonPanelBackupJob, DaemonPanelBackupRequest, PanelBackup, PanelBackupOverview, PanelBackupSettings } from "@panel/api";
import { TRPCError } from "@trpc/server";
import { and, desc, eq, inArray, lt, sql } from "drizzle-orm";
import { logActivity } from "./activity";
import { localLocationDaemon, targetForNode, type S3Row } from "./backups";
import { DaemonClient, DaemonHttpError, call } from "./daemon";
import { getDb, schema } from "./db";
import { getEnv } from "./env";
import { fingerprintOf, generateAgeKeyPair, recipientOf } from "./lib/age-keys";
import { nextRuns, validateCron } from "./lib/cron";
import { isS3, removeObject, s3Credentials } from "./lib/s3";
import { notify } from "./notify";

type Row = typeof schema.panelBackups.$inferSelect;
const T = schema.panelBackups;

export const KEY_SETTING = "panel_dr_key";
export const SETTINGS_SETTING = "panel_dr_settings";
export const DEFAULT_SETTINGS: PanelBackupSettings = { enabled: false, cron: "30 3 * * *", s3TargetId: null, keep: 7, postfixSpool: false };
/** Zonder antwoord van de daemon zo lang: mislukt. */
const STALE_MS = 13 * 3_600_000;
const GET_SH = "https://raw.githubusercontent.com/harbor-panel/Harbor-Panel/main/get.sh";

const fail = (code: TRPCError["code"], message: string): never => {
  throw new TRPCError({ code, message });
};

// ---------- daemon ----------

export class PanelBackupDaemon extends DaemonClient {
  startPanelBackup(id: number, body: DaemonPanelBackupRequest) {
    return this.request<void>("PUT", `/api/panel-backups/${id}`, body, 30_000);
  }
  panelBackupJob(id: number) {
    return this.request<DaemonPanelBackupJob>("GET", `/api/panel-backups/${id}`, undefined, 10_000);
  }
  cancelPanelBackup(id: number) {
    return this.request<void>("DELETE", `/api/panel-backups/${id}`, undefined, 10_000);
  }
}

/** Tests vervangen de daemon. */
let daemonOverride: (() => Promise<PanelBackupDaemon>) | null = null;
export function setPanelBackupDaemon(f: (() => Promise<PanelBackupDaemon>) | null) {
  daemonOverride = f;
}

async function localNodeId(): Promise<number> {
  const [n] = await getDb().select({ id: schema.nodes.id }).from(schema.nodes).where(eq(schema.nodes.isLocal, true));
  return n?.id ?? fail("PRECONDITION_FAILED", "NO_LOCAL_NODE");
}

async function daemon(): Promise<PanelBackupDaemon> {
  if (daemonOverride) return daemonOverride();
  const env = getEnv();
  return new PanelBackupDaemon({ nodeId: await localNodeId(), baseUrl: env.DAEMON_URL, token: env.NODE_TOKEN });
}

// ---------- settings ----------

interface StoredKey {
  recipient: string;
  fingerprint: string;
  createdAt: string;
  source?: "panel" | "cli";
}
interface StoredSettings extends PanelBackupSettings {
  nextRunAt?: string | null;
}

async function readSetting<T>(key: string): Promise<T | null> {
  const [r] = await getDb().select().from(schema.settings).where(eq(schema.settings.key, key));
  return (r?.value as T | undefined) ?? null;
}
async function writeSetting(key: string, value: unknown): Promise<void> {
  await getDb()
    .insert(schema.settings)
    .values({ key, value, updatedAt: new Date() })
    .onConflictDoUpdate({ target: schema.settings.key, set: { value, updatedAt: new Date() } });
}

export async function recoveryKey(): Promise<StoredKey | null> {
  const k = await readSetting<StoredKey>(KEY_SETTING);
  return k && typeof k.recipient === "string" && k.recipient.startsWith("age1") ? k : null;
}

async function storedSettings(): Promise<StoredSettings> {
  const s = await readSetting<Partial<StoredSettings>>(SETTINGS_SETTING);
  return { ...DEFAULT_SETTINGS, ...(s ?? {}) };
}

const nextRunAfter = (cron: string, from = new Date()): Date | null => {
  try {
    return nextRuns(cron, 1, from)[0] ?? null;
  } catch {
    return null;
  }
};

export async function updateSettings(input: PanelBackupSettings, userId: number | null): Promise<PanelBackupSettings> {
  const err = validateCron(input.cron);
  if (err) fail("BAD_REQUEST", `INVALID_CRON: ${err}`);
  if (input.s3TargetId !== null) {
    const [t] = await getDb().select({ id: schema.s3Targets.id }).from(schema.s3Targets).where(eq(schema.s3Targets.id, input.s3TargetId));
    if (!t) fail("NOT_FOUND", "S3_TARGET_NOT_FOUND");
  }
  if (input.enabled && !(await recoveryKey())) fail("PRECONDITION_FAILED", "NO_RECOVERY_KEY");
  const next = input.enabled ? nextRunAfter(input.cron) : null;
  await writeSetting(SETTINGS_SETTING, { ...input, nextRunAt: next?.toISOString() ?? null });
  await logActivity({ action: "admin.panel_backup.settings", userId, metadata: { ...input } });
  await prune(input.keep).catch((e) => console.error("[panel-backups] prune:", e));
  return input;
}

export async function generateKey(replace: boolean, userId: number | null) {
  const old = await recoveryKey();
  if (old && !replace) fail("CONFLICT", "RECOVERY_KEY_EXISTS");
  const k = generateAgeKeyPair();
  const createdAt = new Date();
  await writeSetting(KEY_SETTING, { recipient: k.publicKey, fingerprint: k.fingerprint, createdAt: createdAt.toISOString(), source: "panel" } satisfies StoredKey);
  await logActivity({ action: "admin.panel_backup.key", userId, metadata: { fingerprint: k.fingerprint, replaced: old?.fingerprint ?? null } });
  return { key: k.secretKey, fingerprint: k.fingerprint, createdAt };
}

export async function checkKey(key: string) {
  const cur = await recoveryKey();
  const rec = recipientOf(key);
  return { matches: !!cur && rec === cur.recipient, fingerprint: rec ? fingerprintOf(rec) : null };
}

// ---------- uitvoer ----------

interface Manifest {
  databases?: unknown;
  volumes?: unknown;
  files?: unknown;
}
const strings = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);

function locationUrl(t: S3Row, key: string): { url: string; env: string[] } {
  const enc = (s: string) => encodeURIComponent(s);
  const full = [t.path?.replace(/\/+$/, "") ?? "", key].filter(Boolean).join("/");
  const hp = `${t.host}${t.port ? `:${t.port}` : ""}`;
  switch (t.kind) {
    case "sftp":
      return { url: `sftp://${enc(t.username ?? "")}@${hp}/${full}`, env: ["DR_PASSWORD='<password>'", `DR_SFTP_HOST_KEY='${t.hostKey ?? "<host key>"}'`] };
    case "ftp":
      return { url: `${t.ftpTls ? "ftps" : "ftp"}://${enc(t.username ?? "")}@${hp}/${full}`, env: ["DR_PASSWORD='<password>'"] };
    case "smb":
      return { url: `smb://${t.domain ? `${enc(t.domain)};` : ""}${enc(t.username ?? "")}@${hp}/${t.share}/${full}`, env: ["DR_PASSWORD='<password>'"] };
    default:
      return {
        url: `s3://${t.bucket}/${key}`,
        env: [`DR_S3_ENDPOINT='${t.endpoint}'`, `DR_S3_REGION='${t.region}'`, ...(t.pathStyle ? [] : ["DR_S3_PATH_STYLE=0"]), "DR_S3_ACCESS_KEY='<access key>'", "DR_S3_SECRET_KEY='<secret key>'"],
      };
  }
}

/** Het herstelcommando voor een nieuwe machine (zonder geheimen). */
export function restoreCommand(t: S3Row, key: string, sha256: string | null, md5: string | null = null): string {
  const { url, env } = locationUrl(t, key);
  return `curl -fsSL ${GET_SH} | sudo ${env.join(" ")} bash -s -- --restore '${url}'${sha256 ? ` --sha256 ${sha256}` : ""}${sha256 && md5 ? ` --md5 ${md5}` : ""}`;
}

async function toOut(rows: Row[], progress = new Map<number, number>()): Promise<PanelBackup[]> {
  const targets = new Map((await getDb().select().from(schema.s3Targets)).map((t) => [t.id, t]));
  return rows.map((r) => {
    const m = (r.manifest ?? {}) as Manifest;
    const t = r.s3TargetId ? targets.get(r.s3TargetId) : undefined;
    const files = Array.isArray(m.files)
      ? m.files.filter((f): f is { path: string; size: number; sha256: string } => !!f && typeof f.path === "string" && typeof f.size === "number" && typeof f.sha256 === "string")
      : [];
    return {
      id: r.id,
      name: r.name,
      status: (["pending", "running", "completed", "failed", "cancelled"] as const).find((s) => s === r.status) ?? "failed",
      trigger: r.trigger === "schedule" ? "schedule" : "manual",
      s3TargetId: r.s3TargetId,
      s3TargetName: t?.name ?? null,
      key: r.key,
      sizeBytes: r.sizeBytes,
      sha256: r.sha256,
      md5: r.md5,
      keyFingerprint: r.keyFingerprint,
      progressBytes: progress.get(r.id) ?? null,
      databases: strings(m.databases),
      volumes: strings(m.volumes),
      files: files.map((f) => ({ path: f.path, size: f.size, sha256: f.sha256 })),
      error: r.error,
      createdAt: r.createdAt,
      completedAt: r.completedAt,
      restoreCommand: r.status === "completed" && t ? restoreCommand(t, r.key, r.sha256, r.md5) : null,
    };
  });
}

// ---------- maken ----------

const stamp = (d: Date) => d.toISOString().replace(/[-:]/g, "").replace("T", "-").slice(0, 15);
const errText = (e: unknown) => ((e as Error).message ?? String(e)).slice(0, 1000);

async function targetOf(id: number | null | undefined): Promise<S3Row> {
  if (id) {
    const [t] = await getDb().select().from(schema.s3Targets).where(eq(schema.s3Targets.id, id));
    return t ?? fail("NOT_FOUND", "S3_TARGET_NOT_FOUND");
  }
  return targetForNode(await localNodeId());
}

export interface StartPanelBackup {
  s3TargetId?: number | null;
  name?: string;
  trigger: "manual" | "schedule";
  userId: number | null;
}

export async function startPanelBackup(o: StartPanelBackup): Promise<Row> {
  const db = getDb();
  const key = await recoveryKey();
  if (!key) fail("PRECONDITION_FAILED", "NO_RECOVERY_KEY");
  const running = await db.select({ id: T.id }).from(T).where(inArray(T.status, ["pending", "running"]));
  if (running.length) fail("CONFLICT", "PANEL_BACKUP_RUNNING");
  const settings = await storedSettings();
  const target = await targetOf(o.s3TargetId ?? settings.s3TargetId);
  const now = new Date();
  const [row] = await db
    .insert(T)
    .values({ name: o.name?.trim() || `Panel backup ${now.toISOString().slice(0, 16).replace("T", " ")}`, status: "pending", trigger: o.trigger, s3TargetId: target.id, key: "pending", keyFingerprint: key!.fingerprint, createdBy: o.userId })
    .returning();
  const objectKey = `panel-backups/panel-backup-${stamp(now)}-${row!.id}.tar.zst.age`;
  await db.update(T).set({ key: objectKey }).where(eq(T.id, row!.id));
  try {
    const d = await daemon();
    await d.startPanelBackup(row!.id, { s3: s3Credentials(target), key: objectKey, recipient: key!.recipient, postfix_spool: settings.postfixSpool });
  } catch (e) {
    const notLocal = e instanceof DaemonHttpError && e.status === 404;
    await db.update(T).set({ status: "failed", error: notLocal ? "the local daemon cannot make panel backups (no panel checkout, or an old daemon)" : errText(e), completedAt: new Date() }).where(eq(T.id, row!.id));
    if (o.trigger === "schedule") await notify({ kind: "backup_failed", name: row!.name, error: errText(e) }, { server: null, hooks: [], admin: true, users: [] }).catch(() => undefined);
    if (notLocal) fail("PRECONDITION_FAILED", "PANEL_BACKUP_NOT_LOCAL");
    if (e instanceof DaemonHttpError && e.status === 409) fail("CONFLICT", "PANEL_BACKUP_RUNNING");
    return call(() => Promise.reject(e));
  }
  const [r] = await db.update(T).set({ status: "running" }).where(and(eq(T.id, row!.id), eq(T.status, "pending"))).returning();
  await logActivity({ action: "admin.panel_backup.create", userId: o.userId, metadata: { id: row!.id, trigger: o.trigger, location: target.name } });
  return r ?? { ...row!, key: objectKey };
}

/** Werkt een lopende backup bij uit de daemon. Geeft de rij en (tijdens het lopen) de verwerkte bytes. */
export async function syncBackup(r: Row, now = new Date()): Promise<{ row: Row; bytes: number | null }> {
  if (r.status !== "running" && r.status !== "pending") return { row: r, bytes: null };
  const db = getDb();
  let st: DaemonPanelBackupJob | null = null;
  try {
    st = await (await daemon()).panelBackupJob(r.id);
  } catch (e) {
    const gone = e instanceof DaemonHttpError && e.status === 404;
    if (!gone && now.getTime() - r.createdAt.getTime() < STALE_MS) return { row: r, bytes: null };
  }
  if (!st) {
    const [u] = await db.update(T).set({ status: "failed", error: "no result from the daemon (restarted?)", completedAt: now }).where(and(eq(T.id, r.id), inArray(T.status, ["pending", "running"]))).returning();
    if (u && r.trigger === "schedule") await notify({ kind: "backup_failed", name: r.name, error: u.error ?? "" }, { server: null, hooks: [], admin: true, users: [] }).catch(() => undefined);
    return { row: u ?? r, bytes: null };
  }
  if (st.state === "running") return { row: r, bytes: st.bytes };
  const done = st.state === "completed";
  const [u] = await db
    .update(T)
    .set({
      status: st.state,
      sha256: done ? (st.sha256 ?? null) : null,
      md5: done ? (st.md5 ?? null) : null,
      sizeBytes: done ? (st.size ?? null) : null,
      manifest: done ? (st.manifest ?? null) : null,
      error: done ? null : (st.error ?? st.state),
      completedAt: st.finished_at ? new Date(st.finished_at) : now,
    })
    .where(and(eq(T.id, r.id), inArray(T.status, ["pending", "running"])))
    .returning();
  if (u && done) await prune((await storedSettings()).keep).catch((e) => console.error("[panel-backups] prune:", e));
  if (u && st.state === "failed" && r.trigger === "schedule") await notify({ kind: "backup_failed", name: r.name, error: st.error ?? "" }, { server: null, hooks: [], admin: true, users: [] }).catch(() => undefined);
  return { row: u ?? r, bytes: null };
}

export async function listBackups(): Promise<PanelBackup[]> {
  const rows = await getDb().select().from(T).orderBy(desc(T.id)).limit(200);
  const progress = new Map<number, number>();
  const out: Row[] = [];
  for (const r of rows) {
    const s = await syncBackup(r);
    if (s.bytes !== null) progress.set(r.id, s.bytes);
    out.push(s.row);
  }
  return toOut(out, progress);
}

export async function getBackup(id: number): Promise<Row> {
  const [r] = await getDb().select().from(T).where(eq(T.id, id));
  return r ?? fail("NOT_FOUND", "PANEL_BACKUP_NOT_FOUND");
}

export async function backupOut(r: Row): Promise<PanelBackup> {
  return (await toOut([r]))[0]!;
}

export async function cancelBackup(id: number, userId: number | null): Promise<void> {
  const r = await getBackup(id);
  if (r.status !== "running" && r.status !== "pending") fail("CONFLICT", "PANEL_BACKUP_NOT_RUNNING");
  try {
    await (await daemon()).cancelPanelBackup(id);
  } catch (e) {
    if (!(e instanceof DaemonHttpError && e.status === 404)) return call(() => Promise.reject(e));
    await getDb().update(T).set({ status: "cancelled", error: "cancelled", completedAt: new Date() }).where(eq(T.id, id));
  }
  await logActivity({ action: "admin.panel_backup.cancel", userId, metadata: { id } });
}

/** Archief, .sha256 en .md5 van de locatie halen, dan de rij. Een fout gooit (rij blijft), tenzij `force`. */
export async function deleteBackup(r: Row, force: boolean, userId: number | null, action = "admin.panel_backup.delete"): Promise<void> {
  if (r.status === "running" || r.status === "pending") fail("CONFLICT", "PANEL_BACKUP_RUNNING");
  if (r.status === "completed" && r.s3TargetId) {
    const [t] = await getDb().select().from(schema.s3Targets).where(eq(schema.s3Targets.id, r.s3TargetId));
    if (t) {
      try {
        await removeObject(t, r.key, localLocationDaemon);
        await removeObject(t, `${r.key}.sha256`, localLocationDaemon).catch(() => undefined);
        await removeObject(t, `${r.key}.md5`, localLocationDaemon).catch(() => undefined);
      } catch (e) {
        if (!force) fail("INTERNAL_SERVER_ERROR", `S3_ERROR: ${errText(e)}`);
        console.error(`[panel-backups] object ${r.key} not deleted:`, e);
      }
    }
  }
  await getDb().delete(T).where(eq(T.id, r.id));
  await logActivity({ action, userId, metadata: { id: r.id, name: r.name } });
}

/** Houdt de nieuwste `keep` voltooide panelbackups. */
export async function prune(keep: number): Promise<number> {
  const done = await getDb().select().from(T).where(eq(T.status, "completed")).orderBy(desc(T.id));
  let n = 0;
  for (const old of done.slice(keep)) {
    try {
      await deleteBackup(old, false, null, "admin.panel_backup.prune");
      n++;
    } catch (e) {
      console.error(`[panel-backups] prune ${old.id}:`, e);
    }
  }
  return n;
}

export async function overview(): Promise<PanelBackupOverview> {
  const k = await recoveryKey();
  const s = await storedSettings();
  const [last] = await getDb().select({ c: T.completedAt }).from(T).where(eq(T.status, "completed")).orderBy(desc(T.id)).limit(1);
  const { nextRunAt, ...settings } = s;
  return {
    key: k ? { fingerprint: k.fingerprint, createdAt: new Date(k.createdAt), source: k.source === "cli" ? "cli" : "panel" } : null,
    settings,
    nextRunAt: settings.enabled && nextRunAt ? new Date(nextRunAt) : null,
    lastCompletedAt: last?.c ?? null,
    available: Boolean(process.env.PANEL_REPO_DIR),
  };
}

export async function downloadUrl(id: number): Promise<{ url: string; expiresAt: Date; filename: string; sha256: string | null; md5: string | null; target: S3Row; row: Row }> {
  const r = await getBackup(id);
  if (r.status !== "completed") fail("CONFLICT", "BACKUP_NOT_COMPLETED");
  const target = r.s3TargetId ? (await getDb().select().from(schema.s3Targets).where(eq(schema.s3Targets.id, r.s3TargetId)))[0] : undefined;
  if (!target) fail("PRECONDITION_FAILED", "NO_S3_TARGET");
  const seconds = 600;
  const filename = r.key.split("/").pop()!;
  const { presignGet } = await import("./lib/s3");
  const url = isS3(target!) ? await presignGet(target!, r.key, seconds, filename) : `/api/panel-backups/${r.id}/download`;
  return { url, expiresAt: new Date(Date.now() + seconds * 1000), filename, sha256: r.sha256, md5: r.md5, target: target!, row: r };
}

// ---------- schema ----------

let ticking = false;
/** Scheduler: lopende backups bijwerken en een vervallen schema starten. */
export async function panelBackupTick(now = new Date()): Promise<void> {
  if (ticking) return;
  ticking = true;
  try {
    const db = getDb();
    for (const r of await db.select().from(T).where(inArray(T.status, ["pending", "running"]))) await syncBackup(r, now);
    // Een rij die bij het starten bleef hangen (panel herstart tussen insert en daemon-aanroep).
    await db.update(T).set({ status: "failed", error: "not started", completedAt: now }).where(and(eq(T.status, "pending"), lt(T.createdAt, new Date(now.getTime() - 3_600_000))));
    const s = await storedSettings();
    if (!s.enabled) return;
    const due = s.nextRunAt ? new Date(s.nextRunAt) : null;
    if (due && due.getTime() > now.getTime()) return;
    // Claimen: eerst het volgende tijdstip wegschrijven, zodat een tweede panelproces dezelfde run niet ook start.
    const next = nextRunAfter(s.cron, now);
    const [claimed] = await db
      .update(schema.settings)
      .set({ value: { ...s, nextRunAt: next?.toISOString() ?? null }, updatedAt: now })
      .where(and(eq(schema.settings.key, SETTINGS_SETTING), sql`${schema.settings.value}->>'nextRunAt' is not distinct from ${s.nextRunAt ?? null}`))
      .returning();
    if (!claimed || !due) return; // zonder nextRunAt alleen plannen
    await startPanelBackup({ trigger: "schedule", userId: null }).catch((e) => console.error("[panel-backups] scheduled backup:", errText(e)));
  } finally {
    ticking = false;
  }
}
