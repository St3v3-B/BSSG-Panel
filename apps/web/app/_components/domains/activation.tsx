"use client";
/**
 * Status van de automatische activering (contract: `activation` op Domain, MailDomain en DnsZone). Overal dezelfde
 * badge: oranje "Nog niet actief, wacht op DNS", groen "Actief", tussendoor "Certificaat wordt aangevraagd" als de
 * SSL-status dat zegt. Zonder `activation` (oude mock/clients) volgt de staat uit `verifiedAt`.
 */
import { CircleCheck, Clock, Hourglass, ShieldAlert } from "lucide-react";
import type { DomainActivation, SslStatus } from "@panel/api";
import Link from "next/link";
import { trpc } from "@/lib/trpc";
import { Badge } from "@/app/_components/ui/badge";
import { formatDate } from "@/app/_lib/format";
import { useT } from "@/app/_lib/i18n";
import { cn } from "@/lib/utils";

export type Activatable = { activation?: DomainActivation; verifiedAt?: Date | null };

export function activationOf(x: Activatable): DomainActivation {
  if (x.activation) return x.activation;
  const active = x.verifiedAt !== null;
  return { state: active ? "active" : "pending", since: null, lastCheckAt: null, nextCheckAt: null, lastResult: active ? "ok" : "unchecked", expiresAt: null };
}

export const isActive = (x: Activatable) => activationOf(x).state === "active";

/** Badge; `sslStatus` (webdomeinen) geeft de tussenstatus "Certificaat wordt aangevraagd". */
export function ActivationBadge({ item, sslStatus, short, className }: { item: Activatable; sslStatus?: SslStatus; short?: boolean; className?: string }) {
  const t = useT();
  const a = activationOf(item);
  if (a.state === "active") {
    if (sslStatus === "issuing")
      return (
        <Badge variant="info" className={className} data-testid="activation-badge" data-state="issuing">
          <Hourglass /> {t.activation.issuing}
        </Badge>
      );
    return (
      <Badge variant="success" className={className} data-testid="activation-badge" data-state="active">
        <CircleCheck /> {t.activation.active}
      </Badge>
    );
  }
  if (a.state === "expired")
    return (
      <Badge variant="destructive" className={className} data-testid="activation-badge" data-state="expired">
        <ShieldAlert /> {t.activation.expired}
      </Badge>
    );
  return (
    <Badge variant="warning" className={className} data-testid="activation-badge" data-state="pending">
      <Clock /> {short ? t.activation.pendingShort : t.activation.pending}
    </Badge>
  );
}

const minutesUntil = (d: Date, now = Date.now()) => Math.max(1, Math.ceil((d.getTime() - now) / 60_000));

/** "We controleren automatisch", laatste en volgende controle (of: gestopt). Niets bij een actief domein. */
export function ActivationInfo({ item, className }: { item: Activatable; className?: string }) {
  const t = useT();
  const a = activationOf(item);
  if (a.state === "active") return null;
  if (a.state === "expired")
    return (
      <p className={cn("text-xs", className)} data-testid="activation-info">
        {t.activation.expiredText} {a.lastCheckAt ? t.activation.lastCheck(formatDate(a.lastCheckAt)) : null}
      </p>
    );
  return (
    <p className={cn("text-xs", className)} data-testid="activation-info">
      {t.activation.auto} {a.lastCheckAt ? t.activation.lastCheck(formatDate(a.lastCheckAt)) : t.activation.neverChecked}{" "}
      {a.nextCheckAt ? t.activation.nextCheck(minutesUntil(a.nextCheckAt)) : null}
    </p>
  );
}

/** Pollinginterval voor lijsten: snel zolang er iets op DNS wacht (de taak controleert elke minuut), anders niet. */
export const activationPoll = (items: Activatable[] | undefined, ms = 30_000): number | false => (items?.some((x) => activationOf(x).state === "pending") ? ms : false);

/**
 * Domeinen van een site met hun activering (na een app-installatie, in de wizard): wacht er een op DNS, dan staat erbij
 * dat we automatisch controleren. Ververst zichzelf zolang er een wacht. Niets als de site geen HTTP-domeinen heeft.
 */
export function SiteDomainsStatus({ uuid }: { uuid: string }) {
  const t = useT();
  const q = trpc.domains.list.useQuery({ uuid }, { refetchInterval: (query) => activationPoll(query.state.data), retry: false });
  const list = (q.data ?? []).filter((d) => d.protocol !== "minecraft" && !d.redirectTo);
  if (!list.length) return null;
  const waiting = list.some((d) => activationOf(d).state !== "active");
  return (
    <div className="space-y-1.5 rounded-lg border border-border bg-muted/30 p-3 text-sm" data-testid="site-domains-status">
      <ul className="space-y-1">
        {list.map((d) => (
          <li key={d.id} className="flex flex-wrap items-center gap-2">
            <code className="font-mono text-xs">{d.hostname}</code>
            <ActivationBadge item={d} sslStatus={d.sslStatus} />
          </li>
        ))}
      </ul>
      {waiting && <p className="text-xs text-muted-foreground">{t.activation.auto}</p>}
      <Link href={`/servers/${uuid}/domains`} className="text-xs text-primary underline-offset-4 hover:underline">
        {t.activation.manage}
      </Link>
    </div>
  );
}
