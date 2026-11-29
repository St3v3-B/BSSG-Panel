"use client";
import { PageHeader } from "@/app/_components/page-header";
import { UsageOverview } from "@/app/_components/usage/usage-view";
import { useDocumentTitle } from "@/app/_hooks/use-document-title";
import { useT } from "@/app/_lib/i18n";

export default function UsagePage() {
  const t = useT().rt.usage;
  useDocumentTitle(t.title);
  return (
    <>
      <PageHeader title={t.title} description={t.description} />
      <UsageOverview />
    </>
  );
}
