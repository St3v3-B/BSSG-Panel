"use client";
/**
 * Uitbreidingen van de maildomeinpagina (admin en klant via useMailScope): MTA-STS-modus, distributielijsten,
 * gedeelde mailboxen (leden), mail importeren, backups met herstel en TLS-rapporten. Admin-only: backupschema's en de
 * DAV-dienst (agenda en contacten) op Admin > Mail.
 */
import { Archive, CalendarDays, CheckCircle2, Download, Inbox, ListTree, Lock, Pencil, Play, Plus, RefreshCw, RotateCcw, ShieldCheck, Square, Trash2, Users, XCircle } from "lucide-react";
import { useState } from "react";
import type { MailBackupDetail, MailDomainDetail, MailImport, MailList, MailMailbox, MailMailboxMember, MailMtaStsMode, TlsRptOverview } from "@panel/api";
import { MailLocalPart } from "@panel/api/schemas";
import { trpc } from "@/lib/trpc";
import { QueryError } from "@/app/_components/query-error";
import { Alert, AlertDescription } from "@/app/_components/ui/alert";
import { Badge } from "@/app/_components/ui/badge";
import { Button } from "@/app/_components/ui/button";
import { Card } from "@/app/_components/ui/card";
import { EmptyState } from "@/app/_components/ui/empty-state";
import { Input } from "@/app/_components/ui/input";
import { SizeInput } from "@/app/_components/ui/size-input";
import { Label } from "@/app/_components/ui/label";
import { Select } from "@/app/_components/ui/select";
import { Skeleton } from "@/app/_components/ui/skeleton";
import { Spinner } from "@/app/_components/ui/spinner";
import { errorText } from "@/app/_lib/errors";
import { formatBytes } from "@/app/_lib/format";
import { useT } from "@/app/_lib/i18n";
import { cn } from "@/lib/utils";
import { Checksums, MailVerificationLine } from "@/app/_components/backups/backup-safety";
import { AddressChips } from "./aliases";
import { ConfirmDialog, FormDialog } from "./forms";
import { RelativeTime, Switch } from "./primitives";
import { useDomainAccess, useMailScope } from "./scope";

/** myMail heeft voor deze onderdelen dezelfde invoer/uitvoer als mail (zie scope.tsx); backups en dav zijn deels admin. */
function useFeatureApi() {
  const s = useMailScope();
  const utils = trpc.useUtils();
  return { ...s, fx: s.isAdmin ? trpc.mail : (trpc.myMail as unknown as typeof trpc.mail), fu: s.isAdmin ? utils.mail : (utils.myMail as unknown as typeof utils.mail) };
}

// ---------- MTA-STS ----------

export function MtaStsCard({ domain }: { domain: MailDomainDetail }) {
  const t = useT().mailx.mtaSts;
  const { fx, fu } = useFeatureApi();
  const [saved, setSaved] = useState(false);
  const set = fx.domains.setMtaSts.useMutation({
    onSuccess: (r) => {
      fu.domains.dnsRecords.setData({ id: domain.id }, r);
      void fu.domains.get.invalidate({ id: domain.id });
      setSaved(true);
    },
  });
  const modes: MailMtaStsMode[] = ["none", "testing", "enforce"];
  return (
    <Card className="space-y-3 p-4 sm:p-5" data-testid="mta-sts-card">
      <div className="flex items-start gap-3">
        <span className="grid size-9 shrink-0 place-items-center rounded-xl bg-primary/12 text-primary">
          <Lock className="size-4" aria-hidden />
        </span>
        <div className="min-w-0 flex-1">
          <h3 className="font-semibold">{t.title}</h3>
          <p className="text-sm text-muted-foreground">{t.text}</p>
        </div>
      </div>
      <fieldset className="space-y-2">
        <legend className="text-xs font-medium text-muted-foreground">{t.mode}</legend>
        <div className="grid gap-2 sm:grid-cols-3" role="radiogroup" aria-label={t.mode}>
          {modes.map((m) => (
            <button
              key={m}
              type="button"
              role="radio"
              aria-checked={domain.mtaStsMode === m}
              disabled={set.isPending || !domain.verifiedAt}
              onClick={() => (setSaved(false), set.mutate({ id: domain.id, mode: m }))}
              className={cn("rounded-xl border p-3 text-left transition-colors disabled:opacity-60", domain.mtaStsMode === m ? "border-primary bg-primary/8" : "border-border hover:bg-muted/40")}
              data-testid={`mta-sts-${m}`}
            >
              <div className="text-sm font-medium">{t.modes[m]}</div>
              <div className="text-xs text-muted-foreground">{t.modeHelp[m]}</div>
            </button>
          ))}
        </div>
      </fieldset>
      {saved && domain.mtaStsMode !== "none" && <p className="text-sm text-success" role="status">{t.saved}</p>}
      {set.error && <p className="text-sm text-destructive">{errorText(set.error)}</p>}
    </Card>
  );
}

// ---------- lijsten ----------

