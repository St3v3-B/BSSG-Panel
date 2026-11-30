"use client";
/** Admin > Gebruikers > gebruiker: mailhosting aan/uit met limieten, en het verbruik. */
import { Mail } from "lucide-react";
import Link from "next/link";
import { useState } from "react";
import type { MailQuotaLimits, MailQuotaOverview } from "@panel/api";
import { trpc } from "@/lib/trpc";
import { Badge } from "@/app/_components/ui/badge";
import { Button } from "@/app/_components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/app/_components/ui/card";
import { Input } from "@/app/_components/ui/input";
import { SizeInput } from "@/app/_components/ui/size-input";
import { Label } from "@/app/_components/ui/label";
import { Skeleton } from "@/app/_components/ui/skeleton";
import { Spinner } from "@/app/_components/ui/spinner";
import { errorText } from "@/app/_lib/errors";
import { formatMb } from "@/app/_lib/format";
import { useT } from "@/app/_lib/i18n";
import { MailQuotaMeters } from "./my-mail";
import { Switch } from "./primitives";

const DEFAULT: MailQuotaLimits = { maxDomains: 1, maxMailboxes: 5, maxAliases: 10, maxStorageMb: 5120 };
type Field = keyof MailQuotaLimits;

export function UserMailSection({ userId }: { userId: number }) {
  const q = trpc.mail.quotas.get.useQuery({ userId });
  if (q.error) return null;
  if (!q.data) return <Skeleton className="h-48 rounded-xl" />;
  return (
    <>
      <UserMailForm key={userId} userId={userId} o={q.data} />
      {q.data.enabled && <CustomerSendLimits userId={userId} />}
    </>
  );
}

/** Uitgaande limiet per mailbox voor alle mailboxen van deze klant (mail.security.customerLimits). */
function CustomerSendLimits({ userId }: { userId: number }) {
  const q = trpc.mail.security.customerLimits.useQuery({ userId });
  if (!q.data) return null;
  return <CustomerSendLimitsForm key={userId} userId={userId} hour={q.data.sendLimitHour} day={q.data.sendLimitDay} />;
}

function CustomerSendLimitsForm({ userId, hour, day }: { userId: number; hour: number | null; day: number | null }) {
  const t = useT().mailsec.customer;
  const utils = trpc.useUtils();
  const [h, setH] = useState(hour == null ? "" : String(hour));
  const [d, setD] = useState(day == null ? "" : String(day));
  const set = trpc.mail.security.setCustomerLimits.useMutation({ onSuccess: (v) => utils.mail.security.customerLimits.setData({ userId }, v) });
  const parse = (v: string) => (v.trim() === "" ? null : /^\d+$/.test(v.trim()) ? Number(v.trim()) : undefined);
  const hv = parse(h);
  const dv = parse(d);
  return (
    <Card className="mt-4" data-testid="customer-send-limits">
      <CardHeader>
        <CardTitle className="text-base">{t.title}</CardTitle>
        <CardDescription>{t.text}</CardDescription>
      </CardHeader>
      <CardContent>
        <form
          className="flex flex-wrap items-end gap-3"
          onSubmit={(e) => {
            e.preventDefault();
            if (hv !== undefined && dv !== undefined) set.mutate({ userId, sendLimitHour: hv, sendLimitDay: dv });
          }}
        >
          <div className="space-y-1.5">
            <Label htmlFor="csl-h">{t.hour}</Label>
            <Input id="csl-h" inputMode="numeric" value={h} onChange={(e) => setH(e.target.value)} className="w-28" aria-invalid={hv === undefined || undefined} />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="csl-d">{t.day}</Label>
            <Input id="csl-d" inputMode="numeric" value={d} onChange={(e) => setD(e.target.value)} className="w-28" aria-invalid={dv === undefined || undefined} />
          </div>
          <Button type="submit" variant="outline" disabled={set.isPending || hv === undefined || dv === undefined} data-testid="customer-send-limits-save">
            {set.isPending && <Spinner />} {t.save}
          </Button>
          {set.isSuccess && (
            <span className="text-sm text-success" role="status">
              {t.saved}
            </span>
          )}
          {set.error && <span className="text-sm text-destructive">{errorText(set.error)}</span>}
        </form>
      </CardContent>
    </Card>
  );
}

