"use client";
/**
 * Beheer › Systeemstatus: uitslagen van de check-registry per panel/node/domein (rood bovenaan), met filters,
 * "Nu controleren", negeren, "Los dit op" (link of veilige actie) en commando's om te kopiëren. Plus de banner
 * "Doorloop de checklist" na een verse installatie (ChecklistBanner, in de admin-layout).
 */
import type { SystemCheckResult, SystemCheckStatus } from "@panel/api";
import { AlertTriangle, CheckCircle2, CircleHelp, ClipboardCheck, Copy, EyeOff, RefreshCw, Wrench, X, XCircle } from "lucide-react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { useMemo, useState } from "react";
import { trpc } from "@/lib/trpc";
import { cn } from "@/lib/utils";
import { Alert, AlertDescription } from "@/app/_components/ui/alert";
import { Badge } from "@/app/_components/ui/badge";
import { Button } from "@/app/_components/ui/button";
import { Card } from "@/app/_components/ui/card";
import { Checkbox } from "@/app/_components/ui/checkbox";
import { Input } from "@/app/_components/ui/input";
import { Select } from "@/app/_components/ui/select";
import { Spinner } from "@/app/_components/ui/spinner";
import { formatDate } from "@/app/_lib/format";
import { useT } from "@/app/_lib/i18n";

type T = ReturnType<typeof useT>["sysStatus"];

/** `{naam}` vervangen door de parameter (onbekende blijven leeg). */
export function fill(tpl: string, params: Record<string, string>): string {
  return tpl.replace(/\{(\w+)\}/g, (_, k: string) => params[k] ?? "").replace(/\s+\(\)/g, "").trim();
}

export function resultText(t: T, r: SystemCheckResult) {
  const title = t.titles[r.checkId] ?? r.title;
  const msgTpl = r.messageKey ? t.msg[r.messageKey] : undefined;
  const message = msgTpl ? fill(msgTpl, r.params) : r.message;
  const hintTpl = r.fixHintKey ? t.hint[r.fixHintKey] : undefined;
  const hint = hintTpl ? fill(hintTpl, r.params) : r.fixHint;
  return { title, message, hint };
}

const ICON: Record<SystemCheckStatus, typeof CheckCircle2> = { ok: CheckCircle2, warn: AlertTriangle, fail: XCircle, unknown: CircleHelp };
const COLOR: Record<SystemCheckStatus, string> = { ok: "text-success", warn: "text-warning", fail: "text-destructive", unknown: "text-muted-foreground" };
const VARIANT = { ok: "success", warn: "warning", fail: "destructive", unknown: "secondary" } as const;

const groupKey = (r: SystemCheckResult) => (r.target.kind === "global" ? "global" : r.target.kind === "node" ? `node:${r.target.id}` : `domain:${r.target.name}`);

