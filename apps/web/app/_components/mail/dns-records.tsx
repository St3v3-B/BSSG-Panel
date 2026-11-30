"use client";
import { AlertTriangle, CheckCircle2, CircleDashed, Cloud, Hand, MonitorSmartphone, RefreshCw, Server, ShieldCheck, XCircle } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import type { MailDnsAuto, MailDnsRecord, MailDnsRecords, MailVerification } from "@panel/api";
import { trpc } from "@/lib/trpc";
import { QueryError } from "@/app/_components/query-error";
import { Alert, AlertDescription } from "@/app/_components/ui/alert";
import { Badge } from "@/app/_components/ui/badge";
import { Button } from "@/app/_components/ui/button";
import { Card } from "@/app/_components/ui/card";
import { Skeleton } from "@/app/_components/ui/skeleton";
import { Spinner } from "@/app/_components/ui/spinner";
import { errorText } from "@/app/_lib/errors";
import { useT } from "@/app/_lib/i18n";
import { cn } from "@/lib/utils";
import { CopyPill, CopyValue, ProgressRing, RelativeTime } from "./primitives";
import { useMailScope } from "./scope";

const TYPE_STYLE: Record<MailDnsRecord["type"], string> = {
  MX: "bg-primary/15 text-primary ring-primary/25",
  TXT: "bg-info/12 text-info ring-info/25",
  A: "bg-success/12 text-success ring-success/25",
  AAAA: "bg-success/12 text-success ring-success/25",
  PTR: "bg-warning/12 text-warning ring-warning/25",
  CNAME: "bg-muted text-muted-foreground ring-border",
  SRV: "bg-muted text-muted-foreground ring-border",
};

export const AUTO_CHECK_MS = 20_000;

export function StatusPill({ status, animate }: { status: MailDnsRecord["status"]; animate: boolean }) {
  const t = useT().mail.dns.status;
  const cls = {
    ok: "border-success/30 bg-success/10 text-success",
    missing: "border-destructive/30 bg-destructive/10 text-destructive",
    wrong: "border-warning/30 bg-warning/10 text-warning",
    unchecked: "border-border bg-muted text-muted-foreground",
  }[status];
  const Icon = { ok: CheckCircle2, missing: XCircle, wrong: AlertTriangle, unchecked: CircleDashed }[status];
  return (
    <span className={cn("inline-flex shrink-0 items-center gap-1.5 rounded-full border px-2.5 py-1 text-xs font-medium", cls)} data-testid="dns-status" data-status={status}>
      <span className="relative inline-flex">
        {animate && <span aria-hidden className="absolute inset-0 animate-[ring-burst_0.8s_ease-out] rounded-full bg-success/50" />}
        <Icon key={status} className={cn("relative size-3.5", animate && "animate-[pop_0.45s_cubic-bezier(0.2,0.8,0.2,1.4)]")} aria-hidden />
      </span>
      {t[status]}
    </span>
  );
}

/** Wie het record zet: eigen DNS, Cloudflare of zelf (zie server/mail/dns-auto.ts). */
export function ViaBadge({ r }: { r: Pick<MailDnsRecord, "via" | "conflict" | "where"> }) {
  const ta = useT().mailDnsAuto;
  if (r.conflict)
    return (
      <Badge variant="warning" className="text-[11px] font-normal" data-testid="dns-via" data-via="conflict">
        <AlertTriangle /> {ta.conflictBadge}
      </Badge>
    );
  if (!r.via || r.where === "hosting") return null;
  const Icon = r.via === "own_dns" ? Server : r.via === "cloudflare" ? Cloud : Hand;
  return (
    <Badge variant={r.via === "manual" ? "outline" : "secondary"} className="text-[11px] font-normal" data-testid="dns-via" data-via={r.via}>
      <Icon /> {ta.via[r.via]}
    </Badge>
  );
}

