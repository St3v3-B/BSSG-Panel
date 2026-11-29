/**
 * Hersteltests van mailbackups (docs/backups.md, "Automatic restore tests"). Net als bij serverbackups: per locatie
 * (s3_targets.verify_interval_days, null = globaal `backup_verify_interval_days`) kiest het panel een willekeurige
 * recente run en daaruit een willekeurige mailbox, en laat de daemon op de panelmachine hem testen
 * (`PUT /api/mail/verifies/{item-id}`): downloaden, SHA-256 + MD5, ontsleutelen, volledig uitpakken in een
 * wegwerpcontainer zonder netwerk, controleren dat het een geldige Maildir is. De daemon rapporteert niet terug: het
 * panel vraagt de uitslag op (scheduler-tik en bij het openen van de backup). Uitslag in mail.backup_items.verify_*,
 * een fout als melding `backup_verify_failed` (admins).
 */
import type { BackupSecurity } from "@panel/api";
import { TRPCError } from "@trpc/server";
import { and, desc, eq, inArray, isNotNull, lt, or } from "drizzle-orm";
import { logActivity } from "../activity";
import { backupIdentity } from "../backup-security";
import { toMailVerification } from "../backup-verify-format";
import { DaemonHttpError, toTrpcError } from "../daemon";
import { getDb, schema } from "../db";
import { getEnv } from "../env";
import { s3Credentials } from "../lib/s3";
import { notify } from "../notify";
import { mailDaemon } from "./daemon";

type ItemRow = typeof schema.mailBackupItems.$inferSelect;
type TargetRow = typeof schema.s3Targets.$inferSelect;

const B = schema.mailBackups;
const I = schema.mailBackupItems;

/** Uit de recentste zoveel voltooide runs op een locatie wordt er één gekozen. */
export const MAIL_VERIFY_RUNS = 10;
/** Zonder uitslag zo lang: mislukt. */
export const MAIL_VERIFY_STALE_MS = 7 * 3_600_000;

/** Start een hersteltest van één mailbox-object. CONFLICT NOT_VERIFIABLE / VERIFY_BUSY; daemonfouten gooien (de oude status blijft). */
export async function startMailVerification(item: ItemRow, o: { userId: number | null; reason: "schedule" | "manual" }): Promise<void> {
  if (item.status !== "completed" || !item.sha256 || item.sizeBytes === null) throw new TRPCError({ code: "CONFLICT", message: "NOT_VERIFIABLE" });
  const db = getDb();
  const [r] = await db.select({ b: B, t: schema.s3Targets }).from(B).innerJoin(schema.s3Targets, eq(schema.s3Targets.id, B.s3TargetId)).where(eq(B.id, item.backupId));
  if (!r) throw new TRPCError({ code: "PRECONDITION_FAILED", message: "S3_TARGET_GONE" });
  if (item.verifyStatus === "running") throw new TRPCError({ code: "CONFLICT", message: "VERIFY_BUSY" });
  const prev = { verifyStatus: item.verifyStatus, verifiedAt: item.verifiedAt, verifyError: item.verifyError, verifyDetails: item.verifyDetails };
  const now = new Date();
  await db.update(I).set({ verifyStatus: "running", verifiedAt: now, verifyError: null, verifyDetails: null }).where(eq(I.id, item.id));
  try {
    const d = await mailDaemon();
    await d.cancelMailJob("verifies", item.id).catch(() => undefined); // een afgelopen test met dit id vergeten
    const encrypted = item.encryption === "age";
    await d.startMailVerify(item.id, {
      s3: s3Credentials(r.t),
      key: item.key,
      sha256: item.sha256,
      ...(item.md5 ? { md5: item.md5 } : {}),
      size: item.sizeBytes,
      encrypted,
      ...(encrypted ? { identity: await backupIdentity(item.encryptionKeyId) } : {}),
    });
  } catch (e) {
    await db.update(I).set(prev).where(eq(I.id, item.id));
    if (e instanceof DaemonHttpError && e.status === 409) throw new TRPCError({ code: "CONFLICT", message: "VERIFY_BUSY" });
    throw e instanceof TRPCError ? e : toTrpcError(e);
  }
  await db.update(schema.s3Targets).set({ lastMailVerifyAt: now }).where(eq(schema.s3Targets.id, r.t.id));
  await logActivity({ action: "mail.backup.verify", userId: o.userId, metadata: { itemId: item.id, backupId: item.backupId, address: item.address, reason: o.reason } });
}

/** Een willekeurige mailbox uit een willekeurige van de recentste voltooide runs op de locatie (null = geen). */
export async function pickMailItemToVerify(s3TargetId: number, rnd: () => number = Math.random): Promise<ItemRow | null> {
  const db = getDb();
  const runs = await db
    .select({ id: B.id })
    .from(B)
    .where(and(eq(B.s3TargetId, s3TargetId), inArray(B.status, ["completed", "partial"])))
    .orderBy(desc(B.id))
    .limit(MAIL_VERIFY_RUNS);
  const order = runs.map((r) => ({ id: r.id, k: rnd() })).sort((a, b) => a.k - b.k);
  for (const run of order) {
    const items = await db.select().from(I).where(and(eq(I.backupId, run.id), eq(I.status, "completed"), isNotNull(I.sha256), isNotNull(I.sizeBytes)));
    if (items.length) return items[Math.min(items.length - 1, Math.floor(rnd() * items.length))]!;
  }
  return null;
}

