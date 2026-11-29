"use client";
/**
 * Grafiek van het mailverkeer (afgeleverd/spam/quarantaine/geweigerd/teruggestuurd) over 24 u / 7 d / 30 d, voor de
 * admin (alles of één domein) en een klant (eigen domeinen of één domein). Hergebruikt UsageChart; kleuren uit de
 * thematokens (licht en donker), met streepjes als tweede codering, totalen als legenda en een tabel als alternatief.
 */
import { ChartColumn } from "lucide-react";
import { useState } from "react";
import type { MailStats, MailStatsCategory, MailStatsRange } from "@panel/api";
import { QueryError } from "@/app/_components/query-error";
import { niceCeil } from "@/app/_components/stats/chart-math";
import { SeriesSwatch, UsageChart } from "@/app/_components/stats/usage-chart";
import { Card } from "@/app/_components/ui/card";
import { EmptyState } from "@/app/_components/ui/empty-state";
import { Select } from "@/app/_components/ui/select";
import { Skeleton } from "@/app/_components/ui/skeleton";
import { intlLocale, useT } from "@/app/_lib/i18n";
import { cn } from "@/lib/utils";
import { useMailQDomains, useMailQScope } from "./scope";

const RANGES: MailStatsRange[] = ["24h", "7d", "30d"];
export const CATEGORIES: MailStatsCategory[] = ["delivered", "spam", "quarantined", "rejected", "bounced"];
const COLORS: Record<MailStatsCategory, { color: string; dashed?: boolean }> = {
  delivered: { color: "var(--success)" },
  spam: { color: "var(--warning)", dashed: true },
  quarantined: { color: "var(--chart-2)" },
  rejected: { color: "var(--destructive)", dashed: true },
  bounced: { color: "var(--info)", dashed: true },
};
const TZ = "Europe/Amsterdam";
const fmt = (opts: Intl.DateTimeFormatOptions) => {
  const f = new Intl.DateTimeFormat(intlLocale(), { timeZone: TZ, ...opts });
  return (d: Date) => f.format(d);
};

export function MailStatsCard({ domainId, showDomainPicker = false, className }: { domainId?: number; showDomainPicker?: boolean; className?: string }) {
  const t = useT().mailq.stats;
  const { api, isAdmin } = useMailQScope();
  const [range, setRange] = useState<MailStatsRange>("24h");
  const [picked, setPicked] = useState<number | undefined>(domainId);
  const list = useMailQDomains();
  const q = api.stats.useQuery({ range, domainId: picked }, { refetchInterval: 120_000, placeholderData: (p) => p });
  const scope = picked !== undefined ? (list.find((d) => d.id === picked)?.domain ?? "") : isAdmin ? t.allScope : t.myScope;

  return (
    <Card className={cn("min-w-0 space-y-4 p-4 sm:p-5", className)} data-testid="mail-stats">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 space-y-1">
          <h2 className="text-base font-semibold tracking-tight">{t.title}</h2>
          <p className="max-w-xl text-sm text-muted-foreground">{t.description(scope)}</p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {showDomainPicker && list.length > 0 && (
            <label className="flex items-center gap-2 text-sm">
              <span className="sr-only">{t.domainLabel}</span>
              <Select
                className="w-auto md:h-8"
                value={picked ?? ""}
                onChange={(e) => setPicked(e.target.value ? Number(e.target.value) : undefined)}
                data-testid="mail-stats-domain"
              >
                <option value="">{t.allDomains}</option>
                {list.map((d) => (
                  <option key={d.id} value={d.id}>
                    {d.domain}
                  </option>
                ))}
              </Select>
            </label>
          )}
          <div role="group" aria-label={t.rangeLabel} className="inline-flex rounded-lg border border-input bg-card/40 p-0.5" data-testid="mail-stats-range">
            {RANGES.map((r) => (
              <button
                key={r}
                type="button"
                aria-pressed={range === r}
                onClick={() => setRange(r)}
                className={cn("h-10 rounded-md px-3 text-sm font-medium transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring/50 md:h-8", range === r ? "bg-primary text-primary-foreground" : "text-muted-foreground hover:text-foreground")}
              >
                {t.ranges[r]}
              </button>
            ))}
          </div>
        </div>
      </div>
      {q.error ? <QueryError error={q.error} /> : !q.data ? <Skeleton className="h-56 rounded-xl" /> : <StatsBody data={q.data} stale={q.isPlaceholderData} />}
    </Card>
  );
}

