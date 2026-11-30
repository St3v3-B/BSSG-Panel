"use client";
import { Activity, AlertTriangle, Archive, CheckCircle2, HardDrive, Mail, Plus, RefreshCw, Server, Settings, Users } from "lucide-react";
import Link from "next/link";
import type { LucideIcon } from "lucide-react";
import type { ReactNode } from "react";
import { trpc } from "@/lib/trpc";
import { QueryError } from "@/app/_components/query-error";
import { Badge } from "@/app/_components/ui/badge";
import { Button } from "@/app/_components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/app/_components/ui/card";
import { Progress } from "@/app/_components/ui/progress";
import { Skeleton } from "@/app/_components/ui/skeleton";
import { formatBytes, formatDate } from "@/app/_lib/format";
import { useT } from "@/app/_lib/i18n";
import { ActiveAlarms } from "@/app/_components/admin/alarms";
import { OutdatedBadge, UpdateNotices, useUpdatesSummary } from "@/app/_components/admin/version-notices";
import { ProductVersion } from "@/app/_components/branding";
import { useFeatures } from "@/app/_components/setup/use-features";
import { cn } from "@/lib/utils";
import { useLiveInterval } from "@/app/_lib/realtime/provider";

type Tone = "ok" | "warn" | "bad" | "neutral";
const TONE: Record<Tone, string> = { ok: "bg-success/12 text-success", warn: "bg-warning/12 text-warning", bad: "bg-destructive/12 text-destructive", neutral: "bg-primary/12 text-primary" };

/** Tegel op het dashboard: status van een onderdeel en een link ernaartoe (data-tour="dash-<id>"). */
function Stat({ label, value, sub, href, testId, icon: Icon, tone = "neutral" }: { label: string; value: ReactNode; sub?: ReactNode; href?: string; testId: string; icon: LucideIcon; tone?: Tone }) {
  const body = (
    <Card className="relative h-full overflow-hidden p-3.5 sm:p-4" data-testid={testId} data-tone={tone}>
      <span className={cn("mb-2 grid size-8 place-items-center rounded-lg sm:size-9", TONE[tone])}>
        <Icon className="size-4 sm:size-[18px]" aria-hidden />
      </span>
      <div className="text-xs text-muted-foreground">{label}</div>
      <div className="mt-0.5 text-lg font-bold leading-tight tabular-nums sm:text-2xl">{value}</div>
      {sub && <div className="mt-1 space-y-0.5 text-xs text-muted-foreground">{sub}</div>}
    </Card>
  );
  return href ? (
    <Link href={href} className="block rounded-2xl outline-none transition-transform hover:-translate-y-0.5 focus-visible:ring-2 focus-visible:ring-ring motion-reduce:transition-none" data-tour={`dash-${testId.replace(/^stat-/, "")}`}>
      {body}
    </Link>
  ) : (
    <div data-tour={`dash-${testId.replace(/^stat-/, "")}`}>{body}</div>
  );
}

/** Extra tegels (servers online, mail, backups, updates); elke query alleen als het onderdeel aanstaat. */
function useTileData() {
  const features = useFeatures();
  const online = trpc.admin.servers.list.useQuery({ status: "online", limit: 100 }, { staleTime: 30_000, retry: false });
  const mail = trpc.mail.status.useQuery(undefined, { enabled: features.mail, staleTime: 30_000, retry: false });
  const bsec = trpc.admin.backupSecurity.get.useQuery(undefined, { enabled: features.backups, staleTime: 60_000, retry: false });
  const dr = trpc.admin.panelBackups.overview.useQuery(undefined, { staleTime: 60_000, retry: false });
  const upd = useUpdatesSummary();
  return { features, online: online.data, mail: mail.data, bsec: bsec.data, dr: dr.data, upd: upd.data };
}

