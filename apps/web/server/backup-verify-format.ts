/** Hersteltest-kolommen van `backups` naar het contract (BackupVerification). Los bestand: geen importcyclus. */
import type { BackupVerification } from "@panel/api";
import type { schema } from "./db";

type Row = Pick<typeof schema.backups.$inferSelect, "verifyStatus" | "verifiedAt" | "verifyError" | "verifyDetails" | "createdAt">;

interface Details {
  files?: number;
  bytes?: number;
  duration_ms?: number;
  databases?: { name?: string; ok?: boolean; loaded?: boolean; tables?: number; error?: string }[] | null;
}

export function toVerification(b: Row): BackupVerification | null {
  if (b.verifyStatus !== "running" && b.verifyStatus !== "ok" && b.verifyStatus !== "failed") return null;
  const d = (b.verifyDetails ?? {}) as Details;
  return {
    status: b.verifyStatus,
    at: b.verifiedAt ?? b.createdAt,
    error: b.verifyError,
    files: typeof d.files === "number" ? d.files : null,
    bytes: typeof d.bytes === "number" ? d.bytes : null,
    databases: (d.databases ?? []).map((x) => ({ name: String(x.name ?? ""), ok: !!x.ok, loaded: !!x.loaded, tables: typeof x.tables === "number" ? x.tables : null, error: x.error ? String(x.error) : null })),
    durationMs: typeof d.duration_ms === "number" ? d.duration_ms : null,
  };
}
