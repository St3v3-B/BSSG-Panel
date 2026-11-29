/** Hersteltest-kolommen van `backups` en `mail.backup_items` naar het contract. Los bestand: geen importcyclus. */
import type { BackupVerification, MailBackupVerification } from "@panel/api";
import type { schema } from "./db";

type Row = Pick<typeof schema.backups.$inferSelect, "verifyStatus" | "verifiedAt" | "verifyError" | "verifyDetails" | "createdAt">;
type MailRow = Pick<typeof schema.mailBackupItems.$inferSelect, "verifyStatus" | "verifiedAt" | "verifyError" | "verifyDetails">;

interface Details {
  kind?: string;
  files?: number;
  bytes?: number;
  duration_ms?: number;
  md5_checked?: boolean;
  read_data_percent?: number;
  sample_file?: string;
  databases?: { name?: string; ok?: boolean; loaded?: boolean; tables?: number; error?: string }[] | null;
}

const num = (v: unknown): number | null => (typeof v === "number" ? v : null);
const isStatus = (s: string | null): s is "running" | "ok" | "failed" => s === "running" || s === "ok" || s === "failed";

export function toVerification(b: Row): BackupVerification | null {
  if (!isStatus(b.verifyStatus)) return null;
  const d = (b.verifyDetails ?? {}) as Details;
  return {
    status: b.verifyStatus,
    at: b.verifiedAt ?? b.createdAt,
    error: b.verifyError,
    files: num(d.files),
    bytes: num(d.bytes),
    databases: (d.databases ?? []).map((x) => ({ name: String(x.name ?? ""), ok: !!x.ok, loaded: !!x.loaded, tables: typeof x.tables === "number" ? x.tables : null, error: x.error ? String(x.error) : null })),
    durationMs: num(d.duration_ms),
    kind: d.kind === "restic" ? "restic" : "full",
    md5Checked: typeof d.md5_checked === "boolean" ? d.md5_checked : null,
    readDataPercent: num(d.read_data_percent),
    sampleFile: typeof d.sample_file === "string" && d.sample_file ? d.sample_file : null,
  };
}

interface MailDetails {
  folders?: number;
  messages?: number;
  bytes?: number;
  empty?: boolean;
  md5_checked?: boolean;
  duration_ms?: number;
}

export function toMailVerification(i: MailRow): MailBackupVerification | null {
  if (!isStatus(i.verifyStatus) || !i.verifiedAt) return null;
  const d = (i.verifyDetails ?? {}) as MailDetails;
  return {
    status: i.verifyStatus,
    at: i.verifiedAt,
    error: i.verifyError,
    folders: num(d.folders),
    messages: num(d.messages),
    bytes: num(d.bytes),
    empty: !!d.empty,
    md5Checked: typeof d.md5_checked === "boolean" ? d.md5_checked : null,
    durationMs: num(d.duration_ms),
  };
}
