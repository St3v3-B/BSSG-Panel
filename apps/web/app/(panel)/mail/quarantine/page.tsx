"use client";
import { AllowlistCard, QuarantineList } from "@/app/_components/mail-quarantine/quarantine";
import { MailScopeProvider } from "@/app/_components/mail/scope";
import { PageHeader } from "@/app/_components/page-header";
import { useDocumentTitle } from "@/app/_hooks/use-document-title";
import { useT } from "@/app/_lib/i18n";

export default function MailQuarantinePage() {
  const t = useT().mailq.quarantine;
  useDocumentTitle(t.docTitle);
  return (
    <MailScopeProvider scope="user">
      <PageHeader title={t.title} description={t.myDescription} />
      <div className="space-y-6">
        <QuarantineList />
        <AllowlistCard />
      </div>
    </MailScopeProvider>
  );
}
