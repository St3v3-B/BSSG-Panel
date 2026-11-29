"use client";
import { Activity, Plus, RefreshCw } from "lucide-react";
import { useState } from "react";
import type { UptimeCheck, UptimeKind } from "@panel/api";
import { trpc } from "@/lib/trpc";
import { QueryError } from "@/app/_components/query-error";
import { Bars, pctText } from "@/app/_components/status/public-status";
import { ChartCard, dateFmt } from "@/app/_components/stats/stats-view";
import { niceCeil } from "@/app/_components/stats/chart-math";
import { UsageChart } from "@/app/_components/stats/usage-chart";
import { Badge, type BadgeVariant } from "@/app/_components/ui/badge";
import { Button } from "@/app/_components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/app/_components/ui/card";
import { Checkbox } from "@/app/_components/ui/checkbox";
import { EmptyState } from "@/app/_components/ui/empty-state";
import { Label } from "@/app/_components/ui/label";
import { Select } from "@/app/_components/ui/select";
import { Skeleton } from "@/app/_components/ui/skeleton";
import { Spinner } from "@/app/_components/ui/spinner";
import { errorText } from "@/app/_lib/errors";
import { formatDate } from "@/app/_lib/format";
import { useT } from "@/app/_lib/i18n";
import { cn } from "@/lib/utils";

const STATE_VARIANT: Record<UptimeCheck["state"], BadgeVariant> = { up: "success", down: "destructive", unknown: "secondary", paused: "secondary" };
const INTERVALS = [60, 300, 900] as const;
const THRESHOLDS = [1, 2, 3, 5, 10];

/** Tabblad "Uptime" van een server: checks van buitenaf, toevoegen en beheren. */
export function UptimePanel({ uuid }: { uuid: string }) {
  const t = useT().obs.uptime;
  const q = trpc.uptime.list.useQuery({ uuid }, { refetchInterval: 60_000 });
  const [adding, setAdding] = useState(false);
  const canManage = q.data?.some((c) => c.canManage) ?? false;
  const targets = trpc.uptime.targets.useQuery({ uuid }, { enabled: adding });
  return (
    <div className="space-y-4" data-testid="uptime-panel">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div className="min-w-0 space-y-1">
          <h2 className="text-lg font-semibold tracking-tight">{t.title}</h2>
          <p className="max-w-2xl text-sm text-muted-foreground">{t.description}</p>
        </div>
        {!adding && (q.data?.length === 0 || canManage) && (
          <Button onClick={() => setAdding(true)} data-testid="uptime-add">
            <Plus className="size-4" aria-hidden /> {t.add}
          </Button>
        )}
      </div>
      {adding && <AddCheck uuid={uuid} targets={targets.data} loading={targets.isLoading} error={targets.error} onDone={() => setAdding(false)} />}
      {q.error ? (
        <QueryError error={q.error} />
      ) : !q.data ? (
        <Skeleton className="h-40 rounded-2xl" />
      ) : q.data.length === 0 ? (
        !adding && (
          <Card>
            <EmptyState icon={Activity} title={t.emptyTitle}>
              {t.emptyText}
            </EmptyState>
          </Card>
        )
      ) : (
        <div className="space-y-3">
          {q.data.map((c) => (
            <CheckCard key={c.id} check={c} uuid={uuid} />
          ))}
        </div>
      )}
    </div>
  );
}

