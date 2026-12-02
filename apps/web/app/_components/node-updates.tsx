"use client";
import { ArrowUpCircle, CheckCircle2 } from "lucide-react";
import { useEffect, useState } from "react";
import type { NodeUpdateNode, NodeUpdateSettings } from "@panel/api";
import { trpc } from "@/lib/trpc";
import { CopyButton } from "@/app/_components/copy-button";
import { QueryError } from "@/app/_components/query-error";
import { Badge, type BadgeVariant } from "@/app/_components/ui/badge";
import { Button } from "@/app/_components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/app/_components/ui/card";
import { Checkbox } from "@/app/_components/ui/checkbox";
import { Input } from "@/app/_components/ui/input";
import { Skeleton } from "@/app/_components/ui/skeleton";
import { Spinner } from "@/app/_components/ui/spinner";
import { errorText } from "@/app/_lib/errors";
import { formatDate } from "@/app/_lib/format";
import { useT } from "@/app/_lib/i18n";

const RUN_VARIANT: Record<string, BadgeVariant> = { running: "info", success: "success", failed: "destructive", rolled_back: "warning" };
const short = (c: string | null) => (c ? c.slice(0, 8) : null);

/** Beheer › Updates › Nodes: daemonversie per node t.o.v. het panel, bijwerken (per node of alle), automatisch + venster. */
export function NodeUpdatesCard() {
  const t = useT().nodeUpd;
  const utils = trpc.useUtils();
  const q = trpc.admin.updates.nodes.useQuery(undefined, {
    refetchInterval: (query) => (query.state.data?.nodes.some((n) => n.run?.state === "running") ? 3000 : 30_000),
  });
  const invalidate = () => void utils.admin.updates.nodes.invalidate();
  const one = trpc.admin.updates.updateNode.useMutation({ onSuccess: invalidate });
  const all = trpc.admin.updates.updateAllNodes.useMutation({ onSuccess: invalidate });
  if (!q.data) return q.error ? <QueryError error={q.error} /> : <Skeleton className="h-40 rounded-xl" />;
  const d = q.data;
  const remote = d.nodes.filter((n) => !n.isLocal);
  const canAny = !!d.panelVersion && remote.some((n) => n.outdated && n.online && n.support !== "no" && n.run?.state !== "running");
  const old = remote.filter((n) => n.support === "no" && n.outdated);
  return (
    <Card data-testid="node-updates">
      <CardHeader className="flex flex-row items-start justify-between gap-3">
        <div className="min-w-0">
          <CardTitle className="text-base">{t.title}</CardTitle>
          <CardDescription>{t.description(d.panelVersion)}</CardDescription>
        </div>
        <Button variant="outline" size="sm" onClick={() => all.mutate()} disabled={!canAny || all.isPending} data-testid="update-all-nodes">
          {all.isPending ? <Spinner /> : <ArrowUpCircle />} {t.updateAll}
        </Button>
      </CardHeader>
      <CardContent className="space-y-4">
        {all.data && (
          <p className="text-sm text-success" role="status">
            {t.allStarted(all.data.started.length)}
            {all.data.skipped.length > 0 ? ` · ${t.allSkipped(all.data.skipped.length)}` : ""}
          </p>
        )}
        {(all.error || one.error) && <p className="text-sm text-destructive">{errorText(all.error ?? one.error)}</p>}
        <ul className="divide-y divide-border rounded-lg border border-border" data-testid="node-update-list">
          {d.nodes.map((n) => (
            <NodeRow key={n.id} n={n} canUpdate={!!d.panelVersion} pending={one.isPending && one.variables?.id === n.id} onUpdate={() => one.mutate({ id: n.id })} />
          ))}
        </ul>
        {old.length > 0 && d.manualCommand && (
          <div className="space-y-2 rounded-lg border border-border p-3" data-testid="manual-command">
            <p className="text-sm font-medium">{t.manualTitle}</p>
            <p className="text-xs text-muted-foreground">
              {t.manualText} ({old.map((n) => n.name).join(", ")})
            </p>
            <div className="flex items-center gap-2">
              <code className="min-w-0 flex-1 overflow-x-auto whitespace-nowrap rounded bg-muted px-2 py-1 text-xs">{d.manualCommand}</code>
              <CopyButton value={d.manualCommand} />
            </div>
          </div>
        )}
        <AutoSettings settings={d.settings} inWindow={d.inWindow} />
      </CardContent>
    </Card>
  );
}

