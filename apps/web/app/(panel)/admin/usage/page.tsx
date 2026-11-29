"use client";
import { PageHeader } from "@/app/_components/page-header";
import { UsageUsersTable } from "@/app/_components/usage/usage-view";
import { useDocumentTitle } from "@/app/_hooks/use-document-title";
import { useT } from "@/app/_lib/i18n";

export default function AdminUsagePage() {
  const t = useT().rt.usage;
  useDocumentTitle(t.adminTitle);
  return (
    <>
      <PageHeader title={t.adminTitle} description={t.adminDescription} />
      <UsageUsersTable />
    </>
  );
}