export function RecordCard({ r, justOk }: { r: MailDnsRecord; justOk: boolean }) {
  const t = useT().mail.dns;
  const ok = r.status === "ok";
  return (
    <li
      className={cn(
        "relative rounded-xl border bg-card/60 p-3.5 transition-[border-color,background-color,box-shadow] duration-500 sm:p-4",
        ok ? "border-success/30 bg-success/[0.03]" : r.status === "missing" ? "border-border" : r.status === "wrong" ? "border-warning/30" : "border-border",
        justOk && "shadow-[0_0_0_4px] shadow-success/10",
      )}
      data-testid={`dns-record-${r.id}`}
      data-name={r.name}
    >
      <div className="flex items-start gap-3">
        <span className={cn("inline-flex h-7 min-w-12 shrink-0 items-center justify-center rounded-lg px-2 font-mono text-xs font-bold ring-1 ring-inset", TYPE_STYLE[r.type])}>{r.type}</span>
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
            <span className="text-sm font-medium">{t.purpose[r.id]}</span>
            {!r.required && <Badge variant="secondary" className="text-[11px] font-normal">{t.recommended}</Badge>}
            <ViaBadge r={r} />
          </div>
        </div>
        <StatusPill status={r.status} animate={justOk} />
      </div>
      <dl className="mt-3 space-y-2.5">
        <div className="grid gap-1 sm:grid-cols-[5.5rem_1fr] sm:items-center sm:gap-3">
          <dt className="text-xs text-muted-foreground">{t.name}</dt>
          <dd className="flex min-w-0 items-center gap-2">
            <code className="min-w-0 flex-1 truncate rounded-lg border border-border bg-muted/50 px-2.5 py-1.5 font-mono text-xs" title={r.name}>
              {r.name}
            </code>
            <CopyPill value={r.name} label={t.copyName(r.name)} />
          </dd>
        </div>
        {r.priority != null && (
          <div className="grid gap-1 sm:grid-cols-[5.5rem_1fr] sm:items-center sm:gap-3">
            <dt className="text-xs text-muted-foreground">{t.priority}</dt>
            <dd>
              <code className="rounded-lg border border-border bg-muted/50 px-2.5 py-1.5 font-mono text-xs">{r.priority}</code>
            </dd>
          </div>
        )}
        <div className="grid gap-1 sm:grid-cols-[5.5rem_1fr] sm:items-start sm:gap-3">
          <dt className="text-xs text-muted-foreground sm:pt-2">{t.value}</dt>
          <dd className="min-w-0">
            <CopyValue value={r.value} label={t.copyValue(r.type)} clampAt={60} />
          </dd>
        </div>
        {r.status === "wrong" && r.actual.length > 0 && (
          <div className="grid gap-1 sm:grid-cols-[5.5rem_1fr] sm:gap-3">
            <dt className="text-xs text-warning">{t.found}</dt>
            <dd className="min-w-0 space-y-1">
              {r.actual.map((a) => (
                <code key={a} className="block truncate font-mono text-xs text-muted-foreground line-through decoration-warning/60" title={a}>
                  {a}
                </code>
              ))}
            </dd>
          </div>
        )}
      </dl>
    </li>
  );
}

/** Gesegmenteerde voortgangsbalk: één segment per record. */
function Segments({ records }: { records: MailDnsRecord[] }) {
  return (
    <div className="flex gap-1" aria-hidden>
      {records.map((r) => (
        <span
          key={r.id}
          className={cn("h-1.5 flex-1 rounded-full transition-colors duration-500", r.status === "ok" ? "bg-success" : r.status === "wrong" ? "bg-warning" : r.status === "missing" ? "bg-destructive/50" : "bg-muted")}
        />
      ))}
    </div>
  );
}

/** Houdt bij welke records sinds de vorige data groen zijn geworden (voor de animatie). */
function useJustOk(data: MailDnsRecords | undefined) {
  const prev = useRef<Map<string, string> | null>(null);
  const just = useRef<Set<string>>(new Set());
  const key = data ? data.records.map((r) => `${r.id}:${r.status}`).join(",") : "";
  if (data) {
    const map = new Map(data.records.map((r) => [r.id, r.status]));
    if (prev.current && key !== [...prev.current].map(([k, v]) => `${k}:${v}`).join(",")) {
      just.current = new Set(data.records.filter((r) => r.status === "ok" && prev.current!.get(r.id) !== "ok").map((r) => r.id));
    }
    prev.current = map;
  }
  return just.current;
}

