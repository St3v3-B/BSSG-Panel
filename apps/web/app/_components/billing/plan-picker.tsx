"use client";
import type { Plan, PlanItem } from "@panel/api";
import { Cpu, Database, Gamepad2, Globe, HardDrive, Mail, MemoryStick, Package, Plug, Save } from "lucide-react";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { trpc } from "@/lib/trpc";
import { formatMoney, mb, partName, planSummary, PriceText } from "@/app/_components/billing/common";
import { choicesValid, initialChoices, OrderServers, toServerChoices, type SlotChoice } from "@/app/_components/billing/order-servers";
import { QueryError } from "@/app/_components/query-error";
import { Alert, AlertDescription } from "@/app/_components/ui/alert";
import { Badge } from "@/app/_components/ui/badge";
import { Button } from "@/app/_components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/app/_components/ui/card";
import { EmptyState } from "@/app/_components/ui/empty-state";
import { Skeleton } from "@/app/_components/ui/skeleton";
import { Spinner } from "@/app/_components/ui/spinner";
import { errorText } from "@/app/_lib/errors";
import { formatCpuLimit } from "@/app/_lib/format";
import { useT } from "@/app/_lib/i18n";

/** Absolute URL's (betaalpagina van de provider) verlaten het panel; relatieve gaan via de router. */
export function go(router: { push: (u: string) => void }, url: string) {
  if (/^https?:\/\//.test(url)) window.location.assign(url);
  else router.push(url);
}

function List({ feat }: { feat: Array<{ icon: typeof Cpu; text: string }> }) {
  return (
    <ul className="space-y-1.5 text-sm">
      {feat.map((f) => (
        <li key={f.text} className="flex items-center gap-2">
          <f.icon className="size-4 shrink-0 text-muted-foreground" aria-hidden /> {f.text}
        </li>
      ))}
    </ul>
  );
}

function PlanCard({ plan, onChoose, disabled }: { plan: Plan; onChoose: () => void; disabled: boolean }) {
  const all = useT();
  const t = all.billing.plans;
  const bt = all.bundles;
  const single = plan.items.length === 1 && plan.items[0]!.quantity === 1;
  const itemFeat = (i: PlanItem) => [
    { icon: MemoryStick, text: `${t.ram}: ${mb(i.ramMb)}` },
    { icon: Cpu, text: `${t.cpu}: ${formatCpuLimit(i.cpuPct)}` },
    { icon: HardDrive, text: `${t.disk}: ${mb(i.diskMb)}` },
    ...(i.type === "game" ? [{ icon: Plug, text: t.ports(i.allocations) }] : []),
    { icon: Database, text: t.databases(i.maxDatabases) },
    { icon: Save, text: t.backups(i.maxBackups) },
  ];
  const extras = [
    ...(plan.mailDomains > 0 ? [{ icon: Mail, text: t.mail(plan.mailDomains, plan.mailMailboxes) }] : []),
    ...(plan.maxDnsZones > 0 ? [{ icon: Globe, text: bt.dnsN(plan.maxDnsZones) }] : []),
  ];
  return (
    <Card className="flex flex-col" data-testid="plan-card">
      <CardHeader>
        <div className="flex items-start justify-between gap-2">
          <CardTitle className="text-lg">{plan.name}</CardTitle>
          {single ? <Badge variant="secondary">{plan.items[0]!.type === "game" ? t.game : t.web}</Badge> : plan.items.length === 0 ? <Badge variant="secondary">{bt.noServers}</Badge> : null}
        </div>
        <div className="text-2xl font-bold tracking-tight" data-testid="plan-price">
          <PriceText cents={plan.priceCents} currency={plan.currency} />
        </div>
        {!single && (
          <p className="text-sm font-medium" data-testid="plan-summary">
            {planSummary(bt, plan)}
          </p>
        )}
        {plan.description && <CardDescription className="whitespace-pre-line">{plan.description}</CardDescription>}
      </CardHeader>
      <CardContent className="flex flex-1 flex-col gap-4">
        {single ? (
          <List feat={[...itemFeat(plan.items[0]!), ...extras]} />
        ) : (
          <>
            {plan.items.map((i) => (
              <div key={i.id} className="space-y-1.5" data-testid="plan-part">
                <div className="flex items-center gap-2 text-sm font-medium" data-testid="plan-part-title">
                  {i.type === "game" ? <Gamepad2 className="size-4 text-muted-foreground" aria-hidden /> : <Globe className="size-4 text-muted-foreground" aria-hidden />}
                  {i.quantity > 1 ? `${i.quantity}× ` : ""}
                  {partName(bt, i)}
                </div>
                <List feat={itemFeat(i)} />
              </div>
            ))}
            {extras.length > 0 && <List feat={extras} />}
          </>
        )}
        <Button className="mt-auto" onClick={onChoose} disabled={disabled}>
          {t.choose}
        </Button>
      </CardContent>
    </Card>
  );
}

/** Pagina Pakketten: kiezen, naam + template, en dan gratis aanmaken of door naar de betaalpagina. */
export function PlanPicker() {
  const all = useT();
  const t = all.billing;
  const router = useRouter();
  const utils = trpc.useUtils();
  const status = trpc.billing.status.useQuery();
  const plans = trpc.billing.plans.useQuery();
  const [chosen, setChosen] = useState<Plan | null>(null);
  const [choices, setChoices] = useState<SlotChoice[]>([]);
  const subscribe = trpc.billing.subscribe.useMutation({
    onSuccess: async (r) => {
      await Promise.all([utils.servers.list.invalidate(), utils.billing.invalidate()]);
      // Betalen eerst; één server: naar die server; anders (meerdere of geen servers): naar Facturatie.
      go(router, r.checkoutUrl ?? (r.serverUuids.length === 1 && r.subscription.servers.length === 1 ? `/servers/${r.serverUuids[0]}` : "/billing"));
    },
  });

  if (status.error) return <QueryError error={status.error} />;
  if (plans.error) return <QueryError error={plans.error} />;
  if (!status.data || !plans.data) return <Skeleton className="h-64 rounded-xl" />;
  if (!status.data.plansEnabled) return <EmptyState icon={Package} title={t.plans.disabled} />;
  if (plans.data.length === 0) return <EmptyState icon={Package} title={t.plans.empty} />;

  if (chosen) {
    const paid = status.data.billingEnabled && chosen.priceCents > 0;
    const valid = choicesValid(choices);
    return (
      <Card className="max-w-2xl">
        <CardHeader>
          <CardTitle className="text-base">{t.plans.chosen(chosen.name)}</CardTitle>
          <CardDescription>
            {planSummary(all.bundles, chosen)} · {paid ? formatMoney(chosen.priceCents, chosen.currency) + " · " + t.plans.paidHint : t.free}
          </CardDescription>
        </CardHeader>
        <CardContent>
          <form
            className="space-y-4"
            onSubmit={(e) => {
              e.preventDefault();
              if (valid) subscribe.mutate({ planId: chosen.id, variables: {}, servers: toServerChoices(choices) });
            }}
          >
            <OrderServers plan={chosen} value={choices} onChange={setChoices} />
            {subscribe.error && (
              <p className="text-sm text-destructive" role="alert">
                {errorText(subscribe.error)}
              </p>
            )}
            <div className="flex flex-wrap gap-2">
              <Button type="submit" disabled={!valid || subscribe.isPending}>
                {subscribe.isPending && <Spinner />} {paid ? t.plans.submitPaid : t.plans.submitFree}
              </Button>
              <Button type="button" variant="ghost" onClick={() => (setChosen(null), subscribe.reset())}>
                {t.plans.back}
              </Button>
            </div>
          </form>
        </CardContent>
      </Card>
    );
  }

  return (
    <div className="space-y-4">
      {!status.data.canSubscribe && (
        <Alert variant="info">
          <AlertDescription>{t.plans.selfServiceOff}</AlertDescription>
        </Alert>
      )}
      <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-3" data-testid="plan-list">
        {plans.data.map((p) => (
          <PlanCard key={p.id} plan={p} disabled={!status.data!.canSubscribe} onChoose={() => (setChosen(p), setChoices(initialChoices(p)))} />
        ))}
      </div>
    </div>
  );
}
