"use client";
import { Plus, Server } from "lucide-react";
import Link from "next/link";
import { trpc } from "@/lib/trpc";
import { QuotaMeters } from "@/app/_components/quota/quota-meters";
import { Button } from "@/app/_components/ui/button";
import { PageHeader } from "@/app/_components/page-header";
import { QueryError } from "@/app/_components/query-error";
import { ServerCard } from "@/app/_components/server-card";
import { EmptyState } from "@/app/_components/ui/empty-state";
import { Card } from "@/app/_components/ui/card";
import { Skeleton } from "@/app/_components/ui/skeleton";
import { useDocumentTitle } from "@/app/_hooks/use-document-title";
import { isRunning } from "@/app/_lib/format";
import { useT } from "@/app/_lib/i18n";
import { useEffect, useState } from "react";
import { cn } from "@/lib/utils";
import { useLiveInterval } from "@/app/_lib/realtime/provider";

const SCOPE_KEY = "panel_servers_scope";

export default function OverviewPage() {
  const t = useT();
  useDocumentTitle(t.overview.title);
  const me = trpc.auth.me.useQuery(undefined, { staleTime: 30_000 });
  const fullAdmin = !!me.data?.isAdmin && !!me.data.totpVerified;
  // Admins kunnen hier alle servers in de gebruikersweergave zien (onthouden per browser).
  const [all, setAll] = useState(false);
  useEffect(() => setAll(localStorage.getItem(SCOPE_KEY) === "all"), []);
  const showAll = fullAdmin && all;
  const pick = (v: boolean) => {
    setAll(v);
    localStorage.setItem(SCOPE_KEY, v ? "all" : "mine");
  };
  // Status komt live binnen (realtime-kanaal); polling alleen als vangnet of zonder verbinding.
  const listEvery = useLiveInterval(10_000, 60_000);
  const sparkEvery = useLiveInterval(60_000, false);
  const servers = trpc.servers.list.useQuery(showAll ? { all: true } : undefined, { refetchInterval: listEvery, placeholderData: (prev) => prev });
  const quota = trpc.account.quota.useQuery(undefined, { retry: false });
  const list = servers.data ?? [];
  const online = list.filter((s) => s.status === "online").length;
  // Sparklines voor alle draaiende servers in één aanroep (elke minuut ververst, zoals de metingen).
  const runningUuids = list.filter((s) => isRunning(s.status)).map((s) => s.uuid).sort();
  const sparks = trpc.servers.statsSparklines.useQuery({ uuids: runningUuids.slice(0, 200) }, { enabled: runningUuids.length > 0, refetchInterval: sparkEvery, placeholderData: (prev) => prev, retry: false });

  return (
    <>
      <PageHeader
        title={showAll ? t.overview.scopeAll : t.overview.title}
        description={servers.data ? t.overview.summary(list.length, online) : t.overview.fallback}
        actions={
          fullAdmin || quota.data ? (
            <div className="flex flex-wrap items-center gap-2">
              {fullAdmin && (
                <div role="group" aria-label={t.overview.scopeLabel} className="inline-flex rounded-lg border border-input bg-card/40 p-0.5" data-testid="server-scope">
                  {([false, true] as const).map((v) => (
                    <button
                      key={String(v)}
                      type="button"
                      aria-pressed={showAll === v}
                      onClick={() => pick(v)}
                      className={cn("h-10 rounded-md px-3 text-sm font-medium transition-colors md:h-8", showAll === v ? "bg-primary text-primary-foreground" : "text-muted-foreground hover:text-foreground")}
                    >
                      {v ? t.overview.scopeAll : t.overview.scopeMine}
                    </button>
                  ))}
                </div>
              )}
              {quota.data && (
                <Button asChild>
                  <Link href="/servers/new">
                    <Plus /> {t.quota.newServer}
                  </Link>
                </Button>
              )}
            </div>
          ) : undefined
        }
      />
      {quota.data && (
        <Card className="mb-5 p-4 sm:mb-6" data-testid="quota-card">
          <div className="mb-3 text-sm font-medium">{t.quota.title}</div>
          <QuotaMeters overview={quota.data} />
        </Card>
      )}
      {servers.error ? (
        <QueryError error={servers.error} />
      ) : servers.isPending ? (
        <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-3">
          {[0, 1, 2].map((i) => (
            <Skeleton key={i} className="h-64 rounded-2xl" />
          ))}
        </div>
      ) : list.length === 0 ? (
        <Card data-testid="no-servers">
          <EmptyState icon={Server} title={t.overview.emptyTitle}>
            {quota.data ? t.quota.emptyHint : t.overview.emptyText}
          </EmptyState>
        </Card>
      ) : (
        <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-3" data-testid="server-list">
          {list.map((s) => (
            <ServerCard key={s.uuid} server={s} sparkline={sparks.data?.[s.uuid]} />
          ))}
        </div>
      )}
    </>
  );
}
