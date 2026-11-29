"use client";
/**
 * Admin: versleuteling van backups, herstelsleutel, hersteltests en (per locatie) object lock en testinterval.
 * Los te plaatsen in de admin-UI:
 *  - <BackupSecuritySettings part="keys" /> en part="tests" op Beheer > Backups (tabs Versleuteling en Hersteltests);
 *  - <LocationSafetyEditor location={…} /> in het bewerkformulier of de kaart van één locatie.
 * Procedures: admin.backupSecurity.* en admin.s3Targets.update/test.
 */
import { Copy, Download, FlaskConical, KeyRound, Lock, RotateCw, ShieldCheck, Trash2 } from "lucide-react";
import { useEffect, useState } from "react";
import type { BackupKeyInfo, ObjectLockMode, RecoveryKeyCreated, S3Target as S3TargetSchema } from "@panel/api";
import type { z } from "zod";
import { trpc } from "@/lib/trpc";
import { QueryError } from "@/app/_components/query-error";
import { Alert } from "@/app/_components/ui/alert";
import { Badge } from "@/app/_components/ui/badge";
import { Button } from "@/app/_components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/app/_components/ui/card";
import { Checkbox } from "@/app/_components/ui/checkbox";
import { Input } from "@/app/_components/ui/input";
import { Label } from "@/app/_components/ui/label";
import { Select } from "@/app/_components/ui/select";
import { Skeleton } from "@/app/_components/ui/skeleton";
import { Spinner } from "@/app/_components/ui/spinner";
import { errorText } from "@/app/_lib/errors";
import { formatDate } from "@/app/_lib/format";
import { useT } from "@/app/_lib/i18n";

/**
 * `part`: "all" (alles in één kaart), "keys" (versleuteling, panelsleutel, herstelsleutel) of "tests" (hersteltests).
 * Beheer > Backups toont "keys" en "tests" als aparte tabs.
 */
