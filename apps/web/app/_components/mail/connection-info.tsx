"use client";
/** Instellingen voor mailprogramma's (IMAP/SMTP) met kopieerknoppen. */
import { Download, Inbox, Lock, Send, Sparkles } from "lucide-react";
import type { LucideIcon } from "lucide-react";
import { useState } from "react";
import { trpc } from "@/lib/trpc";
import { Button } from "@/app/_components/ui/button";
import { Card } from "@/app/_components/ui/card";
import { Input } from "@/app/_components/ui/input";
import { Skeleton } from "@/app/_components/ui/skeleton";
import { useT } from "@/app/_lib/i18n";
import { CopyPill } from "./primitives";
import { useMailScope } from "./scope";

function useMailHostname(): string | null | undefined {
  const { isAdmin } = useMailScope();
  const status = trpc.mail.status.useQuery(undefined, { enabled: isAdmin, staleTime: 60_000 });
  const quota = trpc.myMail.quota.useQuery(undefined, { enabled: !isAdmin, staleTime: 60_000 });
  return isAdmin ? (status.data ? status.data.mailHostname : undefined) : quota.data === undefined ? undefined : (quota.data?.mailHostname ?? null);
}

function Row({ label, value, copy }: { label: string; value: string; copy?: boolean }) {
  const t = useT().mail;
  return (
    <div className="flex min-w-0 items-center gap-2 py-1.5">
      <dt className="w-24 shrink-0 text-xs text-muted-foreground sm:w-28">{label}</dt>
      <dd className="flex min-w-0 flex-1 items-center gap-2">
        <code className="min-w-0 truncate font-mono text-sm" title={value}>
          {value}
        </code>
        {copy && <CopyPill value={value} label={`${t.copy} ${label}`} />}
      </dd>
    </div>
  );
}

function Block({ icon: Icon, title, children, testId }: { icon: LucideIcon; title: string; children: React.ReactNode; testId: string }) {
  return (
    <div className="min-w-0 rounded-xl border border-border bg-muted/20 p-4" data-testid={testId}>
      <h4 className="mb-2 flex items-center gap-2 text-sm font-semibold">
        <span className="grid size-7 place-items-center rounded-lg bg-primary/12 text-primary">
          <Icon className="size-3.5" aria-hidden />
        </span>
        {title}
      </h4>
      <dl className="divide-y divide-border/60">{children}</dl>
    </div>
  );
}

/** `example` = een adres om de gebruikersnaam te illustreren (het volledige mailadres). */
export function ConnectionInfo({ example }: { example: string }) {
  const t = useT().mail.apps;
  const host = useMailHostname();
  if (host === undefined) return <Skeleton className="h-64 rounded-2xl" />;
  if (!host) return null;
  return (
    <Card className="p-4 sm:p-5" data-testid="mail-connection-info">
      <div className="mb-4">
        <h3 className="font-semibold">{t.title}</h3>
        <p className="text-sm text-muted-foreground">{t.text}</p>
      </div>
      <div className="grid gap-3 lg:grid-cols-2">
        <Block icon={Inbox} title={t.incoming} testId="mail-conn-imap">
          <Row label={t.protocol} value="IMAP" />
          <Row label={t.server} value={host} copy />
          <Row label={t.port} value="993" copy />
          <Row label={t.security} value="SSL/TLS" />
        </Block>
        <Block icon={Send} title={t.outgoing} testId="mail-conn-smtp">
          <Row label={t.protocol} value="SMTP" />
          <Row label={t.server} value={host} copy />
          <Row label={t.port} value="465" copy />
          <Row label={t.security} value="SSL/TLS" />
          <Row label={t.alternative} value="587 · STARTTLS" />
        </Block>
      </div>
      <div className="mt-3 flex items-start gap-2 rounded-xl border border-dashed border-border px-4 py-3 text-sm">
        <Lock className="mt-0.5 size-4 shrink-0 text-muted-foreground" aria-hidden />
        <p className="text-muted-foreground">{t.login(example)}</p>
      </div>
      <AutoSetup example={example} />
    </Card>
  );
}

const EMAIL_RE = /^[^\s@<>"]{1,64}@[a-z0-9.-]+\.[a-z0-9-]{2,}$/i;

/** Automatisch instellen (autoconfig/autodiscover) en het Apple-profiel (zie server/mail/autoconfig.ts). */
function AutoSetup({ example }: { example: string }) {
  const t = useT().mail.apps;
  const [email, setEmail] = useState("");
  const valid = EMAIL_RE.test(email.trim());
  const href = `/api/mail-autoconfig/mobileconfig?email=${encodeURIComponent(email.trim().toLowerCase())}`;
  return (
    <div className="mt-3 grid gap-3 lg:grid-cols-2" data-testid="mail-autosetup">
      <div className="flex items-start gap-2 rounded-xl border border-border bg-muted/20 px-4 py-3 text-sm">
        <Sparkles className="mt-0.5 size-4 shrink-0 text-primary" aria-hidden />
        <div className="space-y-1">
          <p className="font-medium">{t.autoTitle}</p>
          <p className="text-muted-foreground">{t.autoText}</p>
        </div>
      </div>
      <div className="space-y-2 rounded-xl border border-border bg-muted/20 px-4 py-3 text-sm">
        <p className="font-medium">{t.appleTitle}</p>
        <p className="text-muted-foreground">{t.appleText}</p>
        <div className="flex flex-col gap-2 sm:flex-row">
          <Input type="email" value={email} onChange={(e) => setEmail(e.target.value)} placeholder={example} aria-label={t.appleEmail} className="min-w-0 flex-1" data-testid="mail-apple-email" />
          {valid ? (
            <Button asChild variant="outline">
              <a href={href} download data-testid="mail-apple-download">
                <Download /> {t.appleDownload}
              </a>
            </Button>
          ) : (
            <Button variant="outline" disabled data-testid="mail-apple-download">
              <Download /> {t.appleDownload}
            </Button>
          )}
        </div>
      </div>
    </div>
  );
}