/**
 * Eerste stap voor een klantdomein: het TXT-record dat bewijst dat het domein van jou is. Tot dan werkt het domein
 * niet. Controleert vanzelf elke 20 s zolang de kaart zichtbaar is.
 */
export function VerificationCard({ domainId, v, auto = true }: { domainId: number; v: MailVerification; auto?: boolean }) {
  const t = useT().mail.verify;
  const d = useT().mail.dns;
  const ta = useT().activation;
  const { u, isAdmin, invalidateSummary } = useMailScope();
  const my = trpc.myMail.domains.verify.useMutation({
    onSuccess: (r) => {
      u.domains.dnsRecords.setData({ id: domainId }, r);
      void u.domains.get.invalidate({ id: domainId });
      void u.domains.list.invalidate();
      void invalidateSummary();
    },
  });
  const mark = trpc.mail.domains.markVerified.useMutation({
    onSuccess: () => {
      void u.domains.dnsRecords.invalidate({ id: domainId });
      void u.domains.get.invalidate({ id: domainId });
      void u.domains.list.invalidate();
    },
  });
  const ref = useRef(my);
  ref.current = my;
  useEffect(() => {
    if (!auto || isAdmin) return;
    const id = setInterval(() => {
      if (document.visibilityState === "visible" && !ref.current.isPending) ref.current.mutate({ id: domainId });
    }, AUTO_CHECK_MS);
    return () => clearInterval(id);
  }, [auto, isAdmin, domainId]);
  return (
    <Card className="relative overflow-hidden border-primary/30 p-4 sm:p-5" data-testid="mail-verification">
      <span aria-hidden className="pointer-events-none absolute -right-12 -top-16 size-48 rounded-full bg-primary/12 blur-3xl" />
      <div className="relative flex items-start gap-3">
        <span className="grid size-10 shrink-0 place-items-center rounded-xl bg-primary/12 text-primary">
          <ShieldCheck className="size-5" aria-hidden />
        </span>
        <div className="min-w-0 flex-1 space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="font-semibold">{t.title}</h3>
            <StatusPill status={v.status} animate={false} />
          </div>
          <p className="text-sm text-muted-foreground">{isAdmin ? t.adminText : t.text}</p>
          <p className="text-xs text-muted-foreground" data-testid="activation-info">
            {ta.auto}
          </p>
        </div>
      </div>
      <dl className="relative mt-4 space-y-2.5">
        <div className="grid gap-1 sm:grid-cols-[5.5rem_1fr] sm:items-center sm:gap-3">
          <dt className="text-xs text-muted-foreground">{d.name}</dt>
          <dd className="flex min-w-0 items-center gap-2">
            <span className="inline-flex h-7 min-w-12 shrink-0 items-center justify-center rounded-lg px-2 font-mono text-xs font-bold ring-1 ring-inset bg-info/12 text-info ring-info/25">TXT</span>
            <code className="min-w-0 flex-1 truncate rounded-lg border border-border bg-muted/50 px-2.5 py-1.5 font-mono text-xs" title={v.name} data-testid="verify-name">
              {v.name}
            </code>
            <CopyPill value={v.name} label={d.copyName(v.name)} />
          </dd>
        </div>
        <div className="grid gap-1 sm:grid-cols-[5.5rem_1fr] sm:items-start sm:gap-3">
          <dt className="text-xs text-muted-foreground sm:pt-2">{d.value}</dt>
          <dd className="min-w-0" data-testid="verify-value">
            <CopyValue value={v.value} label={d.copyValue("TXT")} clampAt={80} />
          </dd>
        </div>
        {v.status === "wrong" && v.actual.length > 0 && (
          <div className="grid gap-1 sm:grid-cols-[5.5rem_1fr] sm:gap-3">
            <dt className="text-xs text-warning">{d.found}</dt>
            <dd className="min-w-0 space-y-1">
              {v.actual.map((a) => (
                <code key={a} className="block truncate font-mono text-xs text-muted-foreground line-through decoration-warning/60" title={a}>
                  {a}
                </code>
              ))}
            </dd>
          </div>
        )}
      </dl>
      <div className="relative mt-4 flex flex-col gap-2 sm:flex-row sm:items-center">
        <p className="flex-1 text-xs text-muted-foreground">
          {v.checkedAt ? (
            <>
              {d.lastChecked} <RelativeTime date={v.checkedAt} />
            </>
          ) : (
            d.notChecked
          )}
          {!isAdmin && auto && <> · {d.autoCheck}</>}
        </p>
        {isAdmin ? (
          <Button variant="outline" onClick={() => mark.mutate({ id: domainId })} disabled={mark.isPending} data-testid="verify-mark">
            {mark.isPending ? <Spinner /> : <ShieldCheck />} {t.markVerified}
          </Button>
        ) : (
          <Button onClick={() => my.mutate({ id: domainId })} disabled={my.isPending} data-testid="verify-check">
            {my.isPending ? <Spinner label={t.checking} /> : <RefreshCw />} {my.isPending ? t.checking : t.check}
          </Button>
        )}
      </div>
      {(my.error || mark.error) && <p className="relative mt-3 text-sm text-destructive">{errorText(my.error ?? mark.error)}</p>}
      {my.isSuccess && my.data.verification && my.data.verification.status !== "ok" && (
        <p className="relative mt-3 text-sm text-warning" role="status">
          {t.notYet}
        </p>
      )}
    </Card>
  );
}

