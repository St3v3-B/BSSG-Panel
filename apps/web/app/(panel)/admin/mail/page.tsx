"use client";
import { BarChart3, Globe, Shield } from "lucide-react";
import Link from "next/link";
import { MailOverview } from "@/app/_components/mail/overview";
import { DavCard, MailBackupPolicies } from "@/app/_components/mail/features";
import { PageHeader } from "@/app/_components/page-header";
import { Button } from "@/app/_components/ui/button";
import { useDocumentTitle } from "@/app/_hooks/use-document-title";
import { useT } from "@/app/_lib/i18n";

export default function AdminMailPage() {
  const tt = useT();
  const t = tt.mail.overview;
  useDocumentTitle(t.docTitle);
  return (
    <>
      <PageHeader
        title={t.title}
        description={t.description}
        actions={
          <>
            <Button asChild variant="outline">
              <Link href="/admin/mail/security">
                <Shield /> {tt.mailsec.nav.security}
              </Link>
            </Button>
            <Button asChild variant="outline">
              <Link href="/admin/mail/dmarc">
                <BarChart3 /> {tt.dmarc.adminLink}
              </Link>
            </Button>
            <Button asChild variant="outline">
              <Link href="/admin/mail/domains">
                <Globe /> {t.manageDomains}
              </Link>
            </Button>
          </>
        }
      />
      <MailOverview />
      <div className="mt-5 grid gap-5 lg:grid-cols-2">
        <DavCard />
        <MailBackupPolicies />
      </div>
    </>
  );
}