function ListDialog({ domain, list, onClose }: { domain: MailDomainDetail; list: MailList | null; onClose: () => void }) {
  const t = useT().mailx.lists;
  const { fx, fu, invalidateSummary } = useFeatureApi();
  const [lp, setLp] = useState(list ? list.address.split("@")[0]! : "");
  const [name, setName] = useState(list?.name ?? "");
  const [members, setMembers] = useState<string[]>(list?.members ?? []);
  const [membersOnly, setMembersOnly] = useState(list?.membersOnly ?? false);
  const done = () => {
    void fu.lists.list.invalidate({ domainId: domain.id });
    void invalidateSummary();
    onClose();
  };
  const create = fx.lists.create.useMutation({ onSuccess: done });
  const update = fx.lists.update.useMutation({ onSuccess: done });
  const lpOk = MailLocalPart.safeParse(lp).success;
  return (
    <FormDialog
      open
      onOpenChange={(o) => !o && onClose()}
      title={list ? t.editTitle(list.address) : t.createTitle}
      description={t.text}
      submitLabel={list ? t.save : t.create}
      pending={create.isPending || update.isPending}
      error={create.error ?? update.error}
      disabled={(!list && !lpOk) || members.length === 0}
      onSubmit={() => (list ? update.mutate({ id: list.id, name, members, membersOnly }) : create.mutate({ domainId: domain.id, localPart: lp, name, members, membersOnly, active: true }))}
      testId="list-dialog"
    >
      {!list && (
        <div className="space-y-1.5">
          <Label htmlFor="list-lp">{t.address}</Label>
          <div className="flex items-center gap-2">
            <Input id="list-lp" value={lp} onChange={(e) => setLp(e.target.value.toLowerCase())} className="font-mono" autoComplete="off" />
            <span className="shrink-0 font-mono text-sm text-muted-foreground">@{domain.domain}</span>
          </div>
        </div>
      )}
      <div className="space-y-1.5">
        <Label htmlFor="list-name">{t.name}</Label>
        <Input id="list-name" value={name} onChange={(e) => setName(e.target.value)} maxLength={100} />
      </div>
      <div className="space-y-1.5">
        <Label htmlFor="list-members">{t.members}</Label>
        <AddressChips id="list-members" value={members} onChange={setMembers} />
        <p className="text-xs text-muted-foreground">{t.membersHelp}</p>
      </div>
      <div className="flex items-start gap-3">
        <Switch checked={membersOnly} onCheckedChange={setMembersOnly} label={t.membersOnly} />
        <div>
          <div className="text-sm font-medium">{t.membersOnly}</div>
          <div className="text-xs text-muted-foreground">{t.membersOnlyHelp}</div>
        </div>
      </div>
    </FormDialog>
  );
}

export function ListsPanel({ domain }: { domain: MailDomainDetail }) {
  const t = useT().mailx.lists;
  const { fx, fu, invalidateSummary } = useFeatureApi();
  const q = fx.lists.list.useQuery({ domainId: domain.id });
  // Lijsten vallen onder het recht `aliases` (domeinbeheerders); de server controleert het ook.
  const canEdit = useDomainAccess(domain).can("aliases");
  const [editing, setEditing] = useState<MailList | "new" | null>(null);
  const [deleting, setDeleting] = useState<MailList | null>(null);
  const toggle = fx.lists.update.useMutation({ onSettled: () => void fu.lists.list.invalidate({ domainId: domain.id }) });
  const del = fx.lists.delete.useMutation({
    onSuccess: () => {
      setDeleting(null);
      void fu.lists.list.invalidate({ domainId: domain.id });
      void invalidateSummary();
    },
  });
  if (q.error) return <QueryError error={q.error} />;
  const add = canEdit ? (
    <Button onClick={() => setEditing("new")} data-testid="list-add">
      <Plus /> {t.add}
    </Button>
  ) : undefined;
  return (
    <div className="space-y-4" data-testid="lists-panel">
      <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
        <p className="flex-1 text-sm text-muted-foreground">{t.text}</p>
        {q.data && q.data.length > 0 && add}
      </div>
      {!q.data ? (
        <Skeleton className="h-32 rounded-2xl" />
      ) : q.data.length === 0 ? (
        <Card>
          <EmptyState icon={ListTree} title={t.emptyTitle} action={add}>
            {t.emptyText}
          </EmptyState>
        </Card>
      ) : (
        <Card className="overflow-hidden">
          <ul className="divide-y divide-border">
            {q.data.map((l) => (
              <li key={l.id} className="flex flex-wrap items-center gap-3 px-4 py-3" data-testid="list-row">
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="truncate font-medium">{l.address}</span>
                    {l.membersOnly && (
                      <Badge variant="secondary">
                        <ShieldCheck /> {t.restricted}
                      </Badge>
                    )}
                  </div>
                  <div className="truncate text-xs text-muted-foreground">
                    {l.name ? `${l.name} · ` : ""}
                    {t.count(l.members.length)}: {l.members.join(", ")}
                  </div>
                </div>
                <Switch checked={l.active} onCheckedChange={(v) => toggle.mutate({ id: l.id, active: v })} label={`${t.active} ${l.address}`} disabled={toggle.isPending || !canEdit} />
                {canEdit && (
                  <>
                    <Button variant="ghost" size="icon-sm" aria-label={`${t.edit} ${l.address}`} onClick={() => setEditing(l)}>
                      <Pencil />
                    </Button>
                    <Button variant="ghost" size="icon-sm" aria-label={`${t.delete} ${l.address}`} onClick={() => (del.reset(), setDeleting(l))}>
                      <Trash2 />
                    </Button>
                  </>
                )}
              </li>
            ))}
          </ul>
        </Card>
      )}
      {editing && <ListDialog domain={domain} list={editing === "new" ? null : editing} onClose={() => setEditing(null)} />}
      <ConfirmDialog open={!!deleting} onOpenChange={(o) => !o && setDeleting(null)} icon={<Trash2 />} tone="destructive" title={deleting ? t.deleteTitle(deleting.address) : ""} description={t.deleteText} actionLabel={t.delete} pending={del.isPending} error={del.error} onConfirm={() => deleting && del.mutate({ id: deleting.id })} />
    </div>
  );
}

// ---------- gedeelde mailboxen ----------

