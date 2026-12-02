"use client";
/**
 * Installatiewizard van de mailserver (Beheer > Mail): hostnaam, PTR, DNS-records, certificaat en blacklists, elk groen of
 * rood met uitleg en "opnieuw controleren". Gebouwd op de bestaande systeemcheck (mail.checks) en de records van de
 * mailserver (mail.dns); de stappen zelf staan in ./wizard-steps.ts.
 */
import { AlertTriangle, CheckCircle2, CircleHelp, RefreshCw, XCircle } from "lucide-react";
import Link from "next/link";
import type { ReactNode } from "react";
import type { MailCheck } from "@panel/api";
import { trpc } from "@/lib/trpc";
import { Badge } from "@/app/_components/ui/badge";
import { Button } from "@/app/_components/ui/button";
import { Card } from "@/app/_components/ui/card";
import { Spinner } from "@/app/_components/ui/spinner";
import { errorText } from "@/app/_lib/errors";
import { useT } from "@/app/_lib/i18n";
import { cn } from "@/lib/utils";
import { RecordCard } from "./dns-records";
import { CopyValue } from "./primitives";
import { ResolverAnswers } from "./system-check";
import { checkStep, dnsStep, hostnameStep, WIZARD_STEPS, type StepState, type WizardStepId } from "./wizard-steps";

const ICON: Record<StepState, ReactNode> = {
  ok: <CheckCircle2 className="size-5 text-success" aria-hidden />,
  fail: <XCircle className="size-5 text-destructive" aria-hidden />,
  warn: <AlertTriangle className="size-5 text-warning" aria-hidden />,
  unknown: <CircleHelp className="size-5 text-muted-foreground" aria-hidden />,
};
const BADGE = { ok: "success", fail: "destructive", warn: "warning", unknown: "secondary" } as const;

function CheckDetails({ checks }: { checks: MailCheck[] }) {
  const t = useT().mailWizard;
  const tc = useT().mail.checks;
  return (
    <ul className="space-y-2">
      {checks.map((c) => (
        <li key={c.id} className="text-sm">
          <span className="font-medium">{tc.names[c.id]}</span>: <span className={cn(!c.ok && "text-destructive")}>{c.detail}</span>
          {c.hint && !c.ok && (
            <p className="text-muted-foreground">
              {t.hint}: {c.hint}
            </p>
          )}
          <ResolverAnswers check={c} />
        </li>
      ))}
    </ul>
  );
}