/** DNS-records van een maildomein met kopieerknoppen, live status en automatische hercontrole. */
export function DnsRecords({ domainId, auto = true, compact = false }: { domainId: number; auto?: boolean; compact?: boolean }) {
  const t = useT().mail.dns;
  const tx = useT().mailx.mtaSts;
  const useTa = useT().mailDnsAuto;
  const { api, u, isAdmin } = useMailScope();
  const q = api.domains.dnsRecords.useQuery({ id: domainId });
  const onData = (d: MailDnsRecords) => {
    u.domains.dnsRecords.setData({ id: domainId }, d);
    void u.domains.list.invalidate();
    void u.domains.get.invalidate({ id: domainId });
  };
  const check = api.domains.checkDns.useMutation({ onSuccess: onData });
  const data = q.data;
  const just = useJustOk(data);
  const unverified = !!data?.verification;
  // Klanten zien alleen de records van hun eigen domein; A/AAAA/PTR van de mailserver zijn zaak van de beheerder.
  // De aanbevolen records voor mailprogramma's (section "autoconfig") staan apart en tellen niet mee in de voortgang.
  // MTA-STS/TLS-RPT (section "mta_sts") ook apart, ook niet in de voortgang.
  const visible = data?.records.filter((r) => isAdmin || r.required || r.section === "autoconfig" || r.section === "mta_sts") ?? [];
  const autoRecs = visible.filter((r) => r.section === "autoconfig");
  const stsRecs = visible.filter((r) => r.section === "mta_sts");
  const dnsRecs = visible.filter((r) => r.where === "dns" && r.section !== "autoconfig" && r.section !== "mta_sts");
  const hostRecs = visible.filter((r) => r.where === "hosting" && r.section !== "autoconfig" && r.section !== "mta_sts");
  const okCount = dnsRecs.filter((r) => r.status === "ok").length;
  const allOk = dnsRecs.length > 0 && okCount === dnsRecs.length;

  // Live: controleer elke 20 s zolang niet alles klopt en het tabblad zichtbaar is; ook direct bij openen als nog nooit gecontroleerd.
  const checkRef = useRef(check);
  checkRef.current = check;
  const neverChecked = data?.checkedAt === null;
  useEffect(() => {
    if (!auto || !data || allOk || unverified) return;
    if (neverChecked && !checkRef.current.isPending) checkRef.current.mutate({ id: domainId });
    const id = setInterval(() => {
      if (document.visibilityState === "visible" && !checkRef.current.isPending) checkRef.current.mutate({ id: domainId });
    }, AUTO_CHECK_MS);
    return () => clearInterval(id);
  }, [auto, allOk, domainId, !!data, neverChecked, unverified]); // eslint-disable-line react-hooks/exhaustive-deps

  if (q.error) return <QueryError error={q.error} />;
  if (!data)
    return (
      <div className="space-y-3" aria-busy>
        <Skeleton className="h-20 rounded-2xl" />
        {[0, 1, 2].map((i) => (
          <Skeleton key={i} className="h-36 rounded-xl" />
        ))}
      </div>
    );

  if (data.verification && !isAdmin)
    return (
      <div className="space-y-4" data-testid="dns-records">
        <VerificationCard domainId={domainId} v={data.verification} auto={auto} />
        <UpcomingRecords records={dnsRecs} />
      </div>
    );

  return (
    <div className="space-y-4" data-testid="dns-records">
      {data.verification && <VerificationCard domainId={domainId} v={data.verification} auto={false} />}
      <Card className={cn("relative overflow-hidden p-4 sm:p-5", compact && "shadow-none")}>
        <span aria-hidden className={cn("pointer-events-none absolute -right-10 -top-16 size-48 rounded-full blur-3xl transition-colors duration-700", allOk ? "bg-success/15" : "bg-primary/10")} />
        <div className="relative flex flex-col gap-3 sm:flex-row sm:items-center">
          <div className="min-w-0 flex-1 space-y-2">
            <div className="flex items-center gap-2.5">
              {allOk ? (
                <span className="grid size-7 place-items-center rounded-full bg-success/15 text-success">
                  <CheckCircle2 className="size-4 animate-[pop_0.45s_ease-out]" aria-hidden />
                </span>
              ) : (
                <ProgressRing value={okCount} total={dnsRecs.length} size={28} stroke={4} tone={okCount === 0 ? "muted" : "warning"} label={t.progress(okCount, dnsRecs.length)} />
              )}
              <span className={cn("font-semibold", allOk && "text-success")} data-testid="dns-progress" aria-live="polite">
                {allOk ? t.allOk : t.progress(okCount, dnsRecs.length)}
              </span>
            </div>
            <Segments records={dnsRecs} />
            <p className="text-xs text-muted-foreground">
              {data.checkedAt ? (
                <>
                  {t.lastChecked} <RelativeTime date={data.checkedAt} />
                </>
              ) : (
                t.notChecked
              )}
              {auto && !allOk && <> · {t.autoCheck}</>}
            </p>
          </div>
          <Button variant="outline" onClick={() => check.mutate({ id: domainId })} disabled={check.isPending} data-testid="dns-check">
            {check.isPending ? <Spinner label={t.checking} /> : <RefreshCw />}
            {check.isPending ? t.checking : t.checkAgain}
          </Button>
        </div>
        {check.error && <p className="relative mt-3 text-sm text-destructive">{errorText(check.error)}</p>}
      </Card>

      {data.auto && <AutoCard auto={data.auto} domainId={domainId} onData={onData} />}

      <section className="space-y-2.5">
        <div>
          <h3 className="text-sm font-semibold">{t.atDns}</h3>
          <p className="text-xs text-muted-foreground">{data.auto && data.auto.via !== "manual" && data.auto.via !== "off" ? useTa.autoText : t.atDnsText}</p>
        </div>
        <ul className="space-y-2.5">
          {dnsRecs.map((r) => (
            <RecordCard key={r.id} r={r} justOk={just.has(r.id)} />
          ))}
        </ul>
      </section>
      {hostRecs.length > 0 && (
        <section className="space-y-2.5">
          <div>
            <h3 className="flex items-center gap-1.5 text-sm font-semibold">
              <Server className="size-4 text-muted-foreground" aria-hidden /> {t.atHosting}
            </h3>
            <p className="text-xs text-muted-foreground">{t.atHostingText}</p>
          </div>
          <ul className="space-y-2.5">
            {hostRecs.map((r) => (
              <RecordCard key={r.id} r={r} justOk={just.has(r.id)} />
            ))}
          </ul>
        </section>
      )}
      {autoRecs.length > 0 && (
        <section className="space-y-2.5" data-testid="dns-autoconfig">
          <div>
            <h3 className="flex items-center gap-1.5 text-sm font-semibold">
              <MonitorSmartphone className="size-4 text-muted-foreground" aria-hidden /> {t.autoconfigTitle}
            </h3>
            <p className="text-xs text-muted-foreground">{t.autoconfigText}</p>
          </div>
          <ul className="space-y-2.5">
            {autoRecs.map((r) => (
              <RecordCard key={r.id} r={r} justOk={just.has(r.id)} />
            ))}
          </ul>
        </section>
      )}
      {stsRecs.length > 0 && (
        <section className="space-y-2.5" data-testid="dns-mta-sts">
          <div>
            <h3 className="flex items-center gap-1.5 text-sm font-semibold">
              <ShieldCheck className="size-4 text-muted-foreground" aria-hidden /> {tx.sectionTitle}
            </h3>
            <p className="text-xs text-muted-foreground">{tx.sectionText}</p>
          </div>
          <ul className="space-y-2.5">
            {stsRecs.map((r) => (
              <RecordCard key={r.id} r={r} justOk={just.has(r.id)} />
            ))}
          </ul>
        </section>
      )}
    </div>
  );
}

