"use client";
import { AlertTriangle, Check, CircleMinus, RefreshCw, X } from "lucide-react";
import { useEffect, useState } from "react";
import type { NodeCheck } from "@panel/api";
import { trpc } from "@/lib/trpc";
import { Button } from "@/app/_components/ui/button";
import { Spinner } from "@/app/_components/ui/spinner";
import { useT } from "@/app/_lib/i18n";

const ICON = {
  ok: <Check className="size-4 text-success" />,
  warn: <AlertTriangle className="size-4 text-warning" />,
  fail: <X className="size-4 text-destructive" />,
  skip: <CircleMinus className="size-4 text-muted-foreground" />,
} as const;

/**
 * Controles van het node-domein (admin.nodes.checkReachability): DNS via publieke resolvers en http(s) tot bij de
 * daemon. `poll`: elke 20 s opnieuw (tijdens een join); anders alleen op de knop.
 */
export function NodeChecks({ nodeId, poll = false }: { nodeId: number; poll?: boolean }) {
  const t = useT();
  const c = t.joinChecks;
  // Het panel doet hooguit één echte controle per 5 s per node.
  const q = trpc.admin.nodes.checkReachability.useQuery({ id: nodeId, fresh: true }, { refetchInterval: poll ? 20_000 : false, staleTime: 5_000 });
  const text = (x: NodeCheck) => c.codes[x.code]?.(x.params) ?? x.detail;
  const r = q.data;
  return (
    <div className="space-y-2 rounded-md border border-border p-3" data-testid="node-checks">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div>
          <div className="text-sm font-medium">{c.title}</div>
          <p className="text-xs text-muted-foreground">{c.description}</p>
        </div>
        <Button size="sm" variant="outline" disabled={q.isFetching} onClick={() => void q.refetch()} data-testid="node-checks-recheck">
          {q.isFetching ? <Spinner /> : <RefreshCw />} {c.recheck}
        </Button>
      </div>
      {!r && q.isFetching && <p className="text-sm text-muted-foreground">{c.checking}</p>}
      {r && (
        <>
          <ul className="space-y-1.5 text-sm">
            {r.checks.map((x) => (
              <li key={x.id} className="flex items-start gap-2" data-check={x.id} data-status={x.status}>
                <span className="mt-0.5 grid size-5 shrink-0 place-items-center" title={c.status[x.status]}>
                  {ICON[x.status]}
                </span>
                <span>
                  <span className="font-medium">{c.ids[x.id]}</span>
                  {x.status !== "skip" && <span className={x.status === "ok" ? "text-muted-foreground" : ""}> — {text(x)}</span>}
                </span>
              </li>
            ))}
          </ul>
          <p className="text-xs text-muted-foreground">
            {r.ok ? `${c.allOk} ` : ""}
            {r.expectedIp && `${c.expected(r.expectedIp)} · `}
            {c.checkedAt(new Date(r.checkedAt).toLocaleTimeString())}
          </p>
        </>
      )}
      {q.error && <p className="text-xs text-destructive">{q.error.message}</p>}
    </div>
  );
}

/** Voor het aanmaakformulier: wie het DNS-record van het (voorgestelde) node-domein zet. */
export function NodeDnsPreview({ name, fqdn }: { name: string; fqdn: string }) {
  const t = useT();
  const [v, setV] = useState({ name, fqdn });
  useEffect(() => {
    const h = setTimeout(() => setV({ name, fqdn }), 400);
    return () => clearTimeout(h);
  }, [name, fqdn]);
  const q = trpc.admin.nodes.dnsPreview.useQuery({ name: v.name.trim(), fqdn: v.fqdn.trim() || undefined }, { enabled: !!(v.name.trim() || v.fqdn.trim()) });
  const p = q.data;
  if (!p) return null;
  const pv = t.joinChecks.preview;
  return (
    <p className="text-xs text-muted-foreground" data-testid="node-dns-preview" data-via={p.via}>
      {p.via === "own_dns" ? pv.own_dns(p.fqdn, p.zone ?? "") : p.via === "cloudflare" ? pv.cloudflare(p.fqdn, p.zone ?? "") : pv.manual(p.fqdn)}
    </p>
  );
}
