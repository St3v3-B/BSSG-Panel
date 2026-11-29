"use client";
/**
 * Beheer › Instellingen › DNS-server › Nameservers: alle nameservers (primaire + secundaires) met hostnaam, IP's,
 * aan/uit en volgorde; de NS-domein-hulp; waarschuwingen (geen eigen zone, glue) en wat bij de registrar moet.
 * Bron: admin.dnsServer.nameservers / saveNameservers (één bron met Beheer › Nodes › DNS).
 */
import { ArrowDown, ArrowUp, Info, Lock, TriangleAlert } from "lucide-react";
import { useState } from "react";
import type { DnsNameserverEntry, DnsNameserverOverview } from "@panel/api";
import { isZoneName, nsHostnameErrors, nsHostnamesFor, zoneOfHost } from "@panel/api/dns-util";
import { trpc } from "@/lib/trpc";
import { CopyButton } from "@/app/_components/copy-button";
import { Alert, AlertDescription, AlertTitle } from "@/app/_components/ui/alert";
import { Badge } from "@/app/_components/ui/badge";
import { Button } from "@/app/_components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/app/_components/ui/card";
import { Input } from "@/app/_components/ui/input";
import { Label } from "@/app/_components/ui/label";
import { Skeleton } from "@/app/_components/ui/skeleton";
import { Spinner } from "@/app/_components/ui/spinner";
import { Switch } from "@/app/_components/mail/primitives";
import { errorInfo, errorText } from "@/app/_lib/errors";
import { useT } from "@/app/_lib/i18n";

type Row = { id: number; hostname: string; ipv4: string; ipv6: string; enabled: boolean };

const toRows = (o: DnsNameserverOverview): Row[] => o.nameservers.map((n) => ({ id: n.id, hostname: n.hostname, ipv4: n.ipv4 ?? "", ipv6: n.ipv6 ?? "", enabled: n.enabled }));
const same = (a: Row[], b: Row[]) => a.length === b.length && a.every((r, i) => JSON.stringify(r) === JSON.stringify(b[i]));
const healthVariant = (h: string) => (h === "ok" ? "success" : h === "lagging" ? "warning" : h === "unreachable" ? "destructive" : "secondary");

