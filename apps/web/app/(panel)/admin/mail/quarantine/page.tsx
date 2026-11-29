"use client";
import { AllowlistCard, QuarantineList, QuarantineSettingsCard } from "@/app/_components/mail-quarantine/quarantine";
import { PageHeader } from "@/app/_components/page-header";
import { useDocumentTitle } from "@/app/_hooks/use-document-title";
import { useT } from "@/app/_lib/i18n";

export default function AdminMailQuarantinePage() {
  const t = useT().mailq.quarantine;
  useDocumentTitle(t.docTitle);
  return (
    <>
      <PageHeader title={t.title} description={t.description} />
      <div className="space-y-6">
        <QuarantineList />
        <div className="grid gap-4 lg:grid-cols-2">
          <AllowlistCard />
          <QuarantineSettingsCard />
        </div>
      </div>
    </>
  );
}
