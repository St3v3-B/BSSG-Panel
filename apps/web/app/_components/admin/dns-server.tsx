"use client";
/** Beheer › Instellingen › DNS-server: eigen DNS (PowerDNS, compose-profiel dns) aan/uit, status en nameservers. */
import { useState } from "react";
import { DnsAccessMode, type DnsAccessSettings } from "@panel/api/schemas";
import { trpc } from "@/lib/trpc";
import { Input } from "@/app/_components/ui/input";
import { Label } from "@/app/_components/ui/label";
import { Badge } from "@/app/_components/ui/badge";
import { Button } from "@/app/_components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/app/_components/ui/card";
import { Skeleton } from "@/app/_components/ui/skeleton";
import { Spinner } from "@/app/_components/ui/spinner";
import { Switch } from "@/app/_components/mail/primitives";
import { errorText } from "@/app/_lib/errors";
import { useT } from "@/app/_lib/i18n";
import { DnsNameservers } from "./dns-nameservers";

export function DnsServerSettings() {
  const t = useT().ownDns.admin;
  const utils = trpc.useUtils();
  const q = trpc.admin.dnsServer.status.useQuery();
  const set = trpc.admin.dnsServer.setEnabled.useMutation({
    onSuccess: (s) => {
      utils.admin.dnsServer.status.setData(undefined, s);
      void utils.dns.status.invalidate();
    },
  });
  const sync = trpc.admin.dnsServer.syncAll.useMutation();
  if (q.error) return <p className="text-sm text-destructive">{errorText(q.error)}</p>;
  if (!q.data) return <Skeleton className="h-48 rounded-xl" />;
  const s = q.data;
  const toggle = (on: boolean) => {
    if (!on && !window.confirm(t.disableConfirm)) return;
    set.mutate({ enabled: on });
  };
  return (
    <>
      <Card data-testid="dns-server">
        <CardHeader>
          <CardTitle className="text-base">{t.title}</CardTitle>
          <CardDescription>{t.text}</CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          <label className="flex items-center justify-between gap-3 rounded-xl border border-border p-4">
            <span className="text-sm font-medium">{t.enabled}</span>
            <Switch checked={s.enabled} onCheckedChange={toggle} disabled={set.isPending || (!s.configured && !s.enabled)} label={t.enabled} data-testid="dns-server-toggle" />
          </label>
          {!s.configured && <p className="text-sm text-warning">{t.notConfigured}</p>}
          {set.isPending && (
            <p className="flex items-center gap-2 text-sm text-muted-foreground" role="status">
              <Spinner /> {t.starting}
            </p>
          )}
          {set.error && (
            <p className="text-sm text-destructive" role="alert">
              {errorText(set.error)}
            </p>
          )}
          <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-2 text-sm">
            <dt className="text-muted-foreground">{t.enabled}</dt>
            <dd>{s.enabled ? <Badge variant={s.reachable ? "success" : "destructive"}>{s.reachable ? t.reachable : t.unreachable}</Badge> : <Badge variant="secondary">{t.off}</Badge>}</dd>
            {s.version && (
              <>
                <dt className="text-muted-foreground">{t.version}</dt>
                <dd>PowerDNS {s.version}</dd>
              </>
            )}
            <dt className="text-muted-foreground">{t.primary}</dt>
            <dd className="break-all font-mono">{s.primaryHostname ?? "—"}</dd>
            <dt className="text-muted-foreground">{t.catalog}</dt>
            <dd className="break-all font-mono">{s.catalogZone}</dd>
            <dt className="text-muted-foreground">{t.zones}</dt>
            <dd>{s.zones}</dd>
          </dl>
          {s.error && <p className="break-words text-sm text-destructive">{s.error}</p>}
          {s.enabled && (
            <div className="flex flex-wrap items-center gap-2">
              <Button variant="outline" onClick={() => sync.mutate()} disabled={sync.isPending}>
                {sync.isPending && <Spinner />} {t.syncAll}
              </Button>
              {sync.data && (
                <span className="text-sm text-muted-foreground" role="status">
                  {t.synced(sync.data.zones, sync.data.errors)}
                </span>
              )}
              {sync.error && <span className="text-sm text-destructive">{errorText(sync.error)}</span>}
            </div>
          )}
        </CardContent>
      </Card>
      <DnsAccessCard current={s.access} />
      <DnsNameservers />
    </>
  );
}

/** Wie mag zones aanmaken (setting dns_access, zie docs/dns.md). */
function DnsAccessCard({ current }: { current: DnsAccessSettings }) {
  const t = useT().ownDns.admin.access;
  const c = useT().common;
  const utils = trpc.useUtils();
  const [v, setV] = useState<DnsAccessSettings>(current);
  const save = trpc.admin.dnsServer.setAccess.useMutation({
    onSuccess: (s) => {
      utils.admin.dnsServer.status.setData(undefined, s);
      void utils.dns.status.invalidate();
      void utils.admin.users.list.invalidate();
    },
  });
  const valid = Number.isInteger(v.defaultLimit) && v.defaultLimit >= 1 && v.defaultLimit <= 10_000;
  return (
    <Card data-testid="dns-access">
      <CardHeader>
        <CardTitle className="text-base">{t.title}</CardTitle>
        <CardDescription>{t.text}</CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        <fieldset className="space-y-2">
          <legend className="sr-only">{t.title}</legend>
          {DnsAccessMode.options.map((m) => (
            <label key={m} className="flex min-h-11 items-start gap-3 rounded-xl border border-border p-3 text-sm">
              <input type="radio" name="dns-access-mode" value={m} checked={v.mode === m} onChange={() => setV({ ...v, mode: m })} className="mt-0.5 size-4 accent-primary" data-testid={`dns-access-${m}`} />
              <span>
                <span className="font-medium">{t.mode[m]}</span>
                <span className="block text-muted-foreground">{t.modeHint[m]}</span>
              </span>
            </label>
          ))}
        </fieldset>
        {v.mode === "everyone" && (
          <div className="space-y-1.5">
            <Label htmlFor="dns-access-default">{t.defaultLimit}</Label>
            <Input id="dns-access-default" type="number" min={1} max={10000} className="w-32" value={Number.isNaN(v.defaultLimit) ? "" : v.defaultLimit} onChange={(e) => setV({ ...v, defaultLimit: e.target.value === "" ? NaN : Number(e.target.value) })} />
          </div>
        )}
        {save.error && (
          <p className="text-sm text-destructive" role="alert">
            {errorText(save.error)}
          </p>
        )}
        {save.isSuccess && (
          <p className="text-sm text-success" role="status">
            {c.saved}
          </p>
        )}
        <Button disabled={!valid || save.isPending} onClick={() => save.mutate(v)} data-testid="dns-access-save">
          {save.isPending && <Spinner />} {t.save}
        </Button>
      </CardContent>
    </Card>
  );
}