export function DnsNameservers() {
  const t = useT().ownDns.admin;
  const m = t.ns;
  const utils = trpc.useUtils();
  const q = trpc.admin.dnsServer.nameservers.useQuery();
  const [rows, setRows] = useState<Row[] | null>(null);
  const [domain, setDomain] = useState<string | null>(null);
  const [domainTouched, setDomainTouched] = useState(false);
  const save = trpc.admin.dnsServer.saveNameservers.useMutation({
    onSuccess: (o) => {
      utils.admin.dnsServer.nameservers.setData(undefined, o);
      setRows(null);
      setDomain(null);
      setDomainTouched(false);
      void utils.admin.dnsServer.status.invalidate();
      void utils.admin.nodes.dnsStatus.invalidate();
      void utils.dns.invalidate();
    },
  });
  if (q.error) return <p className="text-sm text-destructive">{errorText(q.error)}</p>;
  if (!q.data) return <Skeleton className="h-64 rounded-xl" />;
  const o = q.data;
  const saved = toRows(o);
  const list = rows ?? saved;
  const byId = new Map(o.nameservers.map((n) => [n.id, n]));
  const dom = domain ?? o.nsDomain;
  const dirty = !same(list, saved) || (domainTouched && dom.trim().toLowerCase().replace(/\.$/, "") !== (o.nsDomainSet ? o.nsDomain : ""));
  const errors = nsHostnameErrors(
    list.map((r) => r.hostname),
    o.zones.map((z) => z.name),
  );
  const ownZones = o.zones.filter((z) => z.verified).map((z) => z.name);
  const ipMissing = list.map((r) => (byId.get(r.id)?.role === "primary" || r.enabled) && !r.ipv4.trim() && !r.ipv6.trim());
  const valid = errors.every((e) => !e) && ipMissing.every((x) => !x) && (!domainTouched || !dom.trim() || isZoneName(dom));
  const locked = o.nameservers.find((n) => n.role === "primary")?.locked ?? { hostname: false, ipv4: false, ipv6: false };
  const lockedFields = (Object.keys(locked) as (keyof typeof locked)[]).filter((k) => locked[k]);

  const edit = (i: number, patch: Partial<Row>) => {
    setRows(list.map((r, j) => (j === i ? { ...r, ...patch } : r)));
    save.reset();
  };
  const move = (i: number, d: -1 | 1) => {
    const next = [...list];
    [next[i], next[i + d]] = [next[i + d]!, next[i]!];
    setRows(next);
    save.reset();
  };
  const applyDomain = () => {
    const names = nsHostnamesFor(dom, list.length);
    setRows(list.map((r, i) => (byId.get(r.id)?.locked.hostname ? r : { ...r, hostname: names[i]! })));
    setDomainTouched(true);
    save.reset();
  };
  const submit = () =>
    save.mutate({
      nameservers: list.map((r) => ({ id: r.id, hostname: r.hostname.trim().toLowerCase().replace(/\.$/, ""), ipv4: r.ipv4.trim() || null, ipv6: r.ipv6.trim() || null, enabled: r.enabled })),
      ...(domainTouched ? { nsDomain: dom.trim() ? dom.trim().toLowerCase() : null } : {}),
    });
  const detail = save.error ? errorInfo(save.error).message.split(": ").slice(1).join(": ") : "";

  return (
    <Card id="nameservers" data-testid="dns-ns-editor">
      <CardHeader>
        <CardTitle className="text-base">{m.title}</CardTitle>
        <CardDescription>{m.text}</CardDescription>
      </CardHeader>
      <CardContent className="space-y-5 text-sm">
        {o.envOverride && lockedFields.length > 0 && (
          <Alert variant="warning" data-testid="dns-ns-override">
            <Lock />
            <div>
              <AlertTitle>{m.overrideTitle}</AlertTitle>
              <AlertDescription>{m.overrideText(lockedFields.map((f) => m.fieldNames[f]).join(", "))}</AlertDescription>
            </div>
          </Alert>
        )}
        {o.warnings.map((w) => (
          <Alert key={w.kind} variant="warning" data-testid={`dns-ns-warning-${w.kind}`}>
            <TriangleAlert />
            <AlertDescription>{m.warnings[w.kind]}</AlertDescription>
          </Alert>
        ))}
        {!o.dnsEnabled && !o.warnings.some((w) => w.kind === "primary_off") && (
          <Alert variant="info">
            <Info />
            <AlertDescription>{m.dnsOff}</AlertDescription>
          </Alert>
        )}

        <section className="space-y-2 rounded-xl border border-border p-4" aria-labelledby="dns-ns-helper-title" data-testid="dns-ns-helper">
          <h3 id="dns-ns-helper-title" className="font-medium">
            {m.helperTitle}
          </h3>
          <p className="text-xs text-muted-foreground">{m.helperText}</p>
          <div className="flex flex-col gap-2 sm:flex-row sm:items-end">
            <div className="flex-1 space-y-1.5">
              <Label htmlFor="dns-ns-domain">{m.helperLabel}</Label>
              <Input
                id="dns-ns-domain"
                value={dom}
                onChange={(e) => {
                  setDomain(e.target.value);
                  setDomainTouched(true);
                }}
                placeholder="example.com"
                autoCapitalize="none"
                spellCheck={false}
                aria-invalid={!!dom.trim() && !isZoneName(dom)}
                aria-describedby={dom.trim() && !isZoneName(dom) ? "dns-ns-domain-error" : undefined}
              />
            </div>
            <Button variant="outline" onClick={applyDomain} disabled={!isZoneName(dom)} data-testid="dns-ns-apply-domain">
              {m.helperApply}
            </Button>
          </div>
          {dom.trim() && !isZoneName(dom) && (
            <p id="dns-ns-domain-error" className="text-xs text-destructive">
              {m.helperInvalid}
            </p>
          )}
        </section>

        <ol className="space-y-3" data-testid="dns-ns-list">
          {list.map((r, i) => {
            const n = byId.get(r.id) as DnsNameserverEntry;
            const primary = n.role === "primary";
            const err = errors[i];
            const host = r.hostname.trim().toLowerCase().replace(/\.$/, "");
            const zone = !err && host ? zoneOfHost(host, ownZones) : null;
            const hid = `dns-ns-host-${r.id}`;
            const v4 = `dns-ns-v4-${r.id}`;
            const v6 = `dns-ns-v6-${r.id}`;
            const label = host || m.position(i + 1);
            return (
              <li key={r.id} className="space-y-3 rounded-xl border border-border p-3 sm:p-4" data-testid={`dns-ns-row-${i + 1}`} aria-label={`${m.position(i + 1)} ${label}`}>
                <div className="flex flex-wrap items-center gap-2">
                  <span className="font-mono text-xs text-muted-foreground" aria-hidden>
                    {m.position(i + 1)}
                  </span>
                  <Badge variant={primary ? "default" : "secondary"}>{t.role[n.role]}</Badge>
                  {n.nodeName && <span className="text-xs text-muted-foreground">{m.node(n.nodeName)}</span>}
                  <Badge variant={healthVariant(r.enabled ? n.health : "disabled")}>{r.enabled ? t.health[n.health] : t.off}</Badge>
                  <span className="ml-auto flex items-center gap-1">
                    {primary ? (
                      <span className="text-xs text-muted-foreground">{m.alwaysOn}</span>
                    ) : (
                      <Switch checked={r.enabled} onCheckedChange={(v) => edit(i, { enabled: v })} label={m.enabled(label)} data-testid={`dns-ns-enabled-${i + 1}`} />
                    )}
                    <Button variant="ghost" size="icon-sm" onClick={() => move(i, -1)} disabled={i === 0} aria-label={m.moveUp(label)} title={m.moveUp(label)} data-testid={`dns-ns-up-${i + 1}`}>
                      <ArrowUp />
                    </Button>
                    <Button variant="ghost" size="icon-sm" onClick={() => move(i, 1)} disabled={i === list.length - 1} aria-label={m.moveDown(label)} title={m.moveDown(label)} data-testid={`dns-ns-down-${i + 1}`}>
                      <ArrowDown />
                    </Button>
                  </span>
                </div>
                <div className="grid gap-3 sm:grid-cols-3">
                  <div className="space-y-1.5">
                    <Label htmlFor={hid}>{m.hostname}</Label>
                    <Input
                      id={hid}
                      value={r.hostname}
                      onChange={(e) => edit(i, { hostname: e.target.value })}
                      readOnly={n.locked.hostname}
                      autoCapitalize="none"
                      spellCheck={false}
                      aria-invalid={!!err}
                      aria-describedby={`${hid}-hint`}
                      data-testid={`dns-ns-host-${i + 1}`}
                    />
                  </div>
                  <div className="space-y-1.5">
                    <Label htmlFor={v4}>{m.ipv4}</Label>
                    <Input id={v4} inputMode="decimal" value={r.ipv4} onChange={(e) => edit(i, { ipv4: e.target.value })} readOnly={n.locked.ipv4} placeholder="203.0.113.10" aria-invalid={ipMissing[i]} aria-describedby={`${hid}-hint`} data-testid={`dns-ns-v4-${i + 1}`} />
                    {!n.locked.ipv4 && n.suggestedIpv4 && n.suggestedIpv4 !== r.ipv4.trim() && (
                      <button type="button" className="text-xs text-primary underline-offset-2 hover:underline" onClick={() => edit(i, { ipv4: n.suggestedIpv4! })} data-testid={`dns-ns-v4-suggest-${i + 1}`}>
                        {m.useSuggestion(n.suggestedIpv4)}
                      </button>
                    )}
                  </div>
                  <div className="space-y-1.5">
                    <Label htmlFor={v6}>{m.ipv6}</Label>
                    <Input id={v6} value={r.ipv6} onChange={(e) => edit(i, { ipv6: e.target.value })} readOnly={n.locked.ipv6} placeholder="2001:db8::10" aria-describedby={`${hid}-hint`} />
                    {!n.locked.ipv6 && n.suggestedIpv6 && n.suggestedIpv6 !== r.ipv6.trim() && (
                      <button type="button" className="text-xs text-primary underline-offset-2 hover:underline" onClick={() => edit(i, { ipv6: n.suggestedIpv6! })}>
                        {m.useSuggestion(n.suggestedIpv6)}
                      </button>
                    )}
                  </div>
                </div>
                <div id={`${hid}-hint`} className="space-y-1 text-xs" data-testid={`dns-ns-hint-${i + 1}`}>
                  {(n.locked.hostname || n.locked.ipv4 || n.locked.ipv6) && (
                    <p className="flex items-start gap-1.5 text-muted-foreground">
                      <Lock className="mt-0.5 size-3.5 shrink-0" aria-hidden /> {m.locked}
                    </p>
                  )}
                  {err && <p className="text-destructive">{m.errors[err]}</p>}
                  {ipMissing[i] && <p className="text-destructive">{m.errors.ip}</p>}
                  {!err && host && r.enabled && (zone ? (
                    <p className="flex items-start gap-1.5 text-muted-foreground">
                      <Info className="mt-0.5 size-3.5 shrink-0" aria-hidden /> {m.ownZone(zone)}
                    </p>
                  ) : (
                    <p className="flex items-start gap-1.5 text-warning" data-testid={`dns-ns-external-${i + 1}`}>
                      <TriangleAlert className="mt-0.5 size-3.5 shrink-0" aria-hidden /> {m.external}
                    </p>
                  ))}
                </div>
              </li>
            );
          })}
        </ol>
        <p className="text-xs text-muted-foreground">{m.orderNote}</p>

        <div className="flex flex-wrap items-center gap-2">
          <Button onClick={submit} disabled={!dirty || !valid || save.isPending} data-testid="dns-ns-save">
            {save.isPending && <Spinner />} {m.save}
          </Button>
          {dirty && (
            <>
              <Button
                variant="ghost"
                onClick={() => {
                  setRows(null);
                  setDomain(null);
                  setDomainTouched(false);
                }}
              >
                {m.reset}
              </Button>
              <span className="text-xs text-muted-foreground">{m.unsaved}</span>
            </>
          )}
        </div>
        {save.error && (
          <p className="text-sm text-destructive" role="alert" data-testid="dns-ns-error">
            {errorText(save.error)}
            {detail && <span className="font-mono"> ({detail})</span>}
          </p>
        )}
        {save.isSuccess && (
          <p className={save.data.errors.length ? "text-sm text-warning" : "text-sm text-success"} role="status" data-testid="dns-ns-saved">
            {save.data.errors.length ? m.savedErrors(save.data.errors.length) : m.saved}
          </p>
        )}

        <Registrar o={o} />
      </CardContent>
    </Card>
  );
}

