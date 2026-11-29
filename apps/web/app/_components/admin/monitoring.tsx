"use client";
import { Gauge, KeyRound } from "lucide-react";
import Link from "next/link";
import { Fragment, useEffect, useState } from "react";
import type { MonitoringOverview, MonitoringRange } from "@panel/api";
import { trpc } from "@/lib/trpc";
import { CopyButton } from "@/app/_components/copy-button";
import { QueryError } from "@/app/_components/query-error";
import { niceCeil } from "@/app/_components/stats/chart-math";
import { ChartCard, dateFmt } from "@/app/_components/stats/stats-view";
import { SeriesSwatch, UsageChart, type ChartSeries } from "@/app/_components/stats/usage-chart";
import { Badge } from "@/app/_components/ui/badge";
import { Button } from "@/app/_components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/app/_components/ui/card";
import { Checkbox } from "@/app/_components/ui/checkbox";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/app/_components/ui/dialog";
import { EmptyState } from "@/app/_components/ui/empty-state";
import { Skeleton } from "@/app/_components/ui/skeleton";
import { Spinner } from "@/app/_components/ui/spinner";
import { errorText } from "@/app/_lib/errors";
import { formatDate, formatPct, statusLabel } from "@/app/_lib/format";
import { useT } from "@/app/_lib/i18n";
import { cn } from "@/lib/utils";

const RANGES: MonitoringRange[] = ["6h", "24h", "7d", "14d"];
const RANGE_KEY = "panel_monitoring_range";

/** Beheer > Monitoring: cijfers nu, grafieken over tijd en het Prometheus-endpoint. */
export function MonitoringView() {
  const t = useT().obs;
  const [range, setRange] = useState<MonitoringRange>("24h");
  useEffect(() => {
    try {
      const v = localStorage.getItem(RANGE_KEY) as MonitoringRange | null;
      if (v && RANGES.includes(v)) setRange(v);
    } catch {
      /* alleen een gemak */
    }
  }, []);
  const pick = (r: MonitoringRange) => {
    setRange(r);
    try {
      localStorage.setItem(RANGE_KEY, r);
    } catch {
      /* alleen een gemak */
    }
  };
  const q = trpc.admin.monitoring.overview.useQuery({ range }, { refetchInterval: 60_000, placeholderData: (p) => p });
  return (
    <div className="space-y-6" data-testid="monitoring">
      <div role="group" aria-label={t.range.label} className="inline-flex rounded-lg border border-input bg-card/40 p-0.5" data-testid="monitoring-range">
        {RANGES.map((r) => (
          <button key={r} type="button" aria-pressed={range === r} onClick={() => pick(r)} className={cn("h-10 rounded-md px-3 text-sm font-medium transition-colors md:h-8", range === r ? "bg-primary text-primary-foreground" : "text-muted-foreground hover:text-foreground")}>
            {t.range[r]}
          </button>
        ))}
      </div>
      {q.error ? <QueryError error={q.error} /> : !q.data ? <Skeleton className="h-96 rounded-2xl" /> : <Overview data={q.data} stale={q.isPlaceholderData} />}
      <MetricsSettingsCard />
    </div>
  );
}

function Tile({ label, value, tone, href, sub }: { label: string; value: string; tone?: "bad" | "warn" | "ok"; href?: string; sub?: string }) {
  const body = (
    <Card className={cn("h-full p-4", href && "transition-colors hover:border-primary/50")}>
      <div className="text-xs text-muted-foreground">{label}</div>
      <div className={cn("mt-1 text-xl font-semibold tabular-nums", tone === "bad" && "text-destructive", tone === "warn" && "text-warning", tone === "ok" && "text-success")}>{value}</div>
      {sub && <div className="mt-0.5 text-xs text-muted-foreground">{sub}</div>}
    </Card>
  );
  return href ? (
    <Link href={href} className="block rounded-2xl focus-visible:outline-2 focus-visible:outline-ring">
      {body}
    </Link>
  ) : (
    body
  );
}

