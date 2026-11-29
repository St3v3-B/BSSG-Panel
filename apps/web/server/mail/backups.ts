/**
 * Mailboxen in de backups (docs/mail.md, "Mailboxen in de backups"). Hergebruikt de backuplocaties van de
 * serverbackups (s3_targets: S3/SFTP/FTP/SMB, standaardlocatie van de lokale node) en hun cron-schema's (lib/cron).
 *
 * - Schema (mail.backup_policies): alle mailboxen van één maildomein of van alle domeinen van één klant.
 * - Run (mail.backups + mail.backup_items): één tar.zst-object per mailbox, `mail/<domein|owner-<id>>/<run>/<adres>.tar.zst`,
 *   met SHA-256 en grootte van de daemon. Een mislukte mailbox laat de rest doorgaan (status partial). Met versleuteling
 *   (standaard aan, zie ../backup-security.ts) is het object age-versleuteld en eindigt de sleutel op `.tar.zst.age`; op
 *   een vergrendelde S3-bucket krijgt elk object retentie (backup_items.locked_until).
 * - Herstel: hele mailbox of één map; de daemon controleert SHA-256, MD5 en lengte vóór hij iets verandert.
 * - Hersteltests: ./backup-verify.ts.
 * - Bewaren: per schema de laatste `keep` voltooide runs; oudere gaan van de locatie en uit de database.
 *
 * De daemon rapporteert niet terug: het panel vraagt de status op (GET /api/mail/backups|restores/{id}) bij het openen
 * van de pagina en elke scheduler-tik.
 */
import type { DaemonMailJobStatus, Implementation, MailBackup, MailBackupDetail, MailBackupItem, MailBackupPolicy } from "@panel/api";
import { TRPCError } from "@trpc/server";
import { and, asc, desc, eq, inArray, isNotNull, isNull, lte, or } from "drizzle-orm";
import { logActivity } from "../activity";
import { localLocationDaemon, targetForNode, type S3Row } from "../backups";
import { DaemonHttpError } from "../daemon";
import { getDb, schema } from "../db";
import { getEnv } from "../env";
import { lockUntilFor, ObjectLockedError, removeObject, s3Credentials } from "../lib/s3";
import { backupIdentity, backupRecipients } from "../backup-security";
import { nextRuns } from "../lib/cron";
import { mailDaemon } from "./daemon";
import { ADMIN, customerScope, daemonCall, domainRow, log, mailboxRow, type Scope } from "./router";
import { accessOf, domainsWith } from "./access";
import { toMailVerification } from "../backup-verify-format";
import { syncMailVerify } from "./backup-verify";

type PolicyRow = typeof schema.mailBackupPolicies.$inferSelect;
type BackupRow = typeof schema.mailBackups.$inferSelect;
type ItemRow = typeof schema.mailBackupItems.$inferSelect;

const err = (code: TRPCError["code"], message: string): never => {
  throw new TRPCError({ code, message });
};
const P = schema.mailBackupPolicies;
const B = schema.mailBackups;
const I = schema.mailBackupItems;

/** Volgende uitvoering van een cron-uitdrukking (Europe/Amsterdam, zoals serverschema's); null = ongeldig. */
function nextRunAfter(cron: string, from: Date = new Date()): Date | null {
  try {
    return nextRuns(cron, 1, from)[0] ?? null;
  } catch {
    return null;
  }
}

/** Zonder rapport van de daemon zo lang: mislukt. */
const STALE_MS = 13 * 3_600_000;

const stamp = (d = new Date()) => d.toISOString().slice(0, 16).replace("T", " ");
/** Objectsleutel (zonder @: de sleutels van serverbackups staan alleen [A-Za-z0-9_./=+-] toe). */
const objectKey = (scope: string, runId: number, address: string, encrypted: boolean) => `mail/${scope}/${runId}/${address.replace("@", "_at_")}.tar.zst${encrypted ? ".age" : ""}`;