export function BackupSecuritySettings({ part = "all" }: { part?: "all" | "keys" | "tests" } = {}) {
  const keys = part !== "tests";
  const tests = part !== "keys";
  const t = useT();
  const utils = trpc.useUtils();
  const q = trpc.admin.backupSecurity.get.useQuery();
  const [days, setDays] = useState("");
  const [pct, setPct] = useState("");
  const [shown, setShown] = useState<RecoveryKeyCreated | null>(null);
  const [replacing, setReplacing] = useState(false);
  useEffect(() => {
    if (q.data) {
      setDays(String(q.data.verifyIntervalDays));
      setPct(String(q.data.resticCheckPercent));
    }
  }, [q.data]);
  const refresh = () => void utils.admin.backupSecurity.get.invalidate();
  const update = trpc.admin.backupSecurity.update.useMutation({ onSuccess: refresh });
  const create = trpc.admin.backupSecurity.createRecoveryKey.useMutation({ onSuccess: (k) => (setShown(k), setReplacing(false), refresh()) });
  const verify = trpc.admin.backupSecurity.verifyNow.useMutation({ onSuccess: refresh });
  if (q.error) return <QueryError error={q.error} />;
  if (!q.data) return <Skeleton className="h-64 rounded-xl" />;
  const s = q.data;
  const n = Number(days);
  const daysValid = days !== "" && Number.isInteger(n) && n >= 0 && n <= 365;
  const p = Number(pct);
  const pctValid = pct !== "" && Number.isInteger(p) && p >= 0 && p <= 100;
  const err = update.error ?? create.error ?? verify.error;
  return (
    <Card data-testid="backup-security" data-part={part}>
      <CardHeader>
        <CardTitle className="flex items-center gap-2 text-base">
          {part === "tests" ? <FlaskConical className="size-4" /> : <Lock className="size-4" />} {part === "keys" ? t.shell.backups.encryption.title : part === "tests" ? t.bsec.admin.verifyTitle : t.bsec.admin.title}
        </CardTitle>
        <CardDescription>{part === "tests" ? t.bsec.admin.verifyHelp : t.bsec.admin.description}</CardDescription>
      </CardHeader>
      <CardContent className="space-y-6">
        {keys && (
        <>
        <div className="space-y-1">
          <Label className="flex items-center gap-2 font-normal">
            <Checkbox checked={s.encryptionEnabled} disabled={update.isPending} onChange={(e) => update.mutate({ encryptionEnabled: e.target.checked })} /> {t.bsec.admin.encryption}
          </Label>
          <p className="text-xs text-muted-foreground">{t.bsec.admin.encryptionHelp}</p>
        </div>

        <div className="space-y-1">
          <div className="text-sm font-medium">{t.bsec.admin.panelKey}</div>
          <code className="block break-all rounded bg-muted px-2 py-1 text-xs">{s.publicKey}</code>
          <p className="text-xs text-muted-foreground">{t.bsec.admin.panelKeyHelp}</p>
        </div>

        <BackupKeyring keys={s.keys} />

        <div className="space-y-2">
          <div className="flex items-center gap-2 text-sm font-medium">
            <KeyRound className="size-4" /> {t.bsec.admin.recoveryKey}
          </div>
          {s.recoveryKey ? (
            <div className="space-y-1">
              <code className="block break-all rounded bg-muted px-2 py-1 text-xs">{s.recoveryKey.publicKey}</code>
              <p className="text-xs text-muted-foreground">{t.bsec.admin.recoveryCreated(formatDate(s.recoveryKey.createdAt))}</p>
            </div>
          ) : (
            <Alert variant="warning">{t.bsec.admin.recoveryNone}</Alert>
          )}
          {shown ? (
            <RecoveryKeyOnce k={shown} onDone={() => setShown(null)} />
          ) : replacing ? (
            <Alert variant="warning" role="alertdialog">
              <div className="space-y-2">
                <p className="text-sm">{t.bsec.admin.recoveryReplaceConfirm}</p>
                <div className="flex gap-2">
                  <Button size="sm" variant="destructive" disabled={create.isPending} onClick={() => create.mutate({ replace: true })}>
                    {create.isPending && <Spinner />} {t.bsec.admin.recoveryReplace}
                  </Button>
                  <Button size="sm" variant="ghost" onClick={() => setReplacing(false)}>
                    {t.common.cancel}
                  </Button>
                </div>
              </div>
            </Alert>
          ) : (
            <Button size="sm" variant="outline" disabled={create.isPending} onClick={() => (s.recoveryKey ? setReplacing(true) : create.mutate({ replace: false }))}>
              {create.isPending ? <Spinner /> : <KeyRound />} {s.recoveryKey ? t.bsec.admin.recoveryReplace : t.bsec.admin.recoveryCreate}
            </Button>
          )}
        </div>
        </>
        )}

        {tests && (
        <div className="space-y-3">
          {part === "all" && (
            <>
              <div className="flex items-center gap-2 text-sm font-medium">
                <FlaskConical className="size-4" /> {t.bsec.admin.verifyTitle}
              </div>
              <p className="text-xs text-muted-foreground">{t.bsec.admin.verifyHelp}</p>
            </>
          )}
          <form
            className="flex flex-wrap items-end gap-3"
            onSubmit={(e) => {
              e.preventDefault();
              if (daysValid) update.mutate({ verifyIntervalDays: n });
            }}
          >
            <div className="w-40 space-y-1">
              <Label htmlFor="verify-days">{t.bsec.admin.verifyInterval}</Label>
              <Input id="verify-days" type="number" min={0} max={365} value={days} onChange={(e) => setDays(e.target.value)} />
            </div>
            <Button type="submit" size="sm" disabled={!daysValid || update.isPending}>
              {t.bsec.admin.save}
            </Button>
            <Label className="flex h-9 items-center gap-2 font-normal">
              <Checkbox checked={s.verifyLoadDatabases} disabled={update.isPending} onChange={(e) => update.mutate({ verifyLoadDatabases: e.target.checked })} /> {t.bsec.admin.verifyLoadDatabases}
            </Label>
          </form>
          <p className="text-xs text-muted-foreground">{t.bsec.admin.verifyIntervalHelp}</p>
          <form
            className="flex flex-wrap items-end gap-3"
            onSubmit={(e) => {
              e.preventDefault();
              if (pctValid) update.mutate({ resticCheckPercent: p });
            }}
          >
            <div className="w-64 space-y-1">
              <Label htmlFor="restic-pct">{t.bsec.admin.resticPercent}</Label>
              <Input id="restic-pct" type="number" min={0} max={100} value={pct} onChange={(e) => setPct(e.target.value)} />
            </div>
            <Button type="submit" size="sm" disabled={!pctValid || update.isPending}>
              {t.bsec.admin.save}
            </Button>
          </form>
          <p className="text-xs text-muted-foreground">{t.bsec.admin.resticPercentHelp}</p>
          <div className="flex flex-wrap gap-2">
            {(
              [
                ["full", t.bsec.admin.verifyNow],
                ["incremental", t.bsec.admin.verifyNowIncremental],
                ["mail", t.bsec.admin.verifyNowMail],
              ] as const
            ).map(([kind, label]) => (
              <Button key={kind} size="sm" variant="outline" disabled={verify.isPending} onClick={() => verify.mutate({ kind })}>
                {verify.isPending && verify.variables?.kind === kind ? <Spinner /> : <FlaskConical />} {label}
              </Button>
            ))}
          </div>
          {verify.data && <p className="text-sm text-success">{verify.data.kind === "mail" ? t.bsec.admin.verifyStartedMail(verify.data.backupId) : t.bsec.admin.verifyStarted(verify.data.backupId)}</p>}
          <div className="space-y-1">
            <div className="text-sm font-medium">{t.bsec.admin.recent}</div>
            {s.recentVerifications.length === 0 ? (
              <p className="text-xs text-muted-foreground">{t.bsec.admin.recentEmpty}</p>
            ) : (
              <ul className="divide-y rounded border text-sm" data-testid="recent-verifications">
                {s.recentVerifications.map((r) => (
                  <li key={r.backupId} className="flex flex-wrap items-center gap-2 px-3 py-2">
                    <Badge variant={r.verification.status === "ok" ? "success" : r.verification.status === "failed" ? "destructive" : "info"}>
                      {r.verification.status === "ok" ? t.bsec.row.testOk : r.verification.status === "failed" ? t.bsec.row.testFailed : t.bsec.row.testRunning}
                    </Badge>
                    <a className="font-medium underline-offset-2 hover:underline" href={`/servers/${r.serverUuid}/backups`}>
                      {r.serverName}
                    </a>
                    <span className="text-muted-foreground">{r.backupName}</span>
                    {r.locationName && <span className="text-xs text-muted-foreground">· {r.locationName}</span>}
                    <span className="ml-auto text-xs text-muted-foreground">{formatDate(r.verification.at)}</span>
                    {r.verification.error && <span className="w-full break-words text-xs text-destructive">{r.verification.error}</span>}
                  </li>
                ))}
              </ul>
            )}
          </div>
          {s.recentMailVerifications.length > 0 && (
            <div className="space-y-1">
              <div className="text-sm font-medium">{t.bsec.admin.recentMail}</div>
              <ul className="divide-y rounded border text-sm" data-testid="recent-mail-verifications">
                {s.recentMailVerifications.map((r) => (
                  <li key={r.itemId} className="flex flex-wrap items-center gap-2 px-3 py-2">
                    <Badge variant={r.verification.status === "ok" ? "success" : r.verification.status === "failed" ? "destructive" : "info"}>
                      {r.verification.status === "ok" ? t.bsec.row.testOk : r.verification.status === "failed" ? t.bsec.row.testFailed : t.bsec.row.testRunning}
                    </Badge>
                    <span className="font-medium">{r.address}</span>
                    <span className="text-muted-foreground">{r.backupName}</span>
                    {r.locationName && <span className="text-xs text-muted-foreground">· {r.locationName}</span>}
                    <span className="ml-auto text-xs text-muted-foreground">{formatDate(r.verification.at)}</span>
                    {r.verification.status === "ok" && (
                      <span className="w-full text-xs text-muted-foreground">
                        {r.verification.empty ? t.bsec.row.testMailEmpty : t.bsec.row.testMail(r.verification.folders ?? 0, r.verification.messages ?? 0)}
                      </span>
                    )}
                    {r.verification.error && <span className="w-full break-words text-xs text-destructive">{r.verification.error}</span>}
                  </li>
                ))}
              </ul>
            </div>
          )}
        </div>
        )}
        {update.isSuccess && <p className="text-sm text-success">{t.bsec.admin.saved}</p>}
        {err && <p className="text-sm text-destructive">{errorText(err)}</p>}
      </CardContent>
    </Card>
  );
}