export function MailSetupWizard({ host }: { host: string }) {
  const t = useT().mailWizard;
  const utils = trpc.useUtils();
  const last = trpc.mail.checks.last.useQuery();
  const run = trpc.mail.checks.run.useMutation({ onSuccess: (r) => (utils.mail.checks.last.setData(undefined, r), void utils.mail.status.invalidate()) });
  const dns = trpc.mail.dns.get.useQuery();
  const dnsCheck = trpc.mail.dns.check.useMutation({ onSuccess: (d) => utils.mail.dns.get.setData(undefined, d) });
  const dnsSync = trpc.mail.dns.sync.useMutation({ onSuccess: () => dnsCheck.mutate() });
  const domains = trpc.mail.domains.list.useQuery();
  const report = last.data ?? null;

  const hn = hostnameStep(report, host);
  const ptr = checkStep(report, "ptr");
  const cert = checkStep(report, "certificate");
  const bl = checkStep(report, "blacklists");
  const ds = dnsStep(dns.data, domains.data);
  const state: Record<WizardStepId, StepState> = { hostname: hn.state, ptr: ptr.state, dns: ds.state, certificate: cert.state, blacklists: bl.state };
  const okCount = WIZARD_STEPS.filter((s) => state[s] === "ok").length;
  const ptrIps = (ptr.checks.find((c) => c.id === "ptr")?.data ?? {}) as Record<string, unknown>;
  const ipOf = (v: unknown) => (typeof v === "string" ? v : v && typeof v === "object" && typeof (v as { ip?: unknown }).ip === "string" ? (v as { ip: string }).ip : null);

  const recheckChecks = (
    <Button variant="outline" size="sm" onClick={() => run.mutate()} disabled={run.isPending} data-testid="wizard-recheck">
      {run.isPending ? <Spinner /> : <RefreshCw />} {run.isPending ? t.checking : t.recheck}
    </Button>
  );

  const body: Record<WizardStepId, ReactNode> = {
    hostname: (
      <div className="space-y-2 text-sm">
        {hn.state === "unknown" && report && <p className="text-muted-foreground">{t.hostname.unknown}</p>}
        {hn.hostname && (
          <p>
            {t.hostname.current}: <code className="font-mono">{hn.hostname}</code>
          </p>
        )}
        {hn.issues.map((i, n) => (
          <p key={n} className="text-destructive" data-testid={`wizard-hostname-${i.kind}`}>
            {i.kind === "loopback" ? t.hostname.loopback(i.entry.ip, host) : i.kind === "mismatch" ? t.hostname.mismatch(i.hostname, host) : t.hostname.notFqdn(i.hostname)}
          </p>
        ))}
        {hn.issues.length > 0 && (
          <div className="space-y-1">
            <p className="text-xs text-muted-foreground">{t.hostname.fix}</p>
            <CopyValue value={`hostnamectl set-hostname ${host}`} label={t.hostname.fix} />
            {hn.issues.some((i) => i.kind === "loopback") && <CopyValue value="nano /etc/hosts" label="/etc/hosts" />}
          </div>
        )}
      </div>
    ),
    ptr: (
      <div className="space-y-2">
        {(["ipv4", "ipv6"] as const).map((f) => {
          const ip = ipOf(ptrIps[f]);
          return ip && state.ptr !== "ok" ? (
            <div key={f} className="grid gap-1 sm:grid-cols-[12rem_1fr] sm:items-center">
              <span className="text-xs text-muted-foreground">
                {ip} → {t.ptrValue}
              </span>
              <CopyValue value={host} label={`PTR ${ip}`} />
            </div>
          ) : null;
        })}
        <CheckDetails checks={ptr.checks} />
      </div>
    ),
    dns: (
      <div className="space-y-3">
        {ds.state === "ok" && <p className="text-sm text-success">{t.dns.allOk}</p>}
        {ds.failing.length > 0 && (
          <>
            <p className="text-sm font-medium">{dns.data?.auto?.via === "manual" ? t.dns.manual : t.dns.failing}</p>
            <ul className="space-y-2">
              {ds.failing.map((r) => (
                <RecordCard key={`${r.id}:${r.name}`} r={r} justOk={false} />
              ))}
            </ul>
          </>
        )}
        {ds.domainsWithErrors.length > 0 && (
          <p className="text-sm text-warning">
            {t.dns.domains}: {ds.domainsWithErrors.map((d) => d.domain).join(", ")} ·{" "}
            <Link className="underline" href="/admin/mail/domains">
              {t.dns.openDomains}
            </Link>
          </p>
        )}
        {dnsSync.data && <p className="text-sm text-muted-foreground">{t.dns.autoDone(dnsSync.data.set, dnsSync.data.manual)}</p>}
        {(dnsCheck.error || dnsSync.error) && <p className="text-sm text-destructive">{errorText(dnsCheck.error ?? dnsSync.error)}</p>}
      </div>
    ),
    certificate: <CheckDetails checks={cert.checks} />,
    blacklists: <CheckDetails checks={bl.checks} />,
  };
  const actions: Record<WizardStepId, ReactNode> = {
    hostname: recheckChecks,
    ptr: recheckChecks,
    dns: (
      <div className="flex flex-wrap gap-2">
        {dns.data?.active && ds.failing.length > 0 && (
          <Button size="sm" onClick={() => dnsSync.mutate()} disabled={dnsSync.isPending} data-testid="wizard-dns-sync">
            {dnsSync.isPending && <Spinner />} {t.dns.auto}
          </Button>
        )}
        <Button variant="outline" size="sm" onClick={() => dnsCheck.mutate()} disabled={dnsCheck.isPending} data-testid="wizard-dns-recheck">
          {dnsCheck.isPending ? <Spinner /> : <RefreshCw />} {dnsCheck.isPending ? t.checking : t.recheck}
        </Button>
      </div>
    ),
    certificate: recheckChecks,
    blacklists: recheckChecks,
  };

  return (
    <Card className="overflow-hidden" data-testid="mail-wizard">
      <div className="border-b border-border p-4 sm:p-5">
        <h2 className="text-lg font-semibold">{t.title}</h2>
        <p className="text-sm text-muted-foreground">{t.intro(host)}</p>
        <p className="mt-1 text-sm font-medium" data-testid="wizard-progress">
          {t.progress(okCount, WIZARD_STEPS.length)}
        </p>
        {okCount === WIZARD_STEPS.length && <p className="text-sm text-success">{t.ready}</p>}
        {run.error && <p className="mt-1 text-sm text-destructive">{errorText(run.error)}</p>}
      </div>
      <ol className="divide-y divide-border">
        {WIZARD_STEPS.map((id, i) => (
          <li key={id} className="space-y-3 p-4 sm:p-5" data-testid={`wizard-step-${id}`} data-state={state[id]}>
            <div className="flex flex-wrap items-center gap-2">
              <span className="grid size-7 place-items-center rounded-full bg-muted text-xs font-semibold">{i + 1}</span>
              <span className="font-medium">{t.steps[id]}</span>
              <Badge variant={BADGE[state[id]]}>{t.state[state[id]]}</Badge>
              <span className="ml-auto">{ICON[state[id]]}</span>
            </div>
            <p className="text-sm text-muted-foreground">{t.help[id](host)}</p>
            {body[id]}
            <div>{actions[id]}</div>
          </li>
        ))}
      </ol>
    </Card>
  );
}
