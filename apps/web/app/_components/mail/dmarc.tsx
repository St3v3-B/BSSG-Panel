"use client";
/**
 * DMARC-rapporten: dashboard per domein (tab DMARC van een maildomein, admin en klant) en over alle domeinen
 * (Admin > Mail > DMARC). Gegevens uit `mail.dmarc.*` / `myMail.dmarc.*` (zie packages/api/dmarc-schemas.ts).
 * Kleuren via thematokens (`--success`, `--destructive`), dus licht en donker; de grafiek heeft een tekstalternatief
 * (aria-label + uitklapbare tabel).
 */
import type { DmarcAdvice, DmarcDays, DmarcOverview, DmarcPolicy, DmarcReportSummary } from "@panel/api";
import { AlertTriangle, CheckCircle2, ChevronRight, Info, RefreshCw, ShieldCheck } from "lucide-react";
import { useState } from "react";
import { trpc } from "@/lib/trpc";
import { QueryError } from "@/app/_components/query-error";
import { Badge } from "@/app/_components/ui/badge";
import { Button } from "@/app/_components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/app/_components/ui/card";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/app/_components/ui/dialog";
import { Label } from "@/app/_components/ui/label";
import { Select } from "@/app/_components/ui/select";
import { Skeleton } from "@/app/_components/ui/skeleton";
import { Table } from "@/app/_components/ui/table";
import { errorText } from "@/app/_lib/errors";
import { formatDate, formatPct } from "@/app/_lib/format";
import { intlLocale, useT } from "@/app/_lib/i18n";
import { cn } from "@/lib/utils";
import { CopyValue, RelativeTime } from "./primitives";
import { useMailScope } from "./scope";

const DAYS: DmarcDays[] = [7, 30, 90, 180];
const pct = (a: number, b: number) => (b > 0 ? (a / b) * 100 : null);
const num = (x: number) => x.toLocaleString(intlLocale());

/** Admin- of klant-API; de domeinprocedures hebben dezelfde vorm (de klant geeft altijd een domainId). */
function useDmarcApi() {
  const { isAdmin } = useMailScope();
  return isAdmin ? trpc.mail.dmarc : (trpc.myMail.dmarc as unknown as typeof trpc.mail.dmarc);
}

function PeriodPicker({ value, onChange }: { value: DmarcDays; onChange: (d: DmarcDays) => void }) {
  const t = useT().dmarc;
  return (
    <div role="group" aria-label={t.period} className="inline-flex rounded-lg border border-border bg-muted/40 p-0.5">
      {DAYS.map((d) => (
        <button
          key={d}
          type="button"
          aria-pressed={value === d}
          onClick={() => onChange(d)}
          className={cn("min-h-9 rounded-md px-3 text-sm outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring/50", value === d ? "bg-card font-medium text-foreground shadow-sm" : "text-muted-foreground hover:text-foreground")}
          data-testid={`dmarc-days-${d}`}
        >
          {t.periodDays(d)}
        </button>
      ))}
    </div>
  );
}

function Kpi({ label, value, sub, ratio, tone }: { label: string; value: string; sub?: string; ratio?: number | null; tone?: "success" | "warning" | "destructive" }) {
  return (
    <div className="bg-card px-5 py-4">
      <dt className="text-xs text-muted-foreground">{label}</dt>
      <dd className="mt-1">
        <span className={cn("text-2xl font-semibold tabular-nums", tone === "destructive" && "text-destructive", tone === "warning" && "text-warning")}>{value}</span>
        {sub && <span className="ml-2 text-xs text-muted-foreground">{sub}</span>}
        {ratio != null && (
          <span aria-hidden className="mt-2 block h-1.5 overflow-hidden rounded-full bg-muted">
            <span className={cn("block h-full rounded-full", tone === "destructive" ? "bg-destructive" : tone === "warning" ? "bg-warning" : "bg-success")} style={{ width: `${Math.min(100, ratio)}%` }} />
          </span>
        )}
      </dd>
    </div>
  );
}

const toneOf = (p: number | null): "success" | "warning" | "destructive" | undefined => (p === null ? undefined : p >= 98 ? "success" : p >= 90 ? "warning" : "destructive");

