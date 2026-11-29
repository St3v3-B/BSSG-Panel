"use client";
/** Admin → Node → DNS: deze node als secundaire nameserver (Knot DNS), sync met de primaire, glue en waarschuwingen. */
import { AlertTriangle, KeyRound, Radio, Server } from "lucide-react";
import Link from "next/link";
import { useState } from "react";
import type { Node, NodeDnsStatus } from "@panel/api";
import { trpc } from "@/lib/trpc";
import { CopyButton } from "@/app/_components/copy-button";
import { Alert, AlertDescription } from "@/app/_components/ui/alert";
import { Badge } from "@/app/_components/ui/badge";
import { Button } from "@/app/_components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/app/_components/ui/card";
import { Input } from "@/app/_components/ui/input";
import { Skeleton } from "@/app/_components/ui/skeleton";
import { Spinner } from "@/app/_components/ui/spinner";
import { formatDate } from "@/app/_lib/format";
import { useT } from "@/app/_lib/i18n";
import { AdminError, Field } from "./nodes";

type Form = { hostname: string; ipv4: string; ipv6: string };

const healthVariant = (h: string) => (h === "ok" ? "success" : h === "lagging" ? "warning" : h === "unreachable" ? "destructive" : "secondary");

const fromStatus = (s: NodeDnsStatus): Form => ({ hostname: s.hostname ?? s.suggestedHostname, ipv4: s.ipv4 ?? s.nodeIpv4 ?? "", ipv6: s.ipv6 ?? "" });

