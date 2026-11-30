"use client";
import type { InvoiceStatus, SubscriptionStatus } from "@panel/api";
import { Badge, type BadgeVariant } from "@/app/_components/ui/badge";
import { intlLocale, useT } from "@/app/_lib/i18n";
import { formatMb } from "@/app/_lib/format";

/** Bedrag in centen als valuta in de taal van het panel. */
export function formatMoney(cents: number, currency: string): string {
  try {
    return new Intl.NumberFormat(intlLocale(), { style: "currency", currency }).format(cents / 100);
  } catch {
    return `${(cents / 100).toFixed(2)} ${currency}`;
  }
}

/** Alleen de datum (zonder tijd), Europe/Amsterdam. */
export function formatDay(d: Date | null | undefined): string {
  if (!d) return "–";
  return new Intl.DateTimeFormat(intlLocale(), { dateStyle: "medium", timeZone: "Europe/Amsterdam" }).format(d);
}

const SUB_VARIANT: Record<SubscriptionStatus, BadgeVariant> = { pending: "warning", active: "success", past_due: "warning", suspended: "destructive", canceled: "secondary" };
const INV_VARIANT: Record<InvoiceStatus, BadgeVariant> = { open: "info", paid: "success", overdue: "destructive", void: "secondary" };

export function SubscriptionBadge({ status }: { status: SubscriptionStatus }) {
  const t = useT().billing;
  return (
    <Badge variant={SUB_VARIANT[status]} data-testid="subscription-status">
      {t.status[status]}
    </Badge>
  );
}

export function InvoiceBadge({ status }: { status: InvoiceStatus }) {
  const t = useT().billing;
  return (
    <Badge variant={INV_VARIANT[status]} data-testid="invoice-status">
      {t.invoiceStatus[status]}
    </Badge>
  );
}

export function PriceText({ cents, currency }: { cents: number; currency: string }) {
  const t = useT().billing;
  return <>{cents > 0 ? t.perMonth(formatMoney(cents, currency)) : t.free}</>;
}

export const mb = (n: number) => formatMb(n);

type BundleT = ReturnType<typeof useT>["bundles"];

/** "1 gameserver + 2 websites + mail 2 domeinen + 1 DNS-zone" (leeg = "Nog niets in dit pakket"). */
export function planSummary(t: BundleT, p: { items: ReadonlyArray<{ type: "game" | "web"; quantity: number }>; mailDomains: number; maxDnsZones: number }): string {
  const count = (type: "game" | "web") => p.items.filter((i) => i.type === type).reduce((n, i) => n + (Number.isFinite(i.quantity) ? i.quantity : 0), 0);
  const parts = [
    count("game") ? t.gameN(count("game")) : null,
    count("web") ? t.webN(count("web")) : null,
    p.mailDomains > 0 ? t.mailN(p.mailDomains) : null,
    p.maxDnsZones > 0 ? t.dnsN(p.maxDnsZones) : null,
  ].filter((x): x is string => !!x);
  return parts.length ? parts.join(" + ") : t.nothing;
}

/** Naam van een onderdeel: eigen label, anders het type. */
export const partName = (t: BundleT, i: { type: "game" | "web"; label: string }) => i.label.trim() || (i.type === "game" ? t.game : t.web);

/** "Deels geleverd" (alleen bij een abonnement dat niet alles kreeg). */
export function DeliveryBadge({ delivery }: { delivery: "complete" | "partial" }) {
  const t = useT().bundles;
  if (delivery !== "partial") return null;
  return (
    <Badge variant="warning" data-testid="delivery-partial">
      {t.partial}
    </Badge>
  );
}

const SLOT_VARIANT: Record<"delivered" | "failed" | "removed", BadgeVariant> = { delivered: "success", failed: "warning", removed: "secondary" };

export function SlotStateBadge({ state }: { state: "delivered" | "failed" | "removed" }) {
  const t = useT().bundles;
  return (
    <Badge variant={SLOT_VARIANT[state]} data-testid="slot-state">
      {t.state[state]}
    </Badge>
  );
}