export function CreateSharedDialog({ domain, open, onOpenChange }: { domain: MailDomainDetail; open: boolean; onOpenChange: (o: boolean) => void }) {
  const t = useT().mailx.shared;
  const tm = useT().mail.mailboxes;
  const { fx, fu, invalidateSummary } = useFeatureApi();
  const [lp, setLp] = useState("");
  const [name, setName] = useState("");
  const [quota, setQuota] = useState("1024");
  const create = fx.mailboxes.createShared.useMutation({
    onSuccess: () => {
      void fu.mailboxes.list.invalidate({ domainId: domain.id });
      void fu.domains.get.invalidate({ id: domain.id });
      void invalidateSummary();
      onOpenChange(false);
      setLp("");
      setName("");
    },
  });
  const ok = MailLocalPart.safeParse(lp).success && Number.isInteger(Number(quota)) && Number(quota) >= 1;
  return (
    <FormDialog open={open} onOpenChange={onOpenChange} title={t.createTitle} description={t.createText} submitLabel={t.add} pending={create.isPending} error={create.error} disabled={!ok} onSubmit={() => create.mutate({ domainId: domain.id, localPart: lp, name, quotaMb: Number(quota) })} testId="shared-dialog">
      <div className="space-y-1.5">
        <Label htmlFor="shared-lp">{tm.address}</Label>
        <div className="flex items-center gap-2">
          <Input id="shared-lp" value={lp} onChange={(e) => setLp(e.target.value.toLowerCase())} className="font-mono" autoComplete="off" />
          <span className="shrink-0 font-mono text-sm text-muted-foreground">@{domain.domain}</span>
        </div>
      </div>
      <div className="space-y-1.5">
        <Label htmlFor="shared-name">{tm.displayName}</Label>
        <Input id="shared-name" value={name} onChange={(e) => setName(e.target.value)} maxLength={100} />
      </div>
      <div className="space-y-1.5">
        <Label htmlFor="shared-quota">{tm.quotaMb}</Label>
        <SizeInput id="shared-quota" label={tm.quotaMb} min={1} value={quota} onChange={setQuota} className="max-w-56" />
      </div>
    </FormDialog>
  );
}

export function MembersDialog({ mailbox, candidates, onClose }: { mailbox: MailMailbox; candidates: MailMailbox[]; onClose: () => void }) {
  const t = useT().mailx.shared;
  const { fx, fu } = useFeatureApi();
  const q = fx.mailboxes.members.useQuery({ mailboxId: mailbox.id });
  const [draft, setDraft] = useState<MailMailboxMember[] | null>(null);
  const [pick, setPick] = useState("");
  const members = draft ?? q.data ?? [];
  const save = fx.mailboxes.setMembers.useMutation({
    onSuccess: (r) => {
      fu.mailboxes.members.setData({ mailboxId: mailbox.id }, r);
      void fu.mailboxes.list.invalidate({ domainId: mailbox.domainId });
      onClose();
    },
  });
  const free = candidates.filter((c) => !c.shared && c.id !== mailbox.id && !members.some((m) => m.memberId === c.id));
  const edit = (fn: (m: MailMailboxMember[]) => MailMailboxMember[]) => setDraft(fn(members));
  return (
    <FormDialog
      open
      onOpenChange={(o) => !o && onClose()}
      title={t.membersTitle(mailbox.address)}
      description={t.membersText}
      submitLabel={t.save}
      pending={save.isPending}
      error={save.error ?? q.error}
      disabled={!q.data}
      onSubmit={() => save.mutate({ mailboxId: mailbox.id, members: members.map((m) => ({ memberId: m.memberId, rights: m.rights, sendAs: m.sendAs })) })}
      testId="members-dialog"
    >
      {!q.data ? (
        <Skeleton className="h-20" />
      ) : (
        <>
          {members.length === 0 ? (
            <p className="text-sm text-muted-foreground">{t.noMembers}</p>
          ) : (
            <ul className="space-y-2" data-testid="member-list">
              {members.map((m) => (
                <li key={m.memberId} className="flex flex-wrap items-center gap-2 rounded-lg border border-border p-2" data-testid="member-row">
                  <span className="min-w-0 flex-1 truncate font-mono text-sm">{m.address}</span>
                  <Select aria-label={`${m.address}`} className="w-auto" value={m.rights} onChange={(e) => edit((all) => all.map((x) => (x.memberId === m.memberId ? { ...x, rights: e.target.value as "read" | "write" } : x)))}>
                    <option value="read">{t.rights.read}</option>
                    <option value="write">{t.rights.write}</option>
                  </Select>
                  <label className="flex items-center gap-1.5 text-xs">
                    <input type="checkbox" checked={m.sendAs} onChange={(e) => edit((all) => all.map((x) => (x.memberId === m.memberId ? { ...x, sendAs: e.target.checked } : x)))} />
                    {t.sendAs}
                  </label>
                  <Button type="button" variant="ghost" size="icon-sm" aria-label={`${t.remove} ${m.address}`} onClick={() => edit((all) => all.filter((x) => x.memberId !== m.memberId))}>
                    <XCircle />
                  </Button>
                </li>
              ))}
            </ul>
          )}
          {free.length > 0 && (
            <div className="flex items-end gap-2">
              <div className="min-w-0 flex-1 space-y-1.5">
                <Label htmlFor="member-pick">{t.addMember}</Label>
                <Select id="member-pick" value={pick} onChange={(e) => setPick(e.target.value)}>
                  <option value="">…</option>
                  {free.map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.address}
                    </option>
                  ))}
                </Select>
              </div>
              <Button
                type="button"
                variant="outline"
                disabled={!pick}
                onClick={() => {
                  const c = free.find((x) => String(x.id) === pick);
                  if (c) edit((all) => [...all, { memberId: c.id, address: c.address, rights: "write", sendAs: true }]);
                  setPick("");
                }}
                data-testid="member-add"
              >
                <Plus /> {t.addMember}
              </Button>
            </div>
          )}
        </>
      )}
    </FormDialog>
  );
}

// ---------- importeren ----------