export function NodeDns({ node }: { node: Node }) {
  const t = useT();
  const m = t.dnsSecondary;
  const utils = trpc.useUtils();
  const st = trpc.admin.nodes.dnsStatus.useQuery({ id: node.id }, { refetchInterval: 30_000 });
  const [form, setForm] = useState<Form | null>(null);
  const done = (data: NodeDnsStatus) => {
    setForm(null);
    utils.admin.nodes.dnsStatus.setData({ id: node.id }, data);
  };
  const save = trpc.admin.nodes.setDns.useMutation({ onSuccess: done });
  const rotate = trpc.admin.nodes.rotateDnsTsig.useMutation({ onSuccess: done });
  const port = trpc.admin.nodes.checkDnsPort.useMutation({ onSuccess: () => void utils.admin.nodes.dnsStatus.invalidate({ id: node.id }) });
  if (st.error) return <AdminError error={st.error} />;
  if (!st.data) return <Skeleton className="h-32 rounded-xl" />;
  const s = st.data;
  const f = form ?? fromStatus(s);
  const set = (patch: Partial<Form>) => setForm({ ...f, ...patch });
  const submit = (enabled: boolean) =>
    save.mutate({ id: node.id, enabled, hostname: f.hostname.trim().toLowerCase(), ipv4: f.ipv4.trim() || null, ipv6: f.ipv6.trim() || null });
  const pc = port.data ?? s.portCheck;
  const editing = form !== null || s.enabled;

  return (
    <Card data-testid="node-dns">
      <CardHeader>
        <CardTitle className="flex flex-wrap items-center gap-2 text-base">
          <Radio className="size-4" /> {m.title}
          {s.available && s.hostname && (
            <Badge variant={healthVariant(s.health)} data-testid="dns-health">
              {m.health[s.health] ?? s.health}
            </Badge>
          )}
        </CardTitle>
        <CardDescription>{m.description}</CardDescription>
      </CardHeader>
      <CardContent className="space-y-5 text-sm">
        {s.warnings.length > 0 && (
          <div className="space-y-2" data-testid="dns-warnings">
            {s.warnings.map((w) => (
              <Alert key={`${w.kind}:${w.message}`} variant="warning">
                <AlertTriangle />
                <AlertDescription>{m.warn[w.kind] ?? w.message}</AlertDescription>
              </Alert>
            ))}
          </div>
        )}

        {!s.available ? (
          <p className="text-muted-foreground">{m.localNote}</p>
        ) : !editing ? (
          <div className="space-y-2">
            <Button variant="outline" onClick={() => setForm(fromStatus(s))} data-testid="dns-enable">
              {m.enable}
            </Button>
            <p className="text-xs text-muted-foreground">{m.joinHint}</p>
          </div>
        ) : (
          <div className="space-y-3" data-testid="dns-form">
            <div className="grid gap-3 sm:grid-cols-3">
              <Field
                id={`dns-host-${node.id}`}
                label={m.hostname}
                hint={
                  <>
                    {m.hostnameHint(s.nsDomain)} {m.sameSource}
                  </>
                }
              >
                <Input id={`dns-host-${node.id}`} value={f.hostname} onChange={(e) => set({ hostname: e.target.value })} />
              </Field>
              <Field id={`dns-v4-${node.id}`} label={m.ipv4} hint={s.nodeIpv4 && s.nodeIpv4 !== f.ipv4 ? m.ipHint(s.nodeIpv4) : undefined}>
                <Input id={`dns-v4-${node.id}`} inputMode="decimal" value={f.ipv4} onChange={(e) => set({ ipv4: e.target.value })} placeholder="203.0.113.10" />
              </Field>
              <Field id={`dns-v6-${node.id}`} label={m.ipv6}>
                <Input id={`dns-v6-${node.id}`} value={f.ipv6} onChange={(e) => set({ ipv6: e.target.value })} placeholder="2001:db8::10" />
              </Field>
            </div>
            <p className="text-xs text-muted-foreground">{m.firewall}</p>
            <div className="flex flex-wrap gap-2">
              <Button onClick={() => submit(true)} disabled={save.isPending || !f.hostname || (!f.ipv4 && !f.ipv6)} data-testid="dns-save">
                {save.isPending && <Spinner />} {s.enabled ? m.save : m.enable}
              </Button>
              {form !== null && !s.enabled && (
                <Button variant="ghost" onClick={() => setForm(null)}>
                  {t.common.cancel}
                </Button>
              )}
              {s.enabled && (
                <Button variant="ghost" className="text-destructive" onClick={() => submit(false)} disabled={save.isPending} data-testid="dns-disable">
                  {m.disable}
                </Button>
              )}
            </div>
            {save.error && <AdminError error={save.error} />}
            {save.isSuccess && (
              <p className="text-xs text-success" role="status">
                {m.saved}
              </p>
            )}
          </div>
        )}

        {s.available && s.enabled && (
          <div className="grid gap-4 sm:grid-cols-2">
            <div className="space-y-1.5" data-testid="dns-tsig">
              <p className="flex items-center gap-1.5 font-medium">
                <KeyRound className="size-4" /> {m.tsig}
              </p>
              {s.tsig && (
                <p className="text-xs text-muted-foreground">
                  {m.tsigText(s.tsig.name)}
                  {s.tsig.rotatedAt && ` · ${m.rotated(formatDate(s.tsig.rotatedAt))}`}
                </p>
              )}
              <Button size="sm" variant="outline" onClick={() => window.confirm(m.rotateConfirm) && rotate.mutate({ id: node.id })} disabled={rotate.isPending} data-testid="dns-rotate">
                {rotate.isPending && <Spinner />} {m.rotate}
              </Button>
              {rotate.error && <AdminError error={rotate.error} />}
            </div>
            <div className="space-y-1.5" data-testid="dns-port">
              <p className="font-medium">{m.port}</p>
              {pc && (
                <p className={pc.udp && pc.tcp ? "text-xs text-success" : "text-xs text-destructive"} role="status">
                  {pc.udp && pc.tcp ? m.portOk : `${m.portUdp(pc.udp)} · ${m.portTcp(pc.tcp)}`} · {formatDate(pc.checkedAt)}
                  {pc.error && !(pc.udp && pc.tcp) && <span className="block text-muted-foreground">{pc.error}</span>}
                </p>
              )}
              <Button size="sm" variant="outline" onClick={() => port.mutate({ id: node.id })} disabled={port.isPending} data-testid="dns-port-check">
                {port.isPending && <Spinner />} {m.portCheck}
              </Button>
              <p className="text-xs text-muted-foreground">{m.portHint}</p>
              {port.error && <AdminError error={port.error} />}
            </div>
          </div>
        )}

        {s.available && s.enabled && (
          <div className="space-y-2" data-testid="dns-zones">
            <p className="font-medium">{m.zones}</p>
            {s.report && <p className="text-xs text-muted-foreground">{m.reportedAt(formatDate(s.report.reportedAt))}</p>}
            {s.report && !s.report.running && <p className="text-xs text-destructive">{s.report.error ?? m.notRunning}</p>}
            {s.zones.length === 0 ? (
              <p className="text-xs text-muted-foreground">{m.noZones}</p>
            ) : (
              <div className="overflow-x-auto rounded-md border border-border">
                <table className="w-full text-xs">
                  <thead className="text-left text-muted-foreground">
                    <tr>
                      <th className="px-3 py-1.5 font-medium">{m.zone}</th>
                      <th className="px-3 py-1.5 font-medium">{m.serial}</th>
                      <th className="px-3 py-1.5 font-medium">{m.primarySerial}</th>
                      <th className="px-3 py-1.5 font-medium">{m.lastTransfer}</th>
                      <th className="px-3 py-1.5 font-medium">{m.lastRefresh}</th>
                      <th className="px-3 py-1.5" />
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-border">
                    {s.zones.map((z) => (
                      <tr key={z.name}>
                        <td className="px-3 py-1.5 font-mono">{z.name}</td>
                        <td className="px-3 py-1.5 font-mono">{z.serial ?? "–"}</td>
                        <td className="px-3 py-1.5 font-mono">{z.primarySerial ?? "–"}</td>
                        <td className="px-3 py-1.5">{z.lastTransferAt ? formatDate(z.lastTransferAt) : "–"}</td>
                        <td className="px-3 py-1.5">{z.lastRefreshAt ? formatDate(z.lastRefreshAt) : "–"}</td>
                        <td className="px-3 py-1.5">
                          {z.inSync ? (
                            <Badge variant="success">{m.inSync}</Badge>
                          ) : (
                            <Badge variant="warning" title={z.error ?? undefined}>
                              {z.lagSince ? m.behindSince(formatDate(z.lagSince)) : (z.error ?? m.health.lagging)}
                            </Badge>
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
            {s.report && s.report.errors.length > 0 && (
              <details className="text-xs">
                <summary className="cursor-pointer text-muted-foreground">{m.logErrors}</summary>
                <pre className="mt-1 max-h-48 overflow-auto whitespace-pre-wrap rounded-md border border-border bg-background/60 p-2 font-mono">{s.report.errors.join("\n")}</pre>
              </details>
            )}
            <p className="text-xs text-muted-foreground">{m.lagNote(s.lagMinutes)}</p>
          </div>
        )}

        <div className="space-y-2" data-testid="dns-nameservers">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <p className="flex items-center gap-1.5 font-medium">
              <Server className="size-4" /> {m.all}
            </p>
            <Link href="/admin/settings/dns-server#nameservers" className="text-xs text-primary underline-offset-2 hover:underline" data-testid="dns-overview-link">
              {m.overviewLink}
            </Link>
          </div>
          <ul className="divide-y divide-border rounded-md border border-border">
            {s.nameservers.map((n) => (
              <li key={n.id} className="flex flex-wrap items-center justify-between gap-2 px-3 py-1.5">
                <span className="flex flex-wrap items-center gap-2">
                  <code className="font-mono text-xs">{n.hostname}</code>
                  <Badge variant="secondary">{m.role[n.role] ?? n.role}</Badge>
                  {n.nodeName && <span className="text-xs text-muted-foreground">{m.node}: {n.nodeName}</span>}
                  <span className="text-xs text-muted-foreground">{[n.ipv4, n.ipv6].filter(Boolean).join(" · ")}</span>
                </span>
                <span className="flex items-center gap-2 text-xs text-muted-foreground">
                  {n.role === "secondary" && n.enabled && <span>{m.zonesCount(n.zones)}</span>}
                  {n.behind > 0 && <span className="text-warning">{m.behindCount(n.behind)}</span>}
                  <Badge variant={healthVariant(n.health)}>{m.health[n.health] ?? n.health}</Badge>
                </span>
              </li>
            ))}
          </ul>
        </div>

        {s.glue.length > 0 && (
          <div className="space-y-2" data-testid="dns-glue">
            <p className="font-medium">{m.glue}</p>
            <p className="text-xs text-muted-foreground">{s.glue.some((g) => g.auto) ? m.glueAuto(s.nsDomain) : m.glueManual(s.nsDomain)}</p>
            <ul className="divide-y divide-border rounded-md border border-border">
              {s.glue.map((g) => (
                <li key={`${g.hostname}-${g.type}`} className="flex flex-wrap items-center justify-between gap-2 px-3 py-1.5">
                  <code className="font-mono text-xs">
                    {g.hostname} {g.type} {g.value}
                  </code>
                  <CopyButton value={g.value} />
                </li>
              ))}
            </ul>
          </div>
        )}
      </CardContent>
    </Card>
  );
}
