"use client";
import { SystemStatusView } from "@/app/_components/admin/system-status";
import { PageHeader } from "@/app/_components/page-header";
import { useDocumentTitle } from "@/app/_hooks/use-document-title";
import { useT } from "@/app/_lib/i18n";

export default function AdminSystemStatusPage() {
  const t = useT().sysStatus;
  useDocumentTitle(t.docTitle);
  return (
    <>
      <PageHeader title={t.title} description={t.description} />
      <SystemStatusView />
    </>
  );
}
