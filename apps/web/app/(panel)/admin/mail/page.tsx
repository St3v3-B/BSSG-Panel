"use client";
import { MailOverview } from "@/app/_components/mail/overview";
import { DavCard, MailBackupPolicies } from "@/app/_components/mail/features";
import { PageHeader } from "@/app/_components/page-header";
import { useDocumentTitle } from "@/app/_hooks/use-document-title";
import { useT } from "@/app/_lib/i18n";

/** Beheer > Mail > Overzicht. Domeinen, wachtrij, quarantaine, trace, beveiliging en DMARC zijn tabs (hub-frame.tsx). */
export default function AdminMailPage() {
  const t = useT().mail.overview;
  useDocumentTitle(t.docTitle);
  return (
    <>
      <PageHeader title={t.title} description={t.description} />
      <MailOverview />
      <div className="mt-5 grid gap-5 lg:grid-cols-2">
        <DavCard />
        <MailBackupPolicies />
      </div>
    </>
  );
}