export function ImportDialog({ mailbox, onClose }: { mailbox: MailMailbox; onClose: () => void }) {
  const t = useT().mailx.imports;
  const { fx, fu } = useFeatureApi();
  const [host, setHost] = useState("");
  const [port, setPort] = useState("993");
  const [security, setSecurity] = useState<"ssl" | "starttls">("ssl");
  const [username, setUsername] = useState(mailbox.address);
  const [password, setPassword] = useState("");
  const create = fx.imports.create.useMutation({
    onSuccess: () => {
      void fu.imports.list.invalidate({ domainId: mailbox.domainId });
      onClose();
    },
  });
  const ok = host.trim().length > 3 && Number(port) > 0 && username.trim() && password;
  return (
    <FormDialog open onOpenChange={(o) => !o && onClose()} title={t.createTitle(mailbox.address)} description={t.text} submitLabel={t.start} pending={create.isPending} error={create.error} disabled={!ok} onSubmit={() => create.mutate({ mailboxId: mailbox.id, host: host.trim().toLowerCase(), port: Number(port), security, username: username.trim(), password })} testId="import-dialog">
      <div className="grid gap-3 sm:grid-cols-[1fr_6rem]">
        <div className="space-y-1.5">
          <Label htmlFor="imp-host">{t.host}</Label>
          <Input id="imp-host" value={host} onChange={(e) => setHost(e.target.value)} placeholder="imap.oldprovider.test" autoComplete="off" />
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="imp-port">{t.port}</Label>
          <Input id="imp-port" inputMode="numeric" value={port} onChange={(e) => setPort(e.target.value.replace(/\D/g, ""))} />
        </div>
      </div>
      <div className="space-y-1.5">
        <Label htmlFor="imp-sec">{t.security}</Label>
        <Select
          id="imp-sec"
          value={security}
          onChange={(e) => {
            const v = e.target.value as "ssl" | "starttls";
            setSecurity(v);
            setPort(v === "ssl" ? "993" : "143");
          }}
        >
          <option value="ssl">{t.securityOptions.ssl}</option>
          <option value="starttls">{t.securityOptions.starttls}</option>
        </Select>
      </div>
      <div className="space-y-1.5">
        <Label htmlFor="imp-user">{t.username}</Label>
        <Input id="imp-user" value={username} onChange={(e) => setUsername(e.target.value)} autoComplete="off" />
      </div>
      <div className="space-y-1.5">
        <Label htmlFor="imp-pw">{t.password}</Label>
        <Input id="imp-pw" type="password" value={password} onChange={(e) => setPassword(e.target.value)} autoComplete="new-password" />
        <p className="text-xs text-muted-foreground">{t.passwordHelp}</p>
      </div>
    </FormDialog>
  );
}

function ImportStatus({ s }: { s: MailImport["status"] }) {
  const t = useT().mailx.imports.status;
  const v = s === "completed" ? "success" : s === "failed" ? "destructive" : s === "cancelled" ? "secondary" : "warning";
  return (
    <Badge variant={v} data-testid="import-status" data-status={s}>
      {s === "running" ? <Spinner /> : s === "completed" ? <CheckCircle2 /> : s === "failed" ? <XCircle /> : null} {t[s]}
    </Badge>
  );
}

function ImportRow({ imp }: { imp: MailImport }) {
  const t = useT().mailx.imports;
  const { fx, fu } = useFeatureApi();
  const [showLog, setShowLog] = useState(false);
  const [rerun, setRerun] = useState(false);
  const [pw, setPw] = useState("");
  const running = imp.status === "running" || imp.status === "pending";
  const detail = fx.imports.get.useQuery({ id: imp.id }, { enabled: showLog, refetchInterval: showLog && running ? 3000 : false });
  const inv = () => void fu.imports.list.invalidate();
  const cancel = fx.imports.cancel.useMutation({ onSuccess: inv });
  const del = fx.imports.delete.useMutation({ onSuccess: inv });
  const again = fx.imports.rerun.useMutation({ onSuccess: () => (inv(), setRerun(false), setPw("")) });
  const pct = imp.messagesTotal ? Math.min(100, Math.round(((imp.messagesTransferred + imp.messagesSkipped) / imp.messagesTotal) * 100)) : null;
  return (
    <li className="space-y-2 px-4 py-3" data-testid="import-row">
      <div className="flex flex-wrap items-center gap-2">
        <span className="min-w-0 flex-1 truncate">
          <span className="font-medium">{imp.address}</span> <span className="text-muted-foreground">← {imp.username}@{imp.host}:{imp.port}</span>
        </span>
        <ImportStatus s={imp.status} />
      </div>
      <div className="flex flex-wrap gap-x-3 gap-y-1 text-xs text-muted-foreground tabular-nums">
        <span>{t.progress(imp.messagesTransferred, imp.messagesTotal)}</span>
        {imp.messagesSkipped > 0 && <span>{t.skipped(imp.messagesSkipped)}</span>}
        {imp.bytesTransferred > 0 && <span>{formatBytes(imp.bytesTransferred)}</span>}
        {running && t.folders(imp.foldersDone, imp.foldersTotal) && <span>{t.folders(imp.foldersDone, imp.foldersTotal)}</span>}
        <span>{t.runs(imp.runs)}</span>
        {imp.finishedAt && <RelativeTime date={imp.finishedAt} />}
      </div>
      {running && pct !== null && (
        <div className="h-1.5 overflow-hidden rounded-full bg-muted" role="progressbar" aria-valuenow={pct} aria-valuemin={0} aria-valuemax={100}>
          <div className="h-full bg-primary transition-[width]" style={{ width: `${pct}%` }} />
        </div>
      )}
      {imp.error && <p className="text-xs text-destructive">{imp.error}</p>}
      <div className="flex flex-wrap gap-2">
        <Button size="sm" variant="outline" onClick={() => setShowLog((v) => !v)}>
          {showLog ? t.hideLog : t.showLog}
        </Button>
        {running ? (
          <Button size="sm" variant="outline" onClick={() => cancel.mutate({ id: imp.id })} disabled={cancel.isPending} data-testid="import-cancel">
            <Square /> {t.cancel}
          </Button>
        ) : (
          <>
            <Button size="sm" variant="outline" onClick={() => (imp.hasPassword ? again.mutate({ id: imp.id }) : setRerun(true))} disabled={again.isPending} data-testid="import-rerun">
              <RotateCcw /> {t.rerun}
            </Button>
            <Button size="sm" variant="ghost" onClick={() => del.mutate({ id: imp.id })} disabled={del.isPending}>
              <Trash2 /> {t.delete}
            </Button>
          </>
        )}
      </div>
      {showLog && <pre className="max-h-64 overflow-auto rounded-lg bg-muted/50 p-3 font-mono text-[11px] leading-relaxed" data-testid="import-log">{detail.data?.log || "…"}</pre>}
      {(cancel.error || del.error || again.error) && <p className="text-xs text-destructive">{errorText(cancel.error ?? del.error ?? again.error)}</p>}
      {rerun && (
        <FormDialog open onOpenChange={(o) => !o && setRerun(false)} title={t.rerunTitle} description={t.rerunText} submitLabel={t.rerun} pending={again.isPending} error={again.error} disabled={!pw} onSubmit={() => again.mutate({ id: imp.id, password: pw })}>
          <div className="space-y-1.5">
            <Label htmlFor={`rerun-${imp.id}`}>{t.password}</Label>
            <Input id={`rerun-${imp.id}`} type="password" value={pw} onChange={(e) => setPw(e.target.value)} autoComplete="new-password" />
          </div>
        </FormDialog>
      )}
    </li>
  );
}

