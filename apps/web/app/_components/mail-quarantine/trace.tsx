"use client";
/**
 * Message trace: zoeken op afzender, ontvanger, message-id/queue-id, tijdvak, status en domein; resultaten met
 * paginering; per bericht de route (alle stappen met queue-id, relay, DSN en antwoord). Admin en klant (./scope.ts).
 */
import { ArrowDownLeft, ArrowUpRight, Inbox, RotateCcw, Search, ShieldAlert } from "lucide-react";
import Link from "next/link";
import { useState } from "react";
import type { MailTraceMessage, MailTraceStatus } from "@panel/api";
import { QueryError } from "@/app/_components/query-error";
import { Badge, type BadgeVariant } from "@/app/_components/ui/badge";
import { Button } from "@/app/_components/ui/button";
import { Card } from "@/app/_components/ui/card";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/app/_components/ui/dialog";
import { EmptyState } from "@/app/_components/ui/empty-state";
import { Input } from "@/app/_components/ui/input";
import { Label } from "@/app/_components/ui/label";
import { Select } from "@/app/_components/ui/select";
import { Skeleton } from "@/app/_components/ui/skeleton";
import { Spinner } from "@/app/_components/ui/spinner";
import { formatBytes, formatDate } from "@/app/_lib/format";
import { useT } from "@/app/_lib/i18n";
import { cn } from "@/lib/utils";
import { Pager } from "./quarantine";
import { useMailQDomains, useMailQScope } from "./scope";

const STATUSES: MailTraceStatus[] = ["delivered", "spam", "queued", "deferred", "bounced", "rejected", "quarantined", "released", "deleted"];
const TONE: Record<MailTraceStatus, BadgeVariant> = {
  queued: "info",
  delivered: "success",
  spam: "warning",
  deferred: "warning",
  bounced: "destructive",
  rejected: "destructive",
  quarantined: "secondary",
  released: "success",
  deleted: "outline",
};
const PAGE_SIZE = 25;

type Filters = { sender: string; recipient: string; messageId: string; from: string; to: string; status: MailTraceStatus | ""; domainId: number | undefined };
const EMPTY: Filters = { sender: "", recipient: "", messageId: "", from: "", to: "", status: "", domainId: undefined };

/** `datetime-local` (lokale tijd van de browser) → Date. */
const toDate = (v: string) => (v ? new Date(v) : undefined);

export function StatusBadge({ status }: { status: MailTraceStatus }) {
  const t = useT().mailq.trace;
  return <Badge variant={TONE[status]}>{t.statuses[status]}</Badge>;
}

