"use client";
/**
 * Quarantaine: lijst met filters en paginering, veilige voorvertoning (alleen tekst, in een <pre>; nooit HTML of externe
 * inhoud), vrijgeven (eventueel de afzender toestaan), verwijderen, en voor de admin de bewaartermijn. Daaronder de
 * toegestane afzenders. Werkt voor admin (`mail.*`) en klant (`myMail.*`), zie ./scope.ts.
 */
import { Bug, CheckCircle2, ChevronLeft, ChevronRight, Eye, Paperclip, Search, Send, ShieldAlert, ShieldCheck, Trash2, Users } from "lucide-react";
import { useEffect, useState } from "react";
import type { MailQuarantineItem, MailQuarantineReason, MailQuarantineStatus } from "@panel/api";
import { MailAllowSender } from "@panel/api/schemas";
import { QueryError } from "@/app/_components/query-error";
import { Alert, AlertDescription } from "@/app/_components/ui/alert";
import { Badge } from "@/app/_components/ui/badge";
import { Button } from "@/app/_components/ui/button";
import { Card } from "@/app/_components/ui/card";
import { Checkbox } from "@/app/_components/ui/checkbox";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/app/_components/ui/dialog";
import { EmptyState } from "@/app/_components/ui/empty-state";
import { Input } from "@/app/_components/ui/input";
import { SizeInput } from "@/app/_components/ui/size-input";
import { Label } from "@/app/_components/ui/label";
import { Select } from "@/app/_components/ui/select";
import { Skeleton } from "@/app/_components/ui/skeleton";
import { Spinner } from "@/app/_components/ui/spinner";
import { errorText } from "@/app/_lib/errors";
import { formatBytes, formatDate } from "@/app/_lib/format";
import { useT } from "@/app/_lib/i18n";
import { cn } from "@/lib/utils";
import { ConfirmDialog } from "@/app/_components/mail/forms";
import { RelativeTime } from "@/app/_components/mail/primitives";
import { useMailQDomains, useMailQScope } from "./scope";

const STATUSES: MailQuarantineStatus[] = ["held", "released", "deleted", "expired"];
const PAGE_SIZE = 25;

function ReasonBadge({ item }: { item: MailQuarantineItem }) {
  const t = useT().mailq.quarantine;
  if (item.reason === "virus")
    return (
      <Badge variant="destructive" className="gap-1" title={item.virus ?? undefined}>
        <Bug className="size-3" aria-hidden /> {t.reasons.virus}
      </Badge>
    );
  return (
    <Badge variant={item.reason === "spam" ? "warning" : "secondary"} className="gap-1">
      <ShieldAlert className="size-3" aria-hidden /> {t.reasons[item.reason]}
      {item.score !== null && <span className="tabular-nums">· {item.score.toFixed(1)}</span>}
    </Badge>
  );
}

/** Zoekveld dat pas na een korte pauze filtert. */
function useDebounced<T>(v: T, ms = 300) {
  const [d, setD] = useState(v);
  useEffect(() => {
    const h = setTimeout(() => setD(v), ms);
    return () => clearTimeout(h);
  }, [v, ms]);
  return d;
}

export function Pager({ page, total, pageSize, onPage }: { page: number; total: number; pageSize: number; onPage: (p: number) => void }) {
  const t = useT().mailq.quarantine;
  const pages = Math.max(1, Math.ceil(total / pageSize));
  if (pages <= 1) return null;
  return (
    <nav className="flex items-center justify-between gap-2 text-sm" aria-label={t.page(page, pages)} data-testid="pager">
      <Button variant="outline" size="sm" onClick={() => onPage(page - 1)} disabled={page <= 1}>
        <ChevronLeft /> {t.prev}
      </Button>
      <span className="tabular-nums text-muted-foreground">{t.page(page, pages)}</span>
      <Button variant="outline" size="sm" onClick={() => onPage(page + 1)} disabled={page >= pages}>
        {t.next} <ChevronRight />
      </Button>
    </nav>
  );
}