export function ImportsPanel({ domain }: { domain: MailDomainDetail }) {
  const t = useT().mailx.imports;
  const { fx, api } = useFeatureApi();
  const q = fx.imports.list.useQuery({ domainId: domain.id }, { refetchInterval: (query) => (query.state.data?.some((i) => i.status === "running" || i.status === "pending") ? 4000 : false) });
  const boxes = api.mailboxes.list.useQuery({ domainId: domain.id });
  const [target, setTarget] = useState<MailMailbox | null>(null);
  const [pick, setPick] = useState("");
  if (q.error) return <QueryError error={q.error} />;
  return (
    <div className="space-y-4" data-testid="imports-panel">
      <div className="flex flex-col gap-2 sm:flex-row sm:items-end">
        <p className="flex-1 text-sm text-muted-foreground">{t.text}</p>
        <div className="flex items-end gap-2">
          <div className="space-y-1.5">
            <Label htmlFor="imp-mailbox">{t.mailbox}</Label>
            <Select id="imp-mailbox" value={pick} onChange={(e) => setPick(e.target.value)} className="min-w-48">
              <option value="">…</option>
              {(boxes.data ?? []).map((m) => (
                <option key={m.id} value={m.id}>
                  {m.address}
                </option>
              ))}
            </Select>
          </div>
          <Button disabled={!pick} onClick={() => setTarget(boxes.data?.find((m) => String(m.id) === pick) ?? null)} data-testid="import-add">
            <Download /> {t.add}
          </Button>
        </div>
      </div>
      {!q.data ? (
        <Skeleton className="h-24 rounded-2xl" />
      ) : q.data.length === 0 ? (
        <Card>
          <EmptyState icon={Inbox} title={t.emptyTitle}>
            {t.emptyText}
          </EmptyState>
        </Card>
      ) : (
        <Card className="overflow-hidden">
          <ul className="divide-y divide-border">
            {q.data.map((i) => (
              <ImportRow key={i.id} imp={i} />
            ))}
          </ul>
        </Card>
      )}
      {target && <ImportDialog mailbox={target} onClose={() => setTarget(null)} />}
    </div>
  );
}

// ---------- backups ----------

function BackupStatus({ s }: { s: MailBackupDetail["status"] }) {
  const t = useT().mailx.backups.status;
  const v = s === "completed" ? "success" : s === "failed" ? "destructive" : "warning";
  return (
    <Badge variant={v} data-status={s} data-testid="backup-status">
      {s === "running" || s === "pending" ? <Spinner /> : null} {t[s]}
    </Badge>
  );
}

function RestoreDialog({ item, onClose }: { item: MailBackupDetail["items"][number]; onClose: () => void }) {
  const t = useT().mailx.backups;
  const { fx, fu } = useFeatureApi();
  const [what, setWhat] = useState<"whole" | "folder">("whole");
  const [folder, setFolder] = useState("INBOX");
  const folders = fx.backups.folders.useQuery({ mailboxId: item.mailboxId ?? 0 }, { enabled: what === "folder" && !!item.mailboxId, retry: false });
  const go = fx.backups.restore.useMutation({
    onSuccess: () => {
      void fu.backups.get.invalidate();
      onClose();
    },
  });
  return (
    <ConfirmDialog open onOpenChange={(o) => !o && onClose()} icon={<RotateCcw />} tone="warning" title={t.restoreTitle(item.address)} description={t.restoreText} actionLabel={t.restoreGo} pending={go.isPending} error={go.error} onConfirm={() => go.mutate({ itemId: item.id, folder: what === "folder" ? folder : null })}>
      <div className="space-y-3">
        <fieldset className="flex gap-4 text-sm">
          <legend className="sr-only">{t.what}</legend>
          {(["whole", "folder"] as const).map((w) => (
            <label key={w} className="flex items-center gap-2">
              <input type="radio" name="restore-what" checked={what === w} onChange={() => setWhat(w)} />
              {w === "whole" ? t.whole : t.folder}
            </label>
          ))}
        </fieldset>
        {what === "folder" && (
          <div className="space-y-1.5">
            <Label htmlFor="restore-folder">{t.chooseFolder}</Label>
            {folders.data?.folders.length ? (
              <Select id="restore-folder" value={folder} onChange={(e) => setFolder(e.target.value)}>
                {folders.data.folders.map((f) => (
                  <option key={f.name} value={f.name}>
                    {f.name}
                    {f.messages !== null ? ` (${f.messages})` : ""}
                  </option>
                ))}
              </Select>
            ) : (
              <Input id="restore-folder" value={folder} onChange={(e) => setFolder(e.target.value)} />
            )}
          </div>
        )}
      </div>
    </ConfirmDialog>
  );
}