function AddCheck({ uuid, targets, loading, error, onDone }: { uuid: string; targets: { targets: { kind: UptimeKind; domainId: number | null; allocationId: number | null; label: string; exists: boolean }[]; probeNodes: { id: number; name: string }[] } | undefined; loading: boolean; error: unknown; onDone: () => void }) {
  const t = useT().obs.uptime;
  const utils = trpc.useUtils();
  const free = targets?.targets.filter((x) => !x.exists) ?? [];
  const [pick, setPick] = useState("0");
  const [interval, setInterval] = useState<60 | 300 | 900>(60);
  const [threshold, setThreshold] = useState(3);
  const [node, setNode] = useState("");
  const create = trpc.uptime.create.useMutation({
    onSuccess: async () => {
      await utils.uptime.list.invalidate();
      await utils.uptime.targets.invalidate({ uuid });
      onDone();
    },
  });
  const target = free[Number(pick)];
  return (
    <Card data-testid="uptime-add-form">
      <CardHeader>
        <CardTitle className="text-base">{t.adding}</CardTitle>
      </CardHeader>
      <CardContent>
        {error ? (
          <QueryError error={error} />
        ) : loading || !targets ? (
          <Skeleton className="h-24" />
        ) : !targets.targets.length ? (
          <p className="text-sm text-muted-foreground">{t.noTargets}</p>
        ) : !free.length ? (
          <p className="text-sm text-muted-foreground">{t.allChecked}</p>
        ) : (
          <form
            className="grid gap-4 sm:grid-cols-2"
            onSubmit={(e) => {
              e.preventDefault();
              if (!target) return;
              create.mutate({ uuid, kind: target.kind, domainId: target.domainId ?? undefined, allocationId: target.allocationId ?? undefined, intervalSeconds: interval, failThreshold: threshold, fromNodeId: node ? Number(node) : null });
            }}
          >
            <div className="space-y-1 sm:col-span-2">
              <Label htmlFor="uptime-target">{t.target}</Label>
              <Select id="uptime-target" value={pick} onChange={(e) => setPick(e.target.value)}>
                {free.map((x, i) => (
                  <option key={`${x.kind}-${x.domainId}-${x.allocationId}`} value={String(i)}>
                    {t.kinds[x.kind]}: {x.label}
                  </option>
                ))}
              </Select>
            </div>
            <IntervalField id="uptime-interval" value={interval} onChange={setInterval} />
            <ThresholdField id="uptime-threshold" value={threshold} onChange={setThreshold} />
            {targets.probeNodes.length > 0 && (
              <div className="space-y-1 sm:col-span-2">
                <Label htmlFor="uptime-node">{t.fromNode}</Label>
                <Select id="uptime-node" value={node} onChange={(e) => setNode(e.target.value)} aria-describedby="uptime-node-hint">
                  <option value="">{t.fromNodeNone}</option>
                  {targets.probeNodes.map((n) => (
                    <option key={n.id} value={String(n.id)}>
                      {n.name}
                    </option>
                  ))}
                </Select>
                <p id="uptime-node-hint" className="text-xs text-muted-foreground">
                  {t.fromNodeHint}
                </p>
              </div>
            )}
            {create.error && <p className="text-sm text-destructive sm:col-span-2">{errorText(create.error)}</p>}
            <div className="flex flex-wrap gap-2 sm:col-span-2">
              <Button type="submit" disabled={create.isPending || !target}>
                {create.isPending && <Spinner />} {t.create}
              </Button>
              <Button type="button" variant="outline" onClick={onDone}>
                {t.cancel}
              </Button>
            </div>
          </form>
        )}
        {(!targets || !free.length) && !loading && (
          <Button type="button" variant="outline" className="mt-3" onClick={onDone}>
            {t.cancel}
          </Button>
        )}
      </CardContent>
    </Card>
  );
}

function IntervalField({ id, value, onChange }: { id: string; value: 60 | 300 | 900; onChange: (v: 60 | 300 | 900) => void }) {
  const t = useT().obs.uptime;
  return (
    <div className="space-y-1">
      <Label htmlFor={id}>{t.interval}</Label>
      <Select id={id} value={String(value)} onChange={(e) => onChange(Number(e.target.value) as 60 | 300 | 900)}>
        {INTERVALS.map((v) => (
          <option key={v} value={v}>
            {t.intervals[v]}
          </option>
        ))}
      </Select>
    </div>
  );
}

function ThresholdField({ id, value, onChange }: { id: string; value: number; onChange: (v: number) => void }) {
  const t = useT().obs.uptime;
  return (
    <div className="space-y-1">
      <Label htmlFor={id}>{t.threshold}</Label>
      <Select id={id} value={String(value)} onChange={(e) => onChange(Number(e.target.value))}>
        {(THRESHOLDS.includes(value) ? THRESHOLDS : [...THRESHOLDS, value].sort((a, b) => a - b)).map((v) => (
          <option key={v} value={v}>
            {t.thresholdValue(v)}
          </option>
        ))}
      </Select>
    </div>
  );
}

