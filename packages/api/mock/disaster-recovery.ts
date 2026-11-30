/**
 * Mock van admin.panelBackups (disaster recovery). Een nieuwe backup is na ~4 s klaar; de herstelsleutel is een
 * vaste nep-sleutel (de mock versleutelt niets).
 */
import { TRPCError } from "@trpc/server";
import type * as s from "../schemas";
import type { Implementation } from "../trpc-builder";

const MOCK_KEY = "AGE-SECRET-KEY-1MOCKMOCKMOCKMOCKMOCKMOCKMOCKMOCKMOCKMOCKMOCKMOCKMOCKMOCKMOCKQ";
const FP = "1008e98efa91151c";
const SHA = "3f1c2a9b8d7e6f50415263748596a7b8c9d0e1f2a3b4c5d6e7f8091a2b3c4d5e";

const FILES: s.PanelBackup["files"] = [
  { path: "panel.env", size: 2_480, sha256: SHA },
  { path: "postgres.sql", size: 18_400_112, sha256: SHA },
  { path: "mariadb.sql", size: 6_120_009, sha256: SHA },
  { path: "mariadb-users.sql", size: 2_110, sha256: SHA },
  { path: "state.tar", size: 92_160, sha256: SHA },
  { path: "volumes/caddy-data.tar", size: 1_228_800, sha256: SHA },
  { path: "volumes/vmail.tar", size: 412_303_360, sha256: SHA },
  { path: "volumes/mail-dkim.tar", size: 20_480, sha256: SHA },
];

export function createDisasterRecoveryMock(o: { targets: () => Array<{ id: number; name: string }> }): Implementation["admin"]["panelBackups"] {
  let key: { fingerprint: string; createdAt: Date; source: "panel" | "cli" } | null = { fingerprint: FP, createdAt: new Date(Date.now() - 40 * 86_400_000), source: "panel" };
  let settings: s.PanelBackupSettings = { enabled: true, cron: "30 3 * * *", s3TargetId: null, keep: 7, postfixSpool: false };
  let nextId = 4;
  const startedAt = new Map<number, number>();
  const targetName = (id: number | null) => o.targets().find((t) => t.id === id)?.name ?? o.targets()[0]?.name ?? null;
  const mk = (id: number, daysAgo: number, status: s.PanelBackupStatus, trigger: "manual" | "schedule" = "schedule"): s.PanelBackup => {
    const created = new Date(Date.now() - daysAgo * 86_400_000);
    const keyName = `panel-backups/panel-backup-${created.toISOString().replace(/[-:]/g, "").replace("T", "-").slice(0, 15)}-${id}.tar.zst.age`;
    const done = status === "completed";
    return {
      id, name: `Panel backup ${created.toISOString().slice(0, 16).replace("T", " ")}`, status, trigger, s3TargetId: o.targets()[0]?.id ?? null, s3TargetName: targetName(null), key: keyName,
      sizeBytes: done ? 98_765_432 : null, sha256: done ? SHA : null, md5: done ? "9e107d9d372bb6826bd81d3542a419d6" : null, keyFingerprint: FP, progressBytes: null,
      databases: done ? ["s1_shop", "s2_wiki"] : [], volumes: done ? ["caddy-data", "vmail", "mail-dkim", "rspamd-data"] : [], files: done ? FILES : [],
      error: status === "failed" ? "upload: sftp: connection refused" : null, createdAt: created, completedAt: done || status === "failed" ? new Date(created.getTime() + 180_000) : null,
      restoreCommand: done ? `curl -fsSL https://raw.githubusercontent.com/harbor-panel/Harbor-Panel/main/get.sh | sudo DR_PASSWORD='<password>' DR_SFTP_HOST_KEY='ssh-ed25519 AAAA…' bash -s -- --restore 'sftp://backup@nas.panel.test/panel/${keyName}' --sha256 ${SHA} --md5 9e107d9d372bb6826bd81d3542a419d6` : null,
    };
  };
  let rows: s.PanelBackup[] = [mk(3, 0.2, "completed"), mk(2, 1.2, "failed"), mk(1, 2.2, "completed", "manual")];
  const ok = { ok: true as const };
  const find = (id: number) => rows.find((r) => r.id === id) ?? (() => { throw new TRPCError({ code: "NOT_FOUND", message: "PANEL_BACKUP_NOT_FOUND" }); })();
  const tick = () => {
    rows = rows.map((r) => {
      const t = startedAt.get(r.id);
      if (r.status !== "running" || t === undefined) return r;
      const el = Date.now() - t;
      if (el < 4000) return { ...r, progressBytes: Math.round((el / 4000) * 440_000_000) };
      const done = mk(r.id, 0, "completed", r.trigger);
      return { ...done, name: r.name, createdAt: r.createdAt, completedAt: new Date() };
    });
  };
  return {
    overview: () => ({ key, settings, nextRunAt: settings.enabled ? new Date(Date.now() + 6 * 3_600_000) : null, lastCompletedAt: rows.find((r) => r.status === "completed")?.completedAt ?? null, available: true }),
    list: () => (tick(), rows),
    create: ({ input }) => {
      if (!key) throw new TRPCError({ code: "PRECONDITION_FAILED", message: "NO_RECOVERY_KEY" });
      if (rows.some((r) => r.status === "running")) throw new TRPCError({ code: "CONFLICT", message: "PANEL_BACKUP_RUNNING" });
      const id = nextId++;
      const r: s.PanelBackup = { ...mk(id, 0, "running", "manual"), name: input.name || `Panel backup ${new Date().toISOString().slice(0, 16).replace("T", " ")}`, s3TargetName: targetName(input.s3TargetId ?? settings.s3TargetId), progressBytes: 0 };
      startedAt.set(id, Date.now());
      rows = [r, ...rows];
      return r;
    },
    cancel: ({ input }) => {
      const r = find(input.id);
      rows = rows.map((x) => (x.id === r.id ? { ...x, status: "cancelled", error: "cancelled", completedAt: new Date() } : x));
      return ok;
    },
    delete: ({ input }) => {
      find(input.id);
      rows = rows.filter((r) => r.id !== input.id);
      return ok;
    },
    downloadUrl: ({ input }) => {
      const r = find(input.id);
      if (r.status !== "completed") throw new TRPCError({ code: "CONFLICT", message: "BACKUP_NOT_COMPLETED" });
      return { url: "#mock-download", expiresAt: new Date(Date.now() + 600_000), filename: r.key.split("/").pop()!, sha256: r.sha256 };
    },
    updateSettings: ({ input }) => {
      if (input.enabled && !key) throw new TRPCError({ code: "PRECONDITION_FAILED", message: "NO_RECOVERY_KEY" });
      settings = input;
      return settings;
    },
    generateKey: ({ input }) => {
      if (key && !input.replace) throw new TRPCError({ code: "CONFLICT", message: "RECOVERY_KEY_EXISTS" });
      key = { fingerprint: "7c3e5a1d9b2f4e60", createdAt: new Date(), source: "panel" };
      return { key: MOCK_KEY, fingerprint: key.fingerprint, createdAt: key.createdAt };
    },
    checkKey: ({ input }) => ({ matches: input.key.trim().toUpperCase() === MOCK_KEY, fingerprint: input.key.startsWith("AGE-SECRET-KEY-1") ? (key?.fingerprint ?? null) : null }),
  };
}