/** Sleutelring: de actieve panelsleutel en de oude die bewaarde backups nog nodig hebben; roteren en opruimen. */
function BackupKeyring({ keys }: { keys: BackupKeyInfo[] }) {
  const t = useT();
  const utils = trpc.useUtils();
  const [confirmRotate, setConfirmRotate] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState<number | null>(null);
  const refresh = () => void utils.admin.backupSecurity.get.invalidate();
  const rotate = trpc.admin.backupSecurity.rotateKey.useMutation({ onSuccess: () => (setConfirmRotate(false), refresh()) });
  const remove = trpc.admin.backupSecurity.deleteKey.useMutation({ onSuccess: () => (setConfirmDelete(null), refresh()) });
  const err = rotate.error ?? remove.error;
  return (
    <div className="space-y-2" data-testid="backup-keyring">
      <div className="flex items-center gap-2 text-sm font-medium">
        <KeyRound className="size-4" /> {t.bsec.admin.keyringTitle}
      </div>
      <p className="text-xs text-muted-foreground">{t.bsec.admin.keyringHelp}</p>
      <ul className="divide-y rounded border text-sm">
        {keys.map((k) => {
          const inUse = k.backups + k.mailBackups > 0;
          return (
            <li key={k.id} className="flex flex-wrap items-center gap-2 px-3 py-2" data-testid="backup-key">
              <Badge variant={k.active ? "success" : "secondary"}>{k.active ? t.bsec.admin.keyActive : t.bsec.admin.keyRetired(formatDate(k.retiredAt!))}</Badge>
              <code className="text-xs" title={k.publicKey}>
                {t.bsec.admin.keyFingerprint} {k.fingerprint}
              </code>
              <span className="text-xs text-muted-foreground">{t.bsec.admin.keyCreated(formatDate(k.createdAt))}</span>
              <span className="text-xs text-muted-foreground">· {t.bsec.admin.keyUsage(k.backups, k.mailBackups)}</span>
              {!k.active &&
                (confirmDelete === k.id ? (
                  <span className="ml-auto flex flex-wrap items-center gap-2" role="alertdialog">
                    <span className="text-xs">{t.bsec.admin.keyDeleteConfirm(k.fingerprint)}</span>
                    <Button size="sm" variant="destructive" disabled={remove.isPending} onClick={() => remove.mutate({ id: k.id })}>
                      {remove.isPending && <Spinner />} {t.bsec.admin.keyDelete}
                    </Button>
                    <Button size="sm" variant="ghost" onClick={() => setConfirmDelete(null)}>
                      {t.common.cancel}
                    </Button>
                  </span>
                ) : (
                  <Button className="ml-auto" size="sm" variant="ghost" aria-label={t.bsec.admin.keyDeleteLabel(k.fingerprint)} title={inUse ? t.bsec.admin.keyInUseTitle : t.bsec.admin.keyDelete} disabled={inUse} onClick={() => setConfirmDelete(k.id)}>
                    <Trash2 />
                  </Button>
                ))}
            </li>
          );
        })}
      </ul>
      {confirmRotate ? (
        <Alert variant="warning" role="alertdialog">
          <div className="space-y-2">
            <p className="text-sm">{t.bsec.admin.keyRotateConfirm}</p>
            <div className="flex gap-2">
              <Button size="sm" disabled={rotate.isPending} onClick={() => rotate.mutate()}>
                {rotate.isPending && <Spinner />} {t.bsec.admin.keyRotate}
              </Button>
              <Button size="sm" variant="ghost" onClick={() => setConfirmRotate(false)}>
                {t.common.cancel}
              </Button>
            </div>
          </div>
        </Alert>
      ) : (
        <Button size="sm" variant="outline" onClick={() => setConfirmRotate(true)}>
          <RotateCw /> {t.bsec.admin.keyRotate}
        </Button>
      )}
      {rotate.isSuccess && <p className="text-sm text-success">{t.bsec.admin.keyRotated}</p>}
      {remove.isSuccess && <p className="text-sm text-success">{t.bsec.admin.keyDeleted}</p>}
      {err && <p className="text-sm text-destructive">{errorText(err)}</p>}
    </div>
  );
}