function BackupDetail({ id }: { id: number }) {
  const t = useT().mailx.backups;
  const { fx } = useFeatureApi();
  const q = fx.backups.get.useQuery({ id }, { refetchInterval: (query) => (query.state.data?.status === "running" || query.state.data?.items.some((i) => i.restoreStatus === "running" || i.verification?.status === "running") ? 3000 : false) });
  const [restoring, setRestoring] = useState<MailBackupDetail["items"][number] | null>(null);
  if (q.error) return <QueryError error={q.error} />;
  if (!q.data) return <Skeleton className="h-16" />;
  return (
    <ul className="divide-y divide-border rounded-lg border border-border" data-testid="backup-items">
      {q.data.items.map((i) => (
        <li key={i.id} className="flex flex-wrap items-center gap-2 px-3 py-2 text-sm">
          <span className="min-w-0 flex-1 truncate font-mono">{i.address}</span>
          <span className="text-xs text-muted-foreground tabular-nums">{i.sizeBytes !== null ? formatBytes(i.sizeBytes) : ""}</span>
          {i.status === "failed" && <span className="text-xs text-destructive">{i.error}</span>}
          {i.restoreStatus === "running" && <Badge variant="warning"><Spinner /> {t.restoring}</Badge>}
          {i.restoreStatus === "completed" && <Badge variant="success"><CheckCircle2 /> {t.restored}{i.restoreFolder ? ` (${i.restoreFolder})` : ""}</Badge>}
          {i.restoreStatus === "failed" && <Badge variant="destructive" title={i.restoreError ?? ""}><XCircle /> {t.restoreFailed}</Badge>}
          <Button size="sm" variant="outline" disabled={i.status !== "completed" || i.restoreStatus === "running" || !i.mailboxId} onClick={() => setRestoring(i)} data-testid="backup-restore">
            <RotateCcw /> {t.restore}
          </Button>
          {i.status === "completed" && (
            <div className="w-full space-y-0.5" data-testid="backup-item-safety">
              <Checksums sha256={i.sha256} md5={i.md5} />
              <MailVerificationLine verification={i.verification} />
            </div>
          )}
        </li>
      ))}
      {restoring && <RestoreDialog item={restoring} onClose={() => setRestoring(null)} />}
    </ul>
  );
}

export function BackupsPanel({ domain }: { domain: MailDomainDetail }) {
  const t = useT().mailx.backups;
  const { isAdmin } = useFeatureApi();
  const utils = trpc.useUtils();
  const admin = trpc.mail.backups.list.useQuery({ domainId: domain.id, ownerUserId: null }, { enabled: isAdmin, refetchInterval: (q) => (q.state.data?.some((b) => b.status === "running") ? 4000 : false) });
  const mine = trpc.myMail.backups.list.useQuery({ domainId: domain.id }, { enabled: !isAdmin });
  const q = isAdmin ? admin : mine;
  const [open, setOpen] = useState<number | null>(null);
  const [deleting, setDeleting] = useState<{ id: number; name: string } | null>(null);
  const create = trpc.mail.backups.create.useMutation({ onSuccess: () => void utils.mail.backups.list.invalidate() });
  const del = trpc.mail.backups.delete.useMutation({ onSuccess: () => (setDeleting(null), void utils.mail.backups.list.invalidate()) });
  if (q.error) return <QueryError error={q.error} />;
  return (
    <div className="space-y-4" data-testid="backups-panel">
      <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
        <p className="flex-1 text-sm text-muted-foreground">{isAdmin ? t.text : t.customerText}</p>
        {isAdmin && (
          <Button onClick={() => create.mutate({ domainId: domain.id, ownerUserId: null, s3TargetId: null, name: null })} disabled={create.isPending} data-testid="backup-create">
            {create.isPending ? <Spinner /> : <Archive />} {t.create}
          </Button>
        )}
      </div>
      {create.error && <p className="text-sm text-destructive">{errorText(create.error)}</p>}
      {create.isSuccess && <p className="text-sm text-success" role="status">{t.created}</p>}
      {!q.data ? (
        <Skeleton className="h-24 rounded-2xl" />
      ) : q.data.length === 0 ? (
        <p className="py-6 text-center text-sm text-muted-foreground">{t.empty}</p>
      ) : (
        <Card className="overflow-hidden">
          <ul className="divide-y divide-border">
            {q.data.map((b) => (
              <li key={b.id} className="space-y-2 px-4 py-3" data-testid="backup-row">
                <div className="flex flex-wrap items-center gap-2">
                  <button type="button" className="min-w-0 flex-1 truncate text-left font-medium hover:underline" onClick={() => setOpen(open === b.id ? null : b.id)} aria-expanded={open === b.id}>
                    {b.name}
                  </button>
                  <BackupStatus s={b.status} />
                </div>
                <div className="flex flex-wrap gap-x-3 text-xs text-muted-foreground">
                  <RelativeTime date={b.createdAt} />
                  <span>{t.mailboxes(b.mailboxCount)}</span>
                  {b.sizeBytes !== null && <span>{formatBytes(b.sizeBytes)}</span>}
                  {b.s3TargetName && (
                    <span>
                      {t.location}: {b.s3TargetName}
                    </span>
                  )}
                  {b.error && <span className="text-destructive">{b.error}</span>}
                </div>
                {open === b.id && <BackupDetail id={b.id} />}
                {isAdmin && open === b.id && b.status !== "running" && (
                  <Button size="sm" variant="ghost" onClick={() => (del.reset(), setDeleting({ id: b.id, name: b.name }))}>
                    <Trash2 /> {t.delete}
                  </Button>
                )}
              </li>
            ))}
          </ul>
        </Card>
      )}
      <ConfirmDialog open={!!deleting} onOpenChange={(o) => !o && setDeleting(null)} icon={<Trash2 />} tone="destructive" title={deleting ? t.deleteTitle(deleting.name) : ""} description={t.deleteText} actionLabel={t.delete} pending={del.isPending} error={del.error} onConfirm={() => deleting && del.mutate({ id: deleting.id })} />
    </div>
  );
}

// ---------- TLS-rapporten ----------

function TlsBars({ o }: { o: TlsRptOverview }) {
  const max = Math.max(1, ...o.perDay.map((d) => d.success + d.failure));
  return (
    <div className="flex h-24 items-end gap-px" aria-hidden>
      {o.perDay.map((d) => (
        <div key={d.date} className="flex flex-1 flex-col justify-end" title={`${d.date}: ${d.success} / ${d.failure}`}>
          <div className="bg-destructive/70" style={{ height: `${(d.failure / max) * 100}%` }} />
          <div className="bg-success/60" style={{ height: `${(d.success / max) * 100}%` }} />
        </div>
      ))}
    </div>
  );
}