export function MessageTrace() {
  const t = useT().mailq.trace;
  const { api } = useMailQScope();
  const domains = useMailQDomains();
  const [form, setForm] = useState<Filters>(EMPTY);
  const [applied, setApplied] = useState<Filters>(EMPTY);
  const [page, setPage] = useState(1);
  const [open, setOpen] = useState<MailTraceMessage | null>(null);
  const q = api.trace.search.useQuery(
    {
      sender: applied.sender.trim() || undefined,
      recipient: applied.recipient.trim() || undefined,
      messageId: applied.messageId.trim() || undefined,
      from: toDate(applied.from),
      to: toDate(applied.to),
      status: applied.status || undefined,
      domainId: applied.domainId,
      page,
      pageSize: PAGE_SIZE,
    },
    { placeholderData: (p) => p, refetchInterval: 60_000 },
  );
  const set = (k: keyof Filters) => (e: { target: { value: string } }) => setForm((f) => ({ ...f, [k]: k === "domainId" ? (e.target.value ? Number(e.target.value) : undefined) : e.target.value }));

  return (
    <div className="space-y-4" data-testid="trace">
      <Card className="p-4">
        <form
          className="space-y-3"
          onSubmit={(e) => {
            e.preventDefault();
            setApplied(form);
            setPage(1);
          }}
        >
          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
            <div className="space-y-1.5">
              <Label htmlFor="t-sender">{t.sender}</Label>
              <Input id="t-sender" value={form.sender} onChange={set("sender")} autoComplete="off" data-testid="t-sender" />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="t-rcpt">{t.recipient}</Label>
              <Input id="t-rcpt" value={form.recipient} onChange={set("recipient")} autoComplete="off" data-testid="t-recipient" />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="t-mid">{t.messageId}</Label>
              <Input id="t-mid" value={form.messageId} onChange={set("messageId")} autoComplete="off" className="font-mono" data-testid="t-mid" />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="t-from">{t.from}</Label>
              <Input id="t-from" type="datetime-local" value={form.from} onChange={set("from")} />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="t-to">{t.to}</Label>
              <Input id="t-to" type="datetime-local" value={form.to} onChange={set("to")} />
            </div>
            <div className="grid grid-cols-2 gap-3">
              <div className="space-y-1.5">
                <Label htmlFor="t-status">{t.status}</Label>
                <Select id="t-status" value={form.status} onChange={set("status")} data-testid="t-status">
                  <option value="">{t.anyStatus}</option>
                  {STATUSES.map((s) => (
                    <option key={s} value={s}>
                      {t.statuses[s]}
                    </option>
                  ))}
                </Select>
              </div>
              {domains.length > 1 && (
                <div className="space-y-1.5">
                  <Label htmlFor="t-domain">{t.domain}</Label>
                  <Select id="t-domain" value={form.domainId ?? ""} onChange={set("domainId")}>
                    <option value="">{t.allDomains}</option>
                    {domains.map((d) => (
                      <option key={d.id} value={d.id}>
                        {d.domain}
                      </option>
                    ))}
                  </Select>
                </div>
              )}
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Button type="submit" data-testid="t-search">
              <Search /> {t.search}
            </Button>
            <Button type="button" variant="ghost" onClick={() => (setForm(EMPTY), setApplied(EMPTY), setPage(1))}>
              <RotateCcw /> {t.reset}
            </Button>
            {q.data && <span className="text-xs text-muted-foreground sm:ml-auto">{t.retention(q.data.retentionDays)}</span>}
          </div>
        </form>
      </Card>

      {q.error ? (
        <QueryError error={q.error} />
      ) : !q.data ? (
        <Card className="space-y-3 p-4" aria-busy>
          {[0, 1, 2, 3].map((i) => (
            <Skeleton key={i} className="h-12 w-full" />
          ))}
        </Card>
      ) : q.data.items.length === 0 ? (
        <Card>
          <EmptyState icon={Inbox} title={t.emptyTitle} data-testid="t-empty">
            {t.emptyText}
          </EmptyState>
        </Card>
      ) : (
        <Card className={cn("overflow-hidden transition-opacity", q.isPlaceholderData && "opacity-60")}>
          <ul className="divide-y divide-border" aria-label={t.title} data-testid="t-list">
            {q.data.items.map((m) => (
              <li key={m.id}>
                <button type="button" onClick={() => setOpen(m)} className="flex w-full flex-col gap-1 px-4 py-3 text-left transition-colors hover:bg-muted/30 focus-visible:bg-muted/40 focus-visible:outline-none sm:flex-row sm:items-center sm:gap-4" data-testid="t-row">
                  <span className="flex shrink-0 items-center gap-2 sm:w-44">
                    {m.direction === "out" ? <ArrowUpRight className="size-4 text-info" aria-label={t.direction.out} /> : <ArrowDownLeft className="size-4 text-success" aria-label={t.direction.in} />}
                    <span className="text-xs tabular-nums text-muted-foreground">{formatDate(m.firstSeen)}</span>
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-sm font-medium">{m.subject || t.noSubject}</span>
                    <span className="block truncate font-mono text-xs text-muted-foreground">
                      {m.sender || "<>"} → {m.recipients.join(", ")}
                    </span>
                  </span>
                  <span className="flex shrink-0 items-center gap-2">
                    {m.queueId && <span className="hidden font-mono text-[11px] text-muted-foreground lg:inline">{m.queueId}</span>}
                    <StatusBadge status={m.status} />
                  </span>
                </button>
              </li>
            ))}
          </ul>
        </Card>
      )}
      {q.data && <Pager page={page} total={q.data.total} pageSize={PAGE_SIZE} onPage={setPage} />}
      <TraceDetail message={open} onClose={() => setOpen(null)} />
    </div>
  );
}

