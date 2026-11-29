"use client";
/** Verbruiksoverzicht (usage.mine, admin.usage.*): totalen met trend, backupopslag per dag en een tabel per server. */
import type { UsageRange, UsageReport, UserUsageRow } from "@panel/api";
import { Gauge } from "lucide-react";
import Link from "next/link";
import { useState } from "react";
import { trpc } from "@/lib/trpc";
import { QueryError } from "@/app/_components/query-error";
import { StatusBadge } from "@/app/_components/status-badge";
import { ChartCard, dateFmt } from "@/app/_components/stats/stats-view";
import { niceBytes, niceCeil, summarize } from "@/app/_components/stats/chart-math";
import { UsageChart, type ChartSeries } from "@/app/_components/stats/usage-chart";
import { Button } from "@/app/_components/ui/button";
import { Card } from "@/app/_components/ui/card";
import { EmptyState } from "@/app/_components/ui/empty-state";
import { Input } from "@/app/_components/ui/input";
import { Select } from "@/app/_components/ui/select";
import { Skeleton } from "@/app/_components/ui/skeleton";
import { UserAvatar, displayName } from "@/app/_components/user-avatar";
import { useDebounced } from "@/app/_hooks/use-debounced";
import { formatBytes, formatPct } from "@/app/_lib/format";
import { useT } from "@/app/_lib/i18n";
import { useLiveInterval } from "@/app/_lib/realtime/provider";
import { cn } from "@/lib/utils";

export const USAGE_RANGES: UsageRange[] = ["24h", "7d", "30d"];
type Sort = "cpu" | "memory" | "disk" | "backup" | "servers";

export function RangePicker({ value, onChange }: { value: UsageRange; onChange: (r: UsageRange) => void }) {
  const t = useT().rt.usage;
  return (
    <div role="group" aria-label={t.rangeLabel} className="inline-flex rounded-lg border border-input bg-card/40 p-0.5" data-testid="usage-range">
      {USAGE_RANGES.map((r) => (
        <button
          key={r}
          type="button"
          aria-pressed={value === r}
          onClick={() => onChange(r)}
          className={cn("h-10 rounded-md px-3 text-sm font-medium transition-colors md:h-8", value === r ? "bg-primary text-primary-foreground" : "text-muted-foreground hover:text-foreground")}
        >
          {t.ranges[r]}
        </button>
      ))}
    </div>
  );
}

/** Eigen verbruik (gebruiker) of dat van een gebruiker (admin, `userId`). */
export function UsageOverview({ userId }: { userId?: number }) {
  const [range, setRange] = useState<UsageRange>("7d");
  const every = useLiveInterval(5 * 60_000, 15 * 60_000);
  const mine = trpc.usage.mine.useQuery({ range }, { enabled: userId === undefined, placeholderData: (p) => p, refetchInterval: every, retry: false });
  const other = trpc.admin.usage.user.useQuery({ userId: userId ?? 0, range }, { enabled: userId !== undefined, placeholderData: (p) => p, refetchInterval: every, retry: false });
  const q = userId === undefined ? mine : other;
  return (
    <div className="space-y-4" data-testid="usage-overview">
      <div className="flex justify-end">
        <RangePicker value={range} onChange={setRange} />
      </div>
      {q.error ? <QueryError error={q.error} /> : !q.data ? <UsageSkeleton /> : <Report data={q.data} stale={q.isPlaceholderData} />}
    </div>
  );
}

function UsageSkeleton() {
  return (
    <div className="grid gap-4 lg:grid-cols-2" data-testid="usage-loading">
      {[0, 1, 2, 3].map((i) => (
        <Skeleton key={i} className="h-64 rounded-2xl" />
      ))}
    </div>
  );
}

