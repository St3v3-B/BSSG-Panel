"use client";
import { ExternalLink, Map as MapIcon, ShieldCheck, Trash2 } from "lucide-react";
import Link from "next/link";
import { useState } from "react";
import type { ServerDetail } from "@panel/api";
import { trpc } from "@/lib/trpc";
import { QueryError } from "@/app/_components/query-error";
import { Alert, AlertDescription, AlertTitle } from "@/app/_components/ui/alert";
import { Badge } from "@/app/_components/ui/badge";
import { Button } from "@/app/_components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/app/_components/ui/card";
import { Checkbox } from "@/app/_components/ui/checkbox";
import { Input } from "@/app/_components/ui/input";
import { Label } from "@/app/_components/ui/label";
import { Skeleton } from "@/app/_components/ui/skeleton";
import { Spinner } from "@/app/_components/ui/spinner";
import { errorText } from "@/app/_lib/errors";
import { useT } from "@/app/_lib/i18n";

/** Kaart-tabblad: BlueMap installeren op een eigen (alleen-lezen) domein, de link tonen en weer verwijderen. */
export function BlueMapManager({ server }: { server: ServerDetail }) {
  const t = useT();
  const b = t.mcx.bluemap;
  const utils = trpc.useUtils();
  const me = trpc.auth.me.useQuery(undefined, { staleTime: 30_000 });
  const st = trpc.bluemap.status.useQuery({ uuid: server.uuid }, { refetchInterval: (q) => (q.state.data?.enabled && !q.state.data.url ? 30_000 : false) });
  const [hostname, setHostname] = useState("");
  const [accept, setAccept] = useState(false);
  const [restart, setRestart] = useState(true);
  const [confirm, setConfirm] = useState(false);
  const [removeData, setRemoveData] = useState(false);
  const done = () => {
    void utils.bluemap.status.invalidate({ uuid: server.uuid });
    void utils.domains.list.invalidate({ uuid: server.uuid });
    void utils.content.list.invalidate({ uuid: server.uuid });
  };
  const enable = trpc.bluemap.enable.useMutation({ onSuccess: done });
  const disable = trpc.bluemap.disable.useMutation({ onSuccess: () => (setConfirm(false), done()) });
  if (st.error) return <QueryError error={st.error} />;
  if (!st.data) return <Skeleton className="h-64 rounded-xl" />;
  const s = st.data;
  // Eigenaar of admin (de server controleert het opnieuw).
  const canManage = server.isOwner || !!me.data?.isAdmin;
  const reasonText = s.reason === "NOT_SUPPORTED" ? b.notSupported : s.reason === "DOMAINS_NOT_ALLOWED" ? b.domainsNotAllowed : s.reason === "NODE_HAS_NO_DOMAINS" ? b.nodeNoDomains : null;
  const host = hostname.trim().toLowerCase();
  const validHost = /^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(host);

  return (
    <div className="max-w-3xl space-y-6" data-testid="bluemap-manager">
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2 text-base">
            <MapIcon className="size-4" /> {b.title}
            {s.enabled && <Badge variant="success">{b.enabled}</Badge>}
            {s.version && <Badge variant="outline">{b.version(s.version)}</Badge>}
          </CardTitle>
          <CardDescription>{b.intro}</CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          {reasonText && !s.enabled && (
            <Alert variant="info" data-testid="bluemap-unavailable">
              <AlertDescription>{reasonText}</AlertDescription>
            </Alert>
          )}

          {s.enabled && s.domain && (
            <div className="space-y-3 rounded-lg border border-border p-3" data-testid="bluemap-domain">
              <div className="flex flex-wrap items-center gap-2 text-sm">
                <code className="font-mono font-medium">{s.domain.hostname}</code>
                {s.domain.readOnly && (
                  <Badge variant="outline">
                    <ShieldCheck className="size-3" /> {b.readOnly}
                  </Badge>
                )}
                {s.url && <Badge variant="secondary">{t.dns.ssl[s.domain.sslStatus].label}</Badge>}
              </div>
              {s.url ? (
                <Button asChild size="sm">
                  <a href={s.url} target="_blank" rel="noreferrer noopener" data-testid="bluemap-open">
                    <ExternalLink /> {b.open}
                  </a>
                </Button>
              ) : (
                <Alert variant="warning">
                  <div className="space-y-2">
                    <AlertDescription>{b.pendingVerify}</AlertDescription>
                    <Button asChild size="sm" variant="outline">
                      <Link href={`/servers/${server.uuid}/domains`}>{b.goDomains}</Link>
                    </Button>
                  </div>
                </Alert>
              )}
              <p className="text-xs text-muted-foreground">{b.firstRender}</p>
            </div>
          )}

          {canManage && s.supported && (
            <form
              className="space-y-3"
              onSubmit={(e) => {
                e.preventDefault();
                if (validHost && accept) enable.mutate({ uuid: server.uuid, hostname: host, acceptDownload: true, restart });
              }}
            >
              <div className="space-y-1.5">
                <Label htmlFor="bluemap-host">{b.hostname}</Label>
                <Input id="bluemap-host" value={hostname} placeholder={s.domain?.hostname ?? b.hostnamePlaceholder} onChange={(e) => setHostname(e.target.value)} className="font-mono" aria-invalid={(host.length > 0 && !validHost) || undefined} />
                <p className="text-xs text-muted-foreground">{b.hostnameHint}</p>
              </div>
              <label className="flex items-start gap-2 text-sm">
                <Checkbox checked={accept} onChange={(e) => setAccept(e.target.checked)} data-testid="bluemap-accept" /> <span>{b.accept}</span>
              </label>
              <label className="flex items-center gap-2 text-sm">
                <Checkbox checked={restart} onChange={(e) => setRestart(e.target.checked)} /> {b.restart}
              </label>
              {enable.error && <p className="text-sm text-destructive" role="alert">{errorText(enable.error)}</p>}
              <Button type="submit" disabled={!validHost || !accept || enable.isPending}>
                {enable.isPending ? <Spinner /> : <MapIcon />} {enable.isPending ? b.enabling : s.enabled ? b.update : b.enable}
              </Button>
            </form>
          )}
          {!canManage && !s.enabled && s.supported && <p className="text-sm text-muted-foreground">{b.noAccess}</p>}

          {canManage && s.enabled && (
            <div className="border-t border-border pt-4">
              {confirm ? (
                <div className="space-y-2" role="alertdialog" aria-label={b.confirmDisable}>
                  <p className="text-sm font-medium">{b.confirmDisable}</p>
                  <label className="flex items-center gap-2 text-sm">
                    <Checkbox checked={removeData} onChange={(e) => setRemoveData(e.target.checked)} /> {b.removeData}
                  </label>
                  {disable.error && <p className="text-sm text-destructive">{errorText(disable.error)}</p>}
                  <div className="flex gap-2">
                    <Button variant="destructive" size="sm" disabled={disable.isPending} onClick={() => disable.mutate({ uuid: server.uuid, removeData })}>
                      {disable.isPending && <Spinner />} {b.disable}
                    </Button>
                    <Button variant="ghost" size="sm" onClick={() => setConfirm(false)}>
                      {t.common.cancel}
                    </Button>
                  </div>
                </div>
              ) : (
                <Button variant="outline" size="sm" className="text-destructive" onClick={() => setConfirm(true)}>
                  <Trash2 /> {b.disable}
                </Button>
              )}
            </div>
          )}
        </CardContent>
      </Card>
      {enable.isSuccess && (
        <Alert variant="info" role="status">
          <div>
            <AlertTitle>{b.enabled}</AlertTitle>
            <AlertDescription>{b.firstRender}</AlertDescription>
          </div>
        </Alert>
      )}
    </div>
  );
}
