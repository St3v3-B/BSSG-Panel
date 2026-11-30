"use client";
import { Download, KeyRound, LifeBuoy, ShieldAlert, Trash2, X } from "lucide-react";
import { useEffect, useState } from "react";
import type { PanelBackup, PanelBackupSettings, RecoveryKey } from "@panel/api";
import { trpc } from "@/lib/trpc";
import { CopyButton } from "@/app/_components/copy-button";
import { QueryError } from "@/app/_components/query-error";
import { Alert, AlertDescription } from "@/app/_components/ui/alert";
import { Badge, type BadgeVariant } from "@/app/_components/ui/badge";
import { Button } from "@/app/_components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/app/_components/ui/card";
import { Checkbox } from "@/app/_components/ui/checkbox";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/app/_components/ui/dialog";
import { Input } from "@/app/_components/ui/input";
import { Label } from "@/app/_components/ui/label";
import { Select } from "@/app/_components/ui/select";
import { Skeleton } from "@/app/_components/ui/skeleton";
import { Spinner } from "@/app/_components/ui/spinner";
import { errorText } from "@/app/_lib/errors";
import { formatBytes, formatDate } from "@/app/_lib/format";
import { useT } from "@/app/_lib/i18n";

const STATUS_VARIANT: Record<PanelBackup["status"], BadgeVariant> = { pending: "secondary", running: "info", completed: "success", failed: "destructive", cancelled: "warning" };

/**
 * Beheer > Disaster recovery: herstelsleutel, schema en bewaren, panelbackups (nu maken, lijst, downloaden, herstelcommando).
 * Procedures: admin.panelBackups.* (packages/api/trpc-contract.ts).
 */
export function DisasterRecoveryAdmin() {
  const t = useT().dr;
  const ov = trpc.admin.panelBackups.overview.useQuery();
  if (ov.error) return <QueryError error={ov.error} />;
  if (!ov.data) return <Skeleton className="h-64 rounded-xl" />;
  return (
    <div className="space-y-6" data-testid="disaster-recovery">
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2 text-base">
            <LifeBuoy className="size-5 text-muted-foreground" /> {t.title}
          </CardTitle>
          <CardDescription>{t.intro}</CardDescription>
        </CardHeader>
        <CardContent className="space-y-2 text-sm">
          <p className="text-muted-foreground">{t.notIncluded}</p>
          <p className="text-muted-foreground">{t.docs}</p>
          {!ov.data.available && (
            <Alert variant="warning">
              <AlertDescription>{t.unavailable}</AlertDescription>
            </Alert>
          )}
        </CardContent>
      </Card>
      <RecoveryKeyCard keyInfo={ov.data.key} />
      <ScheduleCard settings={ov.data.settings} nextRunAt={ov.data.nextRunAt} lastCompletedAt={ov.data.lastCompletedAt} hasKey={!!ov.data.key} />
      <BackupList hasKey={!!ov.data.key} currentFingerprint={ov.data.key?.fingerprint ?? null} />
    </div>
  );
}

