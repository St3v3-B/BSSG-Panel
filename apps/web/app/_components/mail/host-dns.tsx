"use client";
/**
 * DNS van de mailserver zelf (Admin > Mail): A/AAAA van MAIL_HOSTNAME, SPF van de host, DMARC-autorisaties, met wie ze zet
 * (eigen DNS, Cloudflare, zelf), en de PTR die de hoster zet. Zie server/mail/host-dns.ts.
 */
import { RefreshCw, Server } from "lucide-react";
import { trpc } from "@/lib/trpc";
import { QueryError } from "@/app/_components/query-error";
import { Button } from "@/app/_components/ui/button";
import { Card } from "@/app/_components/ui/card";
import { Skeleton } from "@/app/_components/ui/skeleton";
import { Spinner } from "@/app/_components/ui/spinner";
import { errorText } from "@/app/_lib/errors";
import { useT } from "@/app/_lib/i18n";
import { AutoSummary, ConflictList, RecordCard } from "./dns-records";
import { RelativeTime } from "./primitives";

export function HostDnsCard() {
  const ta = useT().mailDnsAuto;
  const utils = trpc.useUtils();
  const q = trpc.mail.dns.get.useQuery();
  const check = trpc.mail.dns.check.useMutation({ onSuccess: (d) => utils.mail.dns.get.setData(undefined, d) });
  const sync = trpc.mail.dns.sync.useMutation({ onSuccess: () => void utils.mail.dns.get.invalidate() });
  if (q.error) return <QueryError error={q.error} />;
  if (!q.data) return <Skeleton className="h-64 rounded-2xl" />;
  const d = q.data;
  if (!d.mailHostname) return null;
  const dnsRecs = d.records.filter((r) => r.where === "dns");
  const ptr = d.records.filter((r) => r.where === "hosting");
  return (
    <Card className="space-y-4 p-4 sm:p-5" data-testid="mail-host-dns">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-start">
        <div className="min-w-0 flex-1">
          <h2 className="text-lg font-semibold">{ta.host.title}</h2>
          <p className="text-sm text-muted-foreground">{ta.host.text(d.mailHostname)}</p>
          <p className="mt-1 text-xs text-muted-foreground">
            {d.checkedAt ? (
              <>
                {ta.host.lastChecked} <RelativeTime date={d.checkedAt} />
              </>
            ) : (
              ta.host.notChecked
            )}
          </p>
        </div>
        <div className="flex flex-wrap gap-2">
          <Button variant="outline" size="sm" onClick={() => check.mutate()} disabled={check.isPending} data-testid="mail-host-dns-check">
            {check.isPending ? <Spinner /> : <RefreshCw />} {check.isPending ? ta.host.checking : ta.host.check}
          </Button>
          {d.active && (
            <Button variant="outline" size="sm" onClick={() => sync.mutate()} disabled={sync.isPending} data-testid="mail-host-dns-sync">
              {sync.isPending ? <Spinner /> : <RefreshCw />} {ta.resync}
            </Button>
          )}
        </div>
      </div>
      {d.auto && <AutoSummary auto={d.auto} />}
      {d.auto && <ConflictList auto={d.auto} />}
      {sync.isSuccess && (
        <p className="text-sm text-success" role="status">
          {ta.resynced} {ta.enabled.summary(sync.data.set, sync.data.manual)}
        </p>
      )}
      {(check.error || sync.error) && <p className="text-sm text-destructive">{errorText(check.error ?? sync.error)}</p>}
      <ul className="space-y-2.5">
        {dnsRecs.map((r) => (
          <RecordCard key={`${r.id}:${r.name}`} r={r} justOk={false} />
        ))}
      </ul>
      {ptr.length > 0 && (
        <section className="space-y-2.5" data-testid="mail-host-ptr">
          <div>
            <h3 className="flex items-center gap-1.5 text-sm font-semibold">
              <Server className="size-4 text-muted-foreground" aria-hidden /> {ta.host.ptrTitle}
            </h3>
            <p className="text-xs text-muted-foreground">{ta.host.ptrText}</p>
          </div>
          <ul className="space-y-2.5">
            {ptr.map((r) => (
              <RecordCard key={`${r.id}:${r.name}`} r={r} justOk={false} />
            ))}
          </ul>
        </section>
      )}
    </Card>
  );
}
