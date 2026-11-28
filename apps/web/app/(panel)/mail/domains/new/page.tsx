"use client";
import { ArrowLeft } from "lucide-react";
import Link from "next/link";
import { MyDomainWizard } from "@/app/_components/mail/my-mail";
import { MailScopeProvider } from "@/app/_components/mail/scope";
import { PageHeader } from "@/app/_components/page-header";
import { useDocumentTitle } from "@/app/_hooks/use-document-title";
import { useT } from "@/app/_lib/i18n";

export default function MailDomainNewPage() {
  const t = useT().mail;
  useDocumentTitle(t.wizard.docTitle);
  return (
    <MailScopeProvider scope="user">
      <div className="space-y-4">
        <div className="mx-auto max-w-3xl">
          <Link href="/mail" className="inline-flex items-center gap-1 text-sm text-muted-foreground hover:text-foreground">
            <ArrowLeft className="size-4" /> {t.my.back}
          </Link>
          <PageHeader className="mb-0 mt-3 sm:mb-0" title={t.wizard.title} description={t.myWizard.description} />
        </div>
        <MyDomainWizard />
      </div>
    </MailScopeProvider>
  );
}