function CheckCard({ check: c, uuid }: { check: UptimeCheck; uuid: string }) {
  const t = useT();
  const u = t.obs.uptime;
  const utils = trpc.useUtils();
  const [editing, setEditing] = useState(false);
  const [showHistory, setShowHistory] = useState(false);
  const refresh = () => utils.uptime.list.invalidate();
  const update = trpc.uptime.update.useMutation({ onSuccess: refresh });
  const remove = trpc.uptime.delete.useMutation({ onSuccess: async () => (await refresh(), utils.uptime.targets.invalidate({ uuid })) });
  const now = trpc.uptime.checkNow.useMutation({ onSuccess: refresh });
  const err = update.error ?? remove.error ?? now.error;
  const none = t.statusPage.public.noData;
  return (
    <Card data-testid="uptime-check">
      <CardContent className="space-y-4 p-4 sm:p-5">
        <div className="flex flex-wrap items-center gap-2">
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-sm font-medium">{u.kinds[c.kind]}</span>
              {c.auto && (
                <Badge variant="secondary" title={u.autoHint}>
                  {u.auto}
                </Badge>
              )}
            </div>
            <code className="block truncate font-mono text-sm text-muted-foreground">{c.target}</code>
          </div>
          <Badge variant={STATE_VARIANT[c.state]} data-testid="uptime-state">
            {u.states[c.state]}
          </Badge>
        </div>
        <dl className="grid grid-cols-2 gap-3 text-sm sm:grid-cols-4">
          {(
            [
              [u.uptime24h, pctText(c.uptime24h, none)],
              [u.uptime7d, pctText(c.uptime7d, none)],
              [u.uptime30d, pctText(c.uptime30d, none)],
              [u.latency, c.lastLatencyMs === null ? "–" : `${c.lastLatencyMs} ms`],
            ] as const
          ).map(([k, v]) => (
            <div key={k}>
              <dt className="text-xs text-muted-foreground">{k}</dt>
              <dd className="font-semibold tabular-nums">{v}</dd>
            </div>
          ))}
        </dl>
        <Bars values={c.days} label={u.last30d} title={u.dayBar} />
        <p className="text-xs text-muted-foreground">
          {c.lastCheckedAt ? u.lastChecked(formatDate(c.lastCheckedAt)) : u.never} · {u.interval.toLowerCase()} {u.intervals[c.intervalSeconds]} · {u.thresholdValue(c.failThreshold)}
          {c.fromNode && ` · ${u.fromNode.toLowerCase()} ${c.fromNode.name}`}
        </p>
        {c.lastError && c.state !== "up" && (
          <p className="break-words rounded-md bg-destructive/10 px-3 py-2 text-xs text-destructive">
            {u.lastError}: {c.lastError}
          </p>
        )}
        {err && <p className="text-sm text-destructive">{errorText(err)}</p>}
        {c.canManage ? (
          <div className="flex flex-wrap items-center gap-2">
            <label className="mr-2 flex items-center gap-2 text-sm">
              <Checkbox role="switch" checked={c.enabled} aria-label={u.enabledLabel(c.target)} disabled={update.isPending} onChange={(e) => update.mutate({ id: c.id, enabled: e.target.checked })} />
              {u.active}
            </label>
            <Button size="sm" variant="outline" disabled={!c.enabled || now.isPending} onClick={() => now.mutate({ id: c.id })}>
              {now.isPending ? <Spinner /> : <RefreshCw className="size-4" aria-hidden />} {u.checkNow}
            </Button>
            <Button size="sm" variant="outline" aria-expanded={editing} onClick={() => setEditing((x) => !x)}>
              {u.edit}
            </Button>
            <Button size="sm" variant="outline" aria-expanded={showHistory} onClick={() => setShowHistory((x) => !x)}>
              {showHistory ? u.hideHistory : u.history}
            </Button>
            <Button size="sm" variant="ghost" className="text-destructive" disabled={remove.isPending || (c.auto && !c.enabled)} onClick={() => remove.mutate({ id: c.id })}>
              {c.auto ? u.removeAuto : u.remove}
            </Button>
          </div>
        ) : (
          <div className="flex flex-wrap items-center gap-2">
            <Button size="sm" variant="outline" aria-expanded={showHistory} onClick={() => setShowHistory((x) => !x)}>
              {showHistory ? u.hideHistory : u.history}
            </Button>
            <span className="text-xs text-muted-foreground">{u.readOnly}</span>
          </div>
        )}
        {editing && c.canManage && <EditCheck check={c} uuid={uuid} onDone={() => setEditing(false)} />}
        {showHistory && <CheckHistory id={c.id} />}
      </CardContent>
    </Card>
  );
}

function EditCheck({ check: c, uuid, onDone }: { check: UptimeCheck; uuid: string; onDone: () => void }) {
  const u = useT().obs.uptime;
  const utils = trpc.useUtils();
  const targets = trpc.uptime.targets.useQuery({ uuid });
  const [interval, setInterval] = useState(c.intervalSeconds);
  const [threshold, setThreshold] = useState(c.failThreshold);
  const [node, setNode] = useState(c.fromNode ? String(c.fromNode.id) : "");
  const save = trpc.uptime.update.useMutation({ onSuccess: async () => (await utils.uptime.list.invalidate(), onDone()) });
  const id = `uptime-edit-${c.id}`;
  return (
    <form
      className="grid gap-4 rounded-xl border border-border p-4 sm:grid-cols-2"
      onSubmit={(e) => {
        e.preventDefault();
        save.mutate({ id: c.id, intervalSeconds: interval, failThreshold: threshold, fromNodeId: node ? Number(node) : null });
      }}
    >
      <IntervalField id={`${id}-interval`} value={interval} onChange={setInterval} />
      <ThresholdField id={`${id}-threshold`} value={threshold} onChange={setThreshold} />
      {!!targets.data?.probeNodes.length && (
        <div className="space-y-1 sm:col-span-2">
          <Label htmlFor={`${id}-node`}>{u.fromNode}</Label>
          <Select id={`${id}-node`} value={node} onChange={(e) => setNode(e.target.value)}>
            <option value="">{u.fromNodeNone}</option>
            {targets.data.probeNodes.map((n) => (
              <option key={n.id} value={String(n.id)}>
                {n.name}
              </option>
            ))}
          </Select>
          <p className="text-xs text-muted-foreground">{u.fromNodeHint}</p>
        </div>
      )}
      {save.error && <p className="text-sm text-destructive sm:col-span-2">{errorText(save.error)}</p>}
      <div className="flex gap-2 sm:col-span-2">
        <Button type="submit" size="sm" disabled={save.isPending}>
          {save.isPending && <Spinner />} {u.save}
        </Button>
        <Button type="button" size="sm" variant="outline" onClick={onDone}>
          {u.cancel}
        </Button>
      </div>
    </form>
  );
}