function TraceDetail({ message, onClose }: { message: MailTraceMessage | null; onClose: () => void }) {
  const t = useT();
  const tt = t.mailq.trace;
  const { api, quarantineHref } = useMailQScope();
  const d = api.trace.get.useQuery({ id: message?.id ?? 0 }, { enabled: !!message });
  return (
    <Dialog open={message !== null} onOpenChange={(o) => !o && onClose()}>
      <DialogContent closeLabel={t.common.close} className="max-h-[90dvh] overflow-y-auto sm:max-w-2xl" data-testid="t-detail">
        {message && (
          <div className="space-y-4">
            <div className="space-y-1 pr-8">
              <DialogTitle className="break-words text-lg font-semibold">{message.subject || tt.noSubject}</DialogTitle>
              <DialogDescription className="text-sm text-muted-foreground">{tt.detailTitle}</DialogDescription>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <StatusBadge status={message.status} />
              <Badge variant="outline">{tt.direction[message.direction]}</Badge>
            </div>
            <dl className="grid gap-x-4 gap-y-1.5 text-sm sm:grid-cols-[9rem_minmax(0,1fr)]">
              <dt className="text-muted-foreground">{tt.sender}</dt>
              <dd className="break-all font-mono text-xs">{message.sender || "<>"}</dd>
              <dt className="text-muted-foreground">{tt.recipient}</dt>
              <dd className="break-all font-mono text-xs">{message.recipients.join(", ")}</dd>
              {message.messageId && (
                <>
                  <dt className="text-muted-foreground">Message-ID</dt>
                  <dd className="break-all font-mono text-xs">{message.messageId}</dd>
                </>
              )}
              {message.queueId && (
                <>
                  <dt className="text-muted-foreground">{tt.queueId}</dt>
                  <dd className="font-mono text-xs">{message.queueId}</dd>
                </>
              )}
              {message.client && (
                <>
                  <dt className="text-muted-foreground">{tt.client}</dt>
                  <dd className="break-all font-mono text-xs">{message.client}</dd>
                </>
              )}
              {message.size !== null && (
                <>
                  <dt className="text-muted-foreground">{tt.size}</dt>
                  <dd>{formatBytes(message.size)}</dd>
                </>
              )}
              {message.spamScore !== null && (
                <>
                  <dt className="text-muted-foreground">{tt.score}</dt>
                  <dd className="tabular-nums">
                    {message.spamScore.toFixed(2)}
                    {d.data?.spamAction && <span className="text-muted-foreground"> · {d.data.spamAction}</span>}
                  </dd>
                </>
              )}
            </dl>
            {d.data && d.data.symbols.length > 0 && (
              <div className="space-y-1">
                <div className="text-xs font-medium">{tt.symbols}</div>
                <div className="flex flex-wrap gap-1">
                  {d.data.symbols.map((s) => (
                    <span key={s} className="rounded-md border border-border bg-muted/50 px-1.5 py-0.5 font-mono text-[11px]">
                      {s}
                    </span>
                  ))}
                </div>
              </div>
            )}
            <section className="space-y-2">
              <h3 className="text-sm font-semibold">{tt.route}</h3>
              {!d.data ? (
                d.error ? (
                  <QueryError error={d.error} />
                ) : (
                  <Spinner />
                )
              ) : (
                <ol className="relative space-y-3 border-l border-border pl-4" data-testid="t-route">
                  {d.data.events.map((e, i) => (
                    <li key={i} className="relative">
                      <span aria-hidden className={cn("absolute -left-[1.3rem] top-1.5 size-2.5 rounded-full ring-2 ring-card", ["bounced", "rejected", "expired"].includes(e.kind) ? "bg-destructive" : e.kind === "deferred" || e.kind === "held" ? "bg-warning" : e.kind === "delivered" ? "bg-success" : "bg-muted-foreground")} />
                      <div className="flex flex-wrap items-baseline gap-x-2 text-sm">
                        <span className="font-medium">{tt.kinds[e.kind]}</span>
                        <span className="text-xs tabular-nums text-muted-foreground">{formatDate(e.at)}</span>
                        {e.queueId && <span className="font-mono text-[11px] text-muted-foreground">{e.queueId}</span>}
                      </div>
                      {(e.recipient || e.relay || e.dsn) && (
                        <div className="break-all font-mono text-xs text-muted-foreground">
                          {e.recipient}
                          {e.relay && ` ${tt.relay} ${e.relay}`}
                          {e.dsn && ` · ${e.dsn}`}
                        </div>
                      )}
                      {e.detail && <div className="break-words text-xs">{e.detail}</div>}
                    </li>
                  ))}
                </ol>
              )}
            </section>
            {d.data?.quarantineId && (
              <Button asChild variant="outline">
                <Link href={quarantineHref}>
                  <ShieldAlert /> {tt.toQuarantine}
                </Link>
              </Button>
            )}
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}
