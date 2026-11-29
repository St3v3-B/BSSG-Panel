/**
 * MD5 en hersteltests van mailbackups aan de panelkant (echte Postgres, nep-daemon): de MD5 uit het rapport per
 * mailbox, mee naar herstel en hersteltest; verifyNow kind=mail; uitslag ophalen (geslaagd, mislukt met melding,
 * onbekend bij de daemon); de tik per locatie volgens het interval. De daemon zelf: daemon/internal/mail/verify_test.go.
 */
import { eq } from "drizzle-orm";
import { beforeAll, describe, expect, it } from "vitest";
import { ensurePanelBackupKey } from "../backup-security";
import { resetVerifyTick, verifyTick } from "../backup-verify";
import { getDb, schema } from "../db";
import { encrypt } from "../lib/crypto";
import { delivery, flushNotify } from "../notify";
import type { RecordedRequest } from "../test/fake-daemon";
import { OWNER, useHarness, type TestUser } from "../test/harness";
import { mailBackupTick } from "./backups";
import { hashMailPassword } from "./core";
import { pickMailItemToVerify } from "./backup-verify";

const h = useHarness({ env: { MAIL_HOSTNAME: "mail.panel.test", MAIL_PUBLIC_IPV4: "203.0.113.10" } });
let admin: TestUser, klant: TestUser;
let dKlant = 0;
let targetId = 0;

type Job = { id: number; kind: string; state: string; error?: string; items?: Array<Record<string, unknown>>; verify?: Record<string, unknown>; finished_at?: string };
const jobs = new Map<string, Job>();
const started: Array<{ path: string; body: unknown }> = [];

function override(r: RecordedRequest): { status: number; body?: unknown } | undefined {
  const path = r.path.split("?")[0]!;
  const m = /^\/api\/mail\/(backups|restores|verifies)\/(\d+)$/.exec(path);
  if (!m) return path === "/api/backup-locations/remove" ? { status: 204 } : undefined;
  const key = `${m[1]}/${m[2]}`;
  if (r.method === "PUT") {
    if (busy && m[1] === "verifies") return { status: 409, body: { error: "busy", message: "busy" } };
    started.push({ path: key, body: r.body });
    jobs.set(key, { id: Number(m[2]), kind: m[1]!, state: "running", items: m[1] === "backups" ? (r.body as { items: Array<{ address: string }> }).items.map((i) => ({ address: i.address, status: "pending" })) : undefined });
    return { status: 202 };
  }
  const j = jobs.get(key);
  if (r.method === "GET") return j ? { status: 200, body: j } : { status: 404, body: { error: "not_found", message: "x" } };
  if (r.method === "DELETE") return j ? (jobs.delete(key), { status: 204 }) : { status: 404, body: { error: "not_found", message: "x" } };
  return undefined;
}
let busy = false;

const MD5 = "9e".repeat(16);
const SHA = "ab".repeat(32);
const itemRow = async (id: number) => (await getDb().select().from(schema.mailBackupItems).where(eq(schema.mailBackupItems.id, id)))[0]!;

beforeAll(async () => {
  h.daemon.override = override;
  admin = await h.user({ discordId: OWNER, name: "eigenaar", admin: true, totp: true });
  klant = await h.user({ discordId: "291000000000000011", name: "klant" });
  const db = getDb();
  await db.insert(schema.mailUserQuotas).values({ userId: klant.id, enabled: true, maxDomains: 3, maxMailboxes: 6, maxAliases: 3, maxStorageMb: 10_000 });
  const [d] = await db.insert(schema.mailDomains).values({ domain: "klant.test", verifiedAt: new Date(), ownerUserId: klant.id }).returning();
  dKlant = d!.id;
  const hash = await hashMailPassword("geheim-wachtwoord-123");
  await db.insert(schema.mailMailboxes).values([
    { domainId: dKlant, localPart: "alice", address: "alice@klant.test", passwordHash: hash, quotaMb: 100 },
    { domainId: dKlant, localPart: "bob", address: "bob@klant.test", passwordHash: hash, quotaMb: 100 },
  ]);
  const [t] = await db
    .insert(schema.s3Targets)
    .values({ name: "Backups", kind: "sftp", endpoint: "", bucket: "", accessKeyEnc: encrypt(""), secretKeyEnc: encrypt(""), host: "sftp.backup.test", port: 22, username: "backup", passwordEnc: encrypt("pw"), path: "upload", hostKey: "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIA" })
    .returning();
  targetId = t!.id;
}, 180_000);

