"use client";
/** Kader van een subpagina onder Beheer > Instellingen (hub met linkerkolom, zie hub-frame.tsx): kop, documenttitel en de kaarten eronder. */
import type { ReactNode } from "react";
import { PageHeader } from "@/app/_components/page-header";
import { useDocumentTitle } from "@/app/_hooks/use-document-title";
import { useT, type Dict } from "@/app/_lib/i18n";

export type SettingsPageKey = keyof Dict["shell"]["pages"];

export function SettingsSubpage({ page, children }: { page: SettingsPageKey; children: ReactNode }) {
  const s = useT().shell;
  const p = s.pages[page];
  useDocumentTitle(`${s.ws.admin} · ${p.title}`);
  return (
    <>
      <PageHeader title={p.title} description={p.description} />
      <div className="max-w-2xl space-y-6" data-testid={`settings-${page}`}>
        {children}
      </div>
    </>
  );
}