const RANGES = ["24h", "7d", "30d"] as const;

function CheckHistory({ id }: { id: number }) {
  const t = useT();
  const u = t.obs.uptime;
  const [range, setRange] = useState<(typeof RANGES)[number]>("24h");
  const [hover, setHover] = useState<number | null>(null);
  const q = trpc.uptime.history.useQuery({ id, range }, { placeholderData: (p) => p });
  const d = q.data;
  const long = range !== "24h";
  const tick = long ? dateFmt({ day: "numeric", month: "short" }) : dateFmt({ hour: "2-digit", minute: "2-digit" });
  const title = range === "30d" ? dateFmt({ weekday: "short", day: "numeric", month: "short" }) : dateFmt({ weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
  const peak = d ? Math.max(0, ...d.latencyMs.filter((x): x is number => x !== null)) : 0;
  return (
    <div className="space-y-3" data-testid="uptime-history">
      <div role="group" aria-label={t.obs.range.label} className="inline-flex rounded-lg border border-input bg-card/40 p-0.5">
        {RANGES.map((r) => (
          <button key={r} type="button" aria-pressed={range === r} onClick={() => setRange(r)} className={cn("h-10 rounded-md px-3 text-sm font-medium transition-colors md:h-8", range === r ? "bg-primary text-primary-foreground" : "text-muted-foreground hover:text-foreground")}>
            {t.obs.range[r]}
          </button>
        ))}
      </div>
      {q.error ? (
        <QueryError error={q.error} />
      ) : !d ? (
        <Skeleton className="h-40" />
      ) : (
        <>
          <div className="grid gap-3 lg:grid-cols-2">
            <ChartCard title={u.chartLatency} value={d.latencyMs.filter((x) => x !== null).length ? `${Math.round(peak)} ms` : "–"} summary="">
              <UsageChart label={u.chartLatency} times={d.times} series={[{ key: "lat", label: u.chartLatency, color: "var(--primary)", values: d.latencyMs }]} yMax={niceCeil(peak * 1.15 || 100, 50)} format={(v) => `${Math.round(v)} ms`} formatTick={tick} tooltipTitle={title} hover={hover} onHover={setHover} noDataLabel={t.obs.mon.noData} />
            </ChartCard>
            <ChartCard title={u.chartUptime} value={pctText(avg(d.uptimePct), t.statusPage.public.noData)} summary="">
              <UsageChart label={u.chartUptime} times={d.times} series={[{ key: "up", label: u.chartUptime, color: "var(--chart-2)", values: d.uptimePct }]} yMax={100} format={(v) => `${v.toFixed(v === 100 ? 0 : 1)}%`} formatTick={tick} tooltipTitle={title} hover={hover} onHover={setHover} noDataLabel={t.obs.mon.noData} />
            </ChartCard>
          </div>
          <div>
            <div className="mb-1 text-sm font-medium">{u.failures}</div>
            {d.failures.length ? (
              <ul className="space-y-1 text-xs">
                {d.failures.map((f, i) => (
                  <li key={i} className="flex flex-wrap gap-x-2">
                    <span className="tabular-nums text-muted-foreground">{formatDate(f.at)}</span>
                    <span className="text-muted-foreground">({f.fromNode ?? u.fromPanel})</span>
                    <span className="break-all">{f.error ?? "–"}</span>
                  </li>
                ))}
              </ul>
            ) : (
              <p className="text-xs text-muted-foreground">{u.noFailures}</p>
            )}
          </div>
        </>
      )}
    </div>
  );
}

const avg = (v: (number | null)[]) => {
  const x = v.filter((n): n is number => n !== null);
  return x.length ? Math.round((x.reduce((a, b) => a + b, 0) / x.length) * 100) / 100 : null;
};
