"use client";
/** Admin, Node: poorten automatisch openen in de thuisrouter (UPnP). De daemon doet het werk. */
import { Router } from "lucide-react";
import { useState } from "react";
import type { Node, UpnpSettings } from "@panel/api";
import { trpc } from "@/lib/trpc";
import { Alert, AlertDescription } from "@/app/_components/ui/alert";
import { Badge } from "@/app/_components/ui/badge";
import { Button } from "@/app/_components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/app/_components/ui/card";
import { Checkbox } from "@/app/_components/ui/checkbox";
import { Skeleton } from "@/app/_components/ui/skeleton";
import { Table } from "@/app/_components/ui/table";
import { useT } from "@/app/_lib/i18n";
import { AdminError } from "./nodes";

const KINDS = ["games", "sftp", "web", "mail"] as const;

export function NodeUpnp({ node }: { node: Node }) {
  const t = useT();
  const m = t.upnp;
  const utils = trpc.useUtils();
  const q = trpc.admin.nodes.upnp.useQuery({ id: node.id }, { refetchInterval: (s) => (s.state.data?.state === "working" ? 2_000 : 15_000), retry: false });
  const [form, setForm] = useState<UpnpSettings | null>(null);
  const save = trpc.admin.nodes.setUpnp.useMutation({
    onSuccess: (d) => {
      setForm(null);
      utils.admin.nodes.upnp.setData({ id: node.id }, d);
    },
  });
  if (q.error && !q.data) return <AdminError error={q.error} />;
  if (!q.data) return <Skeleton className="h-32 rounded-xl" />;
  const s = q.data;
  const f = form ?? s.settings;
  const set = (patch: Partial<UpnpSettings>) => {
    save.reset();
    setForm({ ...f, ...patch });
  };
  const notes = [
    s.state === "no_gateway" && m.noGateway,
    s.state === "public_ip" && s.settings.enabled && m.publicIp,
    s.state === "error" && s.error,
    s.doubleNat && m.doubleNat,
    s.leftover > 0 && m.leftover(s.leftover),
  ].filter((x): x is string => !!x);

  return (
    <Card data-testid="node-upnp">
      <CardHeader>
        <CardTitle className="flex items-center gap-2 text-base">
          <Router className="size-4" /> {m.title}
          <Badge variant={s.state === "ok" ? "success" : s.state === "error" || s.state === "no_gateway" ? "destructive" : "secondary"} data-testid="upnp-state">
            {m.state[s.state]}
          </Badge>
        </CardTitle>
        <CardDescription>{m.intro}</CardDescription>
      </CardHeader>
      <CardContent className="space-y-4 text-sm">
        {!s.supported ? (
          <p className="text-muted-foreground">{m.unsupported}</p>
        ) : (
          <>
            <label className="flex items-center gap-2 font-medium">
              <Checkbox checked={f.enabled} onChange={(e) => set({ enabled: e.target.checked })} /> {m.enable}
            </label>
            {f.enabled && (
              <div className="space-y-2 pl-6">
                {KINDS.map((k) => (
                  <label key={k} className="flex items-center gap-2">
                    <Checkbox checked={f[k]} onChange={(e) => set({ [k]: e.target.checked })} /> {m.kinds[k]}
                  </label>
                ))}
                {f.games && <p className="text-xs text-muted-foreground">{m.gamesNote}</p>}
                {f.mail && <p className="text-xs text-muted-foreground">{m.mailNote}</p>}
                <p className="text-xs text-muted-foreground">{m.security}</p>
              </div>
            )}
            <div className="flex items-center gap-3">
              <Button size="sm" disabled={!form || save.isPending} onClick={() => save.mutate({ id: node.id, settings: f })}>
                {m.save}
              </Button>
              {save.isSuccess && !form && <span className="text-muted-foreground">{m.saved}</span>}
            </div>
            {save.error && <AdminError error={save.error} />}
            {notes.map((x) => (
              <Alert key={x} variant="warning">
                <AlertDescription>{x}</AlertDescription>
              </Alert>
            ))}
            {s.gateway && s.externalIp && <p className="text-muted-foreground">{m.router(s.gateway, s.externalIp)}</p>}
            {s.ports.length > 0 && (
              <>
                <Table data-testid="upnp-ports">
                  <thead>
                    <tr>
                      <th>{m.port}</th>
                      <th>{m.usedBy}</th>
                      <th>{m.result}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {s.ports.map((p) => (
                      <tr key={`${p.proto}${p.port}`}>
                        <td className="font-mono">{`${p.port}/${p.proto}`}</td>
                        <td>{p.serverName ?? m.kinds[p.kind === "game" ? "games" : p.kind]}</td>
                        <td>
                          <Badge variant={p.state === "open" ? "success" : p.state === "pending" ? "secondary" : "destructive"}>{m.portState[p.state]}</Badge>
                          {p.error && <span className="ml-2 text-xs text-muted-foreground">{p.error}</span>}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </Table>
                <p className="text-xs text-muted-foreground">{m.testNote}</p>
              </>
            )}
          </>
        )}
      </CardContent>
    </Card>
  );
}
