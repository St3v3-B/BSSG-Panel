"use client";
import { Suspense } from "react";
import { ErrorsView } from "@/app/_components/admin/errors";
import { PageHeader } from "@/app/_components/page-header";
import { Skeleton } from "@/app/_components/ui/skeleton";
import { useDocumentTitle } from "@/app/_hooks/use-document-title";
import { useT } from "@/app/_lib/i18n";

export default function AdminErrorsPage() {
  const t = useT().obs.err;
  useDocumentTitle(t.docTitle);
  return (
    <>
      <PageHeader title={t.title} description={t.description} />
      {/* useSearchParams (?id= uit een melding) vraagt een Suspense-grens. */}
      <Suspense fallback={<Skeleton className="h-48 rounded-2xl" />}>
        <ErrorsView />
      </Suspense>
    </>
  );
}