function Kpis({ o }: { o: DmarcOverview }) {
  const t = useT().dmarc.kpi;
  const m = o.totals.messages;
  const pass = pct(o.totals.passed, m);
  return (
    <dl className="grid grid-cols-2 gap-px overflow-hidden rounded-2xl border border-border bg-border lg:grid-cols-4" data-testid="dmarc-kpis">
      <Kpi label={t.messages} value={num(m)} sub={`${num(o.totals.reports)} ${t.reports.toLowerCase()}`} />
      <Kpi label={t.pass} value={formatPct(pass)} sub={t.ofMessages(o.totals.passed)} ratio={pass} tone={toneOf(pass)} />
      <Kpi label={t.dkim} value={formatPct(pct(o.totals.dkimAligned, m))} sub={t.ofMessages(o.totals.dkimAligned)} ratio={pct(o.totals.dkimAligned, m)} tone={toneOf(pct(o.totals.dkimAligned, m))} />
      <Kpi label={t.spf} value={formatPct(pct(o.totals.spfAligned, m))} sub={t.ofMessages(o.totals.spfAligned)} ratio={pct(o.totals.spfAligned, m)} tone={toneOf(pct(o.totals.spfAligned, m))} />
    </dl>
  );
}

const dayLabel = (iso: string, long = false) => new Date(`${iso}T12:00:00Z`).toLocaleDateString(intlLocale(), long ? { dateStyle: "medium", timeZone: "UTC" } : { day: "numeric", month: "short", timeZone: "UTC" });

/** Gestapelde staven per dag: geslaagd (onder) en mislukt (boven). */
export function DmarcChart({ o }: { o: DmarcOverview }) {
  const t = useT().dmarc.chart;
  const [table, setTable] = useState(false);
  const peak = Math.max(1, ...o.series.map((d) => d.passed + d.failed));
  const empty = o.totals.messages === 0;
  const ticks = [0, Math.floor((o.series.length - 1) / 2), o.series.length - 1];
  return (
    <Card data-testid="dmarc-chart">
      <CardHeader className="flex-row flex-wrap items-center justify-between gap-2">
        <CardTitle>{t.title}</CardTitle>
        <div className="flex items-center gap-4 text-xs text-muted-foreground" aria-hidden>
          <span className="flex items-center gap-1.5">
            <span className="size-2.5 rounded-sm bg-success" /> {t.passed}
          </span>
          <span className="flex items-center gap-1.5">
            <span className="size-2.5 rounded-sm bg-destructive [background-image:repeating-linear-gradient(45deg,transparent_0_2px,rgb(255_255_255/.35)_2px_4px)]" /> {t.failed}
          </span>
        </div>
      </CardHeader>
      <CardContent>
        {empty ? (
          <p className="py-10 text-center text-sm text-muted-foreground">{t.empty}</p>
        ) : (
          <>
            <div role="img" aria-label={t.label(o.totals.passed, o.totals.failed, o.days)} className="relative flex h-44 items-end gap-px border-b border-border">
              {[0.5, 1].map((f) => (
                <div key={f} aria-hidden className="pointer-events-none absolute inset-x-0 border-t border-dashed border-border" style={{ bottom: `${f * 100}%` }}>
                  <span className="absolute left-0 top-0.5 text-[10px] leading-none tabular-nums text-muted-foreground">{num(Math.round(peak * f))}</span>
                </div>
              ))}
              {o.series.map((d) => {
                const total = d.passed + d.failed;
                return (
                  <div key={d.date} className="group relative flex h-full min-w-0 flex-1 flex-col justify-end" title={`${dayLabel(d.date, true)}: ${num(d.passed)} ${t.passed.toLowerCase()}, ${num(d.failed)} ${t.failed.toLowerCase()}`}>
                    <div className="w-full rounded-t-[2px] bg-destructive [background-image:repeating-linear-gradient(45deg,transparent_0_2px,rgb(255_255_255/.35)_2px_4px)]" style={{ height: `${(d.failed / peak) * 100}%` }} />
                    <div className={cn("w-full bg-success/85 group-hover:bg-success", d.failed === 0 && "rounded-t-[2px]")} style={{ height: `${(d.passed / peak) * 100}%` }} />
                    {total === 0 && <div className="h-px w-full bg-border" />}
                  </div>
                );
              })}
            </div>
            <div aria-hidden className="relative mt-1.5 h-4 text-[10px] tabular-nums text-muted-foreground">
              {ticks.map((i, k) => (
                <span key={k} className={cn("absolute whitespace-nowrap", k === 1 && "-translate-x-1/2", k === 2 && "-translate-x-full")} style={{ left: k === 0 ? 0 : k === 2 ? "100%" : `${((i + 0.5) / o.series.length) * 100}%` }}>
                  {o.series[i] ? dayLabel(o.series[i]!.date) : ""}
                </span>
              ))}
            </div>
            <button type="button" className="mt-3 text-xs text-muted-foreground underline-offset-2 hover:text-foreground hover:underline" aria-expanded={table} onClick={() => setTable((v) => !v)}>
              {t.showTable}
            </button>
            {table && (
              <div className="mt-2 max-h-64 overflow-y-auto">
                <Table>
                  <thead>
                    <tr>
                      <th className="text-left">{t.date}</th>
                      <th className="text-right">{t.passed}</th>
                      <th className="text-right">{t.failed}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {o.series.filter((d) => d.passed + d.failed > 0).map((d) => (
                      <tr key={d.date}>
                        <td>{dayLabel(d.date, true)}</td>
                        <td className="text-right tabular-nums">{num(d.passed)}</td>
                        <td className="text-right tabular-nums">{num(d.failed)}</td>
                      </tr>
                    ))}
                  </tbody>
                </Table>
              </div>
            )}
          </>
        )}
      </CardContent>
    </Card>
  );
}