/**
 * "DNS: automatisch gezet via eigen DNS / Cloudflare / zelf zetten", met botsingen (vervangen of houden) en de knop
 * "Records opnieuw zetten". Ook gebruikt voor de mailserver zelf (host-dns.tsx, zonder domainId).
 */
export function AutoSummary({ auto, children }: { auto: MailDnsAuto; children?: React.ReactNode }) {
  const ta = useT().mailDnsAuto;
  const Icon = auto.via === "own_dns" ? Server : auto.via === "cloudflare" ? Cloud : auto.via === "off" ? CircleDashed : auto.via === "mixed" ? RefreshCw : Hand;
  const good = (auto.via === "own_dns" || auto.via === "cloudflare" || auto.via === "mixed") && !auto.error;
  return (
    <div className="flex flex-col gap-3 sm:flex-row sm:items-start">
      <span className={cn("grid size-9 shrink-0 place-items-center rounded-xl", good ? "bg-success/12 text-success" : "bg-muted text-muted-foreground")}>
        <Icon className="size-[18px]" aria-hidden />
      </span>
      <div className="min-w-0 flex-1 space-y-1">
        <p className="font-semibold" data-testid="dns-auto-title" data-via={auto.via}>
          {ta.title[auto.via](auto.zone)}
        </p>
        {auto.via !== "off" && (
          <p className="text-sm text-muted-foreground" data-testid="dns-auto-counts">
            {ta.counts(auto.set, auto.manual)}
            {auto.syncedAt && (
              <>
                {" · "}
                {ta.syncedAt} <RelativeTime date={auto.syncedAt} />
              </>
            )}
          </p>
        )}
        {auto.via === "manual" && <p className="text-xs text-muted-foreground">{ta.manualText}</p>}
        {auto.error && (
          <p className="text-sm text-destructive" data-testid="dns-auto-error">
            {ta.error}: {auto.error}
          </p>
        )}
      </div>
      {children}
    </div>
  );
}