function RecoveryKeyCard({ keyInfo }: { keyInfo: { fingerprint: string; createdAt: Date; source: "panel" | "cli" } | null }) {
  const t = useT().dr;
  const utils = trpc.useUtils();
  const [shown, setShown] = useState<RecoveryKey | null>(null);
  const [confirmNew, setConfirmNew] = useState(false);
  const [check, setCheck] = useState("");
  const gen = trpc.admin.panelBackups.generateKey.useMutation({
    onSuccess: (k) => {
      setShown(k);
      setConfirmNew(false);
      void utils.admin.panelBackups.overview.invalidate();
    },
  });
  const checkKey = trpc.admin.panelBackups.checkKey.useMutation();
  return (
    <Card data-testid="dr-key">
      <CardHeader>
        <div className="flex items-center justify-between gap-2">
          <CardTitle className="flex items-center gap-2 text-base">
            <KeyRound className="size-5 text-muted-foreground" /> {t.keyTitle}
          </CardTitle>
          {keyInfo && <Badge variant="success" className="font-mono">{keyInfo.fingerprint}</Badge>}
        </div>
        <CardDescription>{t.keyText}</CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        {keyInfo ? (
          <p className="text-sm">
            {t.keySet(keyInfo.fingerprint, formatDate(keyInfo.createdAt))}
            {keyInfo.source === "cli" && <span className="text-muted-foreground"> ({t.keyFromCli})</span>}
          </p>
        ) : (
          <Alert variant="warning">
            <AlertDescription>{t.keyNone}</AlertDescription>
          </Alert>
        )}
        {gen.error && <p className="text-sm text-destructive" role="alert">{errorText(gen.error)}</p>}
        {!keyInfo ? (
          <Button onClick={() => gen.mutate({ replace: false })} disabled={gen.isPending}>
            {gen.isPending && <Spinner />} {t.makeKey}
          </Button>
        ) : confirmNew ? (
          <Alert variant="warning">
            <AlertDescription className="space-y-2">
              <p>{t.newKeyWarn}</p>
              <div className="flex gap-2">
                <Button size="sm" variant="destructive" onClick={() => gen.mutate({ replace: true })} disabled={gen.isPending}>
                  {gen.isPending && <Spinner />} {t.newKeyConfirm}
                </Button>
                <Button size="sm" variant="outline" onClick={() => setConfirmNew(false)}>
                  {t.close}
                </Button>
              </div>
            </AlertDescription>
          </Alert>
        ) : (
          <Button variant="outline" onClick={() => setConfirmNew(true)}>
            {t.newKey}
          </Button>
        )}
        {keyInfo && (
          <form
            className="space-y-1.5"
            onSubmit={(e) => {
              e.preventDefault();
              if (check.trim()) checkKey.mutate({ key: check.trim() });
            }}
          >
            <Label htmlFor="dr-check">{t.checkTitle}</Label>
            <p className="text-xs text-muted-foreground">{t.checkText}</p>
            <div className="flex gap-2">
              <Input id="dr-check" type="password" autoComplete="off" className="font-mono" value={check} onChange={(e) => (setCheck(e.target.value), checkKey.reset())} placeholder="AGE-SECRET-KEY-1…" />
              <Button type="submit" variant="outline" disabled={check.trim().length < 10 || checkKey.isPending}>
                {t.check}
              </Button>
            </div>
            {checkKey.data && (
              <p className={checkKey.data.matches ? "text-sm text-success" : "text-sm text-destructive"} role="status">
                {checkKey.data.matches ? t.checkOk : t.checkWrong(checkKey.data.fingerprint)}
              </p>
            )}
          </form>
        )}
      </CardContent>
      <KeyDialog k={shown} onClose={() => setShown(null)} />
    </Card>
  );
}

