"use client";
/**
 * Maildomein uit een domein dat de gebruiker al heeft (docs/mail.md, "Domein uit je eigen DNS"): de kaarten "Jouw
 * domeinen" bovenaan "Maildomein toevoegen" (klant: één klik maakt het domein; admin: vult het domein in), de keuze bij
 * botsende records, de kaart "Mail is klaar" en de knop "Mail aanzetten voor dit domein" op de zonepagina.
 * Data: `myMail.domainSuggestions` / `mail.domainSuggestions`; de server controleert alles opnieuw bij `domains.create`.
 */
import {
  ArrowRight,
  Check,
  Globe,
  Mail,
  ServerCog,
  ShieldCheck,
  TriangleAlert,
  Wand2,
} from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState, type ReactNode } from "react";
import type {
  DnsZone,
  MailDomainDetail,
  MailDomainSuggestion,
} from "@panel/api";
import { trpc } from "@/lib/trpc";
import {
  Alert,
  AlertDescription,
  AlertTitle,
} from "@/app/_components/ui/alert";
import { Badge } from "@/app/_components/ui/badge";
import { Button } from "@/app/_components/ui/button";
import { Card } from "@/app/_components/ui/card";
import { Spinner } from "@/app/_components/ui/spinner";
import { errorText } from "@/app/_lib/errors";
import { useT } from "@/app/_lib/i18n";
import { cn } from "@/lib/utils";

/** Badge per domein: eigen DNS > al geverifieerd > records zelf zetten. */
export function SuggestionBadge({
  s,
}: {
  s: Pick<MailDomainSuggestion, "ownDns" | "verified">;
}) {
  const t = useT().mailFromDns.badge;
  if (s.ownDns)
    return (
      <Badge variant="success" data-testid="suggestion-badge-own-dns">
        <Wand2 aria-hidden /> {t.ownDns}
      </Badge>
    );
  if (s.verified)
    return (
      <Badge variant="info" data-testid="suggestion-badge-verified">
        <ShieldCheck aria-hidden /> {t.verified}
      </Badge>
    );
  return (
    <Badge variant="secondary" data-testid="suggestion-badge-manual">
      <ServerCog aria-hidden /> {t.manual}
    </Badge>
  );
}

function SuggestionCard({
  s,
  disabled,
  busy,
  onClick,
  showOwner,
}: {
  s: MailDomainSuggestion;
  disabled: boolean;
  busy: boolean;
  onClick: () => void;
  showOwner?: boolean;
}) {
  const t = useT().mailFromDns;
  return (
    <button
      type="button"
      disabled={disabled}
      onClick={onClick}
      data-testid="mail-suggestion"
      data-domain={s.domain}
      className={cn(
        "group flex w-full min-w-0 flex-col gap-2 rounded-xl border border-border bg-card/60 p-3.5 text-left transition-colors outline-none",
        "hover:border-primary/40 hover:bg-primary/[0.04] focus-visible:ring-2 focus-visible:ring-ring/50 disabled:pointer-events-none disabled:opacity-60",
      )}
    >
      <span className="flex min-w-0 items-center gap-2">
        <Globe className="size-4 shrink-0 text-muted-foreground" aria-hidden />
        <span className="min-w-0 flex-1 truncate font-mono text-sm font-medium">
          {s.domain}
        </span>
        {busy ? (
          <Spinner />
        ) : (
          <ArrowRight
            className="size-4 shrink-0 text-muted-foreground opacity-0 transition-opacity group-hover:opacity-100"
            aria-hidden
          />
        )}
      </span>
      <span className="flex flex-wrap gap-1.5">
        <SuggestionBadge s={s} />
        {s.conflicts.length > 0 && (
          <Badge variant="warning" data-testid="suggestion-badge-conflict">
            <TriangleAlert aria-hidden /> {t.conflictBadge}
          </Badge>
        )}
      </span>
      <span className="truncate text-xs text-muted-foreground">
        {s.sources.map((x) => t.source[x]).join(" · ")}
        {showOwner && s.owner?.name ? ` · ${t.owner(s.owner.name)}` : ""}
      </span>
    </button>
  );
}

/** Waarschuwing bij botsende records met de keuze: vervangen (eigen DNS), houden of annuleren. */
export function ConflictChoice({
  s,
  busy,
  onReplace,
  onKeep,
  onCancel,
}: {
  s: MailDomainSuggestion;
  busy: boolean;
  onReplace?: () => void;
  onKeep: () => void;
  onCancel: () => void;
}) {
  const t = useT().mailFromDns.conflict;
  return (
    <Alert variant="warning" data-testid="suggestion-conflict">
      <TriangleAlert aria-hidden />
      <div className="min-w-0 space-y-3">
        <AlertTitle className="break-all">{t.title(s.domain)}</AlertTitle>
        <AlertDescription className="space-y-2 text-foreground/80">
          <p>{s.ownDns ? t.ownDnsText : t.otherText}</p>
          <ul className="space-y-1 font-mono text-xs">
            {s.conflicts.map((c) => (
              <li key={`${c.kind}-${c.name}`} className="break-all">
                <span className="font-semibold">{t.kind[c.kind]}</span> {c.name}
                : {c.found.join(", ")}
              </li>
            ))}
          </ul>
        </AlertDescription>
        <div className="flex flex-wrap gap-2">
          {s.ownDns && onReplace && (
            <Button
              size="sm"
              disabled={busy}
              onClick={onReplace}
              data-testid="suggestion-replace"
            >
              {busy && <Spinner />} {t.replace}
            </Button>
          )}
          <Button
            size="sm"
            variant="outline"
            disabled={busy}
            onClick={onKeep}
            data-testid="suggestion-keep"
          >
            {s.ownDns ? t.keep : t.add}
          </Button>
          <Button
            size="sm"
            variant="ghost"
            disabled={busy}
            onClick={onCancel}
            data-testid="suggestion-cancel"
          >
            {t.cancel}
          </Button>
        </div>
      </div>
    </Alert>
  );
}