/** De herstelsleutel, één keer: kopiëren of als bestand downloaden, met de opdracht om te ontsleutelen. */
function RecoveryKeyOnce({ k, onDone }: { k: RecoveryKeyCreated; onDone: () => void }) {
  const t = useT();
  const [copied, setCopied] = useState(false);
  const download = () => {
    const url = URL.createObjectURL(new Blob([k.identityFile], { type: "text/plain" }));
    const a = document.createElement("a");
    a.href = url;
    a.download = `panel-backup-recovery-key-${k.createdAt.toISOString().slice(0, 10)}.txt`;
    a.click();
    URL.revokeObjectURL(url);
  };
  return (
    <Alert variant="warning" data-testid="recovery-key-once">
      <div className="space-y-2">
        <p className="text-sm font-medium">{t.bsec.admin.recoveryShownOnce}</p>
        <code className="block select-all break-all rounded bg-background px-2 py-1 text-xs" data-testid="recovery-secret">
          {k.secretKey}
        </code>
        <p className="text-xs">{t.bsec.admin.recoveryUsage}</p>
        <pre className="overflow-x-auto rounded bg-background px-2 py-1 text-xs">{"age -d -i recovery-key.txt backup.tar.zst.age | zstd -d | tar -x\npanel-daemon backup-tool decrypt -i recovery-key.txt -o backup.tar.zst backup.tar.zst.age"}</pre>
        <div className="flex flex-wrap gap-2">
          <Button
            size="sm"
            variant="outline"
            onClick={() => {
              void navigator.clipboard?.writeText(k.secretKey).then(() => setCopied(true));
            }}
          >
            <Copy /> {copied ? t.bsec.admin.recoveryCopied : t.bsec.admin.recoveryCopy}
          </Button>
          <Button size="sm" variant="outline" onClick={download}>
            <Download /> {t.bsec.admin.recoveryDownload}
          </Button>
          <Button size="sm" onClick={onDone}>
            {t.bsec.admin.recoveryDone}
          </Button>
        </div>
      </div>
    </Alert>
  );
}