function StatsBody({ data, stale }: { data: MailStats; stale: boolean }) {
  const t = useT().mailq.stats;
  const [hover, setHover] = useState<number | null>(null);
  const total = CATEGORIES.reduce((n, c) => n + data.totals[c], 0);
  if (total === 0)
    return (
      <EmptyState icon={ChartColumn} title={t.emptyTitle} data-testid="mail-stats-empty">
        {t.emptyText}
      </EmptyState>
    );
  const times = data.buckets.map((b) => b.start);
  const peak = Math.max(1, ...data.buckets.flatMap((b) => CATEGORIES.map((c) => b[c])));
  const yMax = niceCeil(peak * 1.15, 4);
  const long = data.range !== "24h";
  const tick = data.range === "30d" ? fmt({ day: "numeric", month: "short" }) : long ? fmt({ weekday: "short", day: "numeric" }) : fmt({ hour: "2-digit", minute: "2-digit" });
  const title = data.range === "30d" ? fmt({ weekday: "short", day: "numeric", month: "short" }) : fmt({ weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
  const n = new Intl.NumberFormat(intlLocale());
  const summary = CATEGORIES.map((c) => `${t.short[c]} ${n.format(data.totals[c])}`).join(", ");
  return (
    <div className={cn("space-y-3 transition-opacity", stale && "opacity-60")}>
      <ul className="flex flex-wrap gap-x-5 gap-y-2" aria-label={summary} data-testid="mail-stats-totals">
        {CATEGORIES.map((c) => (
          <li key={c} className="flex items-center gap-1.5 text-sm">
            <SeriesSwatch color={COLORS[c].color} dashed={COLORS[c].dashed} />
            <span className="text-muted-foreground">{t.short[c]}</span>
            <span className="font-semibold tabular-nums" data-testid={`mail-stats-total-${c}`}>
              {n.format(data.totals[c])}
            </span>
          </li>
        ))}
      </ul>
      <UsageChart
        label={t.chartLabel(t.ranges[data.range], summary)}
        times={times}
        series={CATEGORIES.map((c) => ({ key: c, label: t.categories[c], color: COLORS[c].color, dashed: COLORS[c].dashed, values: data.buckets.map((b) => b[c]) }))}
        yMax={yMax}
        format={(v) => n.format(Math.round(v))}
        formatTick={tick}
        hover={hover}
        onHover={setHover}
        tooltipTitle={title}
        noDataLabel={t.noData}
      />
      <details className="rounded-xl border border-border bg-card/40 text-sm">
        <summary className="cursor-pointer select-none px-4 py-2.5 font-medium">{t.showTable}</summary>
        <div className="max-h-80 overflow-auto border-t border-border">
          <table className="w-full text-left text-xs tabular-nums" data-testid="mail-stats-table">
            <thead className="sticky top-0 bg-card text-muted-foreground">
              <tr>
                <th className="px-3 py-2 font-medium">{t.time}</th>
                {CATEGORIES.map((c) => (
                  <th key={c} className="px-3 py-2 text-right font-medium">
                    {t.short[c]}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {[...data.buckets].reverse().map((b) => (
                <tr key={b.start.getTime()} className="border-t border-border">
                  <td className="whitespace-nowrap px-3 py-1.5">{title(b.start)}</td>
                  {CATEGORIES.map((c) => (
                    <td key={c} className="px-3 py-1.5 text-right">
                      {n.format(b[c])}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </details>
    </div>
  );
}