export function QuarantineList() {
  const t = useT().mailq.quarantine;
  const { api, u, isAdmin } = useMailQScope();
  const domains = useMailQDomains();
  const [status, setStatus] = useState<MailQuarantineStatus>("held");
  const [reason, setReason] = useState<MailQuarantineReason | "">("");
  const [domainId, setDomainId] = useState<number | undefined>(undefined);
  const [search, setSearch] = useState("");
  const [page, setPage] = useState(1);
  const debounced = useDebounced(search.trim());
  useEffect(() => setPage(1), [status, reason, domainId, debounced]);
  const input = { status, reason: reason || undefined, search: debounced || undefined, domainId, page, pageSize: PAGE_SIZE };
  const q = api.quarantine.list.useQuery(input, { refetchInterval: 30_000, placeholderData: (p) => p });
  const settings = useQuarantineSettings(isAdmin);
  const [preview, setPreview] = useState<MailQuarantineItem | null>(null);
  const [releasing, setReleasing] = useState<MailQuarantineItem | null>(null);
  const [deleting, setDeleting] = useState<MailQuarantineItem | null>(null);
  const [allow, setAllow] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const refresh = () => {
    void u.quarantine.list.invalidate();
    void u.allowlist.list.invalidate();
  };
  const release = api.quarantine.release.useMutation({
    onSuccess: () => {
      setReleasing(null);
      setPreview(null);
      setNotice(t.released);
      refresh();
    },
  });
  const del = api.quarantine.delete.useMutation({
    onSuccess: () => {
      setDeleting(null);
      setPreview(null);
      refresh();
    },
  });
  const subj = (i: MailQuarantineItem) => i.subject || t.noSubject;

  return (
    <div className="space-y-4" data-testid="quarantine">
      <Card className="space-y-3 p-4">
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
          <div className="space-y-1.5">
            <Label htmlFor="q-status">{t.statusLabel}</Label>
            <Select id="q-status" value={status} onChange={(e) => setStatus(e.target.value as MailQuarantineStatus)} data-testid="q-status">
              {STATUSES.map((s) => (
                <option key={s} value={s}>
                  {t.status[s]}
                </option>
              ))}
            </Select>
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="q-reason">{t.reasonLabel}</Label>
            <Select id="q-reason" value={reason} onChange={(e) => setReason(e.target.value as MailQuarantineReason | "")} data-testid="q-reason">
              <option value="">{t.reasons.all}</option>
              {(["spam", "virus", "other"] as const).map((r) => (
                <option key={r} value={r}>
                  {t.reasons[r]}
                </option>
              ))}
            </Select>
          </div>
          {domains.length > 1 && (
            <div className="space-y-1.5">
              <Label htmlFor="q-domain">{t.domainLabel}</Label>
              <Select id="q-domain" value={domainId ?? ""} onChange={(e) => setDomainId(e.target.value ? Number(e.target.value) : undefined)}>
                <option value="">{t.allDomains}</option>
                {domains.map((d) => (
                  <option key={d.id} value={d.id}>
                    {d.domain}
                  </option>
                ))}
              </Select>
            </div>
          )}
          <div className="space-y-1.5">
            <Label htmlFor="q-search">{t.searchLabel}</Label>
            <div className="relative">
              <Search className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" aria-hidden />
              <Input id="q-search" type="search" className="pl-9" placeholder={t.searchPlaceholder} value={search} onChange={(e) => setSearch(e.target.value)} data-testid="q-search" />
            </div>
          </div>
        </div>
        {(q.data || settings) && (
          <p className="text-xs text-muted-foreground">
            {status === "held" && q.data && <span className="mr-2 font-medium text-foreground">{t.held(q.data.total, formatBytes(q.data.heldBytes))}</span>}
            {settings && t.retention(settings.retentionDays, formatBytes(settings.maxSizeMb * 1024 * 1024))}
          </p>
        )}
      </Card>

      {notice && (
        <p role="status" className="text-sm text-success">
          {notice}
        </p>
      )}

      {q.error ? (
        <QueryError error={q.error} />
      ) : !q.data ? (
        <Card className="space-y-3 p-4" aria-busy>
          {[0, 1, 2].map((i) => (
            <Skeleton key={i} className="h-14 w-full" />
          ))}
        </Card>
      ) : q.data.items.length === 0 ? (
        <Card>
          <EmptyState icon={CheckCircle2} title={status === "held" && !debounced && !reason ? t.emptyTitle : t.noMatch} data-testid="q-empty">
            {status === "held" && !debounced && !reason ? t.emptyText : null}
          </EmptyState>
        </Card>
      ) : (
        <Card className={cn("overflow-hidden transition-opacity", q.isPlaceholderData && "opacity-60")}>
          <ul className="divide-y divide-border" aria-label={t.title} data-testid="q-list">
            {q.data.items.map((i) => (
              <li key={i.id} className="flex flex-col gap-2 px-4 py-3 sm:flex-row sm:items-start sm:gap-4" data-testid="q-row">
                <div className="min-w-0 flex-1 space-y-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <ReasonBadge item={i} />
                    {i.shared && (
                      <Badge variant="outline" className="gap-1" title={t.sharedHint}>
                        <Users className="size-3" aria-hidden /> {t.shared}
                      </Badge>
                    )}
                    <span className="text-xs text-muted-foreground">
                      <span className="sr-only">{t.received}: </span>
                      <RelativeTime date={i.receivedAt} />
                    </span>
                  </div>
                  <button type="button" className="block max-w-full truncate text-left font-medium hover:underline focus-visible:underline focus-visible:outline-none" onClick={() => setPreview(i)} data-testid="q-open">
                    {subj(i)}
                  </button>
                  <div className="flex min-w-0 flex-wrap gap-x-3 text-xs text-muted-foreground">
                    <span className="truncate font-mono" title={i.fromHeader ?? i.sender}>
                      <span className="sr-only">{t.sender}: </span>
                      {i.sender || t.bounceSender}
                    </span>
                    <span className="truncate font-mono">
                      <span className="sr-only">{t.recipients}: </span>→ {i.recipients.join(", ")}
                    </span>
                    <span className="tabular-nums">{formatBytes(i.size)}</span>
                  </div>
                </div>
                <div className="flex shrink-0 gap-1.5" role="group" aria-label={t.actionsLabel(subj(i))}>
                  <Button variant="outline" size="sm" onClick={() => setPreview(i)}>
                    <Eye /> {t.preview}
                  </Button>
                  {i.status === "held" && !i.shared && (
                    <>
                      <Button size="sm" onClick={() => (release.reset(), setAllow(false), setReleasing(i))} data-testid="q-release">
                        <Send /> {t.release}
                      </Button>
                      <Button variant="ghost" size="icon-sm" className="text-muted-foreground hover:text-destructive" aria-label={`${t.delete}: ${subj(i)}`} onClick={() => (del.reset(), setDeleting(i))} data-testid="q-delete">
                        <Trash2 />
                      </Button>
                    </>
                  )}
                </div>
              </li>
            ))}
          </ul>
        </Card>
      )}
      {q.data && <Pager page={page} total={q.data.total} pageSize={PAGE_SIZE} onPage={setPage} />}

      <PreviewDialog item={preview} onClose={() => setPreview(null)} onRelease={(i) => (release.reset(), setAllow(false), setReleasing(i))} onDelete={(i) => (del.reset(), setDeleting(i))} />
      <ConfirmDialog
        open={releasing !== null}
        onOpenChange={(o) => !o && setReleasing(null)}
        icon={<Send />}
        tone={releasing?.reason === "virus" ? "warning" : "default"}
        title={t.releaseTitle}
        description={releasing ? t.releaseText(subj(releasing)) : ""}
        actionLabel={t.releaseGo}
        pending={release.isPending}
        error={release.error}
        onConfirm={() => releasing && release.mutate({ id: releasing.id, allowSender: allow })}
      >
        {releasing?.reason === "virus" && (
          <Alert variant="destructive" className="mt-4">
            <Bug />
            <AlertDescription className="mt-0">{t.releaseVirus}</AlertDescription>
          </Alert>
        )}
        {releasing && releasing.sender && releasing.reason !== "virus" && (
          <label className="mt-4 flex items-start gap-2.5 text-sm">
            <Checkbox checked={allow} onChange={(e) => setAllow(e.target.checked)} className="mt-0.5" data-testid="q-allow" />
            <span>
              <span className="font-medium">{t.allowSender(releasing.sender)}</span>
              <span className="mt-0.5 block text-xs text-muted-foreground">{t.allowHint}</span>
            </span>
          </label>
        )}
      </ConfirmDialog>
      <ConfirmDialog
        open={deleting !== null}
        onOpenChange={(o) => !o && setDeleting(null)}
        icon={<Trash2 />}
        tone="destructive"
        title={t.deleteTitle}
        description={deleting ? t.deleteText(subj(deleting)) : ""}
        actionLabel={t.deleteGo}
        pending={del.isPending}
        error={del.error}
        onConfirm={() => deleting && del.mutate({ id: deleting.id })}
      />
    </div>
  );
}