export function TlsRptPanel({ domainId }: { domainId: number | null }) {
  const t = useT().mailx.tlsrpt;
  const { isAdmin } = useFeatureApi();
  const [days, setDays] = useState<7 | 30 | 90 | 180>(30);
  const adminQ = trpc.mail.tlsrpt.overview.useQuery({ domainId, days }, { enabled: isAdmin });
  const myQ = trpc.myMail.tlsrpt.overview.useQuery({ domainId: domainId ?? 0, days }, { enabled: !isAdmin && domainId !== null });
  const q = isAdmin ? adminQ : myQ;
  const utils = trpc.useUtils();
  const fetchNow = trpc.mail.tlsrpt.fetchNow.useMutation({ onSuccess: () => void utils.mail.tlsrpt.invalidate() });
  if (q.error) return <QueryError error={q.error} />;
  const o = q.data;
  return (
    <div className="space-y-4" data-testid="tlsrpt-panel">
      <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
        <p className="flex-1 text-sm text-muted-foreground">{t.text}</p>
        <Select aria-label="period" className="w-auto" value={days} onChange={(e) => setDays(Number(e.target.value) as 7 | 30 | 90 | 180)}>
          {[7, 30, 90, 180].map((d) => (
            <option key={d} value={d}>
              {t.period(d)}
            </option>
          ))}
        </Select>
        {isAdmin && (
          <Button variant="outline" onClick={() => fetchNow.mutate()} disabled={fetchNow.isPending}>
            {fetchNow.isPending ? <Spinner /> : <RefreshCw />} {t.fetchNow}
          </Button>
        )}
      </div>
      {fetchNow.data && <p className="text-sm text-muted-foreground" role="status">{t.fetched(fetchNow.data)}</p>}
      {!o ? (
        <Skeleton className="h-40 rounded-2xl" />
      ) : (
        <>
          <div className="grid gap-3 sm:grid-cols-3">
            {[
              [t.reports, o.totals.reports],
              [t.success, o.totals.success],
              [t.failure, o.totals.failure],
            ].map(([label, v]) => (
              <Card key={String(label)} className="p-4">
                <div className="text-xs text-muted-foreground">{label}</div>
                <div className="text-2xl font-semibold tabular-nums" data-testid="tlsrpt-total">
                  {Number(v).toLocaleString()}
                </div>
              </Card>
            ))}
          </div>
          {o.totals.reports === 0 ? (
            <p className="py-4 text-center text-sm text-muted-foreground">{t.noReports}</p>
          ) : (
            <Card className="space-y-4 p-4">
              <TlsBars o={o} />
              {o.failureTypes.length > 0 && (
                <div>
                  <h4 className="mb-2 text-sm font-semibold">{t.failureTypes}</h4>
                  <ul className="space-y-1 text-sm" data-testid="tlsrpt-failures">
                    {o.failureTypes.map((f) => (
                      <li key={f.resultType} className="flex flex-wrap gap-2">
                        <span className="font-medium">{t.resultTypes[f.resultType] ?? f.resultType}</span>
                        <span className="tabular-nums text-muted-foreground">{f.count.toLocaleString()}</span>
                        {f.mx.length > 0 && <span className="font-mono text-xs text-muted-foreground">{f.mx.join(", ")}</span>}
                      </li>
                    ))}
                  </ul>
                </div>
              )}
              <div>
                <h4 className="mb-2 text-sm font-semibold">{t.reporters}</h4>
                <ul className="space-y-1 text-sm">
                  {o.reporters.map((r) => (
                    <li key={r.orgName} className="flex gap-2">
                      <span className="flex-1 truncate">{r.orgName}</span>
                      <span className="tabular-nums text-muted-foreground">
                        {r.reports} · {r.success.toLocaleString()} / {r.failure.toLocaleString()}
                      </span>
                    </li>
                  ))}
                </ul>
              </div>
            </Card>
          )}
          {o.record && (
            <p className="text-xs text-muted-foreground">
              {t.record}: <code className="font-mono">{o.record.name}</code> <code className="font-mono">{o.record.value}</code>
            </p>
          )}
        </>
      )}
    </div>
  );
}

// ---------- admin: backupschema's en DAV ----------

