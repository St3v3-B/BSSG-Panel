"use client";
import { Bug, ExternalLink } from "lucide-react";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { useState } from "react";
import type { ErrorGroup } from "@panel/api";
import { ErrorSource } from "@panel/api/schemas";
import { trpc } from "@/lib/trpc";
import { QueryError } from "@/app/_components/query-error";
import { Badge } from "@/app/_components/ui/badge";
import { Button } from "@/app/_components/ui/button";
import { Card, CardContent } from "@/app/_components/ui/card";
import { Checkbox } from "@/app/_components/ui/checkbox";
import { EmptyState } from "@/app/_components/ui/empty-state";
import { Input } from "@/app/_components/ui/input";
import { Label } from "@/app/_components/ui/label";
import { Select } from "@/app/_components/ui/select";
import { Skeleton } from "@/app/_components/ui/skeleton";
import { Spinner } from "@/app/_components/ui/spinner";
import { errorText } from "@/app/_lib/errors";
import { formatDate } from "@/app/_lib/format";
import { useT } from "@/app/_lib/i18n";
import { cn } from "@/lib/utils";

type Status = "open" | "resolved" | "all";
const STATUSES: Status[] = ["open", "resolved", "all"];

/** Beheer > Fouten: gegroepeerd op soort en oorzaak, met aantallen, laatste keer, link en "opgelost". */
export function ErrorsView() {
  const t = useT().obs.err;
  const params = useSearchParams();
  const focus = Number(params?.get("id") ?? "") || null;
  const [status, setStatus] = useState<Status>(focus ? "all" : "open");
  const [source, setSource] = useState<string>("");
  const [search, setSearch] = useState("");
  const [selected, setSelected] = useState<Set<number>>(new Set());
  const utils = trpc.useUtils();
  const input = { status, source: source ? (source as ErrorGroup["source"]) : undefined, search: search.trim() || undefined, limit: 50 };
  const q = trpc.admin.errors.list.useInfiniteQuery(input, { getNextPageParam: (p) => p.nextCursor, refetchInterval: 60_000 });
  const done = async () => {
    setSelected(new Set());
    await utils.admin.errors.invalidate();
  };
  const resolve = trpc.admin.errors.resolve.useMutation({ onSuccess: done });
  const items = q.data?.pages.flatMap((p) => p.items) ?? [];
  const openIds = items.filter((g) => !g.resolvedAt).map((g) => g.id);
  const toggle = (id: number, on: boolean) => setSelected((s) => {
    const n = new Set(s);
    if (on) n.add(id);
    else n.delete(id);
    return n;
  });
  return (
    <div className="space-y-4" data-testid="errors-view">
      <div className="flex flex-wrap items-end gap-3">
        <div role="group" aria-label={t.statusLabel} className="inline-flex rounded-lg border border-input bg-card/40 p-0.5">
          {STATUSES.map((s) => (
            <button key={s} type="button" aria-pressed={status === s} onClick={() => (setStatus(s), setSelected(new Set()))} className={cn("h-10 rounded-md px-3 text-sm font-medium transition-colors md:h-8", status === s ? "bg-primary text-primary-foreground" : "text-muted-foreground hover:text-foreground")}>
              {t.status[s]}
            </button>
          ))}
        </div>
        <div className="space-y-1">
          <Label htmlFor="errors-source">{t.source}</Label>
          <Select id="errors-source" value={source} onChange={(e) => setSource(e.target.value)}>
            <option value="">{t.allSources}</option>
            {ErrorSource.options.map((s) => (
              <option key={s} value={s}>
                {t.sources[s]}
              </option>
            ))}
          </Select>
        </div>
        <div className="min-w-48 flex-1 space-y-1 sm:max-w-xs">
          <Label htmlFor="errors-search">{t.search}</Label>
          <Input id="errors-search" type="search" value={search} placeholder={t.searchPlaceholder} onChange={(e) => setSearch(e.target.value)} />
        </div>
        {selected.size > 0 && (
          <Button onClick={() => resolve.mutate({ ids: [...selected] })} disabled={resolve.isPending} data-testid="errors-resolve-selected">
            {resolve.isPending && <Spinner />} {t.resolveSelected(selected.size)}
          </Button>
        )}
      </div>
      {resolve.error && <p className="text-sm text-destructive">{errorText(resolve.error)}</p>}
      {q.error ? (
        <QueryError error={q.error} />
      ) : !q.data ? (
        <Skeleton className="h-48 rounded-2xl" />
      ) : !items.length ? (
        <Card>
          <EmptyState icon={Bug} title={t.emptyTitle}>
            {status === "open" && !source && !search ? t.emptyOpen : t.emptyFilter}
          </EmptyState>
        </Card>
      ) : (
        <>
          {openIds.length > 1 && (
            <label className="flex items-center gap-2 text-sm text-muted-foreground">
              <Checkbox checked={openIds.every((id) => selected.has(id))} onChange={(e) => setSelected(e.target.checked ? new Set(openIds) : new Set())} /> {t.selectAll}
            </label>
          )}
          <ul className="space-y-3">
            {items.map((g) => (
              <li key={g.id}>
                <GroupCard group={g} selected={selected.has(g.id)} onSelect={(on) => toggle(g.id, on)} initiallyOpen={g.id === focus} onChanged={done} />
              </li>
            ))}
          </ul>
          {q.hasNextPage && (
            <Button variant="outline" onClick={() => q.fetchNextPage()} disabled={q.isFetchingNextPage}>
              {q.isFetchingNextPage && <Spinner />} {t.more}
            </Button>
          )}
        </>
      )}
    </div>
  );
}