async function localNodeId(): Promise<number> {
  const [n] = await getDb().select({ id: schema.nodes.id }).from(schema.nodes).where(eq(schema.nodes.isLocal, true));
  return n?.id ?? err("PRECONDITION_FAILED", "NO_LOCAL_NODE");
}

async function targetOf(id: number | null): Promise<S3Row> {
  if (id !== null) {
    const [t] = await getDb().select().from(schema.s3Targets).where(eq(schema.s3Targets.id, id));
    return t ?? err("PRECONDITION_FAILED", "NO_S3_TARGET");
  }
  return targetForNode(await localNodeId());
}

// ---------- uitvoer ----------

async function policyOut(rows: PolicyRow[]): Promise<MailBackupPolicy[]> {
  const db = getDb();
  const doms = new Map((await db.select({ id: schema.mailDomains.id, d: schema.mailDomains.domain }).from(schema.mailDomains)).map((r) => [r.id, r.d]));
  const users = new Map((await db.select({ id: schema.users.id, n: schema.users.name }).from(schema.users)).map((r) => [r.id, r.n]));
  const targets = new Map((await db.select({ id: schema.s3Targets.id, n: schema.s3Targets.name }).from(schema.s3Targets)).map((r) => [r.id, r.n]));
  return rows.map((p) => ({
    id: p.id,
    name: p.name,
    domainId: p.domainId,
    domain: p.domainId ? (doms.get(p.domainId) ?? null) : null,
    ownerUserId: p.ownerUserId,
    ownerName: p.ownerUserId ? (users.get(p.ownerUserId) ?? `#${p.ownerUserId}`) : null,
    s3TargetId: p.s3TargetId,
    s3TargetName: p.s3TargetId ? (targets.get(p.s3TargetId) ?? null) : null,
    cron: p.cron,
    keep: p.keep,
    active: p.active,
    lastRunAt: p.lastRunAt,
    nextRunAt: p.nextRunAt,
    lastResult: p.lastResult,
    createdAt: p.createdAt,
  }));
}

const statusOf = (s: string): MailBackup["status"] => (["pending", "running", "completed", "partial", "failed"] as const).find((x) => x === s) ?? "failed";

function itemOut(i: ItemRow): MailBackupItem {
  return {
    id: i.id,
    address: i.address,
    mailboxId: i.mailboxId,
    sizeBytes: i.sizeBytes,
    sha256: i.sha256,
    md5: i.md5,
    status: i.status === "completed" || i.status === "failed" ? i.status : "pending",
    error: i.error,
    restoreStatus: i.restoreStatus === "running" || i.restoreStatus === "completed" || i.restoreStatus === "failed" ? i.restoreStatus : null,
    restoreFolder: i.restoreFolder,
    restoreError: i.restoreError,
    restoredAt: i.restoredAt,
    verification: toMailVerification(i),
  };
}

async function backupOut(b: BackupRow, items: ItemRow[]): Promise<MailBackup> {
  const [t] = b.s3TargetId ? await getDb().select({ n: schema.s3Targets.name }).from(schema.s3Targets).where(eq(schema.s3Targets.id, b.s3TargetId)) : [];
  return { id: b.id, policyId: b.policyId, name: b.name, domainId: b.domainId, domain: b.domain, ownerUserId: b.ownerUserId, s3TargetName: t?.n ?? null, status: statusOf(b.status), sizeBytes: b.sizeBytes, mailboxCount: items.length, error: b.error, createdAt: b.createdAt, completedAt: b.completedAt };
}

async function itemsOf(ids: number[]): Promise<Map<number, ItemRow[]>> {
  const out = new Map<number, ItemRow[]>(ids.map((id) => [id, []]));
  if (!ids.length) return out;
  for (const r of await getDb().select().from(I).where(inArray(I.backupId, ids)).orderBy(asc(I.address))) out.get(r.backupId)?.push(r);
  return out;
}

// ---------- starten ----------

export interface StartMailBackup {
  domainId: number | null;
  ownerUserId: number | null;
  s3TargetId: number | null;
  name?: string | null;
  policyId?: number | null;
  userId: number | null;
}

