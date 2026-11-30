"use client";
import { QuarantineLinks } from "@/app/_components/mail-quarantine/links";
import { MailStatsCard } from "@/app/_components/mail-quarantine/mail-stats";
/**
 * Mailhosting voor klanten (pagina Mail): quotakaart, eigen domeinen, de wizard (verificatie → DNS) en de
 * instellingen voor mailprogramma's. Domeinlijst, DNS-records, mailboxen en aliassen zijn dezelfde componenten als in
 * Admin > Mail, met `MailScopeProvider scope="user"` (myMail.*).
 */
import { ArrowRight, AtSign, Check, Globe, HardDrive, Inbox, Plus, ShieldCheck } from "lucide-react";
import type { LucideIcon } from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState } from "react";
import type { MailDomainDetail, MailDomainSuggestion, MailQuotaOverview } from "@panel/api";
import { MailDomainName } from "@panel/api/schemas";
import { trpc } from "@/lib/trpc";
import { PageHeader } from "@/app/_components/page-header";
import { QueryError } from "@/app/_components/query-error";
import { Alert, AlertDescription } from "@/app/_components/ui/alert";
import { Button } from "@/app/_components/ui/button";
import { Card } from "@/app/_components/ui/card";
import { EmptyState } from "@/app/_components/ui/empty-state";
import { Input } from "@/app/_components/ui/input";
import { Label } from "@/app/_components/ui/label";
import { Skeleton } from "@/app/_components/ui/skeleton";
import { Spinner } from "@/app/_components/ui/spinner";
import { useDocumentTitle } from "@/app/_hooks/use-document-title";
import { errorText } from "@/app/_lib/errors";
import { formatBytes, formatMb } from "@/app/_lib/format";
import { useT } from "@/app/_lib/i18n";
import { cn } from "@/lib/utils";
import { ConnectionInfo } from "./connection-info";
import { DnsRecords } from "./dns-records";
import { MailReadyCard, MyDomainSuggestions } from "./domain-suggestions";
import { MailDomainList, Stepper, type Step } from "./domains";
import { QuotaBar } from "./primitives";

// ---------- quotakaart (klant en admin) ----------

function Meter({ icon: Icon, label, used, max, fmt = String, extra, testId }: { icon: LucideIcon; label: string; used: number; max: number; fmt?: (n: number) => string; extra?: string; testId: string }) {
  const t = useT().mail.quota;
  const pct = max > 0 ? (used / max) * 100 : used > 0 ? 100 : 0;
  return (
    <div className="space-y-2 rounded-xl border border-border bg-card/60 p-3.5" data-testid={testId}>
      <div className="flex items-center gap-2">
        <span className="grid size-8 shrink-0 place-items-center rounded-lg bg-primary/12 text-primary">
          <Icon className="size-4" aria-hidden />
        </span>
        <span className="min-w-0 flex-1 truncate text-sm font-medium">{label}</span>
      </div>
      <div className="flex items-baseline gap-1">
        <span className="text-xl font-semibold tabular-nums">{fmt(used)}</span>
        <span className="text-sm text-muted-foreground tabular-nums">{t.of(fmt(max))}</span>
      </div>
      <QuotaBar pct={pct} label={label} />
      {extra && <p className="text-xs text-muted-foreground">{extra}</p>}
    </div>
  );
}

/** Balken voor domeinen, mailboxen, aliassen en opslag (toegewezen, met het werkelijke gebruik eronder). */
export function MailQuotaMeters({ o }: { o: MailQuotaOverview }) {
  const t = useT().mail.quota;
  const l = o.limits ?? { maxDomains: 0, maxMailboxes: 0, maxAliases: 0, maxStorageMb: 0 };
  const u = o.usage;
  return (
    <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4" data-testid="mail-quota-meters">
      <Meter icon={Globe} label={t.domains} used={u.domains} max={l.maxDomains} testId="quota-domains" />
      <Meter icon={Inbox} label={t.mailboxes} used={u.mailboxes} max={l.maxMailboxes} testId="quota-mailboxes" />
      <Meter icon={AtSign} label={t.aliases} used={u.aliases} max={l.maxAliases} extra={t.aliasesHint} testId="quota-aliases" />
      <Meter
        icon={HardDrive}
        label={t.storage}
        used={u.storageAllocatedMb}
        max={l.maxStorageMb}
        fmt={formatMb}
        extra={u.storageUsedBytes === null ? t.usedUnknown : t.used(formatBytes(u.storageUsedBytes))}
        testId="quota-storage"
      />
    </div>
  );
}

