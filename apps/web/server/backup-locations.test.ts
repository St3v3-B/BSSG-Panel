/**
 * Backuplocaties SFTP, FTP en SMB: beheer (verplichte velden per soort, geheimen nooit terug), test via de lokale
 * daemon met het vastleggen van de SFTP-host-sleutel, backups (volledig en incrementeel) met de juiste gegevens
 * naar de daemon, en verwijderen en downloaden via de daemon.
 */
import { setSetting } from "./test/settings";
import { eq } from "drizzle-orm";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { GET as downloadRoute } from "@/app/api/backups/[id]/download/route";
import { getDb, schema } from "./db";
import { OWNER, useHarness, type TestUser } from "./test/harness";

const h = useHarness();
let admin: TestUser, owner: TestUser, stranger: TestUser;
let uuid = "";
const HOST_KEY = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIEQl99UNXmNv1cvCvM2T09m0Iz7zkGj06pkC2FurhgbT";

beforeAll(async () => {
  // Deze tests dekken onversleutelde backups (zoals van voor de versleuteling); versleuteld: backup-encryption.test.ts.
  await setSetting("backup_encryption_enabled", false);
  admin = await h.user({ discordId: OWNER, admin: true, totp: true });
  owner = await h.user({ discordId: "281000000000000001", name: "eigenaar" });
  stranger = await h.user({ discordId: "281000000000000002", name: "vreemde" });
  const d = await admin.api.admin.servers.create({
    name: "Loc",
    ownerId: owner.id,
    nodeId: h.localNodeId,
    templateId: await h.templateId("testweb"),
    limits: { cpuPct: 100, ramMb: 256, swapMb: 0, diskMb: 1024 },
    allocationIds: [],
    variables: {},
    startOnInstall: true,
  });
  uuid = d.uuid;
}, 180_000);

beforeEach(() => {
  // Nep-daemon (de harness zet override per test terug): de locatie-endpoints.
  h.daemon.override = (r) => {
    if (r.path === "/api/backup-locations/test") {
      const s3 = (r.body as { s3: { kind: string; password: string } }).s3;
      if (s3.password !== "geheim") return { status: 200, body: { ok: false, error: "login failed" } };
      return { status: 200, body: { ok: true, ...(s3.kind === "sftp" ? { host_key: HOST_KEY, host_key_fingerprint: "SHA256:fp" } : {}) } };
    }
    if (r.path === "/api/backup-locations/remove") return { status: 204 };
    if (r.method === "POST" && /^\/api\/servers\/[^/]+\/(restic\/)?backups$/.test(r.path)) return { status: 202 };
    if (r.path === "/api/backup-locations/download") return { status: 200, raw: Buffer.from("tar.zst-bytes"), headers: { "content-type": "application/zstd", "content-length": "13" } };
    return undefined;
  };
});