function NodeRow({ n, canUpdate, pending, onUpdate }: { n: NodeUpdateNode; canUpdate: boolean; pending: boolean; onUpdate: () => void }) {
  const t = useT().nodeUpd;
  const r = n.run;
  const running = r?.state === "running";
  return (
    <li className="space-y-1 px-3 py-2 text-sm" data-testid={`node-update-${n.id}`}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="min-w-0">
          <span className="font-medium">{n.name}</span> <span className="font-mono text-xs text-muted-foreground">{short(n.commit) ?? t.unknownCommit}</span>
        </span>
        <span className="flex flex-wrap items-center gap-2">
          {n.isLocal ? (
            <Badge variant="secondary">{t.local}</Badge>
          ) : !n.online ? (
            <Badge variant="secondary">{t.offline}</Badge>
          ) : n.outdated ? (
            <Badge variant="warning">{t.outdated}</Badge>
          ) : (
            <Badge variant="success">
              <CheckCircle2 /> {t.upToDate}
            </Badge>
          )}
          {!n.isLocal && n.support === "no" && n.outdated && <Badge variant="secondary">{t.unsupported}</Badge>}
          {!n.isLocal && n.outdated && n.support !== "no" && (
            <Button size="sm" variant="outline" onClick={onUpdate} disabled={!canUpdate || !n.online || running || pending}>
              {pending || running ? <Spinner /> : <ArrowUpCircle />} {t.updateNode}
            </Button>
          )}
        </span>
      </div>
      {r && (
        <div className="space-y-1">
          <p className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
            <Badge variant={RUN_VARIANT[r.state]}>{t.run[r.state]}</Badge>
            {t.runLine(r.to, t.trigger[r.trigger], formatDate(r.finishedAt ?? r.startedAt))}
            {running && <span>{t.step(r.step)}</span>}
          </p>
          {r.error && <p className="text-xs text-destructive">{r.error}</p>}
          {r.logTail && (
            <details open={running}>
              <summary className="cursor-pointer text-xs text-muted-foreground">{t.log}</summary>
              <pre className="mt-1 max-h-60 overflow-auto rounded bg-muted p-2 text-xs">{r.logTail}</pre>
            </details>
          )}
        </div>
      )}
    </li>
  );
}

function AutoSettings({ settings, inWindow }: { settings: NodeUpdateSettings; inWindow: boolean }) {
  const t = useT().nodeUpd;
  const utils = trpc.useUtils();
  const [auto, setAuto] = useState(settings.auto);
  const [always, setAlways] = useState(settings.window === null);
  const [start, setStart] = useState(settings.window?.start ?? "03:00");
  const [end, setEnd] = useState(settings.window?.end ?? "05:00");
  useEffect(() => {
    setAuto(settings.auto);
    setAlways(settings.window === null);
    if (settings.window) {
      setStart(settings.window.start);
      setEnd(settings.window.end);
    }
  }, [settings]);
  const save = trpc.admin.updates.setNodeSettings.useMutation({ onSuccess: () => void utils.admin.updates.nodes.invalidate() });
  const valid = always || (/^([01]\d|2[0-3]):[0-5]\d$/.test(start) && /^([01]\d|2[0-3]):[0-5]\d$/.test(end));
  return (
    <div className="space-y-3 border-t border-border pt-4" data-testid="node-update-settings">
      <label className="flex items-start gap-2 text-sm">
        <Checkbox checked={auto} onChange={(e) => setAuto(e.target.checked)} aria-label={t.autoLabel} />
        <span>
          {t.autoLabel}
          <span className="block text-xs text-muted-foreground">{t.autoHint}</span>
        </span>
      </label>
      <div className="space-y-2">
        <p className="text-sm">{t.windowLabel}</p>
        <label className="flex items-center gap-2 text-sm">
          <Checkbox checked={always} onChange={(e) => setAlways(e.target.checked)} aria-label={t.windowAlways} />
          {t.windowAlways}
        </label>
        {!always && (
          <div className="flex flex-wrap items-center gap-2 text-sm">
            {t.windowFrom}
            <Input type="time" className="w-28" value={start} onChange={(e) => setStart(e.target.value)} aria-label={`${t.windowLabel} ${t.windowFrom}`} />
            {t.windowTo}
            <Input type="time" className="w-28" value={end} onChange={(e) => setEnd(e.target.value)} aria-label={`${t.windowLabel} ${t.windowTo}`} />
          </div>
        )}
        <p className="text-xs text-muted-foreground">{inWindow ? t.inWindow : t.outsideWindow}</p>
      </div>
      <div className="flex items-center gap-3">
        <Button size="sm" onClick={() => save.mutate({ auto, window: always ? null : { start, end } })} disabled={!valid || save.isPending}>
          {save.isPending && <Spinner />} {t.save}
        </Button>
        {save.isSuccess && <span className="text-sm text-success" role="status">{t.saved}</span>}
        {save.error && <span className="text-sm text-destructive">{errorText(save.error)}</span>}
      </div>
    </div>
  );
}