function AlignedBadge({ ok }: { ok: boolean }) {
  const t = useT().dmarc;
  return ok ? (
    <Badge variant="success">
      <CheckCircle2 /> {t.aligned}
    </Badge>
  ) : (
    <Badge variant="destructive">
      <AlertTriangle /> {t.notAligned}
    </Badge>
  );
}

function MiniBar({ passed, total }: { passed: number; total: number }) {
  const p = total > 0 ? (passed / total) * 100 : 0;
  return (
    <span aria-hidden className="block h-1.5 w-full min-w-16 overflow-hidden rounded-full bg-destructive/70">
      <span className="block h-full bg-success" style={{ width: `${p}%` }} />
    </span>
  );
}

function Sources({ o }: { o: DmarcOverview }) {
  const t = useT().dmarc.sources;
  return (
    <Card data-testid="dmarc-sources">
      <CardHeader>
        <CardTitle>{t.title}</CardTitle>
      </CardHeader>
      <CardContent>
        {o.sources.length === 0 ? (
          <p className="text-sm text-muted-foreground">{t.empty}</p>
        ) : (
          <Table>
            <thead>
              <tr>
                <th className="text-left">{t.ip}</th>
                <th className="text-right">{t.messages}</th>
                <th className="text-left">{t.pass}</th>
                <th className="text-right">{t.dkim}</th>
                <th className="text-right">{t.spf}</th>
              </tr>
            </thead>
            <tbody>
              {o.sources.map((s) => (
                <tr key={s.ip}>
                  <td className="font-mono text-xs">{s.ip}</td>
                  <td className="text-right tabular-nums">{num(s.messages)}</td>
                  <td>
                    <div className="flex items-center gap-2">
                      <MiniBar passed={s.passed} total={s.messages} />
                      <span className={cn("text-xs tabular-nums", s.failed > 0 && "text-destructive")}>{formatPct(pct(s.passed, s.messages))}</span>
                    </div>
                  </td>
                  <td className="text-right tabular-nums">{formatPct(pct(s.dkimAligned, s.messages))}</td>
                  <td className="text-right tabular-nums">{formatPct(pct(s.spfAligned, s.messages))}</td>
                </tr>
              ))}
            </tbody>
          </Table>
        )}
      </CardContent>
    </Card>
  );
}

function Reporters({ o }: { o: DmarcOverview }) {
  const t = useT().dmarc.reporters;
  return (
    <Card data-testid="dmarc-reporters">
      <CardHeader>
        <CardTitle>{t.title}</CardTitle>
      </CardHeader>
      <CardContent>
        {o.reporters.length === 0 ? (
          <p className="text-sm text-muted-foreground">{t.empty}</p>
        ) : (
          <Table>
            <thead>
              <tr>
                <th className="text-left">{t.org}</th>
                <th className="text-right">{t.reports}</th>
                <th className="text-right">{t.messages}</th>
              </tr>
            </thead>
            <tbody>
              {o.reporters.map((r) => (
                <tr key={r.orgName}>
                  <td className="max-w-48 truncate">{r.orgName}</td>
                  <td className="text-right tabular-nums">{num(r.reports)}</td>
                  <td className="text-right tabular-nums">{num(r.messages)}</td>
                </tr>
              ))}
            </tbody>
          </Table>
        )}
      </CardContent>
    </Card>
  );
}

