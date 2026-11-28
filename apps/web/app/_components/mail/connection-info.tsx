"use client";
/** Instellingen voor mailprogramma's (IMAP/SMTP) met kopieerknoppen. */
import { Inbox, Lock, Send } from "lucide-react";
import type { LucideIcon } from "lucide-react";
import { trpc } from "@/lib/trpc";
import { Card } from "@/app/_components/ui/card";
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
    </Card>
  );
}