describe("admin.s3Targets met SFTP, FTP en SMB", () => {
  let sftpId = 0;

  it("verplichte velden per soort; geheimen komen nooit terug", async () => {
    await expect(admin.api.admin.s3Targets.create({ kind: "smb", name: "NAS", host: "nas.panel.test", username: "u", password: "geheim", region: "us-east-1", pathStyle: true, ftpTls: false })).rejects.toMatchObject({ code: "BAD_REQUEST" });
    await expect(admin.api.admin.s3Targets.create({ kind: "sftp", name: "x", host: "sftp.panel.test", username: "u", region: "us-east-1", pathStyle: true, ftpTls: false })).rejects.toMatchObject({ code: "BAD_REQUEST" });
    await expect(admin.api.admin.s3Targets.create({ kind: "s3", name: "x", region: "us-east-1", pathStyle: true, ftpTls: false })).rejects.toMatchObject({ code: "BAD_REQUEST" });
    await expect(admin.api.admin.s3Targets.create({ kind: "ftp", name: "x", host: "ftp.panel.test", username: "u", password: "p", path: "/a/../b", region: "us-east-1", pathStyle: true, ftpTls: false })).rejects.toMatchObject({ code: "BAD_REQUEST" });
    const t = await admin.api.admin.s3Targets.create({ kind: "sftp", name: "Offsite", host: "sftp.panel.test", port: 2222, username: "bk", password: "geheim", path: "/backups/panel/", region: "us-east-1", pathStyle: true, ftpTls: false });
    sftpId = t.id;
    expect(t).toMatchObject({ kind: "sftp", host: "sftp.panel.test", port: 2222, username: "bk", path: "/backups/panel", hostKeyFingerprint: null, supportsIncremental: true, endpoint: "", accessKeyPreview: "" });
    expect(JSON.stringify(t)).not.toContain("geheim");
    const [row] = await getDb().select().from(schema.s3Targets).where(eq(schema.s3Targets.id, t.id));
    expect(row!.passwordEnc).not.toContain("geheim");
    await expect(owner.api.admin.s3Targets.list()).rejects.toMatchObject({ code: "FORBIDDEN" });
  });

  it("test via de lokale daemon; de eerste geslaagde SFTP-test legt de host-sleutel vast", async () => {
    h.daemon.requests.length = 0;
    const r = await admin.api.admin.s3Targets.test({ id: sftpId });
    expect(r).toMatchObject({ ok: true, error: null, hostKeyFingerprint: "SHA256:fp" });
    const sent = h.daemon.requests.find((x) => x.path === "/api/backup-locations/test")!.body as { s3: Record<string, unknown> };
    expect(sent.s3).toMatchObject({ kind: "sftp", host: "sftp.panel.test", port: 2222, username: "bk", password: "geheim", path: "/backups/panel" });
    expect(sent.s3.host_key).toBeUndefined();
    const [row] = await getDb().select().from(schema.s3Targets).where(eq(schema.s3Targets.id, sftpId));
    expect(row!.hostKey).toBe(HOST_KEY);
    const listed = (await admin.api.admin.s3Targets.list()).find((x) => x.id === sftpId)!;
    expect(listed.hostKeyFingerprint).toMatch(/^SHA256:/);
    // Daarna stuurt het panel de vastgelegde sleutel mee.
    await admin.api.admin.s3Targets.test({ id: sftpId });
    expect((h.daemon.last("POST", "/api/backup-locations/test")!.body as { s3: Record<string, unknown> }).s3.host_key).toBe(HOST_KEY);
    // Fout wachtwoord: geen geslaagde test.
    await admin.api.admin.s3Targets.update({ id: sftpId, password: "fout" });
    expect((await admin.api.admin.s3Targets.test({ id: sftpId })).ok).toBe(false);
    await admin.api.admin.s3Targets.update({ id: sftpId, password: "geheim" });
  });

  it("een andere host wist de vastgelegde host-sleutel", async () => {
    await admin.api.admin.s3Targets.update({ id: sftpId, host: "sftp2.panel.test" });
    const [row] = await getDb().select().from(schema.s3Targets).where(eq(schema.s3Targets.id, sftpId));
    expect(row!.hostKey).toBeNull();
    await admin.api.admin.s3Targets.test({ id: sftpId });
    await expect(admin.api.admin.s3Targets.update({ id: sftpId, kind: "smb" })).rejects.toMatchObject({ code: "BAD_REQUEST", message: expect.stringContaining("share") });
  });

  it("backups: volledige backup met de locatie naar de daemon; incrementeel ook (restic via sftp); verwijderen en downloaden via de daemon", async () => {
    const n = (await admin.api.admin.nodes.list()).find((x) => x.isLocal)!;
    await admin.api.admin.nodes.update({ id: n.id, name: n.name, fqdn: n.fqdn, daemonPort: n.daemonPort, sftpPort: n.sftpPort, maxRamMb: n.maxRamMb, maxDiskMb: n.maxDiskMb, s3TargetId: sftpId });
    // Incrementeel naar SFTP: de repository krijgt deze locatie, de daemon krijgt de sftp-gegevens met host-sleutel.
    await owner.api.backups.updateSettings({ uuid, defaultKind: "incremental", retention: { keepLast: 5, keepDaily: 0, keepWeekly: 0 } });
    h.daemon.requests.length = 0;
    const inc = await owner.api.backups.create({ uuid, name: "inc", includeDatabases: false });
    expect(inc.kind).toBe("incremental");
    const rs = h.daemon.last("POST", `/api/servers/${uuid}/restic/backups`)!.body as { s3: Record<string, unknown>; password: string };
    expect(rs.s3).toMatchObject({ kind: "sftp", host: "sftp2.panel.test", username: "bk", password: "geheim", host_key: HOST_KEY });
    expect(rs.password.length).toBeGreaterThanOrEqual(16);
    const [st] = await getDb().select().from(schema.serverBackupSettings).where(eq(schema.serverBackupSettings.serverId, (await getDb().select().from(schema.servers).where(eq(schema.servers.uuid, uuid)))[0]!.id));
    expect(st!.resticS3TargetId).toBe(sftpId);
    await getDb().delete(schema.backups).where(eq(schema.backups.id, inc.id));
    h.daemon.requests.length = 0;
    const b = await owner.api.backups.create({ uuid, name: "vol", includeDatabases: false, kind: "full" });
    expect(b.kind).toBe("full");
    const sent = h.daemon.last("POST", `/api/servers/${uuid}/backups`)!.body as { s3: Record<string, unknown>; key: string };
    expect(sent.s3).toMatchObject({ kind: "sftp", host: "sftp2.panel.test", username: "bk", password: "geheim", host_key: HOST_KEY });
    expect(sent.key).toBe(`servers/${uuid}/${b.id}.tar.zst`);
    await getDb().update(schema.backups).set({ status: "completed", sha256: "a".repeat(64), sizeBytes: 13, completedAt: new Date() }).where(eq(schema.backups.id, b.id));

    // Download: een panel-URL (geen presigned S3-URL), die de daemon-stream doorgeeft.
    const d = await owner.api.backups.downloadUrl({ id: b.id });
    expect(d.url).toBe(`/api/backups/${b.id}/download`);
    const get = (cookie: string | null) => downloadRoute(new Request(`http://panel.test/api/backups/${b.id}/download`, { headers: cookie ? { cookie } : {} }), { params: Promise.resolve({ id: String(b.id) }) });
    expect((await get(null)).status).toBe(401);
    expect((await get(stranger.cookie)).status).toBe(403);
    const res = await get(owner.cookie);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-disposition")).toContain(`backup-${b.id}.tar.zst`);
    expect(await res.text()).toBe("tar.zst-bytes");

    await owner.api.backups.delete({ id: b.id });
    expect((h.daemon.last("POST", "/api/backup-locations/remove")!.body as { key: string }).key).toBe(`servers/${uuid}/${b.id}.tar.zst`);
  });
});