export function SystemStatusView() {
  const t = useT().sysStatus;
  const utils = trpc.useUtils();
  const q = trpc.admin.systemStatus.list.useQuery(undefined, { refetchInterval: (d) => (d.state.data?.running ? 3000 : 60_000) });
  const refresh = () => Promise.all([utils.admin.systemStatus.list.invalidate(), utils.admin.systemStatus.checklist.invalidate()]);
  const run = trpc.admin.systemStatus.run.useMutation({ onSuccess: (d) => (utils.admin.systemStatus.list.setData(undefined, d), utils.admin.systemStatus.checklist.invalidate()) });
  const [status, setStatus] = useState<"" | SystemCheckStatus | "problems">("");
  const [category, setCategory] = useState("");
  const [scope, setScope] = useState("");
  const [search, setSearch] = useState("");
  const [showIgnored, setShowIgnored] = useState(true);

  const data = q.data;
  const filtered = useMemo(() => {
    const s = search.trim().toLowerCase();
    return (data?.results ?? []).filter((r) => {
      if (!showIgnored && r.ignored) return false;
      if (status === "problems" ? r.status === "ok" : status && r.status !== status) return false;
      if (category && r.category !== category) return false;
      if (scope && r.target.kind !== scope) return false;
      if (s) {
        const { title, message } = resultText(t, r);
        const name = r.target.kind === "global" ? "" : r.target.name;
        if (![title, message, name, r.checkId].some((x) => x.toLowerCase().includes(s))) return false;
      }
      return true;
    });
  }, [data, status, category, scope, search, showIgnored, t]);

  // Groepen in volgorde van hun ergste uitslag (de lijst komt al gesorteerd: rood bovenaan).
  const groups = useMemo(() => {
    const m = new Map<string, SystemCheckResult[]>();
    for (const r of filtered) m.set(groupKey(r), [...(m.get(groupKey(r)) ?? []), r]);
    return [...m.entries()];
  }, [filtered]);

  if (!data) return <Spinner className="mx-auto mt-10 size-6 text-muted-foreground" />;
  const active = data.results.filter((r) => !r.ignored);
  const fail = active.filter((r) => r.status === "fail").length;
  const warn = active.filter((r) => r.status === "warn").length;
  const busy = run.isPending || data.running;

  return (
    <div className="space-y-4" data-testid="system-status">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="text-sm">
          <span className={cn("font-medium", fail ? "text-destructive" : warn ? "text-warning" : "text-success")} data-testid="system-status-summary">
            {t.summary(fail, warn)}
          </span>
          <span className="ml-2 text-muted-foreground">{data.lastRunAt ? t.lastRun(formatDate(data.lastRunAt)) : t.neverRun}</span>
        </div>
        <Button onClick={() => run.mutate(undefined)} disabled={busy} data-testid="system-status-run">
          {busy ? <Spinner className="size-4" /> : <RefreshCw className="size-4" />} {busy ? t.running : t.runNow}
        </Button>
      </div>

      {data.checklist.total > 0 && (
        <Card className="flex flex-wrap items-center gap-3 p-4" data-testid="system-checklist-progress">
          <ClipboardCheck className="size-5 text-admin" aria-hidden />
          <div className="font-medium">{t.checklist.title}</div>
          <div className="text-sm text-muted-foreground">{t.checklist.progress(data.checklist.total - data.checklist.open, data.checklist.total)}</div>
        </Card>
      )}

      <div className="grid grid-cols-2 gap-2 sm:flex sm:flex-wrap sm:items-center">
        <Select aria-label={t.filters.status} value={status} onChange={(e) => setStatus(e.target.value as typeof status)} className="sm:w-40" data-testid="filter-status">
          <option value="">{`${t.filters.status}: ${t.filters.all}`}</option>
          <option value="problems">{`${t.status.fail} + ${t.status.warn}`}</option>
          {(["fail", "warn", "unknown", "ok"] as const).map((s) => (
            <option key={s} value={s}>
              {t.status[s]}
            </option>
          ))}
        </Select>
        <Select aria-label={t.filters.category} value={category} onChange={(e) => setCategory(e.target.value)} className="sm:w-44" data-testid="filter-category">
          <option value="">{`${t.filters.category}: ${t.filters.all}`}</option>
          {(Object.keys(t.category) as Array<keyof T["category"]>).map((c) => (
            <option key={c} value={c}>
              {t.category[c]}
            </option>
          ))}
        </Select>
        <Select aria-label={t.filters.target} value={scope} onChange={(e) => setScope(e.target.value)} className="sm:w-40" data-testid="filter-scope">
          <option value="">{`${t.filters.target}: ${t.filters.all}`}</option>
          {(["global", "node", "domain"] as const).map((s) => (
            <option key={s} value={s}>
              {t.scope[s]}
            </option>
          ))}
        </Select>
        <Input aria-label={t.filters.search} placeholder={t.filters.search} value={search} onChange={(e) => setSearch(e.target.value)} className="sm:w-56" />
        <label className="col-span-2 flex items-center gap-2 text-sm text-muted-foreground">
          <Checkbox checked={showIgnored} onChange={(e) => setShowIgnored(e.target.checked)} /> {t.filters.showIgnored}
        </label>
      </div>

      {groups.length === 0 && <p className="py-8 text-center text-sm text-muted-foreground">{data.results.length ? t.empty : t.neverRun}</p>}
      {groups.map(([key, rs]) => {
        const tg = rs[0]!.target;
        const label = tg.kind === "global" ? t.groups.global : tg.kind === "node" ? t.groups.node(tg.name) : t.groups.domain(tg.name);
        return (
          <Card key={key} className="overflow-hidden" data-testid={`group-${key}`}>
            <div className="flex items-center justify-between gap-2 border-b px-4 py-2.5">
              <h2 className="font-semibold">{label}</h2>
              {tg.kind !== "global" && (
                <Button size="sm" variant="ghost" onClick={() => run.mutate({ target: tg })} disabled={busy} aria-label={`${t.recheck}: ${label}`}>
                  <RefreshCw className="size-4" /> <span className="max-sm:sr-only">{t.recheck}</span>
                </Button>
              )}
            </div>
            <ul className="divide-y">
              {rs.map((r) => (
                <ResultRow key={r.key} r={r} t={t} onChanged={refresh} />
              ))}
            </ul>
          </Card>
        );
      })}
    </div>
  );
}

