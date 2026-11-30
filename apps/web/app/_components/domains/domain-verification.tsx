"use client";
import { RefreshCw, ShieldCheck, ShieldQuestion } from "lucide-react";
import type { Domain } from "@panel/api";
import { trpc } from "@/lib/trpc";
import { CopyButton } from "@/app/_components/copy-button";
import { Alert, AlertDescription, AlertTitle } from "@/app/_components/ui/alert";
import { Badge } from "@/app/_components/ui/badge";
import { Button } from "@/app/_components/ui/button";
import { Spinner } from "@/app/_components/ui/spinner";
import { errorText } from "@/app/_lib/errors";
import { formatDate } from "@/app/_lib/format";
import { useT } from "@/app/_lib/i18n";
import { ActivationInfo } from "./activation";

/** Eigendomsbewijs van een ongeverifieerd domein: het TXT-record, de laatste controle en "Controleer nu". */
export function DomainVerificationPanel({ uuid, domain }: { uuid: string; domain: Domain }) {
  const t = useT();
  const utils = trpc.useUtils();
  const me = trpc.auth.me.useQuery();
  const fullAdmin = !!me.data?.isAdmin && !!me.data.totpVerified;
  const verify = trpc.domains.verify.useMutation({ onSettled: () => void utils.domains.list.invalidate({ uuid }) });
  const mc = domain.protocol === "minecraft";
  // Waar het domein naartoe moet wijzen (A of CNAME), naast het TXT-record.
  const target = trpc.domains.target.useQuery({ uuid }, { enabled: !!domain.verification && !mc, staleTime: 60_000 });
  const v = domain.verification;
  if (!v) return null;
  const st = verify.data?.verification ?? v;
  const current = verify.data ?? domain;
  return (
    <Alert variant="warning" data-testid="domain-verification">
      <ShieldQuestion />
      <div className="min-w-0 flex-1 space-y-2">
        <AlertTitle>{t.domainVerify.title}</AlertTitle>
        <AlertDescription className="space-y-2">
          <p>{t.domainVerify.text}</p>
          <div className="grid gap-1 rounded-md border border-border bg-background/60 p-2 font-mono text-xs sm:grid-cols-[auto_1fr]">
            <span className="text-muted-foreground">TXT</span>
            <span className="inline-flex min-w-0 items-center gap-0.5 break-all">
              {v.name} <CopyButton value={v.name} label={t.domainVerify.copyName} />
            </span>
            <span className="text-muted-foreground">{t.domains.colValue}</span>
            <span className="inline-flex min-w-0 items-center gap-0.5 break-all" data-testid="verify-value">
              {v.value} <CopyButton value={v.value} label={t.domainVerify.copyValue} />
            </span>
          </div>
          {!mc && (
            <p className="text-xs" data-testid="verify-point">
              {target.data ? t.activation.pointWeb(target.data.ip) : t.activation.pointWebGeneric}
            </p>
          )}
          <p className="text-xs">{t.domainVerify.hint}</p>
          <p className="text-xs" data-testid="verify-status">
            <Badge variant={st.status === "wrong" ? "destructive" : "outline"}>{t.domainVerify.status[st.status]}</Badge>{" "}
            {st.actual.length > 0 && <code className="font-mono">{st.actual.join(", ")}</code>} {st.checkedAt && t.domainVerify.checked(formatDate(st.checkedAt))}
          </p>
          <ActivationInfo item={current} />
        </AlertDescription>
        <div className="flex flex-wrap gap-2">
          <Button size="sm" onClick={() => verify.mutate({ id: domain.id })} disabled={verify.isPending}>
            {verify.isPending ? <Spinner /> : <RefreshCw />} {t.domainVerify.checkNow}
          </Button>
          {fullAdmin && (
            <Button size="sm" variant="outline" onClick={() => verify.mutate({ id: domain.id, force: true })} disabled={verify.isPending}>
              <ShieldCheck /> {t.domainVerify.force}
            </Button>
          )}
        </div>
        {verify.error && <p className="text-sm text-destructive">{errorText(verify.error)}</p>}
      </div>
    </Alert>
  );
}

/** Uitleg boven het toevoegformulier met de TXT-waarde van de eigenaar (vooraf te zetten). */
export function DomainVerifyHint({ uuid }: { uuid: string }) {
  const t = useT();
  const q = trpc.domains.verificationValue.useQuery({ uuid }, { retry: false });
  if (!q.data) return null;
  return (
    <p className="flex flex-wrap items-center gap-1 text-xs text-muted-foreground" data-testid="domain-verify-hint">
      {t.domainVerify.addHint(q.data.value)} <CopyButton value={q.data.value} label={t.domainVerify.copyValue} />
    </p>
  );
}