/** Bewaartermijn alleen voor de admin (de klant krijgt geen settings-procedure). */
function useQuarantineSettings(isAdmin: boolean) {
  const { api } = useMailQScope();
  const s = api.quarantine.settings.useQuery(undefined, { enabled: isAdmin, staleTime: 60_000 });
  return isAdmin ? s.data : undefined;
}

function PreviewDialog({ item, onClose, onRelease, onDelete }: { item: MailQuarantineItem | null; onClose: () => void; onRelease: (i: MailQuarantineItem) => void; onDelete: (i: MailQuarantineItem) => void }) {
  const t = useT();
  const tq = t.mailq.quarantine;
  const { api } = useMailQScope();
  const held = item?.status === "held";
  const p = api.quarantine.preview.useQuery({ id: item?.id ?? 0 }, { enabled: !!item && held, retry: false });
  return (
    <Dialog open={item !== null} onOpenChange={(o) => !o && onClose()}>
      <DialogContent closeLabel={t.common.close} className="max-h-[90dvh] overflow-y-auto sm:max-w-3xl" data-testid="q-preview">
        {item && (
          <div className="space-y-4">
            <div className="space-y-1 pr-8">
              <DialogTitle className="text-lg font-semibold break-words">{item.subject || tq.noSubject}</DialogTitle>
              <DialogDescription className="text-sm text-muted-foreground">{tq.previewTitle}</DialogDescription>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <ReasonBadge item={item} />
              <Badge variant="outline">{tq.status[item.status]}</Badge>
              <span className="text-xs text-muted-foreground">
                {tq.received}: {formatDate(item.receivedAt)}
                {item.status === "held" && ` · ${tq.expires}: ${formatDate(item.expiresAt)}`}
              </span>
            </div>
            {item.virus && (
              <Alert variant="destructive">
                <Bug />
                <AlertDescription className="mt-0 font-mono">{item.virus}</AlertDescription>
              </Alert>
            )}
            {item.symbols.length > 0 && (
              <div className="flex flex-wrap gap-1">
                {item.symbols.map((s) => (
                  <span key={s} className="rounded-md border border-border bg-muted/50 px-1.5 py-0.5 font-mono text-[11px]">
                    {s}
                  </span>
                ))}
              </div>
            )}
            <p className="flex items-start gap-2 rounded-lg bg-info/10 px-3 py-2 text-xs text-info">
              <ShieldCheck className="mt-0.5 size-3.5 shrink-0" aria-hidden /> {tq.previewSafe}
            </p>
            {!held ? null : p.error ? (
              <Alert variant="destructive">
                <AlertDescription className="mt-0">{errorText(p.error)}</AlertDescription>
              </Alert>
            ) : !p.data ? (
              <div className="flex items-center gap-2 text-sm text-muted-foreground">
                <Spinner /> …
              </div>
            ) : (
              <>
                <details className="rounded-lg border border-border text-xs">
                  <summary className="cursor-pointer select-none px-3 py-2 font-medium">{tq.headers}</summary>
                  <dl className="grid gap-x-3 gap-y-1 border-t border-border px-3 py-2 sm:grid-cols-[10rem_minmax(0,1fr)]">
                    {p.data.headers.map((h, i) => (
                      <div key={i} className="contents">
                        <dt className="font-medium text-muted-foreground">{h.name}</dt>
                        <dd className="break-words font-mono">{h.value}</dd>
                      </div>
                    ))}
                  </dl>
                </details>
                {p.data.fromHtml && <p className="text-xs text-muted-foreground">{tq.fromHtml}</p>}
                <pre className="max-h-[45dvh] overflow-auto whitespace-pre-wrap break-words rounded-lg border border-border bg-muted/40 p-3 font-mono text-xs" data-testid="q-preview-text">
                  {p.data.text}
                </pre>
                {p.data.truncated && <p className="text-xs text-muted-foreground">{tq.truncated}</p>}
                {p.data.attachments.length > 0 && (
                  <div className="space-y-1">
                    <div className="text-xs font-medium">{tq.attachments}</div>
                    <ul className="space-y-1 text-xs">
                      {p.data.attachments.map((a, i) => (
                        <li key={i} className="flex items-center gap-2">
                          <Paperclip className="size-3.5 text-muted-foreground" aria-hidden />
                          <span className="font-mono">{a.filename}</span>
                          <span className="text-muted-foreground">
                            {a.contentType} · {formatBytes(a.size)}
                          </span>
                        </li>
                      ))}
                    </ul>
                  </div>
                )}
              </>
            )}
            {held && !item.shared && (
              <div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
                <Button variant="outline" onClick={() => onDelete(item)}>
                  <Trash2 /> {tq.delete}
                </Button>
                <Button onClick={() => onRelease(item)}>
                  <Send /> {tq.release}
                </Button>
              </div>
            )}
            {item.shared && <p className="text-xs text-muted-foreground">{tq.sharedHint}</p>}
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}

/** Bewaartermijn en maximale omvang (admin). */
export function QuarantineSettingsCard() {
  const t = useT().mailq.settings;
  const { api, u } = useMailQScope();
  const s = api.quarantine.settings.useQuery();
  const [days, setDays] = useState("");
  const [mb, setMb] = useState("");
  useEffect(() => {
    if (s.data) {
      setDays(String(s.data.retentionDays));
      setMb(String(s.data.maxSizeMb));
    }
  }, [s.data]);
  const save = api.quarantine.updateSettings.useMutation({ onSuccess: () => void u.quarantine.settings.invalidate() });
  const mbOk = Number.isInteger(Number(mb)) && mb !== "" && Number(mb) >= 10 && Number(mb) <= 102400;
  if (s.error) return <QueryError error={s.error} />;
  return (
    <Card className="space-y-3 p-4 sm:p-5" data-testid="q-settings">
      <div>
        <h2 className="text-base font-semibold">{t.title}</h2>
        <p className="text-sm text-muted-foreground">{t.text}</p>
      </div>
      <form
        className="flex flex-col gap-3 sm:flex-row sm:items-end"
        onSubmit={(e) => {
          e.preventDefault();
          save.mutate({ retentionDays: Number(days), maxSizeMb: Number(mb) });
        }}
      >
        <div className="space-y-1.5">
          <Label htmlFor="q-days">{t.retentionDays}</Label>
          <Input id="q-days" type="number" min={1} max={90} required value={days} onChange={(e) => setDays(e.target.value)} className="sm:w-32" />
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="q-mb">{t.maxSizeMb}</Label>
          <SizeInput id="q-mb" label={t.maxSizeMb} min={10} max={102400} showBounds required value={mb} onChange={setMb} aria-invalid={(mb !== "" && !mbOk) || undefined} className="sm:w-56" />
        </div>
        <Button type="submit" variant="outline" disabled={save.isPending || !s.data || !mbOk}>
          {save.isPending && <Spinner />} {t.save}
        </Button>
        {save.isSuccess && (
          <span role="status" className="text-sm text-success">
            {t.saved}
          </span>
        )}
      </form>
      {save.error && (
        <Alert variant="destructive">
          <AlertDescription className="mt-0">{errorText(save.error)}</AlertDescription>
        </Alert>
      )}
    </Card>
  );
}

/** Toegestane afzenders per domein. */
export function AllowlistCard() {
  const t = useT().mailq.allow;
  const { api, u } = useMailQScope();
  const domains = useMailQDomains();
  const list = api.allowlist.list.useQuery({});
  const [domainId, setDomainId] = useState<number | "">("");
  const [sender, setSender] = useState("");
  const [touched, setTouched] = useState(false);
  const add = api.allowlist.add.useMutation({ onSuccess: () => (setSender(""), setTouched(false), void u.allowlist.list.invalidate()) });
  const remove = api.allowlist.remove.useMutation({ onSettled: () => void u.allowlist.list.invalidate() });
  const valid = MailAllowSender.safeParse(sender).success;
  const dom = domainId === "" ? domains[0]?.id : domainId;
  return (
    <Card className="space-y-3 p-4 sm:p-5" data-testid="allowlist">
      <div>
        <h2 className="text-base font-semibold">{t.title}</h2>
        <p className="text-sm text-muted-foreground">{t.text}</p>
      </div>
      {domains.length > 0 && (
        <form
          className="flex flex-col gap-3 sm:flex-row sm:items-end"
          noValidate
          onSubmit={(e) => {
            e.preventDefault();
            setTouched(true);
            if (valid && dom) add.mutate({ domainId: dom, sender: sender.trim().toLowerCase() });
          }}
        >
          <div className="space-y-1.5">
            <Label htmlFor="al-domain">{t.domain}</Label>
            <Select id="al-domain" value={dom ?? ""} onChange={(e) => setDomainId(Number(e.target.value))} className="sm:w-56">
              {domains.map((d) => (
                <option key={d.id} value={d.id}>
                  {d.domain}
                </option>
              ))}
            </Select>
          </div>
          <div className="min-w-0 flex-1 space-y-1.5">
            <Label htmlFor="al-sender">{t.sender}</Label>
            <Input id="al-sender" value={sender} placeholder={t.senderPlaceholder} onChange={(e) => setSender(e.target.value)} aria-invalid={touched && !valid} aria-describedby={touched && !valid ? "al-sender-err" : undefined} data-testid="al-sender" />
          </div>
          <Button type="submit" variant="outline" disabled={add.isPending} data-testid="al-add">
            {add.isPending && <Spinner />} {t.add}
          </Button>
        </form>
      )}
      {touched && !valid && (
        <p id="al-sender-err" className="text-sm text-destructive">
          {t.invalid}
        </p>
      )}
      {(add.error || remove.error) && (
        <Alert variant="destructive">
          <AlertDescription className="mt-0">{errorText(add.error ?? remove.error)}</AlertDescription>
        </Alert>
      )}
      {list.error ? (
        <QueryError error={list.error} />
      ) : !list.data ? (
        <Skeleton className="h-10 w-full" />
      ) : list.data.length === 0 ? (
        <p className="text-sm text-muted-foreground">{t.empty}</p>
      ) : (
        <ul className="divide-y divide-border rounded-lg border border-border" data-testid="al-list">
          {list.data.map((e) => (
            <li key={e.id} className="flex items-center gap-3 px-3 py-2 text-sm">
              <span className="min-w-0 flex-1 truncate font-mono">{e.sender}</span>
              <span className="truncate text-xs text-muted-foreground">{e.domain}</span>
              <Button variant="ghost" size="icon-sm" className="text-muted-foreground hover:text-destructive" aria-label={t.remove(e.sender)} onClick={() => remove.mutate({ id: e.id })}>
                <Trash2 />
              </Button>
            </li>
          ))}
        </ul>
      )}
    </Card>
  );
}