function ResultRow({ r, t, onChanged }: { r: SystemCheckResult; t: T; onChanged: () => unknown }) {
  const { title, message, hint } = resultText(t, r);
  const Icon = ICON[r.status];
  const ignore = trpc.admin.systemStatus.ignore.useMutation({ onSuccess: onChanged });
  const fix = trpc.admin.systemStatus.fix.useMutation({ onSuccess: onChanged });
  const err = fix.error ?? ignore.error;
  return (
    <li className={cn("flex flex-col gap-2 px-4 py-3 sm:flex-row sm:items-start", r.ignored && "opacity-60")} data-testid={`result-${r.key}`} data-status={r.status}>
      <Icon className={cn("mt-0.5 size-5 shrink-0", COLOR[r.status])} aria-hidden />
      <div className="min-w-0 flex-1 space-y-1">
        <div className="flex flex-wrap items-center gap-2">
          <span className="font-medium">{title}</span>
          <Badge variant={VARIANT[r.status]}>{t.status[r.status]}</Badge>
          <Badge variant="outline">{t.category[r.category]}</Badge>
          {r.ignored && <Badge variant="secondary">{t.ignored}</Badge>}
        </div>
        <p className="break-words text-sm text-muted-foreground">{message}</p>
        {r.status !== "ok" && hint && <p className="text-sm">{hint}</p>}
        {r.status !== "ok" && r.commands.length > 0 && <Commands commands={r.commands} t={t} />}
        {fix.isSuccess && <p className="text-sm text-success">{t.fixed}</p>}
        {err && <p className="text-sm text-destructive">{t.errors[err.message] ?? err.message}</p>}
        <p className="text-xs text-muted-foreground">{t.checkedAt(formatDate(r.checkedAt))}</p>
      </div>
      <div className="flex shrink-0 flex-wrap gap-2">
        {r.status !== "ok" && r.fixAction?.kind === "action" && (
          <Button size="sm" onClick={() => fix.mutate({ key: r.key })} disabled={fix.isPending} data-testid="fix">
            {fix.isPending ? <Spinner className="size-4" /> : <Wrench className="size-4" />} {t.fix}
          </Button>
        )}
        {r.status !== "ok" && r.fixAction?.kind === "link" && (
          <Button size="sm" variant="outline" asChild>
            <Link href={r.fixAction.href}>{t.open}</Link>
          </Button>
        )}
        {(r.status !== "ok" || r.ignored) && (
          <Button size="sm" variant="ghost" onClick={() => ignore.mutate({ key: r.key, ignored: !r.ignored })} disabled={ignore.isPending} data-testid="ignore">
            <EyeOff className="size-4" /> {r.ignored ? t.unignore : t.ignore}
          </Button>
        )}
      </div>
    </li>
  );
}

function Commands({ commands, t }: { commands: string[]; t: T }) {
  const [copied, setCopied] = useState(false);
  const text = commands.join("\n");
  return (
    <div className="space-y-1">
      <p className="text-xs text-muted-foreground">{t.commandsTitle}</p>
      <div className="relative">
        <pre className="overflow-x-auto rounded-md bg-muted p-3 pr-12 font-mono text-xs" data-testid="commands">
          {text}
        </pre>
        <Button
          size="sm"
          variant="ghost"
          className="absolute right-1 top-1"
          aria-label={copied ? t.copied : t.copy}
          onClick={() => void navigator.clipboard?.writeText(text).then(() => (setCopied(true), setTimeout(() => setCopied(false), 1500)))}
        >
          <Copy className="size-4" />
        </Button>
      </div>
    </div>
  );
}

/** Banner na een verse installatie, tot alles groen of genegeerd is (of verborgen). Niet op de pagina zelf. */
export function ChecklistBanner({ hideOnPage = true }: { hideOnPage?: boolean }) {
  const t = useT().sysStatus;
  const utils = trpc.useUtils();
  const q = trpc.admin.systemStatus.checklist.useQuery(undefined, { staleTime: 60_000, retry: false });
  const pathname = usePathname() ?? "";
  const dismiss = trpc.admin.systemStatus.dismissChecklist.useMutation({ onSuccess: () => utils.admin.systemStatus.checklist.invalidate() });
  if (!q.data?.show || (hideOnPage && pathname.startsWith("/admin/system-status"))) return null;
  return (
    <Alert variant="info" className="mb-4 items-center" data-testid="checklist-banner">
      <ClipboardCheck aria-hidden />
      <AlertDescription className="flex-1">{t.checklist.banner(q.data.open)}</AlertDescription>
      <Button size="sm" asChild>
        <Link href="/admin/system-status">{t.checklist.bannerLink}</Link>
      </Button>
      <Button size="sm" variant="ghost" onClick={() => dismiss.mutate()} aria-label={t.checklist.dismiss}>
        <X className="size-4" />
      </Button>
    </Alert>
  );
}
