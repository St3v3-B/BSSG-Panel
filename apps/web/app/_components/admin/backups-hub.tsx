"use client";
/** Beheer > Backups: één plek voor opslaglocaties, versleuteling en sleutels, hersteltests en disaster recovery. */
import type { ReactNode } from "react";
import { Settings2 } from "lucide-react";
import Link from "next/link";
import { PageHeader } from "@/app/_components/page-header";
import { Alert, AlertDescription } from "@/app/_components/ui/alert";
import { useFeatures } from "@/app/_components/setup/use-features";
import { useDocumentTitle } from "@/app/_hooks/use-document-title";
import { useT } from "@/app/_lib/i18n";

export type BackupsPage = "locations" | "encryption" | "tests" | "dr";

export function BackupsHubPage({ page, children }: { page: BackupsPage; children: ReactNode }) {
  const s = useT().shell;
  const p = s.backups[page];
  const features = useFeatures();
  useDocumentTitle(`${s.ws.admin} · ${p.title}`);
  return (
    <>
      <PageHeader title={p.title} description={p.description} />
      {page !== "dr" && !features.backups && (
        <Alert variant="info" className="mb-5" data-testid="backups-feature-off">
          <Settings2 className="size-4" />
          <AlertDescription>
            <Link href="/admin/settings/features" className="underline-offset-2 hover:underline">
              {s.backups.featureOff}
            </Link>
          </AlertDescription>
        </Alert>
      )}
      <div className="space-y-6" data-testid={`backups-${page}`}>
        {children}
      </div>
    </>
  );
}