/** Een voltooide run met MD5 per mailbox (de standaard: versleuteld). */
async function completedRun(): Promise<number> {
  const b = await admin.api.mail.backups.create({ domainId: dKlant, ownerUserId: null, s3TargetId: targetId, name: null });
  const body = started.find((s) => s.path === `backups/${b.id}`)!.body as { items: Array<{ address: string }> };
  Object.assign(jobs.get(`backups/${b.id}`)!, { state: "completed", finished_at: new Date().toISOString(), items: body.items.map((x) => ({ address: x.address, status: "completed", sha256: SHA, md5: MD5, size: 500 })) });
  await admin.api.mail.backups.get({ id: b.id });
  return b.id;
}

describe("mailbackups: MD5", () => {
  it("MD5 uit het rapport per mailbox; zichtbaar voor admin en klant; mee naar het herstel", async () => {
    const id = await completedRun();
    const d = await admin.api.mail.backups.get({ id });
    expect(d.items.every((i) => i.md5 === MD5 && i.sha256 === SHA)).toBe(true);
    const mine = await klant.api.myMail.backups.get({ id });
    const bob = mine.items.find((i) => i.address === "bob@klant.test")!;
    expect(bob).toMatchObject({ md5: MD5, verification: null });
    await klant.api.myMail.backups.restore({ itemId: bob.id, folder: null });
    expect(started.find((s) => s.path === `restores/${bob.id}`)!.body).toMatchObject({ sha256: SHA, md5: MD5, size: 500, encrypted: true });
    Object.assign(jobs.get(`restores/${bob.id}`)!, { state: "completed" });
    await mailBackupTick();
    // Oude backup zonder MD5: het herstel stuurt alleen de SHA-256.
    await getDb().update(schema.mailBackupItems).set({ md5: null, restoreStatus: null }).where(eq(schema.mailBackupItems.id, bob.id));
    started.length = 0;
    await klant.api.myMail.backups.restore({ itemId: bob.id, folder: null });
    expect((started.find((s) => s.path === `restores/${bob.id}`)!.body as Record<string, unknown>).md5).toBeUndefined();
    Object.assign(jobs.get(`restores/${bob.id}`)!, { state: "completed" });
    await mailBackupTick();
  });
});