function UserMailForm({ userId, o }: { userId: number; o: MailQuotaOverview }) {
  const t = useT().mail.userQuota;
  const c = useT().common;
  const utils = trpc.useUtils();
  const start = o.override ?? { enabled: false, ...(o.plan ?? DEFAULT) };
  const [custom, setCustom] = useState(!!o.override);
  const [enabled, setEnabled] = useState(start.enabled || (!o.override && !!o.plan));
  const [v, setV] = useState<Record<Field, string>>({
    maxDomains: String(start.maxDomains),
    maxMailboxes: String(start.maxMailboxes),
    maxAliases: String(start.maxAliases),
    maxStorageMb: String(start.maxStorageMb),
  });
  const done = (r: MailQuotaOverview) => {
    utils.mail.quotas.get.setData({ userId }, r);
    void utils.admin.activity.search.invalidate();
  };
  const set = trpc.mail.quotas.set.useMutation({ onSuccess: done });
  const clear = trpc.mail.quotas.clear.useMutation({ onSuccess: (r) => (done(r), setCustom(false)) });
  const num = (k: Field) => (/^\d+$/.test(v[k].trim()) ? Number(v[k].trim()) : NaN);
  const valid = (Object.keys(v) as Field[]).every((k) => Number.isInteger(num(k)) && num(k) >= 0);
  const field = (k: Field, label: string) => (
    <div className="space-y-1.5" key={k}>
      <Label htmlFor={`mq-${k}`}>{label}</Label>
      {k === "maxStorageMb" ? (
        <SizeInput id={`mq-${k}`} label={label} min={0} value={v[k]} onChange={(mb) => setV({ ...v, [k]: mb })} aria-invalid={!Number.isInteger(num(k)) || undefined} disabled={!enabled} />
      ) : (
        <Input id={`mq-${k}`} inputMode="numeric" value={v[k]} onChange={(e) => setV({ ...v, [k]: e.target.value })} aria-invalid={!Number.isInteger(num(k)) || undefined} disabled={!enabled} />
      )}
    </div>
  );
  const source = o.source === "override" ? t.sourceOverride : o.source === "plan" ? t.sourcePlan : t.sourceNone;
  return (
    <Card data-testid="user-mail-section">
      <CardHeader>
        <div className="flex flex-wrap items-center gap-2">
          <CardTitle className="flex items-center gap-2 text-base">
            <Mail className="size-4 text-muted-foreground" aria-hidden /> {t.title}
          </CardTitle>
          <Badge variant={o.limits ? "success" : "secondary"} data-testid="user-mail-state">
            {o.limits ? t.on : t.off}
          </Badge>
          <span className="text-xs text-muted-foreground">{source}</span>
        </div>
        <CardDescription>{t.description}</CardDescription>
      </CardHeader>
      <CardContent className="space-y-5">
        {!o.mailHostname && <p className="text-sm text-warning">{t.notConfigured}</p>}
        <MailQuotaMeters o={o} />
        {o.usage.domains > 0 && (
          <Link href={`/admin/mail/domains?owner=${userId}`} className="text-sm text-primary hover:underline">
            {t.viewDomains(o.usage.domains)}
          </Link>
        )}
        {o.plan && (
          <p className="text-sm text-muted-foreground" data-testid="user-mail-plan">
            {t.planLimits(o.plan.maxDomains, o.plan.maxMailboxes, o.plan.maxAliases, formatMb(o.plan.maxStorageMb))}
          </p>
        )}
        <div className="space-y-4 rounded-xl border border-border p-4">
          <label className="flex items-center justify-between gap-3">
            <span className="min-w-0">
              <span className="block text-sm font-medium">{t.custom}</span>
              <span className="block text-xs text-muted-foreground">{o.plan ? t.customHintPlan : t.customHint}</span>
            </span>
            <Switch checked={custom} onCheckedChange={setCustom} label={t.custom} data-testid="user-mail-custom" />
          </label>
          {custom && (
            <>
              <label className="flex items-center justify-between gap-3 border-t border-border pt-4">
                <span className="text-sm font-medium">{t.enabled}</span>
                <Switch checked={enabled} onCheckedChange={setEnabled} label={t.enabled} data-testid="user-mail-enabled" />
              </label>
              <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
                {field("maxDomains", t.maxDomains)}
                {field("maxMailboxes", t.maxMailboxes)}
                {field("maxAliases", t.maxAliases)}
                {field("maxStorageMb", t.maxStorageMb)}
              </div>
            </>
          )}
          {(set.error ?? clear.error) && <p className="text-sm text-destructive">{errorText(set.error ?? clear.error)}</p>}
          {(set.isSuccess || clear.isSuccess) && (
            <p className="text-sm text-success" role="status">
              {c.saved}
            </p>
          )}
          <div className="flex flex-wrap gap-2">
            {custom ? (
              <Button
                disabled={!valid || set.isPending}
                onClick={() => set.mutate({ userId, enabled, maxDomains: num("maxDomains"), maxMailboxes: num("maxMailboxes"), maxAliases: num("maxAliases"), maxStorageMb: num("maxStorageMb") })}
                data-testid="user-mail-save"
              >
                {set.isPending && <Spinner />} {c.save}
              </Button>
            ) : (
              <Button variant="outline" disabled={!o.override || clear.isPending} onClick={() => clear.mutate({ userId })} data-testid="user-mail-clear">
                {clear.isPending && <Spinner />} {o.plan ? t.usePlan : t.removeCustom}
              </Button>
            )}
          </div>
        </div>
      </CardContent>
    </Card>
  );
}