/** Werkt een lopende hersteltest bij uit de daemon. Afgelopen → uitslag opslaan (en bij een fout melden). */
export async function syncMailVerify(item: ItemRow, now = new Date()): Promise<ItemRow> {
  if (item.verifyStatus !== "running") return item;
  const db = getDb();
  const d = await mailDaemon();
  let st: Awaited<ReturnType<typeof d.mailJob>> | null = null;
  try {
    st = await d.mailJob("verifies", item.id);
  } catch (e) {
    const stale = !item.verifiedAt || now.getTime() - item.verifiedAt.getTime() > MAIL_VERIFY_STALE_MS;
    if (!(e instanceof DaemonHttpError && e.status === 404) && !stale) return item;
  }
  if (st?.state === "running") return item;
  const v = st?.verify;
  const ok = st?.state === "completed" && !!v?.successful;
  const error = ok ? null : (v?.error || st?.error || (st ? st.state : "no result from the node (daemon restarted?)")).slice(0, 2000);
  const details = v ? { folders: v.folders, messages: v.messages, bytes: v.bytes, files: v.files, empty: v.empty, invalid: v.invalid, encrypted: v.encrypted, object_bytes: v.object_bytes, md5_checked: v.md5_checked, duration_ms: v.duration_ms } : null;
  const [u] = await db
    .update(I)
    .set({ verifyStatus: ok ? "ok" : "failed", verifiedAt: now, verifyError: error, verifyDetails: details })
    .where(and(eq(I.id, item.id), eq(I.verifyStatus, "running")))
    .returning();
  await d.cancelMailJob("verifies", item.id).catch(() => undefined);
  if (u) {
    await logActivity({ action: ok ? "mail.backup.verify.ok" : "mail.backup.verify.failed", userId: null, metadata: { itemId: item.id, backupId: item.backupId, address: item.address, messages: v?.messages ?? null, ...(error ? { error } : {}) } });
    if (!ok) await notify({ kind: "backup_verify_failed", name: `${item.address} (mail backup #${item.backupId})`, error: error! }, { server: null, hooks: [], admin: true, users: await adminUserIds() });
  }
  return u ?? item;
}

/** Admins (zoals in de admin_discord_ids of met is_admin): zij krijgen de melding van een mislukte test volgens hun voorkeuren. */
async function adminUserIds(): Promise<number[]> {
  const rows = await getDb()
    .select({ id: schema.users.id })
    .from(schema.users)
    .leftJoin(schema.adminDiscordIds, eq(schema.adminDiscordIds.discordId, schema.users.discordId))
    .where(or(isNotNull(schema.adminDiscordIds.discordId), eq(schema.users.isAdmin, true)));
  return rows.map((r) => r.id);
}

/** Scheduler (via verifyTick): lopende tests bijwerken en per locatie een vervallen test starten. Geeft het aantal gestarte. */
export async function mailVerifyTick(now: Date, daysFor: (targetId: number) => number, targets: TargetRow[]): Promise<number> {
  if (!getEnv().MAIL_HOSTNAME) return 0;
  const db = getDb();
  for (const i of await db.select().from(I).where(eq(I.verifyStatus, "running")).limit(50)) await syncMailVerify(i, now).catch(() => undefined);
  // Nooit afgemeld (de daemon kende de test niet meer en de sync lukte niet): mislukt.
  await db
    .update(I)
    .set({ verifyStatus: "failed", verifyError: "no result from the node" })
    .where(and(eq(I.verifyStatus, "running"), lt(I.verifiedAt, new Date(now.getTime() - 2 * MAIL_VERIFY_STALE_MS))));
  let started = 0;
  for (const t of targets) {
    const days = daysFor(t.id);
    if (days <= 0) continue;
    if (t.lastMailVerifyAt && now.getTime() - t.lastMailVerifyAt.getTime() < days * 86_400_000) continue;
    const item = await pickMailItemToVerify(t.id);
    if (!item) continue;
    try {
      await startMailVerification(item, { userId: null, reason: "schedule" });
      started++;
    } catch (e) {
      console.warn(`[mail] restore test of backup item ${item.id} not started:`, e instanceof Error ? e.message : e);
    }
  }
  return started;
}

/** De laatste hersteltesten van mailbackups (voor admin.backupSecurity.get). */
export async function recentMailVerifications(limit = 10): Promise<BackupSecurity["recentMailVerifications"]> {
  const rows = await getDb()
    .select({ i: I, bname: B.name, tname: schema.s3Targets.name })
    .from(I)
    .innerJoin(B, eq(B.id, I.backupId))
    .leftJoin(schema.s3Targets, eq(schema.s3Targets.id, B.s3TargetId))
    .where(inArray(I.verifyStatus, ["running", "ok", "failed"]))
    .orderBy(desc(I.verifiedAt))
    .limit(limit);
  return rows.flatMap((r) => {
    const v = toMailVerification(r.i);
    return v ? [{ itemId: r.i.id, backupId: r.i.backupId, address: r.i.address, backupName: r.bname, locationName: r.tname ?? null, verification: v }] : [];
  });
}