/** Eén klik (klant): `myMail.domains.create`, en bij "vervangen" daarna `replaceDnsConflicts`. */
function useCreateFromSuggestion(
  onCreated: (
    d: MailDomainDetail,
    s: MailDomainSuggestion,
    replaced: boolean,
  ) => void,
) {
  const utils = trpc.useUtils();
  const create = trpc.myMail.domains.create.useMutation();
  const replace = trpc.myMail.domains.replaceDnsConflicts.useMutation();
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<unknown>(null);
  const run = async (s: MailDomainSuggestion, doReplace: boolean) => {
    setBusy(s.domain);
    setError(null);
    try {
      const d = await create.mutateAsync({
        domain: s.domain,
        description: null,
      });
      let replaced = false;
      if (doReplace && s.ownDns && d.verifiedAt)
        replaced = await replace.mutateAsync({ id: d.id }).then(
          () => true,
          (e: unknown) => (setError(e), false),
        );
      void utils.myMail.domains.list.invalidate();
      void utils.myMail.quota.invalidate();
      void utils.myMail.access.invalidate();
      void utils.myMail.domainSuggestions.invalidate();
      onCreated(d, s, replaced);
    } catch (e) {
      setError(e);
    } finally {
      setBusy(null);
    }
  };
  return { run, busy, error };
}

function SuggestionsFrame({
  text,
  children,
}: {
  text: string;
  children: ReactNode;
}) {
  const t = useT().mailFromDns;
  return (
    <Card
      className="animate-rise space-y-3 p-5 sm:p-6"
      data-testid="mail-suggestions"
    >
      <div>
        <h2 className="text-base font-semibold">{t.title}</h2>
        <p className="text-sm text-muted-foreground">{text}</p>
      </div>
      {children}
    </Card>
  );
}

/** Klant: kaarten "Jouw domeinen"; één klik maakt het maildomein. Geen domeinen of geen mailrechten: niets. */
export function MyDomainSuggestions({
  onCreated,
}: {
  onCreated: (
    d: MailDomainDetail,
    s: MailDomainSuggestion,
    replaced: boolean,
  ) => void;
}) {
  const t = useT().mailFromDns;
  const q = trpc.myMail.domainSuggestions.useQuery();
  const { run, busy, error } = useCreateFromSuggestion(onCreated);
  const [pending, setPending] = useState<MailDomainSuggestion | null>(null);
  if (!q.data || q.data.suggestions.length === 0) return null;
  const { canAdd, suggestions } = q.data;
  return (
    <SuggestionsFrame text={t.text}>
      {!canAdd && <p className="text-sm text-warning">{t.full}</p>}
      {pending ? (
        <ConflictChoice
          s={pending}
          busy={busy !== null}
          onReplace={() => void run(pending, true).then(() => setPending(null))}
          onKeep={() => void run(pending, false).then(() => setPending(null))}
          onCancel={() => setPending(null)}
        />
      ) : (
        <div className="grid gap-2 sm:grid-cols-2">
          {suggestions.map((s) => (
            <SuggestionCard
              key={s.domain}
              s={s}
              disabled={!canAdd || busy !== null}
              busy={busy === s.domain}
              onClick={() =>
                s.conflicts.length ? setPending(s) : void run(s, false)
              }
            />
          ))}
        </div>
      )}
      {error ? (
        <Alert variant="destructive">
          <AlertDescription className="mt-0">
            {errorText(error)}
          </AlertDescription>
        </Alert>
      ) : null}
      <p className="text-xs text-muted-foreground">{t.orManual}</p>
    </SuggestionsFrame>
  );
}