function Overview({ data, stale }: { data: MonitoringOverview; stale: boolean }) {
  const t = useT();
  const m = t.obs.mon;
  const n = data.now;
  const num = (v: number | null) => (v === null ? m.none : v.toLocaleString());
  const [hover, setHover] = useState<number | null>(null);
  const h = data.history;
  const long = h.stepSeconds >= 3600;
  const fmt = {
    tick: long ? dateFmt({ day: "numeric", month: "short" }) : dateFmt({ hour: "2-digit", minute: "2-digit" }),
    title: dateFmt({ weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" }),
  };
  const s = (k: string) => h.series[k] ?? h.times.map(() => null);
  const peak = (...vals: (number | null)[][]) => Math.max(0, ...vals.flat().filter((x): x is number => x !== null));
  const common = { times: h.times, hover, onHover: setHover, formatTick: fmt.tick, tooltipTitle: fmt.title, noDataLabel: m.noData };
  const empty = Object.values(h.series).every((v) => v.every((x) => x === null));
  const chart = (title: string, value: string, series: ChartSeries[], format: (v: number) => string, yMax?: number) => (
    <ChartCard
      title={title}
      value={series.length > 1 ? <Legends series={series} /> : value}
      summary=""
    >
      <UsageChart {...common} label={title} series={series} yMax={yMax ?? niceCeil(peak(...series.map((x) => x.values)) * 1.15 || 1, 1)} format={format} />
    </ChartCard>
  );
  const statuses = Object.entries(n.serversByStatus).filter(([, c]) => c > 0);
  return (
    <div className={cn("space-y-6 transition-opacity", stale && "opacity-60")}>
      <section aria-labelledby="mon-now" className="space-y-3">
        <h2 id="mon-now" className="text-sm font-medium text-muted-foreground">
          {m.now}
        </h2>
        <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-4 xl:grid-cols-6" data-testid="monitoring-tiles">
          <Tile label={m.sessions} value={num(n.activeSessions)} />
          <Tile label={m.realtime} value={num(n.realtimeConnections)} />
          <Tile label={m.requests} value={num(n.requestsPerMinute === null ? null : Math.round(n.requestsPerMinute))} />
          <Tile label={m.errors5xx} value={num(n.errorsPerMinute)} tone={n.errorsPerMinute > 0 ? "bad" : undefined} />
          <Tile label={m.p95} value={n.p95Ms === null ? m.none : m.ms(n.p95Ms)} tone={(n.p95Ms ?? 0) > 1000 ? "warn" : undefined} />
          <Tile label={m.schedulerLag} value={n.schedulerLagSeconds === null ? m.none : m.seconds(n.schedulerLagSeconds)} tone={n.schedulesOverdue > 0 || (n.schedulerLagSeconds ?? 0) > 30 ? "warn" : undefined} sub={n.schedulesOverdue ? m.overdue(n.schedulesOverdue) : undefined} />
          <Tile label={m.openErrors} value={num(n.openErrors)} tone={n.openErrors ? "bad" : "ok"} href="/admin/errors" />
          <Tile label={m.uptimeDown} value={num(n.uptimeDown)} tone={n.uptimeDown ? "bad" : "ok"} />
          <Tile label={m.backupsFailed} value={num(n.backupsFailed24h)} tone={n.backupsFailed24h ? "bad" : undefined} />
          <Tile label={m.verifyFailed} value={num(n.verifyFailed7d)} tone={n.verifyFailed7d ? "bad" : undefined} />
          <Tile label={m.outbox} value={num(n.outboxPending)} tone={n.outboxPending > 20 ? "warn" : undefined} />
          <Tile label={m.mailQueue} value={num(n.mailQueue)} sub={`${m.quarantine}: ${n.mailQuarantine} · ${m.limitHits}: ${n.mailLimitHits24h}`} />
        </div>
        <div className="flex flex-wrap items-center gap-2 text-sm" aria-label={m.servers}>
          <span className="text-muted-foreground">{m.servers}:</span>
          {statuses.length ? (
            statuses.map(([st, c]) => (
              <Badge key={st} variant={st === "online" ? "success" : st === "unknown" || st === "install_failed" || st === "disk_exceeded" ? "destructive" : "secondary"}>
                {statusLabel(st as Parameters<typeof statusLabel>[0])}: {c}
              </Badge>
            ))
          ) : (
            <span>{m.none}</span>
          )}
        </div>
      </section>

      <section aria-labelledby="mon-nodes" className="space-y-3">
        <h2 id="mon-nodes" className="text-sm font-medium text-muted-foreground">
          {m.nodes}
        </h2>
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
          {data.nodes.map((nd) => (
            <Card key={nd.id} className="p-4" data-testid="monitoring-node">
              <div className="flex items-center justify-between gap-2">
                <Link href={`/admin/nodes/${nd.id}`} className="truncate font-medium hover:underline">
                  {nd.name}
                </Link>
                <Badge variant={nd.online ? "success" : "destructive"}>{nd.online ? m.nodeOnline : m.nodeOffline}</Badge>
              </div>
              <dl className="mt-3 grid grid-cols-3 gap-2 text-sm">
                {(
                  [
                    [m.nodeCpu, nd.cpuPct],
                    [m.nodeRam, nd.ramPct],
                    [m.nodeDisk, nd.diskPct],
                  ] as const
                ).map(([k, v]) => (
                  <div key={k}>
                    <dt className="text-xs text-muted-foreground">{k}</dt>
                    <dd className={cn("font-semibold tabular-nums", (v ?? 0) >= 90 && "text-destructive", (v ?? 0) >= 75 && (v ?? 0) < 90 && "text-warning")}>{v === null ? m.none : formatPct(v)}</dd>
                  </div>
                ))}
              </dl>
            </Card>
          ))}
        </div>
      </section>

      <section aria-labelledby="mon-charts" className="space-y-3">
        <h2 id="mon-charts" className="text-sm font-medium text-muted-foreground">
          {m.charts}
        </h2>
        {empty ? (
          <Card>
            <EmptyState icon={Gauge} title={m.noData}>
              {m.noDataText}
            </EmptyState>
          </Card>
        ) : (
          <div className="grid gap-4 lg:grid-cols-2">
            {chart(m.chartRequests, "", [
              { key: "req", label: m.chartRequestsSeries, color: "var(--primary)", values: s("trpc.requests") },
              { key: "err", label: m.chartErrorsSeries, color: "var(--destructive)", values: s("trpc.errors"), dashed: true },
            ], m.perMin)}
            {chart(m.chartP95, last(s("trpc.p95"), m.ms) ?? m.none, [{ key: "p95", label: m.chartP95, color: "var(--primary)", values: s("trpc.p95") }], m.ms)}
            {chart(m.chartUsers, "", [
              { key: "sess", label: m.sessions, color: "var(--primary)", values: s("sessions") },
              { key: "rt", label: m.realtime, color: "var(--chart-2)", values: s("realtime"), dashed: true },
            ], (v) => Math.round(v).toLocaleString())}
            {chart(m.chartServers, "", [
              { key: "on", label: m.chartServers, color: "var(--primary)", values: s("servers.online") },
              { key: "tot", label: m.chartServersTotal, color: "var(--chart-2)", values: s("servers.total"), dashed: true },
            ], (v) => Math.round(v).toLocaleString())}
            {chart(m.chartQueue, "", [
              { key: "ob", label: m.chartOutbox, color: "var(--primary)", values: s("outbox.pending") },
              { key: "mq", label: m.chartMail, color: "var(--chart-2)", values: s("mail.queue"), dashed: true },
            ], (v) => Math.round(v).toLocaleString())}
            {chart(m.schedulerLag, last(s("scheduler.lag"), m.seconds) ?? m.none, [{ key: "lag", label: m.schedulerLag, color: "var(--primary)", values: s("scheduler.lag") }], m.seconds)}
            {data.nodes.map((nd) => (
              <Fragment key={nd.id}>
              {chart(m.nodeChart(nd.name), "", [
                { key: "cpu", label: m.nodeCpu, color: "var(--primary)", values: s(`node.${nd.id}.cpu`) },
                { key: "ram", label: m.nodeRam, color: "var(--chart-2)", values: s(`node.${nd.id}.ram`), dashed: true },
                { key: "disk", label: m.nodeDisk, color: "var(--muted-foreground)", values: s(`node.${nd.id}.disk`) },
              ], (v) => formatPct(v), 100)}
              </Fragment>
            ))}
          </div>
        )}
      </section>

      <section aria-labelledby="mon-backups" className="space-y-3">
        <h2 id="mon-backups" className="text-sm font-medium text-muted-foreground">
          {m.backups}
        </h2>
        <Card className="overflow-x-auto">
          <table className="w-full min-w-[28rem] text-left text-sm">
            <thead className="text-xs text-muted-foreground">
              <tr>
                <th className="px-4 py-2 font-medium">{m.location}</th>
                <th className="px-4 py-2 font-medium">{m.lastSuccess}</th>
                <th className="px-4 py-2 font-medium">{m.failed24h}</th>
              </tr>
            </thead>
            <tbody>
              {data.backupLocations.length ? (
                data.backupLocations.map((b) => (
                  <tr key={b.id ?? "none"} className="border-t border-border">
                    <td className="px-4 py-2">{b.id === null ? m.defaultLocation : b.name}</td>
                    <td className="px-4 py-2 tabular-nums">{b.lastSuccessAt ? formatDate(b.lastSuccessAt) : m.never}</td>
                    <td className={cn("px-4 py-2 tabular-nums", b.failed24h > 0 && "text-destructive")}>{b.failed24h}</td>
                  </tr>
                ))
              ) : (
                <tr className="border-t border-border">
                  <td className="px-4 py-2 text-muted-foreground" colSpan={3}>
                    {m.none}
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </Card>
      </section>
    </div>
  );
}

function last(v: (number | null)[], f: (n: number) => string): string | null {
  for (let i = v.length - 1; i >= 0; i--) if (v[i] !== null) return f(v[i]!);
  return null;
}

function Legends({ series }: { series: ChartSeries[] }) {
  return (
    <span className="flex flex-wrap gap-x-3 text-sm font-normal">
      {series.map((x) => (
        <span key={x.key} className="inline-flex items-center gap-1.5">
          <SeriesSwatch color={x.color} dashed={x.dashed} />
          <span className="text-muted-foreground">{x.label}</span>
        </span>
      ))}
    </span>
  );
}

/** Instellingen van /api/metrics: aan/uit, localhost, bearer-token. */
export function MetricsSettingsCard() {
  const t = useT().obs.metrics;
  const utils = trpc.useUtils();
  const q = trpc.admin.monitoring.metricsSettings.useQuery();
  const set = (d: Awaited<ReturnType<typeof utils.admin.monitoring.metricsSettings.fetch>>) => utils.admin.monitoring.metricsSettings.setData(undefined, d);
  const save = trpc.admin.monitoring.setMetricsSettings.useMutation({ onSuccess: set });
  const clear = trpc.admin.monitoring.clearMetricsToken.useMutation({ onSuccess: set });
  const [shown, setShown] = useState<string | null>(null);
  const regen = trpc.admin.monitoring.regenerateMetricsToken.useMutation({
    onSuccess: async (r) => {
      setShown(r.token);
      await utils.admin.monitoring.metricsSettings.invalidate();
    },
  });
  const err = save.error ?? clear.error ?? regen.error;
  const origin = typeof window === "undefined" ? "https://panel.example" : window.location.origin;
  const example = `scrape_configs:\n  - job_name: panel\n    scheme: ${origin.startsWith("https") ? "https" : "http"}\n    metrics_path: /api/metrics\n    authorization:\n      credentials: <token>\n    static_configs:\n      - targets: ["${origin.replace(/^https?:\/\//, "")}"]`;
  return (
    <Card data-testid="metrics-settings">
      <CardHeader>
        <CardTitle className="flex items-center gap-2 text-base">
          <KeyRound className="size-4 text-primary" aria-hidden /> {t.title}
        </CardTitle>
        <CardDescription>{t.text}</CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        {q.error ? (
          <QueryError error={q.error} />
        ) : !q.data ? (
          <Skeleton className="h-24" />
        ) : (
          <>
            <label className="flex items-center gap-2 text-sm">
              <Checkbox role="switch" checked={q.data.enabled} disabled={save.isPending} onChange={(e) => save.mutate({ enabled: e.target.checked, allowLocal: q.data!.allowLocal })} /> {t.enabled}
            </label>
            <label className="flex items-start gap-2 text-sm">
              <Checkbox role="switch" className="mt-0.5" checked={q.data.allowLocal} disabled={save.isPending || !q.data.enabled} onChange={(e) => save.mutate({ enabled: q.data!.enabled, allowLocal: e.target.checked })} /> {t.allowLocal}
            </label>
            <div className="space-y-2">
              <div className="text-sm font-medium">{t.token}</div>
              <p className="text-sm text-muted-foreground">{q.data.tokenSet && q.data.tokenHint ? t.tokenSet(q.data.tokenHint, q.data.tokenCreatedAt ? formatDate(q.data.tokenCreatedAt) : "") : t.tokenNone}</p>
              <div className="flex flex-wrap gap-2">
                <Button size="sm" onClick={() => regen.mutate()} disabled={regen.isPending}>
                  {regen.isPending && <Spinner />} {q.data.tokenSet ? t.regenerate : t.generate}
                </Button>
                {q.data.tokenSet && (
                  <Button size="sm" variant="outline" onClick={() => clear.mutate()} disabled={clear.isPending}>
                    {t.clear}
                  </Button>
                )}
              </div>
              {q.data.tokenSet && <p className="text-xs text-muted-foreground">{t.regenerateHint}</p>}
            </div>
            <p className="text-xs text-muted-foreground">{t.nodeHint}</p>
            <details className="rounded-xl border border-border text-sm">
              <summary className="cursor-pointer select-none px-4 py-2 font-medium">{t.example}</summary>
              <pre className="overflow-x-auto border-t border-border p-4 font-mono text-xs">{example}</pre>
            </details>
            {err && <p className="text-sm text-destructive">{errorText(err)}</p>}
          </>
        )}
      </CardContent>
      <Dialog open={shown !== null} onOpenChange={(o) => !o && setShown(null)}>
        <DialogContent closeLabel={t.close}>
          <DialogTitle>{t.shownTitle}</DialogTitle>
          <DialogDescription>{t.shownText}</DialogDescription>
          <div className="flex items-center gap-1">
            <code className="min-w-0 flex-1 break-all rounded bg-muted px-2 py-1 font-mono text-sm" data-testid="metrics-token">
              {shown}
            </code>
            {shown && <CopyButton value={shown} />}
          </div>
          <Button onClick={() => setShown(null)}>{t.close}</Button>
        </DialogContent>
      </Dialog>
    </Card>
  );
}
