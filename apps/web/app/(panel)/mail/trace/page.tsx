"use client";
import { MailStatsCard } from "@/app/_components/mail-quarantine/mail-stats";
import { MessageTrace } from "@/app/_components/mail-quarantine/trace";
import { MailScopeProvider } from "@/app/_components/mail/scope";
import { PageHeader } from "@/app/_components/page-header";
import { useDocumentTitle } from "@/app/_hooks/use-document-title";
import { useT } from "@/app/_lib/i18n";

export default function MailTracePage() {
  const t = useT().mailq.trace;
  useDocumentTitle(t.docTitle);
  return (
    <MailScopeProvider scope="user">
      <PageHeader title={t.title} description={t.myDescription} />
      <div className="space-y-6">
        <MailStatsCard showDomainPicker />
        <MessageTrace />
      </div>
    </MailScopeProvider>
  );
}
