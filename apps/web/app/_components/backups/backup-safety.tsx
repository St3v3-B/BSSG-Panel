"use client";
/** Regel onder een backup: versleuteld, vergrendeld (object lock) en de uitslag van de laatste hersteltest; checksums. */
import { FlaskConical, Lock, ShieldCheck } from "lucide-react";
import type { Backup, MailBackupVerification } from "@panel/api";
import { CopyButton } from "@/app/_components/copy-button";
import { Badge } from "@/app/_components/ui/badge";
import { formatBytes, formatDate } from "@/app/_lib/format";
import { useT } from "@/app/_lib/i18n";

/** Nog vergrendeld (S3 Object Lock)? */
export const isLocked = (b: Pick<Backup, "lockedUntil">, now = Date.now()) => !!b.lockedUntil && b.lockedUntil.getTime() > now;

/** SHA-256 en (als bekend) MD5 van een backupobject, elk met een kopieerknop. */
export function Checksums({ sha256, md5, className }: { sha256: string | null; md5: string | null; className?: string }) {
  const t = useT();
  if (!sha256 && !md5) return null;
  const line = (label: string, value: string, copy: string, id: string) => (
    <div className="flex min-w-0 items-center gap-1 font-mono text-[11px] text-muted-foreground" data-testid={id}>
      <span className="shrink-0">{label}:</span>
      <span className="min-w-0 truncate" title={value}>
        {value}
      </span>
      <CopyButton value={value} label={copy} className="size-7 shrink-0 md:size-6" />
    </div>
  );
  return (
    <div className={className} title={t.bsec.row.checksumsHelp} data-testid="backup-checksums">
      {sha256 && line(t.bsec.row.sha256, sha256, t.bsec.row.copySha256, "checksum-sha256")}
      {md5 && line(t.bsec.row.md5, md5, t.bsec.row.copyMd5, "checksum-md5")}
    </div>
  );
}

export function BackupSafetyLine({ backup: b }: { backup: Backup }) {
  const t = useT();
  const v = b.verification;
  const locked = isLocked(b);
  const done = b.status === "completed";
  if (!b.encrypted && !locked && !v && !done) return null;
  return (
    <div className="mt-1 flex flex-wrap items-center gap-1.5 text-xs" data-testid="backup-safety">
      {b.encrypted && (
        <Badge variant="secondary" title={t.bsec.row.encryptedTitle}>
          <Lock className="size-3" /> {t.bsec.row.encrypted}
        </Badge>
      )}
      {locked && (
        <Badge variant="info" title={t.bsec.row.lockedTitle}>
          <ShieldCheck className="size-3" /> {t.bsec.row.lockedUntil(formatDate(b.lockedUntil!))}
        </Badge>
      )}
      {v ? (
        <span className="inline-flex flex-wrap items-center gap-1.5" data-testid="backup-verification">
          <Badge variant={v.status === "ok" ? "success" : v.status === "failed" ? "destructive" : "info"}>
            <FlaskConical className="size-3" /> {v.status === "ok" ? t.bsec.row.testOk : v.status === "failed" ? t.bsec.row.testFailed : t.bsec.row.testRunning}
          </Badge>
          <span className="text-muted-foreground">{t.bsec.row.lastTested(formatDate(v.at))}</span>
          {v.status === "ok" && v.kind === "restic" && (
            <span className="text-muted-foreground">· {v.readDataPercent ? t.bsec.row.testResticRead(v.readDataPercent) : t.bsec.row.testResticStructure}</span>
          )}
          {v.status === "ok" && v.kind === "restic" && v.sampleFile && <span className="break-all text-muted-foreground">· {t.bsec.row.testSample(v.sampleFile)}</span>}
          {v.status === "ok" && v.kind !== "restic" && v.files !== null && v.bytes !== null && <span className="text-muted-foreground">· {t.bsec.row.testDetails(v.files.toLocaleString(), formatBytes(v.bytes))}</span>}
          {v.status === "ok" && v.kind !== "restic" && v.md5Checked && <span className="text-muted-foreground">· {t.bsec.row.testMd5}</span>}
          {v.status === "ok" && v.databases.some((d) => d.loaded) && <span className="text-muted-foreground">· {t.bsec.row.testDatabases(v.databases.filter((d) => d.loaded).length)}</span>}
          {v.status === "failed" && v.error && <span className="break-words text-destructive">{v.error}</span>}
        </span>
      ) : (
        done && <span className="text-muted-foreground">{t.bsec.row.notTested}</span>
      )}
    </div>
  );
}

/** Uitslag van de laatste hersteltest van een mailbackup-item. */
export function MailVerificationLine({ verification: v }: { verification: MailBackupVerification | null }) {
  const t = useT();
  if (!v) return <span className="text-xs text-muted-foreground">{t.bsec.row.notTested}</span>;
  return (
    <span className="inline-flex flex-wrap items-center gap-1.5 text-xs" data-testid="mail-verification">
      <Badge variant={v.status === "ok" ? "success" : v.status === "failed" ? "destructive" : "info"}>
        <FlaskConical className="size-3" /> {v.status === "ok" ? t.bsec.row.testOk : v.status === "failed" ? t.bsec.row.testFailed : t.bsec.row.testRunning}
      </Badge>
      <span className="text-muted-foreground">{t.bsec.row.lastTested(formatDate(v.at))}</span>
      {v.status === "ok" && (
        <span className="text-muted-foreground">· {v.empty ? t.bsec.row.testMailEmpty : t.bsec.row.testMail(v.folders ?? 0, v.messages ?? 0)}</span>
      )}
      {v.status === "ok" && v.md5Checked && <span className="text-muted-foreground">· {t.bsec.row.testMd5}</span>}
      {v.status === "failed" && v.error && <span className="break-words text-destructive">{v.error}</span>}
    </span>
  );
}
