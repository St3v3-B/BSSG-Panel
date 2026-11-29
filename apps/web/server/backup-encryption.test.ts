/**
 * Versleutelde backups (age), herstelsleutel, object lock en hersteltests aan de panelkant: wat de daemon krijgt
 * (recipients bij een backup, de privésleutel alleen bij herstel/download/test), downloads (ontsleuteld voor de
 * gebruiker, versleuteld alleen voor admins), vergrendelde backups die niet weg kunnen, en het rapport van een
 * hersteltest (UI, melding, activiteitenlog). De daemon zelf: daemon/internal/daemon/backup_encryption_test.go.
 * Onderaan: echte MinIO met object lock (locatietest, verwijderen van alle versies, vergrendeld object).
 */
import { readdirSync, readFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { and, eq, isNull, sql } from "drizzle-orm";
import { Client } from "minio";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { GET as downloadRoute } from "@/app/api/backups/[id]/download/route";
import { POST as reportBackupRoute } from "@/app/api/remote/backups/[backup_id]/route";
import { POST as reportVerifyRoute } from "@/app/api/remote/backups/[backup_id]/verify/route";
import { backupRecipients, ensurePanelBackupKey } from "./backup-security";
import { pickBackupToVerify, resetVerifyTick, verifyTick } from "./backup-verify";
import { getDb, schema } from "./db";
import { decrypt, encrypt } from "./lib/crypto";
import { agePublicKeyOf, fingerprintOf, generateAgeKeyPair } from "./lib/age-keys";
import { ObjectLockedError, removeObject, testTarget, type S3TargetRow } from "./lib/s3";
import { delivery, flushNotify } from "./notify";
import { setSetting } from "./test/settings";
import { docker, startContainer, type TestContainer } from "./test/docker";
import { OWNER, useHarness, type TestUser } from "./test/harness";

const h = useHarness();
let admin: TestUser, owner: TestUser, restorer: TestUser, stranger: TestUser;
let uuid = "";
let targetId = 0;
let lockedId = 0;

/** Minimale S3 (path-style) voor presign en verwijderen. */
const objects = new Map<string, number>();
let s3: Server;
let s3Url = "";

const AGE_PUB = /^age1[02-9ac-hj-np-z]{58}$/;
const SHA = "b".repeat(64);
const MD5 = "e".repeat(32);
const req = (path: string, body: unknown) =>
  new Request(`http://panel.test${path}`, { method: "POST", headers: { authorization: `Bearer ${h.env.NODE_TOKEN!}`, "content-type": "application/json" }, body: JSON.stringify(body) });
const params = <T>(p: T) => ({ params: Promise.resolve(p) });
const row = async (id: number) => (await getDb().select().from(schema.backups).where(eq(schema.backups.id, id)))[0]!;

beforeAll(async () => {
  s3 = createServer((rq, res) => {
    const chunks: Buffer[] = [];
    rq.on("data", (c) => chunks.push(c as Buffer));
    rq.on("end", () => {
      const key = decodeURIComponent((rq.url ?? "").split("?")[0]!);
      // Lijst met versies (verwijderen op een vergrendelde locatie): leeg.
      if (rq.method === "GET" && (rq.url ?? "").includes("versions")) return res.writeHead(200, { "content-type": "application/xml" }).end('<?xml version="1.0" encoding="UTF-8"?><ListVersionsResult><IsTruncated>false</IsTruncated></ListVersionsResult>');
      if (rq.method === "PUT") return objects.set(key, 1), res.writeHead(200, { etag: '"abc"' }).end();
      if (rq.method === "DELETE") return objects.delete(key), res.writeHead(204).end();
      res.writeHead(404).end();
    });
  });
  await new Promise<void>((r) => s3.listen(0, "127.0.0.1", () => r()));
  s3Url = `http://127.0.0.1:${(s3.address() as AddressInfo).port}`;
  admin = await h.user({ discordId: OWNER, admin: true, totp: true });
  owner = await h.user({ discordId: "282000000000000001", name: "eigenaar" });
  restorer = await h.user({ discordId: "282000000000000002", name: "herstel" });
  stranger = await h.user({ discordId: "282000000000000003", name: "vreemde" });
  const d = await admin.api.admin.servers.create({
    name: "Enc",
    ownerId: owner.id,
    nodeId: h.localNodeId,
    templateId: await h.templateId("testweb"),
    limits: { cpuPct: 100, ramMb: 256, swapMb: 0, diskMb: 1024 },
    allocationIds: [],
    variables: {},
    startOnInstall: true,
  });
  uuid = d.uuid;
  await owner.api.subusers.invite({ uuid, who: restorer.discordId, permissions: ["backup.restore"] });
  const t = await admin.api.admin.s3Targets.create({ name: "S3", endpoint: s3Url, bucket: "bkp", region: "us-east-1", pathStyle: true, accessKey: "AKTESTKEY", secretKey: "supersecretvalue" });
  targetId = t.id;
  const n = (await admin.api.admin.nodes.list()).find((x) => x.isLocal)!;
  await admin.api.admin.nodes.update({ id: n.id, name: n.name, fqdn: n.fqdn, daemonPort: n.daemonPort, sftpPort: n.sftpPort, maxRamMb: n.maxRamMb, maxDiskMb: n.maxDiskMb, s3TargetId: targetId });
  h.daemon.override = (r) => {
    if (r.method === "POST" && /\/backups(\/\d+\/(restore|verify))?$/.test(r.path)) return { status: 202 };
    if (r.path === "/api/backup-locations/download") return { status: 200, raw: Buffer.from("plain-tar-zst"), headers: { "content-type": "application/zstd" } };
    return undefined;
  };
}, 180_000);

afterAll(async () => {
  s3?.closeAllConnections();
  s3?.close();
});

/** Backup maken en als voltooid melden. */
async function completedBackup(name: string): Promise<number> {
  const b = await owner.api.backups.create({ uuid, name, includeDatabases: false });
  const res = await reportBackupRoute(req(`/api/remote/backups/${b.id}`, { successful: true, sha256: SHA, md5: MD5, size_bytes: 1234 }), params({ backup_id: String(b.id) }));
  expect(res.status).toBe(204);
  return b.id;
}

describe("admin.backupSecurity", () => {
  it("standaard aan, met een panelsleutel; alleen admins", async () => {
    await expect(owner.api.admin.backupSecurity.get()).rejects.toMatchObject({ code: "FORBIDDEN" });
    const s = await admin.api.admin.backupSecurity.get();
    expect(s).toMatchObject({ encryptionEnabled: true, recoveryKey: null, verifyIntervalDays: 7, verifyLoadDatabases: true });
    expect(s.publicKey).toMatch(AGE_PUB);
    // De privésleutel staat alleen versleuteld in de database en past bij de publieke sleutel.
    const [k] = await getDb().select().from(schema.backupKeys).where(isNull(schema.backupKeys.retiredAt));
    expect(k!.publicKey).toBe(s.publicKey);
    expect(JSON.stringify(k)).not.toContain("AGE-SECRET-KEY");
    expect(s.keys).toEqual([expect.objectContaining({ id: k!.id, publicKey: s.publicKey, active: true, retiredAt: null, fingerprint: fingerprintOf(s.publicKey!) })]);
    expect(agePublicKeyOf((await ensurePanelBackupKey()).identity)).toBe(s.publicKey);
    // Een tweede keer: dezelfde sleutel.
    expect((await admin.api.admin.backupSecurity.get()).publicKey).toBe(s.publicKey);
  });

  it("herstelsleutel: één keer te zien, alleen de publieke helft bewaard, vervangen alleen met replace", async () => {
    const k = await admin.api.admin.backupSecurity.createRecoveryKey({ replace: false });
    expect(k.secretKey).toMatch(/^AGE-SECRET-KEY-1/);
    expect(agePublicKeyOf(k.secretKey)).toBe(k.publicKey);
    expect(k.identityFile).toContain(`# public key: ${k.publicKey}\n${k.secretKey}\n`);
    const all = await getDb().select().from(schema.settings);
    expect(JSON.stringify(all)).not.toContain(k.secretKey);
    const acts = await getDb().select().from(schema.activityLog).where(eq(schema.activityLog.action, "admin.backup_security.recovery_key"));
    expect(JSON.stringify(acts)).not.toContain(k.secretKey);
    expect((await admin.api.admin.backupSecurity.get()).recoveryKey).toMatchObject({ publicKey: k.publicKey });
    await expect(admin.api.admin.backupSecurity.createRecoveryKey({ replace: false })).rejects.toMatchObject({ code: "CONFLICT", message: "RECOVERY_KEY_EXISTS" });
    expect((await backupRecipients())!.recipients).toEqual([(await admin.api.admin.backupSecurity.get()).publicKey, k.publicKey]);
    const k2 = await admin.api.admin.backupSecurity.createRecoveryKey({ replace: true });
    expect(k2.publicKey).not.toBe(k.publicKey);
    expect((await backupRecipients())!.recipients[1]).toBe(k2.publicKey);
  });

  it("instellingen bijwerken; versleuteling uit = geen recipients", async () => {
    const s = await admin.api.admin.backupSecurity.update({ encryptionEnabled: false, verifyIntervalDays: 14, verifyLoadDatabases: false });
    expect(s).toMatchObject({ encryptionEnabled: false, verifyIntervalDays: 14, verifyLoadDatabases: false });
    expect(await backupRecipients()).toBeNull();
    await admin.api.admin.backupSecurity.update({ encryptionEnabled: true, verifyIntervalDays: 7, verifyLoadDatabases: true });
    await expect(admin.api.admin.backupSecurity.update({ verifyIntervalDays: 400 })).rejects.toMatchObject({ code: "BAD_REQUEST" });
  });
});

describe("versleutelde volledige backups", () => {
  let encId = 0;
  let plainId = 0;

  it("backup: recipients (panel + herstel) naar de daemon, sleutel .tar.zst.age, geen privésleutel", async () => {
    h.daemon.requests.length = 0;
    encId = await completedBackup("versleuteld");
    const sent = h.daemon.last("POST", `/api/servers/${uuid}/backups`)!.body as Record<string, unknown>;
    expect(sent.key).toBe(`servers/${uuid}/${encId}.tar.zst.age`);
    expect(sent.recipients).toEqual((await backupRecipients())!.recipients);
    expect((sent.recipients as string[]).length).toBe(2);
    expect(JSON.stringify(sent)).not.toContain("AGE-SECRET-KEY");
    expect(sent.s3).not.toHaveProperty("object_lock");
    const r = await row(encId);
    expect(r).toMatchObject({ encryption: "age", s3Key: `servers/${uuid}/${encId}.tar.zst.age`, lockedUntil: null });
    const listed = (await owner.api.backups.list({ uuid })).find((b) => b.id === encId)!;
    expect(listed).toMatchObject({ encrypted: true, lockedUntil: null, verification: null, sha256: SHA, md5: MD5 });
    expect(r.md5).toBe(MD5);
    // Een ongeldige MD5 in het rapport: 400; een oude daemon zonder MD5: alleen de SHA-256.
    const b2 = await owner.api.backups.create({ uuid, name: "oude daemon", includeDatabases: false });
    expect((await reportBackupRoute(req(`/api/remote/backups/${b2.id}`, { successful: true, sha256: SHA, md5: "xyz", size_bytes: 1 }), params({ backup_id: String(b2.id) }))).status).toBe(400);
    expect((await reportBackupRoute(req(`/api/remote/backups/${b2.id}`, { successful: true, sha256: SHA, size_bytes: 1 }), params({ backup_id: String(b2.id) }))).status).toBe(204);
    expect(await row(b2.id)).toMatchObject({ sha256: SHA, md5: null });
    await restorer.api.backups.restore({ id: b2.id });
    const rb = h.daemon.last("POST", `/api/servers/${uuid}/backups/${b2.id}/restore`)!.body as Record<string, unknown>;
    expect(rb.sha256).toBe(SHA);
    expect(rb.md5).toBeUndefined();
    await getDb().delete(schema.backups).where(eq(schema.backups.id, b2.id));
  });

  it("oude (onversleutelde) backup blijft werken: geen recipients, herstel zonder sleutel", async () => {
    await admin.api.admin.backupSecurity.update({ encryptionEnabled: false });
    plainId = await completedBackup("oud");
    await admin.api.admin.backupSecurity.update({ encryptionEnabled: true });
    const sent = h.daemon.last("POST", `/api/servers/${uuid}/backups`)!.body as Record<string, unknown>;
    expect(sent.recipients).toBeUndefined();
    expect(sent.key).toBe(`servers/${uuid}/${plainId}.tar.zst`);
    expect((await owner.api.backups.list({ uuid })).find((b) => b.id === plainId)!.encrypted).toBe(false);
    await restorer.api.backups.restore({ id: plainId });
    const body = h.daemon.last("POST", `/api/servers/${uuid}/backups/${plainId}/restore`)!.body as Record<string, unknown>;
    expect(body.identity).toBeUndefined();
    expect(body.encrypted).toBeUndefined();
    await getDb().update(schema.backups).set({ status: "completed" }).where(eq(schema.backups.id, plainId));
  });

  it("herstel van een versleutelde backup: de privésleutel alleen voor dat verzoek", async () => {
    await restorer.api.backups.restore({ id: encId });
    const body = h.daemon.last("POST", `/api/servers/${uuid}/backups/${encId}/restore`)!.body as Record<string, unknown>;
    expect(body).toMatchObject({ encrypted: true, sha256: SHA, md5: MD5, key: `servers/${uuid}/${encId}.tar.zst.age` });
    expect(body.identity).toBe((await ensurePanelBackupKey()).identity);
    await getDb().update(schema.backups).set({ status: "completed" }).where(eq(schema.backups.id, encId));
  });

  it("download: ontsleuteld via het panel voor de gebruiker, versleuteld alleen voor admins", async () => {
    const u = await restorer.api.backups.downloadUrl({ id: encId });
    expect(u.url).toBe(`/api/backups/${encId}/download`);
    h.daemon.requests.length = 0;
    const res = await downloadRoute(new Request(`http://panel.test/api/backups/${encId}/download`, { headers: { cookie: restorer.cookie } }), params({ id: String(encId) }));
    expect(res.status).toBe(200);
    expect(res.headers.get("content-disposition")).toContain(`-backup-${encId}.tar.zst"`);
    expect(res.headers.get("content-length")).toBeNull();
    expect(await res.text()).toBe("plain-tar-zst");
    const sent = h.daemon.last("POST", "/api/backup-locations/download")!.body as Record<string, unknown>;
    // De daemon controleert onderweg SHA-256 en MD5 (en breekt af als ze niet kloppen).
    expect(sent).toMatchObject({ key: `servers/${uuid}/${encId}.tar.zst.age`, encrypted: true, identity: (await ensurePanelBackupKey()).identity, sha256: SHA, md5: MD5 });
    expect((sent.s3 as Record<string, unknown>).endpoint).toBe(s3Url);

    // De versleutelde variant: niet voor de gebruiker.
    await expect(restorer.api.backups.downloadUrl({ id: encId, encrypted: true })).rejects.toMatchObject({ code: "FORBIDDEN", message: "NOT_ADMIN" });
    const denied = await downloadRoute(new Request(`http://panel.test/api/backups/${encId}/download?encrypted=1`, { headers: { cookie: restorer.cookie } }), params({ id: String(encId) }));
    expect(denied.status).toBe(403);
    // Admin: presigned URL naar de age-bytes.
    const a = await admin.api.backups.downloadUrl({ id: encId, encrypted: true });
    const url = new URL(a.url);
    expect(url.pathname).toBe(`/bkp/servers/${uuid}/${encId}.tar.zst.age`);
    expect(url.searchParams.get("response-content-disposition")).toContain(".tar.zst.age");
    // Onversleuteld van S3: zoals altijd presigned.
    expect(new URL((await restorer.api.backups.downloadUrl({ id: plainId })).url).pathname).toBe(`/bkp/servers/${uuid}/${plainId}.tar.zst`);
    await expect(stranger.api.backups.downloadUrl({ id: encId })).rejects.toMatchObject({ code: "FORBIDDEN" });
  });
});

describe("object lock", () => {
  it("alleen voor S3 en met een retentie; vergrendelde locatie kan geen incrementele backups", async () => {
    await expect(admin.api.admin.s3Targets.create({ kind: "sftp", name: "x", host: "sftp.panel.test", username: "u", password: "p", region: "us-east-1", pathStyle: true, ftpTls: false, objectLockMode: "governance", objectLockDays: 3 })).rejects.toMatchObject({ code: "BAD_REQUEST" });
    await expect(admin.api.admin.s3Targets.create({ name: "x", endpoint: s3Url, bucket: "worm", region: "us-east-1", pathStyle: true, accessKey: "AKTESTKEY", secretKey: "s", objectLockMode: "compliance" })).rejects.toMatchObject({ code: "BAD_REQUEST" });
    const t = await admin.api.admin.s3Targets.create({ name: "WORM", endpoint: s3Url, bucket: "worm", region: "us-east-1", pathStyle: true, accessKey: "AKTESTKEY", secretKey: "s", objectLockMode: "governance", objectLockDays: 30, verifyIntervalDays: 3 });
    lockedId = t.id;
    expect(t).toMatchObject({ objectLockMode: "governance", objectLockDays: 30, supportsIncremental: false, verifyIntervalDays: 3, lastVerifyAt: null });
    const off = await admin.api.admin.s3Targets.update({ id: t.id, objectLockMode: null });
    expect(off).toMatchObject({ objectLockMode: null, objectLockDays: 0, supportsIncremental: true });
    await admin.api.admin.s3Targets.update({ id: t.id, objectLockMode: "governance", objectLockDays: 30 });
  });

  it("backup krijgt retentie; verwijderen en opruimen respecteren de vergrendeling", async () => {
    const n = (await admin.api.admin.nodes.list()).find((x) => x.isLocal)!;
    await admin.api.admin.nodes.update({ id: n.id, name: n.name, fqdn: n.fqdn, daemonPort: n.daemonPort, sftpPort: n.sftpPort, maxRamMb: n.maxRamMb, maxDiskMb: n.maxDiskMb, s3TargetId: lockedId });
    const before = Date.now();
    const id = await completedBackup("vergrendeld");
    const sent = h.daemon.last("POST", `/api/servers/${uuid}/backups`)!.body as { s3: { object_lock?: { mode: string; retain_until: string } } };
    expect(sent.s3.object_lock?.mode).toBe("GOVERNANCE");
    const until = new Date(sent.s3.object_lock!.retain_until).getTime();
    expect(until).toBeGreaterThanOrEqual(before + 30 * 86_400_000 - 1000);
    expect(until).toBeLessThan(Date.now() + 30 * 86_400_000 + 2000);
    const r = await row(id);
    expect(r.lockedUntil!.getTime()).toBe(until);
    expect((await owner.api.backups.list({ uuid })).find((b) => b.id === id)!.lockedUntil!.getTime()).toBe(until);

    // Handmatig verwijderen: netjes geweigerd, de rij blijft.
    await expect(owner.api.backups.delete({ id })).rejects.toMatchObject({ code: "PRECONDITION_FAILED", message: expect.stringContaining("BACKUP_LOCKED") });
    expect(await row(id)).toBeTruthy();

    // Opruimen (max 1 per server): de vergrendelde blijft, met één regel in het log.
    await setSetting("max_backups_per_server", 1);
    await completedBackup("nieuwer 1");
    await completedBackup("nieuwer 2");
    expect(await row(id)).toBeTruthy();
    const logged = await getDb().select().from(schema.activityLog).where(and(eq(schema.activityLog.action, "server.backup.prune_locked"), eq(schema.activityLog.serverId, (await row(id)).serverId)));
    expect(logged.filter((l) => (l.metadata as { id: number }).id === id)).toHaveLength(1);
    // Na de vervaldatum gaat hij bij de volgende opruimronde wel.
    await getDb().update(schema.backups).set({ lockedUntil: new Date(Date.now() - 1000) }).where(eq(schema.backups.id, id));
    await completedBackup("nieuwer 3");
    expect(await getDb().select().from(schema.backups).where(eq(schema.backups.id, id))).toHaveLength(0);
    await setSetting("max_backups_per_server", 7);
    await admin.api.admin.nodes.update({ id: n.id, name: n.name, fqdn: n.fqdn, daemonPort: n.daemonPort, sftpPort: n.sftpPort, maxRamMb: n.maxRamMb, maxDiskMb: n.maxDiskMb, s3TargetId: targetId });
  });
});

describe("hersteltests", () => {
  let id = 0;

  it("verifyNow: de node krijgt object, checksum en sleutel; status running in de lijst", async () => {
    id = await completedBackup("te testen");
    await expect(owner.api.admin.backupSecurity.verifyNow({ backupId: id })).rejects.toMatchObject({ code: "FORBIDDEN" });
    h.daemon.requests.length = 0;
    expect(await admin.api.admin.backupSecurity.verifyNow({ backupId: id })).toEqual({ backupId: id, kind: "full" });
    const body = h.daemon.last("POST", `/api/servers/${uuid}/backups/${id}/verify`)!.body as Record<string, unknown>;
    expect(body).toMatchObject({ key: `servers/${uuid}/${id}.tar.zst.age`, sha256: SHA, md5: MD5, size_bytes: 1234, encrypted: true, identity: (await ensurePanelBackupKey()).identity, load_databases: false });
    const b = (await owner.api.backups.list({ uuid })).find((x) => x.id === id)!;
    expect(b.verification).toMatchObject({ status: "running", error: null });
    const [t] = await getDb().select().from(schema.s3Targets).where(eq(schema.s3Targets.id, targetId));
    expect(t!.lastVerifyAt).toBeTruthy();
  });

  it("rapport ok: resultaat bij de backup en in het admin-overzicht", async () => {
    const res = await reportVerifyRoute(
      req(`/api/remote/backups/${id}/verify`, { successful: true, encrypted: true, object_bytes: 1234, md5_checked: true, files: 42, dirs: 3, symlinks: 0, bytes: 99_000, databases: [{ name: "site", ok: true, bytes: 500, loaded: true, tables: 4 }], duration_ms: 1500 }),
      params({ backup_id: String(id) }),
    );
    expect(res.status).toBe(204);
    const b = (await owner.api.backups.list({ uuid })).find((x) => x.id === id)!;
    expect(b.verification).toMatchObject({ status: "ok", error: null, files: 42, bytes: 99_000, durationMs: 1500, kind: "full", md5Checked: true, databases: [{ name: "site", ok: true, loaded: true, tables: 4, error: null }] });
    const s = await admin.api.admin.backupSecurity.get();
    expect(s.recentVerifications[0]).toMatchObject({ backupId: id, serverUuid: uuid, locationName: "S3", verification: { status: "ok" } });
    // Vreemde backup-id of verkeerd token.
    expect((await reportVerifyRoute(req("/api/remote/backups/999999/verify", { successful: true }), params({ backup_id: "999999" }))).status).toBe(404);
  });

  it("rapport mislukt: melding (backup_failed-voorkeur) en activiteitenlog", async () => {
    delivery.inline = true;
    await admin.api.admin.backupSecurity.verifyNow({ backupId: id });
    const res = await reportVerifyRoute(req(`/api/remote/backups/${id}/verify`, { successful: false, error: "checksum mismatch: the backup is corrupt or was changed", object_bytes: 1234 }), params({ backup_id: String(id) }));
    expect(res.status).toBe(204);
    await flushNotify();
    delivery.inline = false;
    const b = (await owner.api.backups.list({ uuid })).find((x) => x.id === id)!;
    expect(b.verification).toMatchObject({ status: "failed", error: expect.stringContaining("checksum mismatch") });
    const inbox = await getDb().select().from(schema.notifications).where(eq(schema.notifications.userId, owner.id));
    expect(inbox.some((n) => n.title === "Backup restore test failed" && n.body.includes('"te testen"'))).toBe(true);
    const acts = await getDb().select().from(schema.activityLog).where(eq(schema.activityLog.action, "server.backup.verify.failed"));
    expect(acts.length).toBeGreaterThan(0);
  });

  it("node bezig (409): VERIFY_BUSY en de vorige uitslag blijft", async () => {
    const prev = h.daemon.override;
    h.daemon.override = (r) => (r.path.endsWith("/verify") ? { status: 409, body: { error: "conflict", message: "busy" } } : prev?.(r));
    await expect(admin.api.admin.backupSecurity.verifyNow({ backupId: id })).rejects.toMatchObject({ code: "CONFLICT", message: "VERIFY_BUSY" });
    expect((await row(id)).verifyStatus).toBe("failed");
    h.daemon.override = prev;
    // Een mislukte backup valt niet te testen.
    const [failed] = await getDb().insert(schema.backups).values({ serverId: (await row(id)).serverId, s3TargetId: targetId, name: "kapot", s3Key: "x", status: "failed" }).returning();
    await expect(admin.api.admin.backupSecurity.verifyNow({ backupId: failed!.id })).rejects.toMatchObject({ code: "CONFLICT", message: "NO_BACKUP_TO_VERIFY" });
    await getDb().delete(schema.backups).where(eq(schema.backups.id, failed!.id));
  });

  it("tik: per locatie volgens het interval (locatie of globaal), een willekeurige recente backup", async () => {
    await getDb().update(schema.s3Targets).set({ lastVerifyAt: null, verifyIntervalDays: null });
    await getDb().update(schema.s3Targets).set({ verifyIntervalDays: 0 }).where(eq(schema.s3Targets.id, lockedId)); // alleen "S3" telt hier
    resetVerifyTick();
    h.daemon.requests.length = 0;
    const now = new Date();
    expect(await verifyTick(now, { force: true })).toBe(1);
    const v = h.daemon.requests.filter((r) => r.path.endsWith("/verify"));
    expect(v).toHaveLength(1);
    // Binnen het interval: niets.
    expect(await verifyTick(new Date(now.getTime() + 86_400_000), { force: true })).toBe(0);
    // Na 7 dagen (globaal) weer.
    expect(await verifyTick(new Date(now.getTime() + 8 * 86_400_000), { force: true })).toBe(1);
    // Locatie op 0 = nooit; globaal op 0 = uit.
    await getDb().update(schema.s3Targets).set({ verifyIntervalDays: 0 }).where(eq(schema.s3Targets.id, targetId));
    expect(await verifyTick(new Date(now.getTime() + 30 * 86_400_000), { force: true })).toBe(0);
    await getDb().update(schema.s3Targets).set({ verifyIntervalDays: null }).where(eq(schema.s3Targets.id, targetId));
    await admin.api.admin.backupSecurity.update({ verifyIntervalDays: 0 });
    expect(await verifyTick(new Date(now.getTime() + 60 * 86_400_000), { force: true })).toBe(0);
    await admin.api.admin.backupSecurity.update({ verifyIntervalDays: 7 });
    // Willekeurig uit de recentste: met rnd = 0 de nieuwste, met rnd → 1 de oudste van de kandidaten.
    await completedBackup("nog een");
    const newest = await pickBackupToVerify(targetId, () => 0);
    const oldest = await pickBackupToVerify(targetId, () => 0.9999);
    expect(newest!.id).toBeGreaterThan(oldest!.id);
  });

  it("vastgelopen test (geen rapport): mislukt na 7 uur", async () => {
    await getDb().update(schema.backups).set({ verifyStatus: "running", verifiedAt: new Date(Date.now() - 8 * 3_600_000) }).where(eq(schema.backups.id, id));
    await verifyTick(new Date(), { force: true });
    expect(await row(id)).toMatchObject({ verifyStatus: "failed", verifyError: "no report from the node" });
  });
});

// ---------- echte MinIO met object lock ----------

const MINIO = process.env.PANEL_TEST_MINIO_IMAGE ?? "pgsty/minio:latest";

describe("MinIO met object lock", () => {
  let mc: TestContainer | null = null;
  let client: Client;
  const loc = (bucket: string, lock: boolean): S3TargetRow => ({
    kind: "s3",
    endpoint: `http://127.0.0.1:${mc!.port}`,
    bucket,
    region: "us-east-1",
    pathStyle: true,
    accessKeyEnc: encrypt("AKTEST"),
    secretKeyEnc: encrypt("SKTEST-secret-1"),
    objectLockMode: lock ? "governance" : null,
    objectLockDays: lock ? 1 : 0,
  });

  beforeAll(async () => {
    try {
      await docker("image", "inspect", MINIO).catch(() => docker("pull", "-q", MINIO));
    } catch {
      return; // geen image: overslaan
    }
    mc = await startContainer({
      image: MINIO,
      port: 9000,
      env: { MINIO_ROOT_USER: "AKTEST", MINIO_ROOT_PASSWORD: "SKTEST-secret-1" },
      args: ["server", "/data", "--address", ":9000"],
      ready: async (cid) => {
        const port = Number((await docker("port", cid, "9000/tcp")).split("\n")[0]!.split(":").pop());
        const r = await fetch(`http://127.0.0.1:${port}/minio/health/live`);
        if (!r.ok) throw new Error(`minio ${r.status}`);
      },
    }).catch(() => null);
    if (!mc) return;
    client = new Client({ endPoint: "127.0.0.1", port: mc.port, useSSL: false, accessKey: "AKTEST", secretKey: "SKTEST-secret-1", region: "us-east-1", pathStyle: true });
    for (let i = 0; ; i++) {
      try {
        await client.makeBucket("locked", "us-east-1", { ObjectLocking: true });
        break;
      } catch (e) {
        if (i > 40) throw e;
        await new Promise((r) => setTimeout(r, 500));
      }
    }
    await client.makeBucket("plain", "us-east-1");
  }, 240_000);

  afterAll(async () => {
    await mc?.stop();
  });

  it("locatietest: object lock aan → ok; uit → OBJECT_LOCK_NOT_ENABLED; geen testobject blijft staan", async (c) => {
    if (!mc) return c.skip();
    expect(await testTarget(loc("locked", true))).toMatchObject({ ok: true, error: null, objectLock: true });
    const r = await testTarget(loc("plain", true));
    expect(r).toMatchObject({ ok: false, objectLock: false });
    expect(r.error).toMatch(/^OBJECT_LOCK_NOT_ENABLED/);
    expect(await testTarget(loc("plain", false))).toMatchObject({ ok: true });
    const left: string[] = [];
    await new Promise<void>((res, rej) => {
      const st = client.listObjects("locked", ".panel-test/", true, { IncludeVersion: true });
      st.on("data", (o) => left.push(String(o.name)));
      st.on("error", rej);
      st.on("end", () => res());
    });
    expect(left).toEqual([]);
  });

  it("verwijderen: vergrendeld → ObjectLockedError; verlopen → alle versies weg", async (c) => {
    if (!mc) return c.skip();
    const key = "servers/x/1.tar.zst.age";
    const body = Buffer.from("age-encryption.org/v1\n...");
    const put = await client.putObject("locked", key, body, body.length);
    await client.putObjectRetention("locked", key, { mode: "GOVERNANCE", retainUntilDate: new Date(Date.now() + 86_400_000).toISOString(), versionId: put.versionId ?? "" });
    await expect(removeObject(loc("locked", true), key)).rejects.toBeInstanceOf(ObjectLockedError);
    const stat = await client.statObject("locked", key);
    expect(stat.size).toBe(body.length);
    // Korte retentie die verloopt: daarna gaat alles weg (geen delete-marker die ruimte vasthoudt).
    const key2 = "servers/x/2.tar.zst.age";
    const put2 = await client.putObject("locked", key2, body, body.length);
    await client.putObjectRetention("locked", key2, { mode: "GOVERNANCE", retainUntilDate: new Date(Date.now() + 2000).toISOString(), versionId: put2.versionId ?? "" });
    await new Promise((r) => setTimeout(r, 3000));
    await removeObject(loc("locked", true), key2);
    const versions: string[] = [];
    await new Promise<void>((res, rej) => {
      const st = client.listObjects("locked", key2, false, { IncludeVersion: true });
      st.on("data", (o) => versions.push(String(o.name)));
      st.on("error", rej);
      st.on("end", () => res());
    });
    expect(versions).toEqual([]);
  });
});

describe("sleutelrotatie (panelsleutel)", () => {
  let oldId = 0;
  let oldKey = { id: 0, publicKey: "", identity: "" };
  let newKeyId = 0;

  it("rotateKey: alleen admins; nieuwe actieve sleutel, de oude blijft in de ring", async () => {
    oldId = await completedBackup("voor rotatie");
    oldKey = await ensurePanelBackupKey();
    expect((await row(oldId)).encryptionKeyId).toBe(oldKey.id);
    await expect(owner.api.admin.backupSecurity.rotateKey()).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(owner.api.admin.backupSecurity.deleteKey({ id: oldKey.id })).rejects.toMatchObject({ code: "FORBIDDEN" });

    const s = await admin.api.admin.backupSecurity.rotateKey();
    expect(s.publicKey).toMatch(AGE_PUB);
    expect(s.publicKey).not.toBe(oldKey.publicKey);
    const active = s.keys.filter((k) => k.active);
    expect(active).toHaveLength(1);
    newKeyId = active[0]!.id;
    expect(s.keys[0]!.id).toBe(newKeyId); // nieuwste eerst
    const old = s.keys.find((k) => k.id === oldKey.id)!;
    expect(old).toMatchObject({ active: false, publicKey: oldKey.publicKey });
    expect(old.retiredAt).toBeInstanceOf(Date);
    expect(old.backups).toBeGreaterThan(0);
    // De oude privésleutel staat nog (versleuteld) in de database; nergens in klare tekst, ook niet in het log.
    const rows = await getDb().select().from(schema.backupKeys);
    expect(JSON.stringify(rows)).not.toContain("AGE-SECRET-KEY");
    expect(rows.find((r) => r.id === oldKey.id)!.identityEnc).toBeTruthy();
    const acts = await getDb().select().from(schema.activityLog).where(eq(schema.activityLog.action, "admin.backup_security.rotate_key"));
    expect(acts.at(-1)!.metadata).toMatchObject({ id: newKeyId, previousId: oldKey.id, publicKey: s.publicKey });
    expect(JSON.stringify(acts)).not.toContain("AGE-SECRET-KEY");
    expect((await ensurePanelBackupKey()).id).toBe(newKeyId);
  });

  it("nieuwe backups gebruiken de nieuwe sleutel (+ de herstelsleutel, die los staat)", async () => {
    const recovery = (await admin.api.admin.backupSecurity.get()).recoveryKey!.publicKey;
    h.daemon.requests.length = 0;
    const id = await completedBackup("na rotatie");
    const sent = h.daemon.last("POST", `/api/servers/${uuid}/backups`)!.body as Record<string, unknown>;
    const newPub = (await ensurePanelBackupKey()).publicKey;
    expect(sent.recipients).toEqual([newPub, recovery]);
    expect((await row(id)).encryptionKeyId).toBe(newKeyId);
    await getDb().delete(schema.backups).where(eq(schema.backups.id, id));
  });

  it("oude backups: herstel, download en hersteltest met hun eigen (oude) sleutel", async () => {
    await restorer.api.backups.restore({ id: oldId });
    const rb = h.daemon.last("POST", `/api/servers/${uuid}/backups/${oldId}/restore`)!.body as Record<string, unknown>;
    expect(rb.identity).toBe(oldKey.identity);
    expect(agePublicKeyOf(String(rb.identity))).toBe(oldKey.publicKey);
    await getDb().update(schema.backups).set({ status: "completed" }).where(eq(schema.backups.id, oldId));

    const res = await downloadRoute(new Request(`http://panel.test/api/backups/${oldId}/download`, { headers: { cookie: restorer.cookie } }), params({ id: String(oldId) }));
    expect(res.status).toBe(200);
    expect((h.daemon.last("POST", "/api/backup-locations/download")!.body as Record<string, unknown>).identity).toBe(oldKey.identity);

    await admin.api.admin.backupSecurity.verifyNow({ backupId: oldId });
    expect((h.daemon.last("POST", `/api/servers/${uuid}/backups/${oldId}/verify`)!.body as Record<string, unknown>).identity).toBe(oldKey.identity);
    await getDb().update(schema.backups).set({ verifyStatus: null, verifiedAt: null }).where(eq(schema.backups.id, oldId));
  });

  it("een backup zonder sleutel-id (van vóór de ring) gebruikt de oudste sleutel", async () => {
    const [oldest] = await getDb().select().from(schema.backupKeys).orderBy(schema.backupKeys.id).limit(1);
    await getDb().update(schema.backups).set({ encryptionKeyId: null }).where(eq(schema.backups.id, oldId));
    await restorer.api.backups.restore({ id: oldId });
    const rb = h.daemon.last("POST", `/api/servers/${uuid}/backups/${oldId}/restore`)!.body as Record<string, unknown>;
    expect(agePublicKeyOf(String(rb.identity))).toBe(oldest!.publicKey);
    await getDb().update(schema.backups).set({ status: "completed", encryptionKeyId: oldKey.id }).where(eq(schema.backups.id, oldId));
  });

  it("deleteKey: niet de actieve, niet zolang een bewaarde backup hem nodig heeft; daarna wel", async () => {
    await expect(admin.api.admin.backupSecurity.deleteKey({ id: newKeyId })).rejects.toMatchObject({ code: "CONFLICT", message: "KEY_ACTIVE" });
    await expect(admin.api.admin.backupSecurity.deleteKey({ id: 999_999 })).rejects.toMatchObject({ code: "NOT_FOUND", message: "KEY_NOT_FOUND" });
    await expect(admin.api.admin.backupSecurity.deleteKey({ id: oldKey.id })).rejects.toMatchObject({ code: "CONFLICT", message: "KEY_IN_USE" });
    // Ook een mislukte of lopende backup met die sleutel telt (het object kan bestaan).
    const users = await getDb().select({ id: schema.backups.id }).from(schema.backups).where(eq(schema.backups.encryptionKeyId, oldKey.id));
    await getDb().update(schema.backups).set({ encryptionKeyId: null }).where(and(eq(schema.backups.encryptionKeyId, oldKey.id)));
    const [srv] = await getDb().select({ id: schema.servers.id }).from(schema.servers).where(eq(schema.servers.uuid, uuid));
    const [failed] = await getDb().insert(schema.backups).values({ serverId: srv!.id, name: "mislukt", s3Key: "servers/x/f.tar.zst.age", status: "failed", encryption: "age", encryptionKeyId: oldKey.id }).returning();
    await expect(admin.api.admin.backupSecurity.deleteKey({ id: oldKey.id })).rejects.toMatchObject({ code: "CONFLICT", message: "KEY_IN_USE" });
    await getDb().delete(schema.backups).where(eq(schema.backups.id, failed!.id));
    // Een oude sleutel die niemand meer nodig heeft kan weg.
    const s = await admin.api.admin.backupSecurity.deleteKey({ id: oldKey.id });
    expect(s.keys.find((k) => k.id === oldKey.id)).toBeUndefined();
    expect(s.keys.find((k) => k.active)!.id).toBe(newKeyId);
    const acts = await getDb().select().from(schema.activityLog).where(eq(schema.activityLog.action, "admin.backup_security.delete_key"));
    expect(acts.at(-1)!.metadata).toMatchObject({ id: oldKey.id, publicKey: oldKey.publicKey });
    // De backups die de sleutel hadden (hier zonder id gezet) vallen terug op de oudste sleutel die er nog is.
    expect(users.length).toBeGreaterThan(0);
    // De database houdt het ook tegen als iets de controle omzeilt (foreign key, ON DELETE restrict).
    await admin.api.admin.backupSecurity.rotateKey();
    const [b] = await getDb().insert(schema.backups).values({ serverId: srv!.id, name: "fk", s3Key: "servers/x/fk.tar.zst.age", status: "completed", encryption: "age", encryptionKeyId: newKeyId }).returning();
    await expect(getDb().delete(schema.backupKeys).where(eq(schema.backupKeys.id, newKeyId))).rejects.toThrow();
    await getDb().delete(schema.backups).where(eq(schema.backups.id, b!.id));
  });

  it("migratie: de oude panelsleutel (settings.backup_key) wordt sleutel 1 van de ring, met de bestaande backups", async () => {
    const dir = fileURLToPath(new URL("../../../packages/db/migrations/", import.meta.url));
    const file = readdirSync(dir).find((f) => f.endsWith(".sql") && readFileSync(join(dir, f), "utf8").includes(`INSERT INTO "backup_keys"`))!;
    const data = readFileSync(join(dir, file), "utf8")
      .split("--> statement-breakpoint")
      .map((x) => x.replace(/^\s*--.*$/gm, "").trim())
      .filter((x) => /^(INSERT|UPDATE|DELETE)/.test(x));
    expect(data).toHaveLength(4);
    const legacy = generateAgeKeyPair();
    const [srv] = await getDb().select({ id: schema.servers.id }).from(schema.servers).where(eq(schema.servers.uuid, uuid));
    // In een transactie die terugdraait: de database zoals vóór de migratie (geen ring, sleutel in settings).
    const seen = await getDb()
      .transaction(async (tx) => {
        await tx.update(schema.backups).set({ encryptionKeyId: null });
        await tx.update(schema.mailBackupItems).set({ encryptionKeyId: null });
        await tx.delete(schema.backupKeys);
        await tx.insert(schema.settings).values({ key: "backup_key", value: { identityEnc: encrypt(legacy.secretKey), publicKey: legacy.publicKey, createdAt: "2026-01-02T03:04:05.000Z" } });
        const [enc] = await tx.insert(schema.backups).values({ serverId: srv!.id, name: "oud", s3Key: "servers/x/o.tar.zst.age", status: "completed", encryption: "age" }).returning();
        const [plain] = await tx.insert(schema.backups).values({ serverId: srv!.id, name: "oud plat", s3Key: "servers/x/o.tar.zst", status: "completed" }).returning();
        for (const stmt of data) await tx.execute(sql.raw(stmt));
        const keys = await tx.select().from(schema.backupKeys);
        const [e] = await tx.select().from(schema.backups).where(eq(schema.backups.id, enc!.id));
        const [p] = await tx.select().from(schema.backups).where(eq(schema.backups.id, plain!.id));
        const left = await tx.select().from(schema.settings).where(eq(schema.settings.key, "backup_key"));
        throw Object.assign(new Error("rollback"), { seen: { keys, e, p, left } });
      })
      .catch((e: { seen?: unknown }) => e.seen as { keys: (typeof schema.backupKeys.$inferSelect)[]; e: typeof schema.backups.$inferSelect; p: typeof schema.backups.$inferSelect; left: unknown[] });
    expect(seen.keys).toHaveLength(1);
    expect(seen.keys[0]).toMatchObject({ publicKey: legacy.publicKey, retiredAt: null, createdAt: new Date("2026-01-02T03:04:05.000Z") });
    expect(decrypt(seen.keys[0]!.identityEnc)).toBe(legacy.secretKey);
    expect(seen.e.encryptionKeyId).toBe(seen.keys[0]!.id);
    expect(seen.p.encryptionKeyId).toBeNull();
    expect(seen.left).toEqual([]);
    // Teruggedraaid: de ring van deze test is er nog.
    expect((await ensurePanelBackupKey()).id).toBeGreaterThan(newKeyId);
  });
});