function KeyDialog({ k, onClose }: { k: RecoveryKey | null; onClose: () => void }) {
  const t = useT().dr;
  const [stored, setStored] = useState(false);
  useEffect(() => setStored(false), [k]);
  const download = () => {
    if (!k) return;
    const body = `# Harbor Panel recovery key (fingerprint ${k.fingerprint}, made ${k.createdAt.toISOString()})\n# Restore: deploy/panel-restore.sh --key-file <this file>\n${k.key}\n`;
    const url = URL.createObjectURL(new Blob([body], { type: "text/plain" }));
    const a = document.createElement("a");
    a.href = url;
    a.download = `panel-recovery-key-${k.fingerprint}.txt`;
    a.click();
    URL.revokeObjectURL(url);
  };
  return (
    <Dialog open={!!k} onOpenChange={(o) => !o && stored && onClose()}>
      <DialogContent closeLabel={t.close}>
        <DialogTitle className="flex items-center gap-2">
          <ShieldAlert className="size-5 text-warning" /> {t.keyShownTitle}
        </DialogTitle>
        <DialogDescription>{t.keyShownText}</DialogDescription>
        {k && (
          <div className="space-y-3">
            <div className="flex items-center gap-1 rounded-md border bg-muted/50 p-2">
              <code className="flex-1 break-all font-mono text-xs" data-testid="dr-key-value">{k.key}</code>
              <CopyButton value={k.key} />
            </div>
            <Button variant="outline" size="sm" onClick={download}>
              <Download /> {t.download}
            </Button>
            <label className="flex items-center gap-2 text-sm">
              <Checkbox checked={stored} onChange={(e) => setStored(e.target.checked)} /> {t.keyStored}
            </label>
            <Button className="w-full" disabled={!stored} onClick={onClose}>
              {t.close}
            </Button>
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}

function ScheduleCard({ settings, nextRunAt, lastCompletedAt, hasKey }: { settings: PanelBackupSettings; nextRunAt: Date | null; lastCompletedAt: Date | null; hasKey: boolean }) {
  const t = useT().dr;
  const utils = trpc.useUtils();
  const locs = trpc.admin.s3Targets.list.useQuery();
  const [f, setF] = useState<PanelBackupSettings>(settings);
  const [saved, setSaved] = useState(false);
  useEffect(() => setF(settings), [settings]);
  const save = trpc.admin.panelBackups.updateSettings.useMutation({
    onSuccess: () => {
      setSaved(true);
      void utils.admin.panelBackups.invalidate();
    },
  });
  const set = <K extends keyof PanelBackupSettings>(k: K, v: PanelBackupSettings[K]) => (setSaved(false), setF((p) => ({ ...p, [k]: v })));
  return (
    <Card data-testid="dr-schedule">
      <CardHeader>
        <CardTitle className="text-base">{t.scheduleTitle}</CardTitle>
        <CardDescription>
          {lastCompletedAt ? t.lastDone(formatDate(lastCompletedAt)) : t.never}
          {nextRunAt && <> · {t.nextRun(formatDate(nextRunAt))}</>}
        </CardDescription>
      </CardHeader>
      <CardContent>
        <form
          className="grid gap-4 sm:grid-cols-2"
          onSubmit={(e) => {
            e.preventDefault();
            save.mutate(f);
          }}
        >
          <label className="flex items-center gap-2 text-sm sm:col-span-2">
            <Checkbox checked={f.enabled} disabled={!hasKey} onChange={(e) => set("enabled", e.target.checked)} /> {t.enabled}
          </label>
          <div className="space-y-1.5">
            <Label htmlFor="dr-cron">{t.cron}</Label>
            <Input id="dr-cron" className="font-mono" value={f.cron} onChange={(e) => set("cron", e.target.value)} />
            <p className="text-xs text-muted-foreground">{t.cronHint}</p>
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="dr-loc">{t.location}</Label>
            <Select id="dr-loc" value={f.s3TargetId ?? ""} onChange={(e) => set("s3TargetId", e.target.value ? Number(e.target.value) : null)}>
              <option value="">{t.locationDefault}</option>
              {locs.data?.map((l) => (
                <option key={l.id} value={l.id}>
                  {l.name} ({l.kind.toUpperCase()})
                </option>
              ))}
            </Select>
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="dr-keep">{t.keep}</Label>
            <Input id="dr-keep" type="number" min={1} max={365} value={f.keep} onChange={(e) => set("keep", Math.max(1, Math.min(365, Number(e.target.value) || 1)))} />
          </div>
          <div className="space-y-1">
            <label className="flex items-center gap-2 text-sm">
              <Checkbox checked={f.postfixSpool} onChange={(e) => set("postfixSpool", e.target.checked)} /> {t.postfixSpool}
            </label>
            <p className="text-xs text-muted-foreground">{t.postfixSpoolHint}</p>
          </div>
          <div className="flex items-center gap-3 sm:col-span-2">
            <Button type="submit" disabled={save.isPending}>
              {save.isPending && <Spinner />} {t.save}
            </Button>
            {saved && <span className="text-sm text-success" role="status">{t.saved}</span>}
            {save.error && <span className="text-sm text-destructive" role="alert">{errorText(save.error)}</span>}
          </div>
        </form>
      </CardContent>
    </Card>
  );
}

function BackupList({ hasKey, currentFingerprint }: { hasKey: boolean; currentFingerprint: string | null }) {
  const t = useT().dr;
  const utils = trpc.useUtils();
  const locs = trpc.admin.s3Targets.list.useQuery();
  const list = trpc.admin.panelBackups.list.useQuery(undefined, { refetchInterval: (q) => (q.state.data?.some((b) => b.status === "running" || b.status === "pending") ? 2000 : 60_000) });
  const [open, setOpen] = useState<number | null>(null);
  const refresh = () => void utils.admin.panelBackups.invalidate();
  const create = trpc.admin.panelBackups.create.useMutation({ onSuccess: refresh });
  const cancel = trpc.admin.panelBackups.cancel.useMutation({ onSuccess: refresh });
  const del = trpc.admin.panelBackups.delete.useMutation({ onSuccess: refresh });
  const dl = trpc.admin.panelBackups.downloadUrl.useMutation({ onSuccess: (d) => window.open(d.url, "_blank", "noopener") });
  const running = list.data?.some((b) => b.status === "running" || b.status === "pending");
  const noLocations = locs.data && locs.data.length === 0;
  const err = create.error ?? cancel.error ?? del.error ?? dl.error;
  return (
    <Card data-testid="dr-list">
      <CardHeader>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <CardTitle className="text-base">{t.listTitle}</CardTitle>
          <Button onClick={() => create.mutate({})} disabled={!hasKey || !!running || !!noLocations || create.isPending}>
            {create.isPending && <Spinner />} {t.backupNow}
          </Button>
        </div>
        {noLocations && <CardDescription>{t.noLocations}</CardDescription>}
      </CardHeader>
      <CardContent className="space-y-3">
        {err && <p className="text-sm text-destructive" role="alert">{errorText(err)}</p>}
        {list.error && <QueryError error={list.error} />}
        {!list.data ? (
          <Skeleton className="h-24" />
        ) : list.data.length === 0 ? (
          <p className="text-sm text-muted-foreground">{t.empty}</p>
        ) : (
          <ul className="divide-y rounded-md border">
            {list.data.map((b) => (
              <li key={b.id} className="space-y-2 p-3" data-testid={`dr-backup-${b.id}`}>
                <div className="flex flex-wrap items-center gap-2">
                  <button type="button" className="min-w-0 flex-1 text-left" onClick={() => setOpen(open === b.id ? null : b.id)} aria-expanded={open === b.id}>
                    <span className="font-medium">{b.name}</span>
                    <span className="ml-2 text-xs text-muted-foreground">
                      {formatDate(b.createdAt)} · {t.trigger[b.trigger]} · {b.s3TargetName ?? "—"}
                      {b.sizeBytes !== null && <> · {formatBytes(b.sizeBytes)}</>}
                    </span>
                  </button>
                  <Badge variant={STATUS_VARIANT[b.status]}>{t.status[b.status]}</Badge>
                  <Badge variant={b.keyFingerprint === currentFingerprint ? "outline" : "warning"} className="font-mono" title={t.colKey}>
                    {b.keyFingerprint}
                  </Badge>
                  {(b.status === "running" || b.status === "pending") && (
                    <Button size="sm" variant="outline" onClick={() => cancel.mutate({ id: b.id })} disabled={cancel.isPending}>
                      <X /> {t.cancel}
                    </Button>
                  )}
                  {b.status === "completed" && (
                    <Button size="sm" variant="outline" onClick={() => dl.mutate({ id: b.id })} disabled={dl.isPending}>
                      <Download /> {t.downloadBackup}
                    </Button>
                  )}
                  {b.status !== "running" && b.status !== "pending" && (
                    <Button size="sm" variant="ghost" aria-label={t.remove} onClick={() => window.confirm(t.removeConfirm) && del.mutate({ id: b.id, force: false })} disabled={del.isPending}>
                      <Trash2 />
                    </Button>
                  )}
                </div>
                {b.status === "running" && b.progressBytes !== null && <p className="text-xs text-muted-foreground">{t.progress(formatBytes(b.progressBytes))}</p>}
                {b.error && b.status !== "cancelled" && <p className="text-xs text-destructive">{b.error}</p>}
                {open === b.id && <BackupDetails b={b} currentFingerprint={currentFingerprint} />}
              </li>
            ))}
          </ul>
        )}
      </CardContent>
    </Card>
  );
}

function BackupDetails({ b, currentFingerprint }: { b: PanelBackup; currentFingerprint: string | null }) {
  const t = useT().dr;
  return (
    <div className="space-y-3 rounded-md bg-muted/40 p-3 text-sm">
      {b.files.length > 0 && (
        <div>
          <p className="font-medium">{t.contents}</p>
          <ul className="mt-1 grid gap-x-4 font-mono text-xs sm:grid-cols-2">
            {b.files.map((f) => (
              <li key={f.path} className="flex justify-between gap-2">
                <span className="truncate">{f.path}</span>
                <span className="text-muted-foreground">{formatBytes(f.size)}</span>
              </li>
            ))}
          </ul>
        </div>
      )}
      {b.databases.length > 0 && (
        <p>
          <span className="font-medium">{t.databases}:</span> <span className="font-mono text-xs">{b.databases.join(", ")}</span>
        </p>
      )}
      {b.volumes.length > 0 && (
        <p>
          <span className="font-medium">{t.volumes}:</span> <span className="font-mono text-xs">{b.volumes.join(", ")}</span>
        </p>
      )}
      {b.sha256 && (
        <p className="flex items-center gap-1">
          <span className="font-medium">{t.checksum}:</span> <code className="break-all font-mono text-xs">{b.sha256}</code> <CopyButton value={b.sha256} />
        </p>
      )}
      {b.md5 && (
        <p className="flex items-center gap-1" data-testid="dr-md5" title={t.md5Help}>
          <span className="font-medium">{t.md5}:</span> <code className="break-all font-mono text-xs">{b.md5}</code> <CopyButton value={b.md5} label={t.copyMd5} />
        </p>
      )}
      {b.restoreCommand && (
        <div className="space-y-1">
          <p className="font-medium">{t.restoreTitle}</p>
          <p className="text-xs text-muted-foreground">{t.restoreText}</p>
          {b.keyFingerprint !== currentFingerprint && <p className="text-xs text-warning">{t.restoreOtherKey(b.keyFingerprint)}</p>}
          <div className="flex items-start gap-1 rounded-md border bg-background p-2">
            <code className="flex-1 break-all font-mono text-xs" data-testid="dr-restore-command">{b.restoreCommand}</code>
            <CopyButton value={b.restoreCommand} />
          </div>
        </div>
      )}
    </div>
  );
}