/** Botsende records met de keuze vervangen of houden. */
export function ConflictList({ auto, onReplace, pending, error }: { auto: MailDnsAuto; onReplace?: () => void; pending?: boolean; error?: unknown }) {
  const ta = useT().mailDnsAuto;
  const [kept, setKept] = useState(false);
  if (!auto.conflicts.length) return null;
  return (
    <div className="space-y-2 rounded-xl border border-warning/30 bg-warning/[0.06] p-3" data-testid="dns-auto-conflicts">
      <p className="flex items-center gap-1.5 text-sm font-medium text-warning">
        <AlertTriangle className="size-4" aria-hidden /> {ta.conflictsTitle(auto.conflicts.length)}
      </p>
      <p className="text-xs text-muted-foreground">{ta.conflictsText}</p>
      <ul className="space-y-1.5">
        {auto.conflicts.map((c) => (
          <li key={`${c.name}|${c.type}`} className="grid gap-0.5 rounded-lg bg-card/60 px-2.5 py-1.5 text-xs" data-testid="dns-auto-conflict">
            <span className="font-mono font-medium">
              {c.type} {c.name}
            </span>
            <span className="min-w-0 truncate font-mono text-muted-foreground line-through decoration-warning/60" title={c.found.join(", ")}>
              {ta.found}: {c.found.join(", ")}
            </span>
            <span className="min-w-0 truncate font-mono" title={c.wanted.join(", ")}>
              {ta.wanted}: {c.wanted.join(", ")}
            </span>
          </li>
        ))}
      </ul>
      {kept ? (
        <p className="text-xs text-muted-foreground" role="status">
          {ta.kept}
        </p>
      ) : (
        <div className="flex flex-wrap gap-2">
          {auto.canReplace && onReplace ? (
            <Button size="sm" onClick={onReplace} disabled={pending} data-testid="dns-auto-replace">
              {pending ? <Spinner /> : <RefreshCw />} {ta.replace}
            </Button>
          ) : (
            <p className="text-xs text-muted-foreground">{ta.replaceAdminOnly}</p>
          )}
          <Button size="sm" variant="outline" onClick={() => setKept(true)} data-testid="dns-auto-keep">
            {ta.keep}
          </Button>
        </div>
      )}
      {!!error && <p className="text-sm text-destructive">{errorText(error as Parameters<typeof errorText>[0])}</p>}
    </div>
  );
}