export function AdminDashboard() {
  const t = useT();
  const d = t.admin2.dashboard;
  const q = trpc.admin.dashboard.useQuery(undefined, { refetchInterval: useLiveInterval(30_000, 120_000) });
  const nodes = trpc.admin.nodes.list.useQuery();
  const x = useTileData();
  const s = t.shell.dash;
  if (q.error) return <QueryError error={q.error} />;
  if (!q.data)
    return (
      <div className="space-y-6" aria-busy>
        <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-3 sm:gap-3 xl:grid-cols-4">
          {[0, 1, 2, 3].map((i) => (
            <Skeleton key={i} className="h-28 rounded-2xl" />
          ))}
        </div>
        <Skeleton className="h-44 rounded-2xl" />
        <Skeleton className="h-32 rounded-2xl" />
      </div>
    );
  const { nodes: health, alerts, serverCount, userCount } = q.data;
  const nameOf = (id: number) => nodes.data?.find((n) => n.id === id)?.name ?? `node ${id}`;
  const online = health.filter((h) => h.online).length;
  const outdated = x.upd?.outdatedNodes.length ?? 0;
  const serversOnline = x.online ? `${x.online.items.length}${x.online.nextCursor ? "+" : ""}` : null;
  const m = x.mail;
  const queue = m?.queue ? m.queue.active + m.queue.deferred + m.queue.hold : null;
  const mailTone: Tone = !m ? "neutral" : !m.configured ? "neutral" : !m.reachable || m.lastCheck?.ok === false ? "bad" : (m.queue?.deferred ?? 0) + (m.queue?.hold ?? 0) > 0 ? "warn" : "ok";
  const test = x.bsec?.recentVerifications[0]?.verification ?? null;
  const testLabel = test ? (test.status === "ok" ? s.testOk : test.status === "failed" ? s.testFailed : s.testRunning) : null;
  const backupTone: Tone = test?.status === "failed" ? "bad" : !x.dr?.lastCompletedAt && !test ? "warn" : test?.status === "ok" ? "ok" : "neutral";
  const panelUpdates = x.upd?.panelUpdates ?? 0;

  return (
    <div className="space-y-6" data-testid="admin-dashboard">
      <ProductVersion className="-mt-2" />
      <UpdateNotices />
      <section aria-labelledby="dash-tiles" className="space-y-3">
        <h2 id="dash-tiles" className="sr-only">
          {s.tiles}
        </h2>
        <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-3 sm:gap-3 xl:grid-cols-4">
          <Stat label={d.servers} value={serverCount} sub={serversOnline !== null && s.serversOnline(serversOnline, serverCount)} href="/admin/servers" testId="stat-servers" icon={Server} />
          <Stat
            label={d.nodes}
            value={d.nodesOnline(online, health.length)}
            sub={outdated > 0 ? s.nodesOutdated(outdated) : s.nodesOk}
            tone={online < health.length ? "bad" : outdated > 0 ? "warn" : "ok"}
            href="/admin/nodes"
            testId="stat-nodes"
            icon={HardDrive}
          />
          <Stat label={d.users} value={userCount} href="/admin/users" testId="stat-users" icon={Users} />
          {x.features.mail && (
            <Stat
              label={s.mailQueue}
              value={!m ? "–" : !m.configured ? s.mailNotConfigured : (queue ?? "–")}
              sub={m?.configured && (!m.reachable ? s.mailDown : m.lastCheck?.ok === false ? s.mailCheckFailed : m.queue ? s.mailQueueText(m.queue.active, m.queue.deferred, m.queue.hold) : null)}
              tone={mailTone}
              href={m?.configured ? "/admin/mail/queue" : "/admin/mail"}
              testId="stat-mail"
              icon={Mail}
            />
          )}
          <Stat
            label={t.shell.admin.items.backups}
            value={testLabel ?? (x.dr?.lastCompletedAt ? "✓" : "–")}
            sub={
              <>
                <div>{test ? s.lastTest(testLabel ?? "", formatDate(test.at)) : s.noTest}</div>
                <div>{x.dr?.lastCompletedAt ? s.lastPanelBackup(formatDate(x.dr.lastCompletedAt)) : s.noPanelBackup}</div>
              </>
            }
            tone={backupTone}
            href={test ? "/admin/backups/restore-tests" : "/admin/backups"}
            testId="stat-backups"
            icon={Archive}
          />
          <Stat
            label={s.updates}
            value={panelUpdates > 0 ? panelUpdates : "✓"}
            sub={panelUpdates > 0 ? s.updatesAvailable(panelUpdates) : s.updatesNone}
            tone={panelUpdates > 0 ? "warn" : "ok"}
            href="/admin/settings/updates"
            testId="stat-updates"
            icon={RefreshCw}
          />
          <Stat label={s.warnings} value={alerts.length} sub={s.warningsText(alerts.length)} tone={alerts.length ? "warn" : "ok"} href="#alerts" testId="stat-warnings" icon={AlertTriangle} />
        </div>
      </section>

      <section className="space-y-3">
        <h2 className="text-sm font-semibold uppercase tracking-wider text-muted-foreground">{d.nodes}</h2>
        {health.length === 0 ? (
          <p className="text-sm text-muted-foreground">{d.noNodes}</p>
        ) : (
          <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-3">
            {health.map((h) => {
              const mem = h.memoryTotalBytes ? Math.round(((h.memoryUsedBytes ?? 0) / h.memoryTotalBytes) * 100) : null;
              return (
                <Link key={h.nodeId} href={`/admin/nodes/${h.nodeId}`} className="block rounded-2xl transition-transform hover:-translate-y-0.5" data-testid="dash-node">
                  <Card>
                    <CardHeader className="flex-row items-center justify-between gap-2 space-y-0">
                      <CardTitle className="text-base">{nameOf(h.nodeId)}</CardTitle>
                      <span className="flex flex-wrap justify-end gap-1.5">
                        <OutdatedBadge nodeId={h.nodeId} />
                        <Badge variant={h.online ? "success" : "destructive"}>{h.online ? d.online : d.offline}</Badge>
                      </span>
                    </CardHeader>
                    <CardContent className="space-y-2.5 text-sm text-muted-foreground">
                      <div>{h.role === "dns" ? t.dnsSecondary.dnsOnly.card : d.serverCount(h.serverCount)}</div>
                      {h.online ? (
                        <>
                          <div className="space-y-1">
                            <div>
                              {d.memory}: {formatBytes(h.memoryUsedBytes)} / {formatBytes(h.memoryTotalBytes)}
                              {mem !== null && ` (${mem}%)`}
                            </div>
                            <Progress value={mem} label={d.memory} />
                          </div>
                          <div className="space-y-1">
                            <div>
                              {d.disk}: {formatBytes(h.diskFreeBytes)} / {formatBytes(h.diskTotalBytes)}
                            </div>
                            <Progress value={h.diskTotalBytes ? Math.round((1 - (h.diskFreeBytes ?? 0) / h.diskTotalBytes) * 100) : null} label={d.disk} />
                          </div>
                        </>
                      ) : (
                        h.error && <div className="text-destructive">{h.error}</div>
                      )}
                    </CardContent>
                  </Card>
                </Link>
              );
            })}
          </div>
        )}
      </section>

      <section className="scroll-mt-20 space-y-3" id="alerts">
        <h2 className="text-sm font-semibold uppercase tracking-wider text-muted-foreground">{d.alerts}</h2>
        {alerts.length === 0 ? (
          <Card className="flex items-center gap-3 p-4 text-sm text-muted-foreground" data-testid="no-alerts">
            <span className="grid size-9 place-items-center rounded-xl bg-success/12 text-success">
              <CheckCircle2 className="size-5" />
            </span>
            {d.noAlerts}
          </Card>
        ) : (
          <Card className="divide-y divide-border" data-testid="alerts">
            {alerts.map((a, i) => (
              <div key={i} className="flex items-start gap-3 p-3 text-sm" data-testid="alert">
                <AlertTriangle className="mt-0.5 size-4 shrink-0 text-warning" />
                <div className="min-w-0 flex-1">
                  <div className="font-medium">{d.alertKind[a.kind] ?? a.kind}</div>
                  <div className="text-muted-foreground">{a.message}</div>
                </div>
                <div className="flex shrink-0 flex-col items-end gap-1 text-xs text-muted-foreground">
                  {formatDate(a.at)}
                  {a.serverUuid && (
                    <Link href={`/admin/servers/${a.serverUuid}`} className="text-foreground hover:underline">
                      {t.admin2.list.title}
                    </Link>
                  )}
                  {!a.serverUuid && a.nodeId && (
                    <Link href={`/admin/nodes/${a.nodeId}`} className="text-foreground hover:underline">
                      {d.nodes}
                    </Link>
                  )}
                </div>
              </div>
            ))}
          </Card>
        )}
      </section>

      <ActiveAlarms />

      <section className="space-y-3">
        <h2 className="text-sm font-semibold uppercase tracking-wider text-muted-foreground">{d.quick}</h2>
        <div className="grid grid-cols-1 gap-2 sm:flex sm:flex-wrap">
          <Button asChild>
            <Link href="/admin/servers/new">
              <Plus /> {d.createServer}
            </Link>
          </Button>
          <Button asChild variant="outline">
            <Link href="/admin/servers">
              <Server /> {d.allServers}
            </Link>
          </Button>
          <Button asChild variant="outline">
            <Link href="/admin/users">
              <Users /> {d.manageUsers}
            </Link>
          </Button>
          <Button asChild variant="outline">
            <Link href="/admin/activity">
              <Activity /> {d.activity}
            </Link>
          </Button>
          <Button asChild variant="outline">
            <Link href="/admin/settings">
              <Settings /> {d.settings}
            </Link>
          </Button>
        </div>
      </section>
    </div>
  );
}
