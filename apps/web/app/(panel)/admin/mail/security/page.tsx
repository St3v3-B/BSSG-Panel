"use client";
import { MailSecurityAdmin } from "@/app/_components/mail/security-admin";
import { PageHeader } from "@/app/_components/page-header";
import { useDocumentTitle } from "@/app/_hooks/use-document-title";
import { useT } from "@/app/_lib/i18n";

export default function AdminMailSecurityPage() {
  const t = useT().mailsec.page;
  useDocumentTitle(t.docTitle);
  return (
    <>
      <PageHeader title={t.title} description={t.description} />
      <MailSecurityAdmin />
    </>
  );
}
