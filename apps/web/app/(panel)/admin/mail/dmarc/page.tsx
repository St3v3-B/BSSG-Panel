"use client";
import { AdminDmarcView } from "@/app/_components/mail/dmarc";
import { PageHeader } from "@/app/_components/page-header";
import { useDocumentTitle } from "@/app/_hooks/use-document-title";
import { useT } from "@/app/_lib/i18n";

export default function AdminMailDmarcPage() {
  const t = useT().dmarc;
  useDocumentTitle(t.docTitle);
  return (
    <>
      <PageHeader title={t.title} description={t.description} />
      <AdminDmarcView />
    </>
  );
}