/** Admin: dezelfde kaarten met de eigenaar; een klik vult het domein in (de wizard vraagt daarna de postmaster). */
export function AdminDomainSuggestions({
  onPick,
}: {
  onPick: (s: MailDomainSuggestion) => void;
}) {
  const t = useT().mailFromDns;
  const q = trpc.mail.domainSuggestions.useQuery({ userId: null });
  const [pending, setPending] = useState<MailDomainSuggestion | null>(null);
  if (!q.data || q.data.suggestions.length === 0) return null;
  return (
    <SuggestionsFrame text={t.adminText}>
      {pending ? (
        <ConflictChoice
          s={pending}
          busy={false}
          onKeep={() => (onPick(pending), setPending(null))}
          onCancel={() => setPending(null)}
        />
      ) : (
        <div className="grid gap-2 sm:grid-cols-2">
          {q.data.suggestions.map((s) => (
            <SuggestionCard
              key={s.domain}
              s={s}
              showOwner
              disabled={false}
              busy={false}
              onClick={() => (s.conflicts.length ? setPending(s) : onPick(s))}
            />
          ))}
        </div>
      )}
      <p className="text-xs text-muted-foreground">{t.orManual}</p>
    </SuggestionsFrame>
  );
}

/**
 * "Mail is klaar" na een domein op eigen DNS; met nog botsende records een knop om ze te vervangen. `admin` gebruikt
 * `mail.domains.replaceDnsConflicts`, anders `myMail`.
 */
export function MailReadyCard({
  domain,
  domainId,
  conflicts,
  admin = false,
}: {
  domain: string;
  domainId: number;
  conflicts: boolean;
  admin?: boolean;
}) {
  const t = useT().mailFromDns;
  const utils = trpc.useUtils();
  const [left, setLeft] = useState(conflicts);
  const opts = {
    onSuccess: () => {
      setLeft(false);
      void (admin
        ? utils.mail.domains.dnsRecords.invalidate({ id: domainId })
        : utils.myMail.domains.dnsRecords.invalidate({ id: domainId }));
    },
  };
  const user = trpc.myMail.domains.replaceDnsConflicts.useMutation(opts);
  const adm = trpc.mail.domains.replaceDnsConflicts.useMutation(opts);
  const m = admin ? adm : user;
  return (
    <Card
      className="relative overflow-hidden p-5 sm:p-6"
      data-testid="mail-ready"
    >
      <span
        aria-hidden
        className="pointer-events-none absolute -right-12 -top-16 size-56 rounded-full bg-success/15 blur-3xl"
      />
      <div className="relative flex items-start gap-4">
        <span className="grid size-12 shrink-0 place-items-center rounded-2xl bg-success/15 text-success">
          <Check className="size-6 animate-[pop_0.5s_ease-out]" aria-hidden />
        </span>
        <div className="min-w-0 space-y-2">
          <h2 className="text-lg font-semibold break-all">
            {t.ready.title(domain)}
          </h2>
          <p className="text-sm text-muted-foreground">{t.ready.text}</p>
          {left && (
            <div className="space-y-2" data-testid="mail-ready-conflicts">
              <p className="text-sm text-warning">{t.ready.conflictText}</p>
              <Button
                size="sm"
                variant="outline"
                disabled={m.isPending}
                onClick={() => m.mutate({ id: domainId })}
                data-testid="mail-ready-replace"
              >
                {m.isPending && <Spinner />} {t.replaceNow}
              </Button>
              {m.error && (
                <p className="text-sm text-destructive">{errorText(m.error)}</p>
              )}
            </div>
          )}
        </div>
      </div>
    </Card>
  );
}

/**
 * Zonepagina: "Mail aanzetten voor dit domein" (eigenaar of beheerder met mailrechten, actieve zone), of een link naar
 * het maildomein als mail al actief is. Zonder mailrechten of zonder suggestie: niets.
 */
export function ZoneMailButton({
  zone,
}: {
  zone: Pick<DnsZone, "name" | "status" | "role">;
}) {
  const t = useT().mailFromDns;
  const router = useRouter();
  const relevant =
    zone.status !== "pending_verification" &&
    (zone.role === "owner" || zone.role === "manager");
  const q = trpc.myMail.domainSuggestions.useQuery(undefined, {
    enabled: relevant,
  });
  const { run, busy, error } = useCreateFromSuggestion((d) =>
    router.push(`/mail/domains/${d.id}`),
  );
  const [pending, setPending] = useState<MailDomainSuggestion | null>(null);
  if (!relevant || !q.data) return null;
  const existing = q.data.mailDomains.find((m) => m.domain === zone.name);
  if (existing)
    return (
      <Button variant="outline" asChild>
        <Link
          href={`/mail/domains/${existing.id}`}
          data-testid="zone-mail-active"
        >
          <Mail /> {t.zone.active}
        </Link>
      </Button>
    );
  const s = q.data.suggestions.find((x) => x.domain === zone.name);
  if (!s || !q.data.canAdd) return null;
  return (
    <div className="flex flex-col items-stretch gap-2">
      <Button
        title={t.zone.hint}
        disabled={busy !== null}
        onClick={() =>
          s.conflicts.length ? setPending(s) : void run(s, false)
        }
        data-testid="zone-mail-enable"
      >
        {busy ? <Spinner /> : <Mail />} {t.zone.enable}
      </Button>
      {pending && (
        <ConflictChoice
          s={pending}
          busy={busy !== null}
          onReplace={() => void run(pending, true)}
          onKeep={() => void run(pending, false)}
          onCancel={() => setPending(null)}
        />
      )}
      {error ? (
        <p className="text-sm text-destructive">{errorText(error)}</p>
      ) : null}
    </div>
  );
}
