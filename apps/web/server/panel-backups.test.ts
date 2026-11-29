/**
 * Disaster recovery (admin.panelBackups): herstelsleutel (alleen de publieke sleutel in de database, één keer de
 * sleutel zelf), panelbackup via de lokale daemon met de juiste gegevens, status bijwerken, herstelcommando zonder
 * geheimen, download, bewaren/opruimen, schema in de scheduler en toegang alleen voor admins.
 */
import { eq } from "drizzle-orm";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { GET as downloadRoute } from "@/app/api/panel-backups/[id]/download/route";
import { getDb, schema } from "./db";
import { bech32Decode, fingerprintOf, generateAgeKeyPair, isAgePublicKey, recipientOf } from "./lib/age-keys";
import { KEY_SETTING, SETTINGS_SETTING, panelBackupTick } from "./panel-backups";
import { OWNER, useHarness, type TestUser } from "./test/harness";

const h = useHarness();
let admin: TestUser, user: TestUser;
let locId = 0;
const HOST_KEY = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIEQl99UNXmNv1cvCvM2T09m0Iz7zkGj06pkC2FurhgbT";
const SHA = "ab".repeat(32);

/** Antwoord van de nep-daemon op GET /api/panel-backups/{id}. */
let job: (id: number) => { status: number; body?: unknown } = (id) => ({ status: 200, body: { id, state: "running", phase: "uploading", bytes: 1234, log_tail: "", started_at: new Date().toISOString(), finished_at: null } });

beforeAll(async () => {
  admin = await h.user({ discordId: OWNER, admin: true, totp: true });
  user = await h.user({ discordId: "281000000000000301", name: "klant" });
  const t = await admin.api.admin.s3Targets.create({ kind: "sftp", name: "Offsite NAS", host: "nas.panel.test", port: 2222, username: "backup", password: "geheim-nas", path: "/srv/dr", region: "us-east-1", pathStyle: true, ftpTls: false });
  locId = t.id;
  await getDb().update(schema.s3Targets).set({ hostKey: HOST_KEY }).where(eq(schema.s3Targets.id, locId));
}, 180_000);

beforeEach(() => {
  h.daemon.override = (r) => {
    const m = /^\/api\/panel-backups\/(\d+)$/.exec(r.path);
    if (m && r.method === "PUT") return { status: 202 };
    if (m && r.method === "GET") return job(Number(m[1]));
    if (m && r.method === "DELETE") return { status: 204 };
    if (r.path === "/api/backup-locations/remove") return { status: 204 };
    if (r.path === "/api/backup-locations/download") return { status: 200, raw: Buffer.from("age-bytes"), headers: { "content-length": "9" } };
    return undefined;
  };
});