// ---------- pagina Mail ----------

export function MyMailPage() {
  const t = useT().mail.my;
  const addLabel = useT().mail.domains.add;
  useDocumentTitle(t.docTitle);
  const ta = useT().maila;
  const acc = trpc.myMail.access.useQuery();
  const q = trpc.myMail.quota.useQuery();
  if (q.error || acc.error) return <QueryError error={(q.error ?? acc.error)!} />;
  if (q.isPending || acc.isPending)
    return (
      <div className="space-y-4" aria-busy>
        <Skeleton className="h-10 w-48" />
        <Skeleton className="h-32 rounded-2xl" />
        <Skeleton className="h-56 rounded-2xl" />
      </div>
    );
  // Alleen domeinbeheerder (geen eigen mailhosting): de beheerde domeinen, zonder quota en zonder "domein toevoegen".
  if (!q.data && acc.data.enabled)
    return (
      <div className="space-y-6" data-testid="my-mail-managed-only">
        <PageHeader title={t.title} description={ta.my.managedOnly} />
        <section className="space-y-2">
          <h2 className="text-sm font-semibold text-muted-foreground">{ta.my.managedTitle}</h2>
          <MailDomainList />
        </section>
        <section className="space-y-3">
          <QuarantineLinks />
        </section>
        <ConnectionInfo example={t.exampleAddress} />
      </div>
    );
  if (!q.data)
    return (
      <>
        <PageHeader title={t.title} />
        <Card data-testid="my-mail-disabled">
          <EmptyState icon={Inbox} title={t.disabledTitle}>
            {t.disabledText}
          </EmptyState>
        </Card>
      </>
    );
  const o = q.data;
  const full = o.limits !== null && o.usage.domains >= o.limits.maxDomains;
  return (
    <div className="space-y-6" data-testid="my-mail">
      <PageHeader
        title={t.title}
        description={t.description}
        actions={
          full ? (
            <Button disabled title={t.domainsFull}>
              <Plus /> {addLabel}
            </Button>
          ) : (
            <Button asChild>
              <Link href="/mail/domains/new" data-testid="my-mail-add">
                <Plus /> {addLabel}
              </Link>
            </Button>
          )
        }
      />
      <section className="space-y-2">
        <h2 className="text-sm font-semibold text-muted-foreground">{t.quotaTitle}</h2>
        <MailQuotaMeters o={o} />
      </section>
      <section className="space-y-2">
        <h2 className="text-sm font-semibold text-muted-foreground">{t.domainsTitle}</h2>
        {o.usage.domains === 0 && acc.data.managedDomains === 0 ? (
          <Card data-testid="my-mail-empty">
            <EmptyState
              icon={Globe}
              title={t.emptyTitle}
              action={
                <Button asChild>
                  <Link href="/mail/domains/new">
                    <Plus /> {addLabel}
                  </Link>
                </Button>
              }
            >
              {t.emptyText}
            </EmptyState>
          </Card>
        ) : (
          <MailDomainList />
        )}
      </section>
      {o.usage.domains + acc.data.managedDomains > 0 && (
        <section className="space-y-3">
          <QuarantineLinks />
          <MailStatsCard showDomainPicker />
        </section>
      )}
      <ConnectionInfo example={t.exampleAddress} />
    </div>
  );
}

// ---------- wizard: domein → verificatie → DNS ----------