function Report({ data, stale }: { data: UsageReport; stale: boolean }) {
  const t = useT();
  const u = t.rt.usage;
  const [hover, setHover] = useState<number | null>(null);
  const [bHover, setBHover] = useState<number | null>(null);
  if (!data.servers.length)
    return (
      <Card data-testid="usage-empty">
        <EmptyState icon={Gauge} title={u.empty}>
          {u.description}
        </EmptyState>
      </Card>
    );
  const long = data.range !== "24h";
  const tick = long ? dateFmt({ day: "numeric", month: "short" }) : dateFmt({ hour: "2-digit", minute: "2-digit" });
  const title = dateFmt({ weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
  const dayTitle = dateFmt({ weekday: "short", day: "numeric", month: "short" });
  const times = data.points.map((p) => p.t);
  const cpu = data.points.map((p) => p.cpuPct);
  const mem = data.points.map((p) => p.memoryBytes);
  const disk = data.points.map((p) => p.diskBytes);
  const sCpu = summarize(cpu);
  const sMem = summarize(mem);
  const sDisk = summarize(disk);
  const T = data.totals;
  const cpuTop = Math.max(T.cpuLimitPct || 0, niceCeil((sCpu?.peak ?? 0) * 1.15, 10));
  const memTop = Math.max(T.memoryLimitBytes || 0, sMem?.peak ?? 0);
  const diskTop = niceBytes(Math.max(sDisk?.peak ?? 0, 1) * 1.15);
  const common = { times, hover, onHover: setHover, formatTick: tick, tooltipTitle: title, noDataLabel: u.noData };
  const one = (key: string, label: string, values: (number | null)[]): ChartSeries[] => [{ key, label, color: "var(--primary)", values }];
  const sum = (s: ReturnType<typeof summarize>, f: (v: number) => string) => (s ? t.stats.summary(f(s.avg), f(s.peak)) : "–");
  const bTimes = data.backupPoints.map((p) => p.t);
  const bVals = data.backupPoints.map((p) => p.bytes);
  const bTop = niceBytes(Math.max(...bVals, 1) * 1.15);

  return (
    <div className={cn("space-y-4 transition-opacity", stale && "opacity-60")}>
      <p className="text-sm text-muted-foreground">{u.total}</p>
      <div className="grid gap-4 lg:grid-cols-2">
        <ChartCard title={u.cpu} value={T.cpuAvgPct === null ? "–" : formatPct(T.cpuAvgPct)} summary={sum(sCpu, formatPct)}>
          <UsageChart {...common} label={`${u.cpu}: ${sum(sCpu, formatPct)}`} series={one("cpu", u.cpu, cpu)} yMax={cpuTop} format={formatPct} limit={T.cpuLimitPct || null} limitLabel={T.cpuLimitPct ? t.stats.limit(formatPct(T.cpuLimitPct)) : undefined} />
        </ChartCard>
        <ChartCard title={u.memory} value={T.memoryAvgBytes === null ? "–" : formatBytes(T.memoryAvgBytes)} summary={sum(sMem, formatBytes)}>
          <UsageChart {...common} label={`${u.memory}: ${sum(sMem, formatBytes)}`} series={one("mem", u.memory, mem)} yMax={memTop} format={formatBytes} limit={T.memoryLimitBytes || null} limitLabel={T.memoryLimitBytes ? t.stats.limit(formatBytes(T.memoryLimitBytes)) : undefined} />
        </ChartCard>
        <ChartCard title={u.disk} value={T.diskBytes === null ? "–" : formatBytes(T.diskBytes)} summary={T.diskLimitBytes ? u.of(formatBytes(T.diskLimitBytes)) : t.common.unlimited}>
          <UsageChart {...common} label={`${u.disk}: ${T.diskBytes === null ? "–" : formatBytes(T.diskBytes)}`} series={one("disk", u.disk, disk)} yMax={diskTop} format={formatBytes} />
        </ChartCard>
        <ChartCard title={u.backups} value={formatBytes(T.backupBytes)} summary={u.backupTrend}>
          <UsageChart
            times={bTimes}
            hover={bHover}
            onHover={setBHover}
            formatTick={dateFmt({ day: "numeric", month: "short" })}
            tooltipTitle={dayTitle}
            noDataLabel={u.noData}
            label={`${u.backups}: ${formatBytes(T.backupBytes)}`}
            series={[{ key: "backup", label: u.backups, color: "var(--chart-2)", values: bVals }]}
            yMax={bTop}
            format={formatBytes}
          />
        </ChartCard>
      </div>
      <ServerTable data={data} />
      <p className="text-xs text-muted-foreground">{u.note}</p>
    </div>
  );
}

function pct(v: number | null, limit: number): number | null {
  return v === null || !limit ? null : Math.min(100, (v / limit) * 100);
}

function Bar({ value }: { value: number | null }) {
  return (
    <span className="mt-1 block h-1 w-full overflow-hidden rounded-full bg-muted" aria-hidden>
      {value !== null && <span className={cn("block h-full rounded-full", value >= 90 ? "bg-destructive" : value >= 75 ? "bg-warning" : "bg-primary")} style={{ width: `${Math.max(2, value)}%` }} />}
    </span>
  );
}

function ServerTable({ data }: { data: UsageReport }) {
  const u = useT().rt.usage;
  const rows = [...data.servers].sort((a, b) => (b.diskBytes ?? 0) - (a.diskBytes ?? 0));
  return (
    <Card className="overflow-hidden" data-testid="usage-servers">
      <div className="border-b border-border px-4 py-3 text-sm font-medium">{u.perServer}</div>
      <div className="overflow-x-auto">
        <table className="w-full min-w-[40rem] text-left text-sm tabular-nums">
          <thead className="text-xs text-muted-foreground">
            <tr>
              {[u.server, `${u.cpu} (${u.avg} / ${u.peak})`, `${u.memory} (${u.avg})`, u.disk, u.backups].map((h) => (
                <th key={h} className="px-4 py-2 font-medium">
                  {h}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.map((s) => (
              <tr key={s.uuid} className="border-t border-border align-top">
                <td className="px-4 py-2.5">
                  <Link href={`/servers/${s.uuid}/stats`} className="font-medium hover:underline">
                    {s.name}
                  </Link>
                  <div className="mt-1">
                    <StatusBadge status={s.status} />
                  </div>
                </td>
                <td className="px-4 py-2.5">
                  {formatPct(s.cpuAvgPct)} <span className="text-muted-foreground">/ {formatPct(s.cpuMaxPct)}</span>
                  <Bar value={pct(s.cpuAvgPct, s.cpuLimitPct)} />
                </td>
                <td className="px-4 py-2.5">
                  {formatBytes(s.memoryAvgBytes)} <span className="text-muted-foreground">{u.of(formatBytes(s.memoryLimitBytes))}</span>
                  <Bar value={pct(s.memoryAvgBytes, s.memoryLimitBytes)} />
                </td>
                <td className="px-4 py-2.5">
                  {formatBytes(s.diskBytes)} <span className="text-muted-foreground">{u.of(formatBytes(s.diskLimitBytes))}</span>
                  <Bar value={pct(s.diskBytes, s.diskLimitBytes)} />
                </td>
                <td className="px-4 py-2.5">
                  {formatBytes(s.backupBytes)}
                  <div className="text-xs text-muted-foreground">{u.backupsCount(s.backupCount)}</div>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </Card>
  );
}

/** Admin: gebruikers met hun totalen, sorteerbaar en doorzoekbaar. */
export function UsageUsersTable() {
  const tt = useT();
  const u = tt.rt.usage;
  const [range, setRange] = useState<UsageRange>("7d");
  const [sort, setSort] = useState<Sort>("disk");
  const [search, setSearch] = useState("");
  const term = useDebounced(search.trim(), 250);
  const q = trpc.admin.usage.users.useInfiniteQuery({ range, sort, limit: 50, ...(term ? { search: term } : {}) }, { getNextPageParam: (p) => p.nextCursor ?? undefined, placeholderData: (p) => p });
  const items: UserUsageRow[] = q.data?.pages.flatMap((p) => p.items) ?? [];
  return (
    <div className="space-y-4" data-testid="usage-users">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div className="flex flex-wrap gap-2">
          <Input value={search} onChange={(e) => setSearch(e.target.value)} placeholder={u.search} aria-label={u.search} className="w-full sm:w-56" />
          <Select value={sort} onChange={(e) => setSort(e.target.value as Sort)} aria-label={u.sort} className="w-full sm:w-40">
            {(Object.keys(u.sorts) as Sort[]).map((k) => (
              <option key={k} value={k}>
                {u.sort}: {u.sorts[k]}
              </option>
            ))}
          </Select>
        </div>
        <RangePicker value={range} onChange={setRange} />
      </div>
      {q.error ? (
        <QueryError error={q.error} />
      ) : !q.data ? (
        <Skeleton className="h-64 rounded-2xl" />
      ) : !items.length ? (
        <Card>
          <EmptyState icon={Gauge} title={u.empty} />
        </Card>
      ) : (
        <Card className="overflow-hidden">
          <div className="overflow-x-auto">
            <table className="w-full min-w-[40rem] text-left text-sm tabular-nums">
              <thead className="text-xs text-muted-foreground">
                <tr>
                  {[u.user, u.servers, `${u.cpu} (${u.avg})`, `${u.memory} (${u.avg})`, u.disk, u.backups].map((h) => (
                    <th key={h} className="px-4 py-2 font-medium">
                      {h}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {items.map((r) => (
                  <tr key={r.user.id} className="border-t border-border" data-testid="usage-user-row">
                    <td className="px-4 py-2.5">
                      <Link href={`/admin/usage/${r.user.id}`} className="flex items-center gap-2 font-medium hover:underline">
                        <UserAvatar user={r.user} className="size-6" />
                        <span className="truncate">{displayName(r.user)}</span>
                      </Link>
                    </td>
                    <td className="px-4 py-2.5">{r.servers}</td>
                    <td className="px-4 py-2.5">{formatPct(r.cpuAvgPct)}</td>
                    <td className="px-4 py-2.5">{formatBytes(r.memoryAvgBytes)}</td>
                    <td className="px-4 py-2.5">{formatBytes(r.diskBytes)}</td>
                    <td className="px-4 py-2.5">{formatBytes(r.backupBytes)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {q.hasNextPage && (
            <div className="border-t border-border p-2">
              <Button variant="ghost" size="sm" className="w-full" disabled={q.isFetchingNextPage} onClick={() => void q.fetchNextPage()}>
                {tt.common.loadMore}
              </Button>
            </div>
          )}
        </Card>
      )}
    </div>
  );
}
