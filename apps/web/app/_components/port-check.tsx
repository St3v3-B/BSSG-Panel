"use client";
/** Bereikbaarheid van poorten van buitenaf: serverpagina (game-poorten) en nodepagina (SFTP). */
import { Radar } from "lucide-react";
import type { PortCheckEntry, PortCheckResult } from "@panel/api";
import { trpc } from "@/lib/trpc";
import { Alert, AlertDescription, AlertTitle } from "@/app/_components/ui/alert";
import { Badge } from "@/app/_components/ui/badge";
import { Button } from "@/app/_components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/app/_components/ui/card";
import { errorText } from "@/app/_lib/errors";
import { formatDate } from "@/app/_lib/format";
import { useT } from "@/app/_lib/i18n";

type T = ReturnType<typeof useT>;

/** Concrete stap voor een dichte poort: port-forward naar het LAN-IP (achter NAT) of de firewall openen. */
export function portHint(p: PortCheckEntry, r: Pick<PortCheckResult, "behindNat" | "lanIp">, t: T): string {
  const proto = p.protocol.toUpperCase();
  if (p.forwardTo && (r.behindNat || p.forwardTo !== r.lanIp)) return t.portCheck.forward(p.port, proto, p.forwardTo);
  if (!r.lanIp) return t.portCheck.forwardUnknownLan(p.port, proto);
  return t.portCheck.firewall(p.port, proto);
}

const variant = { open: "success", closed: "destructive", unknown: "outline" } as const;

export function PortCheckView({ result, t }: { result: PortCheckResult; t: T }) {
  const closed = result.ports.filter((p) => p.state === "closed");
  const udpUnknown = result.ports.some((p) => p.protocol === "udp" && p.state === "unknown" && p.reason === "no_reply");
  return (
    <div className="space-y-3 text-sm" data-testid="port-check-result">
      <p className="text-xs text-muted-foreground">
        {t.portCheck.checkedAt(formatDate(result.checkedAt))}
        {result.vantage && <> · {result.vantage.kind === "panel" ? t.portCheck.fromPanel : t.portCheck.fromNode(result.vantage.nodeName ?? "?")}</>}
      </p>
      {result.unavailable && (
        <Alert variant={result.unavailable === "NO_PORTS" ? "default" : "info"}>
          <AlertDescription>{t.portCheck.unavailable[result.unavailable]}</AlertDescription>
        </Alert>
      )}
      {closed.length > 0 && (
        <Alert variant="warning" data-testid="port-check-warning">
          <AlertTitle>{t.portCheck.warnTitle}</AlertTitle>
          <AlertDescription>
            <p>{t.portCheck.warnText}</p>
            <ul className="mt-1 list-disc pl-5">
              {[...new Map(closed.map((p) => [`${p.port}/${p.protocol}`, p])).values()].map((p) => (
                <li key={`${p.port}/${p.protocol}`}>{portHint(p, result, t)}</li>
              ))}
            </ul>
          </AlertDescription>
        </Alert>
      )}
      <ul className="divide-y divide-border rounded-lg border border-border">
        {result.ports.map((p) => (
          <li key={`${p.port}/${p.protocol}`} className="flex flex-wrap items-center gap-2 px-3 py-2">
            <code className="font-mono text-[13px]">
              {p.host ? `${p.host}:` : ""}
              {p.port}/{p.protocol.toUpperCase()}
            </code>
            {p.label && <span className="text-xs text-muted-foreground">{p.label}</span>}
            {p.role === "bedrock" && <span className="text-xs text-muted-foreground">Bedrock</span>}
            <span className="ml-auto flex items-center gap-2">
              {p.reason && p.state !== "open" && <span className="text-xs text-muted-foreground">{t.portCheck.reason[p.reason]}</span>}
              {p.latencyMs !== null && p.state === "open" && <span className="text-xs text-muted-foreground">{p.latencyMs} ms</span>}
              <Badge variant={variant[p.state]} data-testid={`port-${p.port}-${p.protocol}`}>
                {t.portCheck[p.state]}
              </Badge>
            </span>
          </li>
        ))}
      </ul>
      {udpUnknown && <p className="text-xs text-muted-foreground">{t.portCheck.udpUnknown}</p>}
    </div>
  );
}

/** Kaart op de serverpagina (game-servers met poorten). */
export function ServerPortCheckCard({ uuid }: { uuid: string }) {
  const t = useT();
  const utils = trpc.useUtils();
  const cached = trpc.servers.portCheck.useQuery({ uuid });
  const run = trpc.servers.checkPorts.useMutation({
    onSuccess: (r) => {
      utils.servers.portCheck.setData({ uuid }, r);
      void utils.servers.list.invalidate();
    },
  });
  const result = run.data ?? cached.data ?? null;
  return (
    <PortCheckCardShell title={t.portCheck.title} intro={t.portCheck.intro} t={t} result={result} pending={run.isPending} error={run.error ? errorText(run.error, t) : null} onRun={() => run.mutate({ uuid })} />
  );
}

/** Kaart op de nodepagina (admin): de SFTP-poort van de node. */
export function NodeSftpCheckCard({ nodeId }: { nodeId: number }) {
  const t = useT();
  const run = trpc.admin.nodes.checkSftpPort.useMutation();
  return (
    <PortCheckCardShell title={t.portCheck.sftpTitle} intro={t.portCheck.sftpIntro} t={t} result={run.data ?? null} pending={run.isPending} error={run.error ? errorText(run.error, t) : null} onRun={() => run.mutate({ id: nodeId })} />
  );
}

function PortCheckCardShell(p: { title: string; intro: string; t: T; result: PortCheckResult | null; pending: boolean; error: string | null; onRun: () => void }) {
  return (
    <Card data-testid="port-check-card">
      <CardHeader className="flex flex-row flex-wrap items-start justify-between gap-2">
        <div>
          <CardTitle className="text-base">{p.title}</CardTitle>
          <CardDescription>{p.intro}</CardDescription>
        </div>
        <Button size="sm" variant="outline" onClick={p.onRun} disabled={p.pending}>
          <Radar /> {p.pending ? p.t.portCheck.testing : p.t.portCheck.test}
        </Button>
      </CardHeader>
      <CardContent className="space-y-3">
        {p.error && (
          <Alert variant="destructive">
            <AlertDescription>{p.error}</AlertDescription>
          </Alert>
        )}
        {p.result ? <PortCheckView result={p.result} t={p.t} /> : <p className="text-sm text-muted-foreground">{p.t.portCheck.never}</p>}
      </CardContent>
    </Card>
  );
}