function AutoCard({ auto, domainId, onData }: { auto: MailDnsAuto; domainId: number; onData: (d: MailDnsRecords) => void }) {
  const ta = useT().mailDnsAuto;
  const { api } = useMailScope();
  const sync = api.domains.syncDns.useMutation({ onSuccess: onData });
  const replace = api.domains.replaceDnsConflicts.useMutation({ onSuccess: onData });
  return (
    <Card className="space-y-3 p-4 sm:p-5" data-testid="dns-auto">
      <AutoSummary auto={auto}>
        {auto.via !== "off" && (
          <Button variant="outline" size="sm" onClick={() => sync.mutate({ id: domainId })} disabled={sync.isPending} data-testid="dns-auto-sync">
            {sync.isPending ? <Spinner /> : <RefreshCw />} {ta.resync}
          </Button>
        )}
      </AutoSummary>
      {sync.isSuccess && (
        <p className="text-sm text-success" role="status">
          {ta.resynced}
        </p>
      )}
      {sync.error && <p className="text-sm text-destructive">{errorText(sync.error)}</p>}
      <ConflictList auto={auto} onReplace={() => replace.mutate({ id: domainId })} pending={replace.isPending} error={replace.error} />
    </Card>
  );
}

/** Vóór de verificatie: alvast laten zien welke records daarna volgen (gedimd, nog niet te controleren). */
function UpcomingRecords({ records }: { records: MailDnsRecord[] }) {
  const t = useT().mail.verify;
  const purpose = useT().mail.dns.purpose;
  return (
    <section className="space-y-2" data-testid="dns-upcoming">
      <div>
        <h3 className="text-sm font-semibold">{t.nextTitle}</h3>
        <p className="text-xs text-muted-foreground">{t.nextText}</p>
      </div>
      <ul className="grid gap-2 sm:grid-cols-2">
        {records.map((r) => (
          <li key={r.id} className="flex min-w-0 items-center gap-2 rounded-xl border border-dashed border-border bg-muted/20 px-3 py-2 text-sm text-muted-foreground">
            <span className={cn("inline-flex h-6 min-w-11 items-center justify-center rounded-md px-1.5 font-mono text-[11px] font-bold ring-1 ring-inset opacity-70", TYPE_STYLE[r.type])}>{r.type}</span>
            <span className="truncate">{purpose[r.id]}</span>
          </li>
        ))}
      </ul>
    </section>
  );
}

export function DnsStatusBadge({ status }: { status: MailDnsRecords["dnsStatus"] }) {
  const t = useT().mail.dns.dnsStatus;
  const v = status === "ok" ? "success" : status === "pending" ? "warning" : "destructive";
  const Icon = status === "ok" ? CheckCircle2 : status === "pending" ? CircleDashed : XCircle;
  return (
    <Badge variant={v} data-testid="dns-badge" data-status={status}>
      <Icon /> {t[status]}
    </Badge>
  );
}