describe("herstelsleutel (age X25519)", () => {
  it("bech32 en sleutels zoals age (zelfde vector als de daemon, paneldr/seal_test.go)", () => {
    const id = "AGE-SECRET-KEY-1VPP4Q9HQ6S0SWRPNZPCJEMNLA9LZHZ3XME53SDRZGG0L8PJ0D3DQLDQ3QZ";
    expect(recipientOf(id)).toBe("age1hq5z2m37783sn7l8tphvqs4gjk3adf3hlyagqvd9l0l8v3rg84yqw62qtj");
    expect(fingerprintOf("age1hq5z2m37783sn7l8tphvqs4gjk3adf3hlyagqvd9l0l8v3rg84yqw62qtj")).toBe("1008e98efa91151c");
    const k = generateAgeKeyPair();
    expect(k.secretKey).toMatch(/^AGE-SECRET-KEY-1[0-9A-Z]{58}$/);
    expect(isAgePublicKey(k.publicKey)).toBe(true);
    expect(recipientOf(k.secretKey)).toBe(k.publicKey);
    expect(k.fingerprint).toBe(fingerprintOf(k.publicKey));
    expect(() => bech32Decode(k.publicKey.slice(0, -1) + (k.publicKey.endsWith("q") ? "p" : "q"))).toThrow(); // checksum
    expect(recipientOf("AGE-SECRET-KEY-1NOPE")).toBeNull();
  });

  it("alleen admins; zonder sleutel geen backup", async () => {
    await expect(user.api.admin.panelBackups.overview()).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(user.api.admin.panelBackups.generateKey({ replace: false })).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect((await admin.api.admin.panelBackups.overview()).key).toBeNull();
    await expect(admin.api.admin.panelBackups.create({ s3TargetId: locId })).rejects.toMatchObject({ code: "PRECONDITION_FAILED", message: "NO_RECOVERY_KEY" });
    await expect(admin.api.admin.panelBackups.updateSettings({ enabled: true, cron: "30 3 * * *", s3TargetId: locId, keep: 3, postfixSpool: false })).rejects.toMatchObject({ message: "NO_RECOVERY_KEY" });
  });

  let key = "";
  it("generateKey: de sleutel één keer, in de database alleen de publieke sleutel", async () => {
    const k = await admin.api.admin.panelBackups.generateKey({ replace: false });
    key = k.key;
    expect(k.key).toMatch(/^AGE-SECRET-KEY-1/);
    const [row] = await getDb().select().from(schema.settings).where(eq(schema.settings.key, KEY_SETTING));
    expect(JSON.stringify(row!.value)).not.toContain(k.key.slice(17, 40));
    expect((row!.value as { recipient: string }).recipient).toBe(recipientOf(k.key));
    expect((await admin.api.admin.panelBackups.overview()).key).toMatchObject({ fingerprint: k.fingerprint, source: "panel" });
    await expect(admin.api.admin.panelBackups.generateKey({ replace: false })).rejects.toMatchObject({ code: "CONFLICT", message: "RECOVERY_KEY_EXISTS" });
    expect(await admin.api.admin.panelBackups.checkKey({ key: k.key })).toEqual({ matches: true, fingerprint: k.fingerprint });
    expect((await admin.api.admin.panelBackups.checkKey({ key: generateAgeKeyPair().secretKey })).matches).toBe(false);
  });

  it("een nieuwe sleutel met replace", async () => {
    const before = (await admin.api.admin.panelBackups.overview()).key!.fingerprint;
    const k = await admin.api.admin.panelBackups.generateKey({ replace: true });
    expect(k.fingerprint).not.toBe(before);
    expect((await admin.api.admin.panelBackups.checkKey({ key })).matches).toBe(false);
    key = k.key;
  });

  describe("panelbackups", () => {
    let id = 0;
    it("create: de daemon krijgt locatie, objectnaam en de publieke sleutel", async () => {
      h.daemon.requests.length = 0;
      const b = await admin.api.admin.panelBackups.create({ s3TargetId: locId, name: "Voor de verhuizing" });
      id = b.id;
      expect(b).toMatchObject({ status: "running", trigger: "manual", s3TargetName: "Offsite NAS", name: "Voor de verhuizing", restoreCommand: null });
      expect(b.key).toMatch(/^panel-backups\/panel-backup-\d{8}-\d{6}-\d+\.tar\.zst\.age$/);
      const sent = h.daemon.last("PUT", `/api/panel-backups/${id}`)!.body as { s3: Record<string, unknown>; key: string; recipient: string; postfix_spool: boolean };
      expect(sent).toMatchObject({ key: b.key, recipient: recipientOf(key), postfix_spool: false });
      expect(sent.s3).toMatchObject({ kind: "sftp", host: "nas.panel.test", port: 2222, username: "backup", password: "geheim-nas", host_key: HOST_KEY });
      expect(b.keyFingerprint).toBe(fingerprintOf(recipientOf(key)!));
      await expect(admin.api.admin.panelBackups.create({ s3TargetId: locId })).rejects.toMatchObject({ code: "CONFLICT", message: "PANEL_BACKUP_RUNNING" });
    });

    it("list: voortgang, daarna voltooid met manifest en een herstelcommando zonder geheimen", async () => {
      expect((await admin.api.admin.panelBackups.list()).find((x) => x.id === id)).toMatchObject({ status: "running", progressBytes: 1234 });
      job = (jid) => ({
        status: 200,
        body: {
          id: jid, state: "completed", phase: "done", bytes: 5000, sha256: SHA, md5: "5d".repeat(16), size: 4321, log_tail: "", started_at: new Date().toISOString(), finished_at: new Date().toISOString(),
          manifest: { format: 1, databases: ["s1_shop"], volumes: ["caddy-data", "vmail"], files: [{ path: "postgres.sql", size: 10, sha256: SHA }] },
        },
      });
      const b = (await admin.api.admin.panelBackups.list()).find((x) => x.id === id)!;
      expect(b).toMatchObject({ status: "completed", sha256: SHA, md5: "5d".repeat(16), sizeBytes: 4321, databases: ["s1_shop"], volumes: ["caddy-data", "vmail"], files: [{ path: "postgres.sql", size: 10, sha256: SHA }] });
      expect(b.restoreCommand).toContain(`--restore 'sftp://backup@nas.panel.test:2222//srv/dr/${b.key}'`);
      expect(b.restoreCommand).toContain(`--sha256 ${SHA} --md5 ${"5d".repeat(16)}`);
      expect(b.restoreCommand).toContain(`DR_SFTP_HOST_KEY='${HOST_KEY}'`);
      expect(b.restoreCommand).not.toContain("geheim-nas");
      expect((await admin.api.admin.panelBackups.overview()).lastCompletedAt).not.toBeNull();
    });

    it("download: via de daemon voor SFTP, alleen admins", async () => {
      const d = await admin.api.admin.panelBackups.downloadUrl({ id });
      expect(d).toMatchObject({ url: `/api/panel-backups/${id}/download`, sha256: SHA, md5: "5d".repeat(16) });
      expect(d.filename).toMatch(/\.tar\.zst\.age$/);
      const get = (cookie: string | null) => downloadRoute(new Request(`http://panel.test/api/panel-backups/${id}/download`, { headers: cookie ? { cookie } : {} }), { params: Promise.resolve({ id: String(id) }) });
      expect((await get(null)).status).toBe(401);
      expect((await get(user.cookie)).status).toBe(403);
      const res = await get(admin.cookie);
      expect(res.status).toBe(200);
      expect(await res.text()).toBe("age-bytes");
      // De daemon controleert SHA-256 en MD5 tijdens het streamen.
      expect(h.daemon.last("POST", "/api/backup-locations/download")!.body).toMatchObject({ sha256: SHA, md5: "5d".repeat(16) });
    });

    it("een job die de daemon niet kent wordt mislukt; schema met bewaren ruimt oude backups op", async () => {
      job = () => ({ status: 404, body: { error: "not_found" } });
      const b2 = await admin.api.admin.panelBackups.create({ s3TargetId: locId });
      expect((await admin.api.admin.panelBackups.list()).find((x) => x.id === b2.id)).toMatchObject({ status: "failed" });
      await admin.api.admin.panelBackups.delete({ id: b2.id, force: false });

      // Tweede voltooide backup; daarna keep=1 → de oudste gaat van de locatie (archief + .sha256).
      job = (jid) => ({ status: 200, body: { id: jid, state: "completed", phase: "done", bytes: 1, sha256: SHA, size: 1, log_tail: "", started_at: new Date().toISOString(), finished_at: new Date().toISOString(), manifest: { files: [] } } });
      const b3 = await admin.api.admin.panelBackups.create({ s3TargetId: locId });
      await admin.api.admin.panelBackups.list();
      const old = (await admin.api.admin.panelBackups.list()).find((x) => x.id === id)!;
      h.daemon.requests.length = 0;
      await expect(admin.api.admin.panelBackups.updateSettings({ enabled: true, cron: "nope", s3TargetId: locId, keep: 1, postfixSpool: false })).rejects.toMatchObject({ code: "BAD_REQUEST" });
      await admin.api.admin.panelBackups.updateSettings({ enabled: true, cron: "30 3 * * *", s3TargetId: locId, keep: 1, postfixSpool: true });
      const removed = h.daemon.requests.filter((r) => r.path === "/api/backup-locations/remove").map((r) => (r.body as { key: string }).key);
      expect(removed).toEqual([old.key, `${old.key}.sha256`, `${old.key}.md5`]);
      expect((await admin.api.admin.panelBackups.list()).map((x) => x.id)).toEqual([b3.id]);
      const o = await admin.api.admin.panelBackups.overview();
      expect(o.settings).toEqual({ enabled: true, cron: "30 3 * * *", s3TargetId: locId, keep: 1, postfixSpool: true });
      expect(o.nextRunAt!.getTime()).toBeGreaterThan(Date.now());
    });

    it("scheduler: een vervallen schema start één backup (trigger schedule, met de Postfix-wachtrij)", async () => {
      const [cur] = await getDb().select().from(schema.settings).where(eq(schema.settings.key, SETTINGS_SETTING));
      await getDb().update(schema.settings).set({ value: { ...(cur!.value as object), nextRunAt: new Date(Date.now() - 60_000).toISOString() } }).where(eq(schema.settings.key, SETTINGS_SETTING));
      job = (jid) => ({ status: 200, body: { id: jid, state: "running", phase: "collecting", bytes: 0, log_tail: "", started_at: new Date().toISOString(), finished_at: null } });
      h.daemon.requests.length = 0;
      await panelBackupTick();
      await panelBackupTick(); // geen tweede run: het volgende tijdstip ligt in de toekomst
      const puts = h.daemon.requests.filter((r) => r.method === "PUT" && r.path.startsWith("/api/panel-backups/"));
      expect(puts).toHaveLength(1);
      expect((puts[0]!.body as { postfix_spool: boolean }).postfix_spool).toBe(true);
      const list = await admin.api.admin.panelBackups.list();
      expect(list[0]).toMatchObject({ trigger: "schedule", status: "running" });
      await admin.api.admin.panelBackups.cancel({ id: list[0]!.id });
      expect(h.daemon.last("DELETE", `/api/panel-backups/${list[0]!.id}`)).toBeTruthy();
      await expect(admin.api.admin.panelBackups.delete({ id: list[0]!.id, force: false })).rejects.toMatchObject({ code: "CONFLICT" });
      job = (jid) => ({ status: 200, body: { id: jid, state: "cancelled", phase: "collecting", bytes: 0, error: "cancelled", log_tail: "", started_at: new Date().toISOString(), finished_at: new Date().toISOString() } });
      expect((await admin.api.admin.panelBackups.list())[0]).toMatchObject({ status: "cancelled" });
      await admin.api.admin.panelBackups.delete({ id: list[0]!.id, force: false });
    });

    it("de daemon zonder panel-checkout (404 not_local) geeft een duidelijke fout", async () => {
      const prev = h.daemon.override;
      h.daemon.override = (r) => (r.method === "PUT" && r.path.startsWith("/api/panel-backups/") ? { status: 404, body: { error: "not_local", message: "x" } } : prev?.(r));
      await expect(admin.api.admin.panelBackups.create({ s3TargetId: locId })).rejects.toMatchObject({ code: "PRECONDITION_FAILED", message: "PANEL_BACKUP_NOT_LOCAL" });
    });
  });
});
