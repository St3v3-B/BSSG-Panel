"use client";
import { MonitoringView } from "@/app/_components/admin/monitoring";
import { PageHeader } from "@/app/_components/page-header";
import { useDocumentTitle } from "@/app/_hooks/use-document-title";
import { useT } from "@/app/_lib/i18n";

export default function AdminMonitoringPage() {
  const t = useT().obs.mon;
  useDocumentTitle(t.docTitle);
  return (
    <>
      <PageHeader title={t.title} description={t.description} />
      <MonitoringView />
    </>
  );
}