export function MyDomainWizard() {
  const t = useT().mail;
  const w = t.myWizard;
  const router = useRouter();
  const utils = trpc.useUtils();
  const [domain, setDomain] = useState("");
  const [description, setDescription] = useState("");
  const [touched, setTouched] = useState(false);
  const [created, setCreated] = useState<MailDomainDetail | null>(null);
  // Gekozen uit "Jouw domeinen" (domain-suggestions.tsx): op eigen DNS daarna "Mail is klaar".
  const [picked, setPicked] = useState<{ s: MailDomainSuggestion; replaced: boolean } | null>(null);
  const create = trpc.myMail.domains.create.useMutation({
    onSuccess: (d) => {
      setCreated(d);
      void utils.myMail.domains.list.invalidate();
      void utils.myMail.quota.invalidate();
    },
  });
  // Na de verificatie zet VerificationCard de nieuwe records in deze cache: dan door naar stap 3.
  const recs = trpc.myMail.domains.dnsRecords.useQuery({ id: created?.id ?? 0 }, { enabled: !!created });
  const step: Step = !created ? 0 : recs.data && !recs.data.verification ? 2 : 1;
  const dom = domain.trim().toLowerCase();
  const domValid = MailDomainName.safeParse(dom).success;
  return (
    <div className="mx-auto max-w-3xl space-y-5" data-testid="my-domain-wizard">
      <Card className="p-4 sm:p-5">
        <Stepper step={step} labels={[w.steps.domain, w.steps.verify, w.steps.dns]} />
      </Card>

      {step === 0 && (
        <MyDomainSuggestions
          onCreated={(d, s, replaced) => {
            setPicked({ s, replaced });
            setCreated(d);
          }}
        />
      )}

      {step === 0 && (
        <Card className="animate-rise p-5 sm:p-6">
          <form
            className="space-y-5"
            onSubmit={(e) => {
              e.preventDefault();
              setTouched(true);
              if (domValid && !create.isPending) create.mutate({ domain: dom, description: description.trim() || null });
            }}
            noValidate
          >
            <div className="space-y-1.5">
              <Label htmlFor="my-wiz-domain">{t.wizard.domain}</Label>
              <div className="relative">
                <Globe className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" aria-hidden />
                <Input
                  id="my-wiz-domain"
                  value={domain}
                  onChange={(e) => setDomain(e.target.value)}
                  onBlur={() => setTouched(true)}
                  placeholder={t.wizard.domainPlaceholder}
                  autoFocus
                  autoCapitalize="none"
                  autoComplete="off"
                  spellCheck={false}
                  inputMode="url"
                  className="h-12 pl-9 font-mono text-base md:h-11"
                  aria-invalid={(touched && !domValid && !!dom) || undefined}
                  aria-describedby="my-wiz-domain-hint"
                />
              </div>
              <p id="my-wiz-domain-hint" className={cn("text-xs", touched && dom && !domValid ? "text-destructive" : "text-muted-foreground")}>
                {touched && dom && !domValid ? t.wizard.domainInvalid : t.wizard.domainHint}
              </p>
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="my-wiz-desc">{t.wizard.descriptionLabel}</Label>
              <Input id="my-wiz-desc" value={description} onChange={(e) => setDescription(e.target.value)} placeholder={t.wizard.descriptionPlaceholder} maxLength={200} />
            </div>
            <div className="flex gap-3 rounded-xl border border-primary/25 bg-primary/[0.04] p-4" data-testid="my-wiz-explain">
              <ShieldCheck className="mt-0.5 size-5 shrink-0 text-primary" aria-hidden />
              <div className="space-y-1 text-sm">
                <p className="font-medium">{w.explainTitle}</p>
                <p className="text-muted-foreground">{w.explainText}</p>
              </div>
            </div>
            {create.error && (
              <Alert variant="destructive">
                <AlertDescription className="mt-0">{errorText(create.error)}</AlertDescription>
              </Alert>
            )}
            <div className="flex justify-end">
              <Button type="submit" disabled={!dom || create.isPending} data-testid="my-wiz-create">
                {create.isPending ? <Spinner /> : null} {w.create} <ArrowRight />
              </Button>
            </div>
          </form>
        </Card>
      )}

      {step >= 1 && created && (
        <div className="animate-rise space-y-4">
          {step === 2 && picked?.s.ownDns && <MailReadyCard domain={created.domain} domainId={created.id} conflicts={picked.s.conflicts.length > 0 && !picked.replaced} />}
          {step === 2 && !picked?.s.ownDns && (
            <Card className="relative overflow-hidden p-5 sm:p-6" data-testid="my-wiz-verified">
              <span aria-hidden className="pointer-events-none absolute -right-12 -top-16 size-56 rounded-full bg-success/15 blur-3xl" />
              <div className="relative flex items-start gap-4">
                <span className="grid size-12 shrink-0 place-items-center rounded-2xl bg-success/15 text-success">
                  <Check className="size-6 animate-[pop_0.5s_ease-out]" aria-hidden />
                </span>
                <div className="min-w-0">
                  <h2 className="text-lg font-semibold break-all">{w.verifiedTitle(created.domain)}</h2>
                  <p className="text-sm text-muted-foreground">{w.verifiedText}</p>
                </div>
              </div>
            </Card>
          )}
          <DnsRecords domainId={created.id} />
          <div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
            <Button variant="ghost" onClick={() => router.push("/mail")}>
              {t.wizard.later}
            </Button>
            <Button onClick={() => router.push(`/mail/domains/${created.id}`)} data-testid="my-wiz-done">
              {t.wizard.done} <ArrowRight />
            </Button>
          </div>
        </div>
      )}
    </div>
  );
}