/** Per locatie: object lock (alleen S3) en het interval van de hersteltest, met een test van de locatie. */
type S3Target = z.infer<typeof S3TargetSchema>;

export function LocationSafetyEditor({ location: l }: { location: S3Target }) {
  const t = useT();
  const utils = trpc.useUtils();
  const [mode, setMode] = useState<ObjectLockMode | "off">(l.objectLockMode ?? "off");
  const [lockDays, setLockDays] = useState(String(l.objectLockDays || 30));
  const [verify, setVerify] = useState(l.verifyIntervalDays === null ? "" : String(l.verifyIntervalDays));
  const save = trpc.admin.s3Targets.update.useMutation({ onSuccess: () => void utils.admin.s3Targets.list.invalidate() });
  const test = trpc.admin.s3Targets.test.useMutation();
  const s3 = l.kind === "s3";
  const ld = Number(lockDays);
  const vd = Number(verify);
  const valid = (mode === "off" || (Number.isInteger(ld) && ld >= 1 && ld <= 36_500)) && (verify === "" || (Number.isInteger(vd) && vd >= 0 && vd <= 365));
  return (
    <div className="space-y-3 rounded border p-3" data-testid="location-safety">
      <div className="flex flex-wrap items-end gap-3">
        <div className="w-40 space-y-1">
          <Label htmlFor={`lock-${l.id}`}>{t.bsec.admin.objectLock}</Label>
          <Select id={`lock-${l.id}`} value={mode} disabled={!s3} onChange={(e) => setMode(e.target.value as ObjectLockMode | "off")}>
            <option value="off">{t.bsec.admin.objectLockOff}</option>
            <option value="governance">{t.bsec.admin.governance}</option>
            <option value="compliance">{t.bsec.admin.compliance}</option>
          </Select>
        </div>
        {mode !== "off" && (
          <div className="w-32 space-y-1">
            <Label htmlFor={`lockdays-${l.id}`}>{t.bsec.admin.lockDays}</Label>
            <Input id={`lockdays-${l.id}`} type="number" min={1} max={36_500} value={lockDays} onChange={(e) => setLockDays(e.target.value)} />
          </div>
        )}
        <div className="w-48 space-y-1">
          <Label htmlFor={`verify-${l.id}`}>{t.bsec.admin.locationVerify}</Label>
          <Input id={`verify-${l.id}`} type="number" min={0} max={365} placeholder={t.bsec.admin.locationVerifyGlobal} value={verify} onChange={(e) => setVerify(e.target.value)} />
        </div>
        <Button
          size="sm"
          disabled={!valid || save.isPending}
          onClick={() =>
            save.mutate({
              id: l.id,
              ...(s3 ? (mode === "off" ? { objectLockMode: null } : { objectLockMode: mode, objectLockDays: ld }) : {}),
              verifyIntervalDays: verify === "" ? null : vd,
            })
          }
        >
          {save.isPending && <Spinner />} {t.bsec.admin.save}
        </Button>
        <Button size="sm" variant="outline" disabled={test.isPending} onClick={() => test.mutate({ id: l.id })}>
          {test.isPending ? <Spinner /> : <ShieldCheck />} {t.bsec.admin.test}
        </Button>
      </div>
      <p className="text-xs text-muted-foreground">{s3 ? t.bsec.admin.lockHelp : t.bsec.admin.s3Only}</p>
      <p className="text-xs text-muted-foreground">
        {t.bsec.admin.locationVerifyDays}
        {l.lastVerifyAt && ` · ${t.bsec.admin.lastVerify(formatDate(l.lastVerifyAt))}`}
      </p>
      {test.data && (test.data.ok ? <p className="text-sm text-success">{test.data.objectLock ? t.bsec.admin.testLockOk : t.bsec.admin.testOk}</p> : <p className="text-sm text-destructive">{errorText({ message: test.data.error ?? "" })}</p>)}
      {save.isSuccess && <p className="text-sm text-success">{t.bsec.admin.saved}</p>}
      {(save.error ?? test.error) && <p className="text-sm text-destructive">{errorText(save.error ?? test.error)}</p>}
    </div>
  );
}