function AdviceItem({ a }: { a: DmarcAdvice }) {
  const t = useT().dmarc.advice;
  const p = a.params;
  const text = (() => {
    switch (a.id) {
      case "fix_sources":
        return t.fix_sources.text(p.messages ?? 0);
      case "forwarding":
        return t.forwarding.text(p.messages ?? 0);
      case "to_quarantine":
        return t.to_quarantine.text(p.passPct ?? 0);
      case "to_reject":
        return t.to_reject.text(p.passPct ?? 0);
      case "keep_policy":
        return t.keep_policy.text(p.passPct ?? 0);
      case "pct_partial":
        return t.pct_partial.text(p.pct ?? 0);
      case "all_good":
        return t.all_good.text(p.passPct ?? 0);
      default:
        return t[a.id].text;
    }
  })();
  const Icon = a.level === "warning" ? AlertTriangle : a.level === "ok" ? ShieldCheck : Info;
  return (
    <li className={cn("flex gap-3 rounded-xl border p-4", a.level === "warning" ? "border-warning/40 bg-warning/5" : a.level === "ok" ? "border-success/40 bg-success/5" : "border-border")} data-testid={`dmarc-advice-${a.id}`}>
      <Icon className={cn("mt-0.5 size-5 shrink-0", a.level === "warning" ? "text-warning" : a.level === "ok" ? "text-success" : "text-info")} aria-hidden />
      <div className="min-w-0 flex-1 space-y-2">
        <p className="font-medium">{t[a.id].title}</p>
        <p className="text-sm text-muted-foreground">{text}</p>
        {p.ips && p.ips.length > 0 && (
          <ul className="flex flex-wrap gap-1.5">
            {p.ips.map((ip) => (
              <li key={ip}>
                <code className="rounded-md bg-muted px-1.5 py-0.5 font-mono text-xs">{ip}</code>
              </li>
            ))}
          </ul>
        )}
        {p.record && <CopyValue value={p.record} label={t[a.id].title} />}
      </div>
    </li>
  );
}

function AdviceList({ o }: { o: DmarcOverview }) {
  const t = useT().dmarc;
  if (!o.domain) return null;
  return (
    <Card data-testid="dmarc-advice">
      <CardHeader>
        <CardTitle>{t.advice.title}</CardTitle>
      </CardHeader>
      <CardContent className="space-y-4">
        <ul className="space-y-3">
          {o.advice.map((a) => (
            <AdviceItem key={a.id} a={a} />
          ))}
        </ul>
        {o.record && (
          <div className="rounded-xl bg-muted/40 p-4">
            <p className="text-sm font-medium">{t.record.title}</p>
            <p className="mb-3 text-sm text-muted-foreground">{t.record.text}</p>
            <dl className="grid gap-3 sm:grid-cols-[auto_1fr] sm:items-center">
              <dt className="text-xs text-muted-foreground">{t.record.name}</dt>
              <dd>
                <CopyValue value={o.record.name} label={t.record.name} />
              </dd>
              <dt className="text-xs text-muted-foreground">{t.record.value}</dt>
              <dd>
                <CopyValue value={o.record.value} label={t.record.value} />
              </dd>
            </dl>
          </div>
        )}
      </CardContent>
    </Card>
  );
}

const policyText = (p: DmarcPolicy, t: ReturnType<typeof useT>["dmarc"]) => t.policies[p];

