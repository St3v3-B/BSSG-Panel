"use client";
import { PageHeader } from "@/app/_components/page-header";
import { SettingsAdmin } from "@/app/_components/admin/settings";
import { useDocumentTitle } from "@/app/_hooks/use-document-title";
import { useT } from "@/app/_lib/i18n";

/**
 * Beheer > Instellingen > Algemeen: naam, logo, kleur, limieten, MOTD en bewaartermijn (één formulier).
 * Functies, Discord, mailserver, terminal, CurseForge en meldingen staan op eigen subpagina's in de linkerkolom (zie nav-items.ts).
 */
export default function SettingsAdminPage() {
  const t = useT();
  const p = t.shell.pages.general;
  useDocumentTitle(t.admin2.settings.docTitle);
  return (
    <>
      <PageHeader title={p.title} description={p.description} />
      <SettingsAdmin />
    </>
  );
}