function GroupCard({ group: g, selected, onSelect, initiallyOpen, onChanged }: { group: ErrorGroup; selected: boolean; onSelect: (on: boolean) => void; initiallyOpen: boolean; onChanged: () => Promise<void> }) {
  const t = useT().obs.err;
  const [open, setOpen] = useState(initiallyOpen);
  const resolve = trpc.admin.errors.resolve.useMutation({ onSuccess: onChanged });
  const reopen = trpc.admin.errors.reopen.useMutation({ onSuccess: onChanged });
  const detail = trpc.admin.errors.get.useQuery({ id: g.id }, { enabled: open });
  const err = resolve.error ?? reopen.error;
  return (
    <Card data-testid="error-group" className={cn(g.resolvedAt && "opacity-75")}>
      <CardContent className="space-y-3 p-4 sm:p-5">
        <div className="flex gap-3">
          {!g.resolvedAt && <Checkbox className="mt-1" checked={selected} aria-label={t.select(g.cause)} onChange={(e) => onSelect(e.target.checked)} />}
          <div className="min-w-0 flex-1 space-y-1">
            <div className="flex flex-wrap items-center gap-2">
              <Badge variant={g.source === "panel_5xx" || g.source === "server_crash" ? "destructive" : g.source === "daemon" ? "warning" : "secondary"}>{t.sources[g.source] ?? g.source}</Badge>
              <code className="truncate font-mono text-xs text-muted-foreground">{g.kind}</code>
              <span className="ml-auto text-sm font-semibold tabular-nums" aria-label={`${g.count}`}>
                {t.count(g.count)}
              </span>
            </div>
            <p className="break-words text-sm font-medium">{g.lastMessage}</p>
            <p className="text-xs text-muted-foreground">
              {t.lastSeen(formatDate(g.lastSeenAt))} · {t.firstSeen(formatDate(g.firstSeenAt))}
              {g.server && (
                <>
                  {" · "}
                  {t.server}:{" "}
                  <Link className="underline-offset-2 hover:underline" href={`/servers/${g.server.uuid}`}>
                    {g.server.name}
                  </Link>
                </>
              )}
              {g.node && (
                <>
                  {" · "}
                  {t.node}:{" "}
                  <Link className="underline-offset-2 hover:underline" href={`/admin/nodes/${g.node.id}`}>
                    {g.node.name}
                  </Link>
                </>
              )}
            </p>
            {g.resolvedAt && <p className="text-xs text-success">{t.resolvedBy(g.resolvedBy, formatDate(g.resolvedAt))}</p>}
          </div>
        </div>
        {err && <p className="text-sm text-destructive">{errorText(err)}</p>}
        <div className="flex flex-wrap gap-2">
          {g.link && (
            <Button asChild size="sm" variant="outline">
              <Link href={g.link}>
                <ExternalLink className="size-4" aria-hidden /> {t.openLog}
              </Link>
            </Button>
          )}
          <Button size="sm" variant="outline" aria-expanded={open} onClick={() => setOpen((x) => !x)}>
            {open ? t.hideDetails : t.details}
          </Button>
          {g.resolvedAt ? (
            <Button size="sm" variant="ghost" onClick={() => reopen.mutate({ id: g.id })} disabled={reopen.isPending}>
              {t.reopen}
            </Button>
          ) : (
            <Button size="sm" onClick={() => resolve.mutate({ ids: [g.id] })} disabled={resolve.isPending}>
              {resolve.isPending && <Spinner />} {t.resolve}
            </Button>
          )}
        </div>
        {open && (
          <div className="space-y-2 rounded-xl border border-border p-3" data-testid="error-detail">
            <div className="text-xs text-muted-foreground">
              {t.cause}: <code className="break-all font-mono">{g.cause}</code>
            </div>
            <div className="text-sm font-medium">{t.samples}</div>
            {detail.error ? (
              <QueryError error={detail.error} />
            ) : !detail.data ? (
              <Skeleton className="h-16" />
            ) : detail.data.samples.length ? (
              <ul className="space-y-1 text-xs">
                {detail.data.samples.map((s, i) => (
                  <li key={i} className="flex flex-wrap gap-x-2">
                    <span className="tabular-nums text-muted-foreground">{formatDate(s.at)}</span>
                    {s.server && <span className="text-muted-foreground">({s.server.name})</span>}
                    <span className="break-all">{s.message}</span>
                  </li>
                ))}
              </ul>
            ) : (
              <p className="text-xs text-muted-foreground">{t.noSamples}</p>
            )}
          </div>
        )}
      </CardContent>
    </Card>
  );
}
