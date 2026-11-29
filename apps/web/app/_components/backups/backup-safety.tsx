"use client";
/** Regel onder een backup: versleuteld, vergrendeld (object lock) en de uitslag van de laatste hersteltest. */
import { FlaskConical, Lock, ShieldCheck } from "lucide-react";
import type { Backup } from "@panel/api";
import { Badge } from "@/app/_components/ui/badge";
import { formatBytes, formatDate } from "@/app/_lib/format";
import { useT } from "@/app/_lib/i18n";

/** Nog vergrendeld (S3 Object Lock)? */
export const isLocked = (b: Pick<Backup, "lockedUntil">, now = Date.now()) => !!b.lockedUntil && b.lockedUntil.getTime() > now;

export function BackupSafetyLine({ backup: b }: { backup: Backup }) {
  const t = useT();
  const v = b.verification;
  const locked = isLocked(b);
  if (!b.encrypted && !locked && !v && !(b.kind === "full" && b.status === "completed")) return null;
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
          {v.status === "ok" && v.files !== null && v.bytes !== null && <span className="text-muted-foreground">· {t.bsec.row.testDetails(v.files.toLocaleString(), formatBytes(v.bytes))}</span>}
          {v.status === "ok" && v.databases.some((d) => d.loaded) && <span className="text-muted-foreground">· {t.bsec.row.testDatabases(v.databases.filter((d) => d.loaded).length)}</span>}
          {v.status === "failed" && v.error && <span className="break-words text-destructive">{v.error}</span>}
        </span>
      ) : (
        b.kind === "full" && b.status === "completed" && <span className="text-muted-foreground">{t.bsec.row.notTested}</span>
      )}
    </div>
  );
}