function Registrar({ o }: { o: DnsNameserverOverview }) {
  const m = useT().ownDns.admin.ns;
  const r = o.registrar;
  return (
    <section className="space-y-4 rounded-xl border border-border p-4" aria-labelledby="dns-ns-registrar-title" data-testid="dns-ns-registrar">
      <h3 id="dns-ns-registrar-title" className="font-medium">
        {m.registrarTitle}
      </h3>
      <div className="space-y-2">
        <p className="text-xs text-muted-foreground">{m.registrarText}</p>
        <ol className="divide-y divide-border rounded-md border border-border" data-testid="dns-ns-registrar-ns">
          {r.nameservers.map((h) => (
            <li key={h} className="flex items-center justify-between gap-2 px-3 py-1.5">
              <code className="break-all font-mono text-xs">{h}</code>
              <CopyButton value={h} />
            </li>
          ))}
        </ol>
        <details className="text-xs">
          <summary className="cursor-pointer text-muted-foreground">
            {m.registrarDomains} ({r.zones.length})
          </summary>
          {r.zones.length ? <p className="mt-1 break-words font-mono">{r.zones.join(", ")}</p> : <p className="mt-1 text-muted-foreground">{m.registrarNoDomains}</p>}
        </details>
      </div>
      {r.glue.length > 0 && (
        <div className="space-y-2" data-testid="dns-ns-registrar-glue">
          <p className="font-medium">{m.glueTitle}</p>
          <p className="text-xs text-muted-foreground">{m.glueText}</p>
          <ul className="divide-y divide-border rounded-md border border-border">
            {r.glue.flatMap((g) =>
              [g.ipv4, g.ipv6].filter((ip): ip is string => !!ip).map((ip) => (
                <li key={`${g.hostname}-${ip}`} className="flex flex-wrap items-center justify-between gap-2 px-3 py-1.5">
                  <code className="break-all font-mono text-xs">
                    {g.hostname} {ip.includes(":") ? "AAAA" : "A"} {ip}
                  </code>
                  <span className="flex items-center gap-2 text-xs text-muted-foreground">
                    {g.zone}
                    <CopyButton value={ip} />
                  </span>
                </li>
              )),
            )}
          </ul>
          <p className="text-xs text-muted-foreground">{m.glueWhy}</p>
        </div>
      )}
      {r.external.length > 0 && (
        <div className="space-y-2" data-testid="dns-ns-registrar-external">
          <p className="font-medium">{m.externalTitle}</p>
          <p className="text-xs text-muted-foreground">{m.externalText}</p>
          <ul className="divide-y divide-border rounded-md border border-border">
            {r.external.flatMap((g) =>
              [g.ipv4, g.ipv6].filter((ip): ip is string => !!ip).map((ip) => (
                <li key={`${g.hostname}-${ip}`} className="flex flex-wrap items-center justify-between gap-2 px-3 py-1.5">
                  <code className="break-all font-mono text-xs">
                    {g.hostname} {ip.includes(":") ? "AAAA" : "A"} {ip}
                  </code>
                  <CopyButton value={ip} />
                </li>
              )),
            )}
          </ul>
        </div>
      )}
    </section>
  );
}
