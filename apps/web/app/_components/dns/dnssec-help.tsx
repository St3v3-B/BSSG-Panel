"use client";
/**
 * DNSSEC-hulp per registrar (zone > Instellen): DS-gegevens en DNSKEY als losse velden, stappen per registrar en de status
 * van de DS bij de parent (dns.zones.check: publieke resolvers én de parent-nameservers, zie server/dns/check.ts).
 */
import { RefreshCw } from "lucide-react";
import { useState } from "react";
import type { DnsZoneCheck, DnsZoneDetail } from "@panel/api";
import { trpc } from "@/lib/trpc";
import { Badge } from "@/app/_components/ui/badge";
import { Button } from "@/app/_components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/app/_components/ui/card";
import { Label } from "@/app/_components/ui/label";
import { Select } from "@/app/_components/ui/select";
import { Spinner } from "@/app/_components/ui/spinner";
import { CopyValue, RelativeTime } from "@/app/_components/mail/primitives";
import { errorText } from "@/app/_lib/errors";
import { useT } from "@/app/_lib/i18n";

export const REGISTRARS = ["vimexx", "transip", "cloudflare", "namecheap", "generic"] as const;

/** "<zone>. IN DNSKEY 257 3 13 <base64>" → velden; null als het geen DNSKEY-regel is. */
export function parseDnskey(line: string | null): { flags: number; protocol: number; algorithm: number; publicKey: string } | null {
  const m = line?.match(/\bDNSKEY\s+(\d+)\s+(\d+)\s+(\d+)\s+(.+)$/i);
  if (!m) return null;
  return { flags: Number(m[1]), protocol: Number(m[2]), algorithm: Number(m[3]), publicKey: m[4]!.replace(/\s+/g, "") };
}

type Stage = NonNullable<DnsZoneCheck["dnssec"]["stage"]>;
const stageTone = (s: Stage) => (s === "validating" ? "success" : s === "published" ? "info" : s === "missing" ? "warning" : "destructive") as "success" | "info" | "warning" | "destructive";

function Field({ label, value }: { label: string; value: string }) {
  return (
    <div className="grid gap-1 sm:grid-cols-[8rem_1fr] sm:items-center sm:gap-3">
      <span className="text-xs text-muted-foreground">{label}</span>
      <CopyValue value={value} label={label} clampAt={120} />
    </div>
  );
}

export function DnssecHelp({ z, canRun }: { z: DnsZoneDetail; canRun: boolean }) {
  const t = useT().ownDns.dnssecHelp;
  const utils = trpc.useUtils();
  const [registrar, setRegistrar] = useState<string>("generic");
  const last = trpc.dns.zones.lastCheck.useQuery({ id: z.id });
  const run = trpc.dns.zones.check.useMutation({ onSuccess: (c) => utils.dns.zones.lastCheck.setData({ id: z.id }, c) });
  const key = parseDnskey(z.dnskey);
  const c = last.data;
  const stage = c?.dnssec.stage ?? null;
  const askKey = registrar === "vimexx" || registrar === "transip";
  return (
    <Card className="lg:col-span-2" data-testid="dnssec-help">
      <CardHeader>
        <CardTitle className="text-base">{t.title}</CardTitle>
        <CardDescription>{t.intro}</CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-5">
        <div className="flex flex-wrap items-center gap-2" aria-live="polite">
          <span className="text-sm font-medium">{t.status}:</span>
          {stage ? (
            <Badge variant={stageTone(stage)} data-testid="dnssec-stage" data-stage={stage}>
              {t.stage[stage]}
            </Badge>
          ) : (
            <span className="text-sm text-muted-foreground">{t.notChecked}</span>
          )}
          {c && (
            <span className="text-xs text-muted-foreground">
              {t.checked} <RelativeTime date={c.checkedAt} />
            </span>
          )}
          {canRun && (
            <Button variant="outline" size="sm" className="ml-auto" onClick={() => run.mutate({ id: z.id })} disabled={run.isPending} data-testid="dnssec-recheck">
              {run.isPending ? <Spinner /> : <RefreshCw aria-hidden />} {t.recheck}
            </Button>
          )}
        </div>
        {stage && <p className="text-sm text-muted-foreground">{t.stageHelp[stage]}</p>}
        {run.error && <p className="text-sm text-destructive">{errorText(run.error)}</p>}
        {c && c.dnssec.parent.length > 0 && (
          <div className="text-xs">
            <p className="font-medium">{t.parentNs}</p>
            <ul className="mt-1 space-y-0.5 font-mono text-muted-foreground">
              {c.dnssec.parent.map((p) => (
                <li key={p.server} className="break-all">
                  {p.server}: {p.error ?? (p.ds.join(" | ") || t.noDs)}
                </li>
              ))}
            </ul>
          </div>
        )}

        <div className="space-y-1.5">
          <Label htmlFor="dnssec-registrar">{t.registrar}</Label>
          <Select id="dnssec-registrar" className="w-60" value={registrar} onChange={(e) => setRegistrar(e.target.value)} data-testid="dnssec-registrar">
            {REGISTRARS.map((r) => (
              <option key={r} value={r}>
                {t.registrars[r]}
              </option>
            ))}
          </Select>
          <ol className="ml-5 list-decimal space-y-1 pt-2 text-sm" data-testid="dnssec-steps">
            {(t.steps[registrar] ?? []).map((s) => (
              <li key={s}>{s}</li>
            ))}
          </ol>
        </div>

        <div className={askKey ? "order-last space-y-4" : "space-y-4"}>
          {z.ds.map((d) => (
            <section key={d.text} className="space-y-2" data-testid="dnssec-ds">
              <h3 className="text-sm font-semibold">{t.dsTitle}</h3>
              <Field label={t.fields.keyTag} value={String(d.keyTag)} />
              <Field label={`${t.fields.algorithm} (${t.algName(d.algorithm)})`} value={String(d.algorithm)} />
              <Field label={`${t.fields.digestType} (${t.digestName(d.digestType)})`} value={String(d.digestType)} />
              <Field label={t.fields.digest} value={d.digest} />
              <Field label={t.fields.fullRecord} value={d.text} />
            </section>
          ))}
        </div>
        {key && (
          <section className="space-y-2" data-testid="dnssec-dnskey">
            <h3 className="text-sm font-semibold">{t.dnskeyTitle}</h3>
            <p className="text-xs text-muted-foreground">{t.dnskeyText}</p>
            <Field label={t.fields.flags} value={String(key.flags)} />
            <Field label={t.fields.protocol} value={String(key.protocol)} />
            <Field label={`${t.fields.algorithm} (${t.algName(key.algorithm)})`} value={String(key.algorithm)} />
            <Field label={t.fields.publicKey} value={key.publicKey} />
          </section>
        )}
      </CardContent>
    </Card>
  );
}