/** Maakt de run met een item per mailbox en laat de daemon beginnen. Een fout zet de run op mislukt (en gooit). */
export async function startMailBackup(o: StartMailBackup): Promise<BackupRow> {
  const db = getDb();
  let domainName: string | null = null;
  let domainIds: number[];
  if (o.domainId !== null) {
    const d = await domainRow(o.domainId);
    domainName = d.domain;
    domainIds = [d.id];
  } else {
    domainIds = (await db.select({ id: schema.mailDomains.id }).from(schema.mailDomains).where(eq(schema.mailDomains.ownerUserId, o.ownerUserId!))).map((r) => r.id);
  }
  const busy = await db
    .select({ id: B.id })
    .from(B)
    .where(and(inArray(B.status, ["pending", "running"]), o.domainId !== null ? eq(B.domainId, o.domainId) : and(isNull(B.domainId), eq(B.ownerUserId, o.ownerUserId!))));
  if (busy.length) err("CONFLICT", "MAIL_BACKUP_RUNNING");
  const target = await targetOf(o.s3TargetId);
  const boxes = domainIds.length
    ? await db
        .select({ id: schema.mailMailboxes.id, address: schema.mailMailboxes.address })
        .from(schema.mailMailboxes)
        .innerJoin(schema.mailDomains, eq(schema.mailDomains.id, schema.mailMailboxes.domainId))
        .where(and(inArray(schema.mailMailboxes.domainId, domainIds), isNotNull(schema.mailDomains.verifiedAt)))
        .orderBy(asc(schema.mailMailboxes.address))
    : [];
  const [run] = await db
    .insert(B)
    .values({ policyId: o.policyId ?? null, domainId: o.domainId, domain: domainName, ownerUserId: o.domainId !== null ? ((await domainRow(o.domainId)).ownerUserId ?? null) : o.ownerUserId, s3TargetId: target.id, name: o.name?.trim() || `Mail ${domainName ?? `#${o.ownerUserId}`} ${stamp()}`, status: boxes.length ? "running" : "completed", createdBy: o.userId, completedAt: boxes.length ? null : new Date(), sizeBytes: boxes.length ? null : 0 })
    .returning();
  if (!boxes.length) return run!;
  const scopeKey = domainName ?? `owner-${o.ownerUserId}`;
  const recipients = await backupRecipients();
  const lockedUntil = lockUntilFor(target);
  const items = await db
    .insert(I)
    .values(boxes.map((m) => ({ backupId: run!.id, mailboxId: m.id, address: m.address, key: objectKey(scopeKey, run!.id, m.address, !!recipients), encryption: recipients ? "age" : null, encryptionKeyId: recipients?.keyId ?? null, lockedUntil })))
    .returning();
  try {
    const d = await mailDaemon();
    await daemonCall(() => d.startMailBackup(run!.id, { s3: s3Credentials(target, { lockUntil: lockedUntil }), items: items.map((i) => ({ address: i.address, key: i.key })), ...(recipients ? { recipients: recipients.recipients } : {}) }));
  } catch (e) {
    const msg = (e as Error).message.slice(0, 1000);
    await db.update(B).set({ status: "failed", error: msg, completedAt: new Date() }).where(eq(B.id, run!.id));
    await db.update(I).set({ status: "failed", error: msg }).where(eq(I.backupId, run!.id));
    throw e;
  }
  await logActivity({ action: "mail.backup.create", userId: o.userId, metadata: { id: run!.id, domain: domainName, ownerUserId: o.ownerUserId, mailboxes: items.length, policyId: o.policyId ?? null } });
  return run!;
}

// ---------- status bij de daemon ----------

/** Werkt een lopende run bij uit de daemon; afgelopen → eindstatus, opruimen volgens het schema. */
export async function syncBackup(b: BackupRow, now = new Date()): Promise<BackupRow> {
  if (b.status !== "running" && b.status !== "pending") return b;
  const db = getDb();
  const d = await mailDaemon();
  let st: DaemonMailJobStatus | null = null;
  try {
    st = await d.mailJob("backups", b.id);
  } catch (e) {
    if (!(e instanceof DaemonHttpError && e.status === 404)) {
      if (now.getTime() - b.createdAt.getTime() > STALE_MS) st = null;
      else return b;
    }
  }
  if (!st) {
    const [u] = await db.update(B).set({ status: "failed", error: "no result from the node (daemon restarted?)", completedAt: now }).where(and(eq(B.id, b.id), inArray(B.status, ["pending", "running"]))).returning();
    await db.update(I).set({ status: "failed", error: "no result from the node" }).where(and(eq(I.backupId, b.id), eq(I.status, "pending")));
    return u ?? b;
  }
  const items = await db.select().from(I).where(eq(I.backupId, b.id));
  for (const it of st.items ?? []) {
    const row = items.find((x) => x.address === it.address);
    if (!row || it.status === "pending" || it.status === "running") continue;
    if (row.status !== "pending") continue;
    await db
      .update(I)
      .set(it.status === "completed" ? { status: "completed", sha256: it.sha256 ?? null, md5: it.md5 ?? null, sizeBytes: it.size ?? 0, error: null } : { status: "failed", error: (it.error ?? "failed").slice(0, 1000) })
      .where(eq(I.id, row.id));
  }
  if (st.state === "running") return b;
  const fresh = await db.select().from(I).where(eq(I.backupId, b.id));
  if (st.state !== "completed") await db.update(I).set({ status: "failed", error: st.error ?? st.state }).where(and(eq(I.backupId, b.id), eq(I.status, "pending")));
  const ok = fresh.filter((i) => i.status === "completed");
  const status = st.state === "completed" ? (ok.length === fresh.length ? "completed" : ok.length ? "partial" : "failed") : ok.length ? "partial" : "failed";
  const [u] = await db
    .update(B)
    .set({ status, sizeBytes: ok.reduce((n, i) => n + (i.sizeBytes ?? 0), 0), error: status === "completed" ? null : (st.error ?? `${fresh.length - ok.length} mailbox(es) failed`).slice(0, 1000), completedAt: st.finished_at ? new Date(st.finished_at) : now })
    .where(and(eq(B.id, b.id), inArray(B.status, ["pending", "running"])))
    .returning();
  await d.cancelMailJob("backups", b.id).catch(() => undefined);
  if (u?.policyId) {
    await db.update(P).set({ lastResult: status }).where(eq(P.id, u.policyId));
    await pruneMailBackups(u.policyId);
  }
  return u ?? b;
}

/** Werkt een lopend herstel bij. */
export async function syncRestore(i: ItemRow): Promise<ItemRow> {
  if (i.restoreStatus !== "running") return i;
  const d = await mailDaemon();
  let st: DaemonMailJobStatus | null = null;
  try {
    st = await d.mailJob("restores", i.id);
  } catch (e) {
    if (!(e instanceof DaemonHttpError && e.status === 404)) return i;
  }
  if (st?.state === "running") return i;
  const okState = st?.state === "completed";
  const [u] = await getDb()
    .update(I)
    .set({ restoreStatus: okState ? "completed" : "failed", restoreError: okState ? null : (st?.error ?? "no result from the node (daemon restarted?)").slice(0, 1000), restoredAt: new Date() })
    .where(and(eq(I.id, i.id), eq(I.restoreStatus, "running")))
    .returning();
  await d.cancelMailJob("restores", i.id).catch(() => undefined);
  if (u) await logActivity({ action: `mail.backup.restore_${okState ? "completed" : "failed"}`, userId: null, metadata: { itemId: i.id, address: i.address, folder: i.restoreFolder, error: u.restoreError } });
  return u ?? i;
}

/** Objecten van een run van de locatie halen en de rij verwijderen (fout → gooit, tenzij force). */
export async function deleteMailBackup(b: BackupRow, force = false): Promise<void> {
  const db = getDb();
  const items = await db.select().from(I).where(eq(I.backupId, b.id));
  const [t] = b.s3TargetId ? await db.select().from(schema.s3Targets).where(eq(schema.s3Targets.id, b.s3TargetId)) : [];
  // Object lock: zolang een object vergrendeld is kan de run niet weg (netjes melden, niet half verwijderen).
  const lockedUntil = lockedUntilOf(items);
  if (lockedUntil && !force) err("PRECONDITION_FAILED", `BACKUP_LOCKED: ${lockedUntil.toISOString()}`);
  if (t) {
    for (const it of items.filter((x) => x.status === "completed")) {
      if (it.lockedUntil && it.lockedUntil.getTime() > Date.now()) continue; // force: blijft tot de vervaldatum staan
      try {
        await removeObject(t, it.key, localLocationDaemon);
      } catch (e) {
        if (!force && e instanceof ObjectLockedError) err("PRECONDITION_FAILED", `BACKUP_LOCKED: ${(e as Error).message.slice(0, 500)}`);
        if (!force) err("INTERNAL_SERVER_ERROR", `S3_ERROR: ${(e as Error).message.slice(0, 500)}`);
        console.error(`[mail] backup object ${it.key} not deleted:`, e);
      }
    }
  }
  await db.delete(B).where(eq(B.id, b.id));
}

/** Laatste vergrendelingsdatum van de objecten van een run die nog niet verlopen is (null = niets vergrendeld). */
function lockedUntilOf(items: ItemRow[], now = Date.now()): Date | null {
  let max: Date | null = null;
  for (const it of items) if (it.status === "completed" && it.lockedUntil && it.lockedUntil.getTime() > now && (!max || it.lockedUntil > max)) max = it.lockedUntil;
  return max;
}

/** Houdt per schema de laatste `keep` voltooide (of gedeeltelijke) runs; vergrendelde runs wachten tot hun vervaldatum. */
export async function pruneMailBackups(policyId: number): Promise<number> {
  const db = getDb();
  const [p] = await db.select().from(P).where(eq(P.id, policyId));
  if (!p) return 0;
  const done = await db.select().from(B).where(and(eq(B.policyId, policyId), inArray(B.status, ["completed", "partial"]))).orderBy(desc(B.id));
  let n = 0;
  for (const old of done.slice(p.keep)) {
    if (lockedUntilOf(await db.select().from(I).where(eq(I.backupId, old.id)))) continue;
    try {
      await deleteMailBackup(old);
      n++;
    } catch (e) {
      console.error(`[mail] prune backup ${old.id}:`, e);
    }
  }
  return n;
}

let ticking = false;
/** Scheduler: vervallen schema's starten, lopende runs en herstelacties bijwerken. */
export async function mailBackupTick(now = new Date()): Promise<void> {
  if (ticking || !getEnv().MAIL_HOSTNAME) return;
  ticking = true;
  try {
    const db = getDb();
    const due = await db.select().from(P).where(and(eq(P.active, true), or(isNull(P.nextRunAt), lte(P.nextRunAt, now)))).limit(20);
    for (const p of due) {
      const next = nextRunAfter(p.cron, now);
      const cond = p.nextRunAt ? eq(P.nextRunAt, p.nextRunAt) : isNull(P.nextRunAt);
      const [claimed] = await db.update(P).set({ nextRunAt: next }).where(and(eq(P.id, p.id), cond)).returning();
      if (!claimed || !p.nextRunAt) continue;
      await db.update(P).set({ lastRunAt: now }).where(eq(P.id, p.id));
      await startMailBackup({ domainId: p.domainId, ownerUserId: p.domainId === null ? p.ownerUserId : null, s3TargetId: p.s3TargetId, policyId: p.id, name: `${p.name} ${stamp(now)}`, userId: null }).catch(async (e) => {
        await db.update(P).set({ lastResult: `failed: ${(e as Error).message}`.slice(0, 500) }).where(eq(P.id, p.id));
      });
    }
    for (const b of await db.select().from(B).where(inArray(B.status, ["pending", "running"])).limit(50)) await syncBackup(b, now).catch((e) => console.warn(`[mail] backup ${b.id}: ${(e as Error).message}`));
    for (const i of await db.select().from(I).where(eq(I.restoreStatus, "running")).limit(50)) await syncRestore(i).catch((e) => console.warn(`[mail] restore ${i.id}: ${(e as Error).message}`));
    for (const i of await db.select().from(I).where(eq(I.verifyStatus, "running")).limit(50)) await syncMailVerify(i, now).catch((e) => console.warn(`[mail] restore test ${i.id}: ${(e as Error).message}`));
  } finally {
    ticking = false;
  }
}

// ---------- rechten ----------

/** Domeinen van de klant (eigen en beheerd met het recht `backups`); null = admin (alles). */
async function ownDomainIds(scope: Scope): Promise<number[] | null> {
  if (scope.userId === null) return null;
  return ((await domainsWith(scope, "backups")) ?? []).map((r) => r.id);
}

/** Run met de items die de scope mag zien (klant: alleen mailboxen in eigen domeinen; geen → NOT_FOUND). */
async function backupFor(id: number, scope: Scope): Promise<{ b: BackupRow; items: ItemRow[] }> {
  const [b] = await getDb().select().from(B).where(eq(B.id, id));
  if (!b) err("NOT_FOUND", "MAIL_BACKUP_NOT_FOUND");
  const cur = await syncBackup(b!).catch(() => b!);
  let items = (await itemsOf([cur.id])).get(cur.id) ?? [];
  const own = await ownDomainIds(scope);
  if (own) {
    const boxes = new Set(
      (await getDb().select({ a: schema.mailMailboxes.address }).from(schema.mailMailboxes).where(own.length ? inArray(schema.mailMailboxes.domainId, own) : eq(schema.mailMailboxes.id, -1))).map((r) => r.a),
    );
    items = items.filter((i) => boxes.has(i.address));
    if (!items.length) err("NOT_FOUND", "MAIL_BACKUP_NOT_FOUND");
  }
  for (let k = 0; k < items.length; k++) {
    if (items[k]!.restoreStatus === "running") items[k] = await syncRestore(items[k]!).catch(() => items[k]!);
    if (items[k]!.verifyStatus === "running") items[k] = await syncMailVerify(items[k]!).catch(() => items[k]!);
  }
  return { b: cur, items };
}

async function restore(scope: Scope, input: { itemId: number; folder: string | null }, userId: number | null): Promise<MailBackupItem> {
  const [it] = await getDb().select().from(I).where(eq(I.id, input.itemId));
  if (!it) err("NOT_FOUND", "MAIL_BACKUP_ITEM_NOT_FOUND");
  const { b, items } = await backupFor(it!.backupId, scope).catch(() => err("NOT_FOUND", "MAIL_BACKUP_ITEM_NOT_FOUND"));
  const item = items.find((x) => x.id === it!.id) ?? err("NOT_FOUND", "MAIL_BACKUP_ITEM_NOT_FOUND");
  if (item.status !== "completed" || !item.sha256 || item.sizeBytes === null) err("PRECONDITION_FAILED", "MAIL_BACKUP_INCOMPLETE");
  if (item.restoreStatus === "running") err("CONFLICT", "MAIL_BACKUP_RUNNING");
  // De mailbox moet (weer) bestaan: herstel gaat naar het huidige adres, in een domein dat de scope mag beheren.
  const [mb] = await getDb().select().from(schema.mailMailboxes).where(eq(schema.mailMailboxes.address, item.address));
  if (!mb) err("NOT_FOUND", "MAIL_MAILBOX_NOT_FOUND");
  const mbDomain = await domainRow(mb!.domainId);
  await mailboxRow(mb!.id, scope, "backups");
  const target = await targetOf(b.s3TargetId);
  const [running] = await getDb().update(I).set({ restoreStatus: "running", restoreFolder: input.folder, restoreError: null, restoredAt: null }).where(eq(I.id, item.id)).returning();
  try {
    const d = await mailDaemon();
    await d.cancelMailJob("restores", item.id).catch(() => undefined);
    const enc = item.encryption === "age" ? { encrypted: true, identity: await backupIdentity(item.encryptionKeyId) } : {};
    await daemonCall(() => d.startMailRestore(item.id, { s3: s3Credentials(target), address: item.address, key: item.key, sha256: item.sha256!, ...(item.md5 ? { md5: item.md5 } : {}), size: item.sizeBytes!, folder: input.folder, ...enc }));
  } catch (e) {
    await getDb().update(I).set({ restoreStatus: "failed", restoreError: (e as Error).message.slice(0, 1000), restoredAt: new Date() }).where(eq(I.id, item.id));
    throw e;
  }
  const role = (await accessOf(scope, mbDomain))?.role ?? null;
  await logActivity({ action: `${scope.userId === null ? "admin.mail" : "mail"}.backup.restore`, userId, mailDomainId: mbDomain.id, metadata: { backupId: b.id, itemId: item.id, address: item.address, folder: input.folder, ...(role ? { role } : {}) } });
  return itemOut(running!);
}

async function folders(scope: Scope, mailboxId: number) {
  const m = await mailboxRow(mailboxId, scope, "backups");
  const d = await mailDaemon();
  const r = await daemonCall(() => d.mailboxFolders(m.address));
  return { folders: (r.folders ?? []).map((f) => ({ name: f.name, messages: typeof f.messages === "number" ? f.messages : null })) };
}

async function validateCron(cron: string) {
  if (!nextRunAfter(cron)) err("BAD_REQUEST", "INVALID_CRON");
}

// ---------- procedures ----------

export const mailBackups: Implementation["mail"]["backups"] = {
  policies: async () => policyOut(await getDb().select().from(P).orderBy(asc(P.name), asc(P.id))),

  createPolicy: async ({ input, ctx }) => {
    await validateCron(input.cron);
    if (input.domainId !== null) await domainRow(input.domainId);
    if (input.ownerUserId !== null) {
      const [u] = await getDb().select({ id: schema.users.id }).from(schema.users).where(eq(schema.users.id, input.ownerUserId));
      if (!u) err("NOT_FOUND", "USER_NOT_FOUND");
    }
    if (input.s3TargetId !== null) await targetOf(input.s3TargetId);
    const [p] = await getDb()
      .insert(P)
      .values({ name: input.name, domainId: input.domainId, ownerUserId: input.domainId === null ? input.ownerUserId : null, s3TargetId: input.s3TargetId, cron: input.cron, keep: input.keep, active: input.active, nextRunAt: nextRunAfter(input.cron) })
      .returning();
    await log(ctx, "backup.policy_create", { id: p!.id, name: p!.name, domainId: p!.domainId, ownerUserId: p!.ownerUserId, cron: p!.cron, keep: p!.keep });
    return (await policyOut([p!]))[0]!;
  },

  updatePolicy: async ({ input, ctx }) => {
    const [cur] = await getDb().select().from(P).where(eq(P.id, input.id));
    if (!cur) err("NOT_FOUND", "MAIL_BACKUP_POLICY_NOT_FOUND");
    if (input.cron !== undefined) await validateCron(input.cron);
    if (input.s3TargetId !== undefined && input.s3TargetId !== null) await targetOf(input.s3TargetId);
    const set: Partial<PolicyRow> = {};
    for (const k of ["name", "s3TargetId", "cron", "keep", "active"] as const) if (input[k] !== undefined) (set as Record<string, unknown>)[k] = input[k];
    if (input.cron !== undefined) set.nextRunAt = nextRunAfter(input.cron);
    const [p] = Object.keys(set).length ? await getDb().update(P).set(set).where(eq(P.id, cur!.id)).returning() : [cur!];
    await log(ctx, "backup.policy_update", { id: cur!.id, changes: Object.fromEntries(Object.entries(input).filter(([k, v]) => k !== "id" && v !== undefined)) });
    if (input.keep !== undefined) await pruneMailBackups(cur!.id);
    return (await policyOut([p!]))[0]!;
  },

  deletePolicy: async ({ input, ctx }) => {
    const [cur] = await getDb().delete(P).where(eq(P.id, input.id)).returning();
    if (!cur) err("NOT_FOUND", "MAIL_BACKUP_POLICY_NOT_FOUND");
    await log(ctx, "backup.policy_delete", { id: cur!.id, name: cur!.name });
    return { ok: true as const };
  },

  list: async ({ input }) => {
    const where = and(input.domainId !== null ? eq(B.domainId, input.domainId) : undefined, input.ownerUserId !== null ? eq(B.ownerUserId, input.ownerUserId) : undefined);
    const rows = await getDb().select().from(B).where(where).orderBy(desc(B.id)).limit(200);
    const synced: BackupRow[] = [];
    for (const b of rows) synced.push(await syncBackup(b).catch(() => b));
    const items = await itemsOf(synced.map((b) => b.id));
    return Promise.all(synced.map((b) => backupOut(b, items.get(b.id) ?? [])));
  },

  get: async ({ input }) => {
    const { b, items } = await backupFor(input.id, ADMIN);
    return { ...(await backupOut(b, items)), items: items.map(itemOut) } satisfies MailBackupDetail;
  },

  create: async ({ input, ctx }) => {
    if (!getEnv().MAIL_HOSTNAME) err("PRECONDITION_FAILED", "MAIL_NOT_CONFIGURED");
    const b = await startMailBackup({ domainId: input.domainId, ownerUserId: input.domainId === null ? input.ownerUserId : null, s3TargetId: input.s3TargetId, name: input.name, userId: ctx.session?.userId ?? null });
    await log(ctx, "backup.create", { id: b.id, domainId: b.domainId, ownerUserId: b.ownerUserId });
    return backupOut(b, (await itemsOf([b.id])).get(b.id) ?? []);
  },

  delete: async ({ input, ctx }) => {
    const [b] = await getDb().select().from(B).where(eq(B.id, input.id));
    if (!b) err("NOT_FOUND", "MAIL_BACKUP_NOT_FOUND");
    if (b!.status === "running" || b!.status === "pending") err("CONFLICT", "MAIL_BACKUP_RUNNING");
    await deleteMailBackup(b!);
    await log(ctx, "backup.delete", { id: b!.id, name: b!.name });
    return { ok: true as const };
  },

  restore: async ({ input, ctx }) => restore(ADMIN, input, ctx.session?.userId ?? null),
  folders: async ({ input }) => folders(ADMIN, input.mailboxId),
};

export const myMailBackups: Implementation["myMail"]["backups"] = {
  list: async ({ input, ctx }) => {
    const scope = await customerScope(ctx);
    const d = await domainRow(input.domainId, getDb(), false, scope, "backups");
    const boxes = (await getDb().select({ a: schema.mailMailboxes.address }).from(schema.mailMailboxes).where(eq(schema.mailMailboxes.domainId, d.id))).map((r) => r.a);
    if (!boxes.length) return [];
    const ids = [...new Set((await getDb().select({ id: I.backupId }).from(I).where(inArray(I.address, boxes))).map((r) => r.id))];
    if (!ids.length) return [];
    const rows = await getDb().select().from(B).where(inArray(B.id, ids)).orderBy(desc(B.id)).limit(200);
    const items = await itemsOf(rows.map((b) => b.id));
    return Promise.all(rows.map(async (b) => backupOut(await syncBackup(b).catch(() => b), (items.get(b.id) ?? []).filter((i) => boxes.includes(i.address)))));
  },
  get: async ({ input, ctx }) => {
    const { b, items } = await backupFor(input.id, await customerScope(ctx));
    return { ...(await backupOut(b, items)), items: items.map(itemOut) };
  },
  restore: async ({ input, ctx }) => restore(await customerScope(ctx), input, ctx.session!.userId),
  folders: async ({ input, ctx }) => folders(await customerScope(ctx), input.mailboxId),
};