function ReportDetailDialog({ id, onClose }: { id: number; onClose: () => void }) {
  const t = useT().dmarc;
  const api = useDmarcApi();
  const q = api.report.useQuery({ id }, { retry: false });
  const r = q.data;
  return (
    <Dialog open onOpenChange={(v) => !v && onClose()}>
      <DialogContent className="sm:max-w-4xl" closeLabel={t.detail.close}>
        <DialogTitle className="pr-10 text-lg font-semibold">{r ? t.detail.title(r.orgName) : t.reports.title}</DialogTitle>
        <DialogDescription className="text-sm text-muted-foreground">{r ? `${r.domain} · ${formatDate(r.beginAt)} – ${formatDate(r.endAt)}` : ""}</DialogDescription>
        {q.error && <p className="mt-4 text-sm text-destructive">{errorText(q.error)}</p>}
        {!r && !q.error && <Skeleton className="mt-4 h-48" />}
        {r && (
          <div className="mt-4 space-y-4" data-testid="dmarc-report-detail">
            <dl className="grid gap-3 text-sm sm:grid-cols-3">
              <div>
                <dt className="text-xs text-muted-foreground">{t.detail.reportId}</dt>
                <dd className="break-all font-mono text-xs">{r.reportId}</dd>
              </div>
              <div>
                <dt className="text-xs text-muted-foreground">{t.detail.policy}</dt>
                <dd>
                  p={r.policyP}
                  {r.policySp ? `; sp=${r.policySp}` : ""}
                  {r.policyPct !== null ? `; pct=${r.policyPct}` : ""}
                  {r.policyAdkim ? `; adkim=${r.policyAdkim}` : ""}
                  {r.policyAspf ? `; aspf=${r.policyAspf}` : ""}
                </dd>
              </div>
              <div>
                <dt className="text-xs text-muted-foreground">{t.detail.received}</dt>
                <dd>{formatDate(r.receivedAt)}</dd>
              </div>
            </dl>
            {r.errors.length > 0 && (
              <div className="rounded-lg border border-warning/40 bg-warning/5 p-3 text-sm">
                <p className="font-medium">{t.detail.errors}</p>
                <ul className="list-disc pl-5">
                  {r.errors.map((e, i) => (
                    <li key={i}>{e}</li>
                  ))}
                </ul>
              </div>
            )}
            <div>
              <h3 className="mb-2 text-sm font-medium">{t.detail.records}</h3>
              <Table>
                <thead>
                  <tr>
                    <th className="text-left">{t.detail.ip}</th>
                    <th className="text-right">{t.detail.count}</th>
                    <th className="text-left">{t.detail.dkim}</th>
                    <th className="text-left">{t.detail.spf}</th>
                    <th className="text-left">{t.detail.disposition}</th>
                    <th className="text-left">{t.detail.envelopeFrom}</th>
                  </tr>
                </thead>
                <tbody>
                  {r.records.map((x, i) => (
                    <tr key={i}>
                      <td className="font-mono text-xs">{x.sourceIp}</td>
                      <td className="text-right tabular-nums">{num(x.count)}</td>
                      <td>
                        <AlignedBadge ok={x.dkimAligned} />
                        {x.dkimDomain && (
                          <span className="ml-1 text-xs text-muted-foreground">
                            {x.dkimDomain}
                            {x.dkimSelector ? ` (${x.dkimSelector})` : ""}: {x.dkimResult ?? "–"}
                          </span>
                        )}
                      </td>
                      <td>
                        <AlignedBadge ok={x.spfAligned} />
                        {x.spfDomain && (
                          <span className="ml-1 text-xs text-muted-foreground">
                            {x.spfDomain}: {x.spfResult ?? "–"}
                          </span>
                        )}
                      </td>
                      <td>
                        {x.disposition}
                        {x.reasons.length > 0 && <span className="block text-xs text-muted-foreground">{x.reasons.join(", ")}</span>}
                      </td>
                      <td className="text-xs">{x.envelopeFrom ?? "–"}</td>
                    </tr>
                  ))}
                </tbody>
              </Table>
              {r.recordsTruncated && <p className="mt-2 text-xs text-muted-foreground">{t.detail.truncated}</p>}
            </div>
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}

function ReportList({ domainId, days, showDomain }: { domainId: number | null; days: DmarcDays; showDomain: boolean }) {
  const t = useT().dmarc;
  const api = useDmarcApi();
  const [open, setOpen] = useState<number | null>(null);
  const q = api.reports.useInfiniteQuery({ domainId, days, limit: 25 }, { getNextPageParam: (p) => p.nextCursor ?? undefined });
  const items: DmarcReportSummary[] = q.data?.pages.flatMap((p) => p.items) ?? [];
  return (
    <Card data-testid="dmarc-reports">
      <CardHeader>
        <CardTitle>{t.reports.title}</CardTitle>
      </CardHeader>
      <CardContent>
        {q.error && <QueryError error={q.error} />}
        {!q.data && !q.error && <Skeleton className="h-40" />}
        {q.data && items.length === 0 && <p className="text-sm text-muted-foreground">{t.reports.empty}</p>}
        {items.length > 0 && (
          <Table>
            <thead>
              <tr>
                <th className="text-left">{t.reports.reporter}</th>
                {showDomain && <th className="text-left">{t.reports.domain}</th>}
                <th className="text-left">{t.reports.period}</th>
                <th className="text-right">{t.reports.messages}</th>
                <th className="text-left">{t.reports.pass}</th>
                <th className="text-left">{t.reports.policy}</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {items.map((r) => (
                <tr key={r.id}>
                  <td className="max-w-48 truncate">{r.orgName}</td>
                  {showDomain && <td>{r.domain}</td>}
                  <td className="whitespace-nowrap text-xs">{dayLabel(r.beginAt.toISOString().slice(0, 10), true)}</td>
                  <td className="text-right tabular-nums">{num(r.messages)}</td>
                  <td>
                    <div className="flex items-center gap-2">
                      <MiniBar passed={r.passed} total={r.messages} />
                      <span className="text-xs tabular-nums">{formatPct(pct(r.passed, r.messages))}</span>
                    </div>
                  </td>
                  <td>
                    <Badge variant={r.policyP === "reject" ? "success" : r.policyP === "quarantine" ? "info" : "secondary"}>{policyText(r.policyP, t)}</Badge>
                  </td>
                  <td className="text-right">
                    <Button size="sm" variant="ghost" onClick={() => setOpen(r.id)} aria-label={t.reports.open(r.orgName)} data-testid="dmarc-report-open">
                      <ChevronRight />
                    </Button>
                  </td>
                </tr>
              ))}
            </tbody>
          </Table>
        )}
        {q.hasNextPage && (
          <Button variant="outline" className="mt-4" onClick={() => void q.fetchNextPage()} disabled={q.isFetchingNextPage}>
            {t.reports.more}
          </Button>
        )}
      </CardContent>
      {open !== null && <ReportDetailDialog id={open} onClose={() => setOpen(null)} />}
    </Card>
  );
}

/** Het hele dashboard. `domainId: null` = alle domeinen (alleen admin). */
export function DmarcDashboard({ domainId, toolbar }: { domainId: number | null; toolbar?: React.ReactNode }) {
  const t = useT().dmarc;
  const api = useDmarcApi();
  const [days, setDays] = useState<DmarcDays>(30);
  const q = api.overview.useQuery({ domainId, days }, { placeholderData: (prev) => prev });
  const o = q.data;
  return (
    <div className="space-y-5" data-testid="dmarc-dashboard">
      <div className="flex flex-wrap items-center gap-3">
        <PeriodPicker value={days} onChange={setDays} />
        {toolbar}
        {o && (
          <p className="text-sm text-muted-foreground sm:ml-auto">
            {o.lastReceivedAt ? (
              <>
                {t.lastReceived}: <RelativeTime date={o.lastReceivedAt} />
              </>
            ) : (
              t.never
            )}
            {o.reportAddress && (
              <>
                {" · "}
                {t.reportAddress}: <code className="font-mono text-xs">{o.reportAddress}</code>
              </>
            )}
          </p>
        )}
      </div>
      {q.error && <QueryError error={q.error} />}
      {!o && !q.error && (
        <div className="space-y-4" aria-busy>
          <Skeleton className="h-24 rounded-2xl" />
          <Skeleton className="h-60 rounded-2xl" />
        </div>
      )}
      {o && (
        <>
          <Kpis o={o} />
          <AdviceList o={o} />
          <DmarcChart o={o} />
          <div className="grid gap-5 xl:grid-cols-2">
            <Sources o={o} />
            <Reporters o={o} />
          </div>
          <ReportList domainId={domainId} days={days} showDomain={domainId === null} />
        </>
      )}
    </div>
  );
}

/** Admin: autorisatierecords `<domein>._report._dmarc.<MAIL_HOSTNAME>` (RFC 7489 §7.1). */
export function DmarcAuthorizations({ mailHostname }: { mailHostname: string | null }) {
  const t = useT().dmarc.auth;
  const q = trpc.mail.dmarc.authorizations.useQuery(undefined, { enabled: !!mailHostname });
  if (!mailHostname) return null;
  const rows = q.data ?? [];
  const needed = rows.filter((r) => r.needed);
  return (
    <Card data-testid="dmarc-authorizations">
      <CardHeader className="flex-row flex-wrap items-start justify-between gap-2">
        <div>
          <CardTitle>{t.title}</CardTitle>
          <CardDescription>{t.text(mailHostname)}</CardDescription>
        </div>
        <Button variant="outline" size="sm" onClick={() => void q.refetch()} disabled={q.isFetching}>
          <RefreshCw className={cn(q.isFetching && "animate-spin")} /> {t.check}
        </Button>
      </CardHeader>
      <CardContent>
        {q.error && <QueryError error={q.error} />}
        {!q.data && !q.error && <Skeleton className="h-24" />}
        {q.data && rows.length === 0 && <p className="text-sm text-muted-foreground">{t.empty}</p>}
        {rows.length > 0 && (
          <Table>
            <thead>
              <tr>
                <th className="text-left">{t.domain}</th>
                <th className="text-left">{t.name}</th>
                <th className="text-left">{t.value}</th>
                <th className="text-left">{t.status}</th>
              </tr>
            </thead>
            <tbody>
              {[...needed, ...rows.filter((r) => !r.needed)].map((r) => (
                <tr key={r.domainId}>
                  <td>{r.domain}</td>
                  <td>{r.needed ? <CopyValue value={r.name} label={t.name} /> : <span className="text-muted-foreground">–</span>}</td>
                  <td>{r.needed ? <code className="font-mono text-xs">{r.value}</code> : <span className="text-muted-foreground">–</span>}</td>
                  <td>
                    {!r.needed ? (
                      <Badge variant="secondary">{t.notNeeded}</Badge>
                    ) : r.status === "ok" ? (
                      <Badge variant="success">
                        <CheckCircle2 /> {t.ok}
                      </Badge>
                    ) : (
                      <Badge variant="warning">
                        <AlertTriangle /> {t.missing}
                      </Badge>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </Table>
        )}
      </CardContent>
    </Card>
  );
}

/** Admin > Mail > DMARC: alle domeinen of één, "nu ophalen" en de autorisaties. */
export function AdminDmarcView() {
  const t = useT().dmarc;
  const status = trpc.mail.status.useQuery();
  const domains = trpc.mail.domains.list.useQuery();
  const utils = trpc.useUtils();
  const [domainId, setDomainId] = useState<number | null>(null);
  const fetchNow = trpc.mail.dmarc.fetchNow.useMutation({ onSuccess: () => void utils.mail.dmarc.invalidate() });
  const host = status.data?.mailHostname ?? null;
  if (status.data && !status.data.configured) return <p className="text-sm text-muted-foreground">{t.notConfigured}</p>;
  return (
    <div className="space-y-5">
      <DmarcDashboard
        key={domainId ?? "all"}
        domainId={domainId}
        toolbar={
          <>
            <div className="flex items-center gap-2">
              <Label htmlFor="dmarc-domain" className="text-sm">
                {t.domainLabel}
              </Label>
              <Select id="dmarc-domain" className="w-auto min-w-48" value={domainId ?? ""} onChange={(e) => setDomainId(e.target.value ? Number(e.target.value) : null)} data-testid="dmarc-domain">
                <option value="">{t.allDomains}</option>
                {(domains.data ?? [])
                  .filter((d) => d.verifiedAt)
                  .map((d) => (
                    <option key={d.id} value={d.id}>
                      {d.domain}
                    </option>
                  ))}
              </Select>
            </div>
            <Button variant="outline" onClick={() => fetchNow.mutate()} disabled={fetchNow.isPending} data-testid="dmarc-fetch">
              <RefreshCw className={cn(fetchNow.isPending && "animate-spin")} /> {fetchNow.isPending ? t.fetching : t.fetchNow}
            </Button>
            {fetchNow.data && (
              <span role="status" className="text-sm text-muted-foreground">
                {t.fetched(fetchNow.data)}
              </span>
            )}
            {fetchNow.error && (
              <span role="alert" className="text-sm text-destructive">
                {errorText(fetchNow.error)}
              </span>
            )}
          </>
        }
      />
      <DmarcAuthorizations mailHostname={host} />
    </div>
  );
}