export function MailBackupPolicies() {
  const t = useT().mailx.backups;
  const utils = trpc.useUtils();
  const q = trpc.mail.backups.policies.useQuery();
  const domains = trpc.mail.domains.list.useQuery();
  const targets = trpc.admin.s3Targets.list.useQuery(undefined, { retry: false });
  const [adding, setAdding] = useState(false);
  const [name, setName] = useState("");
  const [scope, setScope] = useState<"domain" | "owner">("domain");
  const [domainId, setDomainId] = useState("");
  const [ownerId, setOwnerId] = useState("");
  const [cron, setCron] = useState("30 2 * * *");
  const [keep, setKeep] = useState("7");
  const [target, setTarget] = useState("");
  const inv = () => void utils.mail.backups.policies.invalidate();
  const create = trpc.mail.backups.createPolicy.useMutation({ onSuccess: () => (inv(), setAdding(false)) });
  const update = trpc.mail.backups.updatePolicy.useMutation({ onSettled: inv });
  const del = trpc.mail.backups.deletePolicy.useMutation({ onSuccess: inv });
  const owners = [...new Map((domains.data ?? []).filter((d) => d.owner).map((d) => [d.owner!.id, d.owner!.name])).entries()];
  const ok = name.trim() && cron.trim().split(/\s+/).length >= 5 && (scope === "domain" ? domainId : ownerId);
  return (
    <Card className="space-y-3 p-4 sm:p-5" data-testid="mail-backup-policies">
      <div className="flex items-start gap-3">
        <span className="grid size-9 shrink-0 place-items-center rounded-xl bg-primary/12 text-primary">
          <Archive className="size-4" aria-hidden />
        </span>
        <div className="min-w-0 flex-1">
          <h3 className="font-semibold">{t.policies}</h3>
          <p className="text-sm text-muted-foreground">{t.policiesText}</p>
        </div>
        <Button size="sm" onClick={() => setAdding(true)} data-testid="policy-add">
          <Plus /> {t.addPolicy}
        </Button>
      </div>
      {q.error ? (
        <QueryError error={q.error} />
      ) : !q.data ? (
        <Skeleton className="h-16" />
      ) : q.data.length === 0 ? (
        <p className="text-sm text-muted-foreground">{t.noPolicies}</p>
      ) : (
        <ul className="divide-y divide-border rounded-lg border border-border">
          {q.data.map((p) => (
            <li key={p.id} className="flex flex-wrap items-center gap-3 px-3 py-2 text-sm" data-testid="policy-row">
              <div className="min-w-0 flex-1">
                <div className="font-medium">{p.name}</div>
                <div className="text-xs text-muted-foreground">
                  {p.domain ?? p.ownerName} · <code className="font-mono">{p.cron}</code> · {t.keep} {p.keep} · {p.s3TargetName ?? t.targetDefault}
                  {p.nextRunAt && (
                    <>
                      {" "}
                      · {t.nextRun} <RelativeTime date={p.nextRunAt} />
                    </>
                  )}
                  {p.lastResult && (
                    <>
                      {" "}
                      · {t.lastResult}: {p.lastResult}
                    </>
                  )}
                </div>
              </div>
              <Switch checked={p.active} onCheckedChange={(v) => update.mutate({ id: p.id, active: v })} label={p.name} />
              <Button variant="ghost" size="icon-sm" aria-label={`${t.deletePolicy} ${p.name}`} onClick={() => del.mutate({ id: p.id })}>
                <Trash2 />
              </Button>
            </li>
          ))}
        </ul>
      )}
      {adding && (
        <FormDialog
          open
          onOpenChange={(o) => !o && setAdding(false)}
          title={t.addPolicy}
          description={t.policiesText}
          submitLabel={t.addPolicy}
          pending={create.isPending}
          error={create.error}
          disabled={!ok}
          onSubmit={() => create.mutate({ name: name.trim(), domainId: scope === "domain" ? Number(domainId) : null, ownerUserId: scope === "owner" ? Number(ownerId) : null, s3TargetId: target ? Number(target) : null, cron: cron.trim(), keep: Number(keep) || 7, active: true })}
          testId="policy-dialog"
        >
          <div className="space-y-1.5">
            <Label htmlFor="pol-name">{t.policyName}</Label>
            <Input id="pol-name" value={name} onChange={(e) => setName(e.target.value)} maxLength={100} />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="pol-scope">{t.scope}</Label>
            <Select id="pol-scope" value={scope} onChange={(e) => setScope(e.target.value as "domain" | "owner")}>
              <option value="domain">{t.scopeDomain}</option>
              <option value="owner">{t.scopeOwner}</option>
            </Select>
          </div>
          {scope === "domain" ? (
            <Select aria-label={t.scopeDomain} value={domainId} onChange={(e) => setDomainId(e.target.value)}>
              <option value="">…</option>
              {(domains.data ?? []).map((d) => (
                <option key={d.id} value={d.id}>
                  {d.domain}
                </option>
              ))}
            </Select>
          ) : (
            <Select aria-label={t.scopeOwner} value={ownerId} onChange={(e) => setOwnerId(e.target.value)}>
              <option value="">…</option>
              {owners.map(([id, n]) => (
                <option key={id} value={id}>
                  {n}
                </option>
              ))}
            </Select>
          )}
          <div className="grid gap-3 sm:grid-cols-[1fr_6rem]">
            <div className="space-y-1.5">
              <Label htmlFor="pol-cron">{t.cron}</Label>
              <Input id="pol-cron" value={cron} onChange={(e) => setCron(e.target.value)} className="font-mono" />
              <p className="text-xs text-muted-foreground">{t.cronHelp}</p>
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="pol-keep">{t.keep}</Label>
              <Input id="pol-keep" inputMode="numeric" value={keep} onChange={(e) => setKeep(e.target.value.replace(/\D/g, ""))} />
            </div>
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="pol-target">{t.location}</Label>
            <Select id="pol-target" value={target} onChange={(e) => setTarget(e.target.value)}>
              <option value="">{t.targetDefault}</option>
              {(targets.data ?? []).map((x) => (
                <option key={x.id} value={x.id}>
                  {x.name}
                </option>
              ))}
            </Select>
          </div>
        </FormDialog>
      )}
    </Card>
  );
}

export function DavCard() {
  const t = useT().mailx.dav;
  const utils = trpc.useUtils();
  const q = trpc.mail.dav.status.useQuery();
  const onData = (d: NonNullable<typeof q.data>) => utils.mail.dav.status.setData(undefined, d);
  const enable = trpc.mail.dav.enable.useMutation({ onSuccess: onData });
  const disable = trpc.mail.dav.disable.useMutation({ onSuccess: onData });
  const pending = enable.isPending || disable.isPending;
  return (
    <Card className="space-y-3 p-4 sm:p-5" data-testid="mail-dav-card">
      <div className="flex items-start gap-3">
        <span className="grid size-9 shrink-0 place-items-center rounded-xl bg-primary/12 text-primary">
          <CalendarDays className="size-4" aria-hidden />
        </span>
        <div className="min-w-0 flex-1">
          <h3 className="flex flex-wrap items-center gap-2 font-semibold">
            {t.title}
            {q.data && <Badge variant={q.data.running ? "success" : q.data.enabled ? "warning" : "secondary"}>{q.data.enabled ? (q.data.running ? t.running : t.stopped) : t.off}</Badge>}
          </h3>
          <p className="text-sm text-muted-foreground">{t.text}</p>
          {q.data?.url && q.data.enabled && (
            <p className="mt-1 text-sm">
              {t.url}: <code className="font-mono">{q.data.url}</code>
            </p>
          )}
        </div>
        {q.data && q.data.configured && (
          <Button size="sm" variant={q.data.enabled ? "outline" : "default"} disabled={pending} onClick={() => (q.data!.enabled ? disable.mutate() : enable.mutate())} data-testid="dav-toggle">
            {pending ? <Spinner /> : <Play />} {q.data.enabled ? t.disable : t.enable}
          </Button>
        )}
      </div>
      {q.data && !q.data.configured && (
        <Alert variant="info">
          <AlertDescription className="mt-0">{t.notConfigured}</AlertDescription>
        </Alert>
      )}
      {(enable.error || disable.error) && <p className="text-sm text-destructive">{errorText(enable.error ?? disable.error)}</p>}
    </Card>
  );
}

export { Users as SharedIcon };