describe("mailbackups: hersteltests", () => {
  let item = 0;

  it("verifyNow kind=mail: de node krijgt object, SHA-256, MD5, grootte en sleutel; alleen admins", async () => {
    const run = await completedRun();
    item = (await admin.api.mail.backups.get({ id: run })).items[0]!.id;
    await expect(klant.api.admin.backupSecurity.verifyNow({ kind: "mail", backupId: item })).rejects.toMatchObject({ code: "FORBIDDEN" });
    started.length = 0;
    expect(await admin.api.admin.backupSecurity.verifyNow({ kind: "mail", backupId: item })).toEqual({ backupId: item, kind: "mail" });
    const body = started.find((s) => s.path === `verifies/${item}`)!.body as Record<string, unknown>;
    expect(body).toMatchObject({ sha256: SHA, md5: MD5, size: 500, encrypted: true, identity: (await ensurePanelBackupKey()).identity, s3: { kind: "sftp", host: "sftp.backup.test" } });
    expect(String(body.key)).toMatch(/^mail\/klant\.test\/\d+\/.*\.tar\.zst\.age$/);
    expect(await itemRow(item)).toMatchObject({ verifyStatus: "running" });
    // Loopt al: VERIFY_BUSY.
    await expect(admin.api.admin.backupSecurity.verifyNow({ kind: "mail", backupId: item })).rejects.toMatchObject({ code: "CONFLICT", message: "VERIFY_BUSY" });
    const [t] = await getDb().select().from(schema.s3Targets).where(eq(schema.s3Targets.id, targetId));
    expect(t!.lastMailVerifyAt).toBeInstanceOf(Date);
  });

  it("uitslag geslaagd: bij het item, in het admin-overzicht en voor de klant", async () => {
    Object.assign(jobs.get(`verifies/${item}`)!, { state: "completed", verify: { successful: true, encrypted: true, object_bytes: 500, md5_checked: true, empty: false, folders: 3, messages: 42, files: 50, dirs: 9, bytes: 9000, invalid: 0, duration_ms: 1200 } });
    await mailBackupTick();
    const r = await itemRow(item);
    expect(r).toMatchObject({ verifyStatus: "ok", verifyError: null });
    const s = await admin.api.admin.backupSecurity.get();
    expect(s.recentMailVerifications[0]).toMatchObject({ itemId: item, locationName: "Backups", verification: { status: "ok", folders: 3, messages: 42, md5Checked: true, empty: false } });
    const mine = await klant.api.myMail.backups.get({ id: r.backupId });
    expect(mine.items.find((i) => i.id === item)!.verification).toMatchObject({ status: "ok", messages: 42 });
    expect(jobs.has(`verifies/${item}`)).toBe(false); // vergeten bij de daemon
  });

  it("uitslag mislukt: fout bij het item en een melding voor admins; onbekend bij de daemon → mislukt", async () => {
    delivery.inline = true;
    await admin.api.admin.backupSecurity.verifyNow({ kind: "mail", backupId: item });
    Object.assign(jobs.get(`verifies/${item}`)!, { state: "failed", error: "x", verify: { successful: false, error: "checksum mismatch: the backup is corrupt or was changed (MD5 is 00, expected 9e)" } });
    await admin.api.mail.backups.get({ id: (await itemRow(item)).backupId }); // ook bij het openen
    await flushNotify();
    delivery.inline = false;
    expect(await itemRow(item)).toMatchObject({ verifyStatus: "failed", verifyError: expect.stringContaining("MD5 is 00") });
    const inbox = await getDb().select().from(schema.notifications).where(eq(schema.notifications.userId, admin.id));
    expect(inbox.some((n) => n.title === "Backup restore test failed" && n.body.includes("mail backup"))).toBe(true);
    const acts = await getDb().select().from(schema.activityLog).where(eq(schema.activityLog.action, "mail.backup.verify.failed"));
    expect(acts.length).toBeGreaterThan(0);
    // Daemon herstart: de test is onbekend (404) → mislukt.
    await admin.api.admin.backupSecurity.verifyNow({ kind: "mail", backupId: item });
    jobs.delete(`verifies/${item}`);
    await mailBackupTick();
    expect(await itemRow(item)).toMatchObject({ verifyStatus: "failed", verifyError: expect.stringContaining("no result from the node") });
  });

  it("node bezig (409): VERIFY_BUSY en de vorige uitslag blijft", async () => {
    busy = true;
    await expect(admin.api.admin.backupSecurity.verifyNow({ kind: "mail", backupId: item })).rejects.toMatchObject({ code: "CONFLICT", message: "VERIFY_BUSY" });
    busy = false;
    expect((await itemRow(item)).verifyStatus).toBe("failed");
  });

  it("tik: per locatie volgens het interval, een willekeurige mailbox uit een recente run", async () => {
    await getDb().update(schema.s3Targets).set({ lastMailVerifyAt: null, lastVerifyAt: new Date(), verifyIntervalDays: null }).where(eq(schema.s3Targets.id, targetId));
    resetVerifyTick();
    started.length = 0;
    const now = new Date();
    await verifyTick(now, { force: true });
    const v = () => started.filter((s) => s.path.startsWith("verifies/"));
    expect(v()).toHaveLength(1);
    const first = Number(v()[0]!.path.split("/")[1]);
    Object.assign(jobs.get(`verifies/${first}`)!, { state: "completed", verify: { successful: true, empty: true, folders: 0, messages: 0 } });
    // Binnen het interval: niets nieuws.
    await verifyTick(new Date(now.getTime() + 86_400_000), { force: true });
    expect(v()).toHaveLength(1);
    expect((await itemRow(first)).verifyStatus).toBe("ok");
    // Interval van de locatie op 0: nooit.
    await getDb().update(schema.s3Targets).set({ verifyIntervalDays: 0 }).where(eq(schema.s3Targets.id, targetId));
    await verifyTick(new Date(now.getTime() + 30 * 86_400_000), { force: true });
    expect(v()).toHaveLength(1);
    await getDb().update(schema.s3Targets).set({ verifyIntervalDays: null }).where(eq(schema.s3Targets.id, targetId));
    // Kandidaten alleen uit voltooide items.
    const picked = await pickMailItemToVerify(targetId, () => 0);
    expect(picked).toMatchObject({ status: "completed" });
    expect(await pickMailItemToVerify(999_999)).toBeNull();
  });
});
