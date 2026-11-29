"use client";
import { NewUserPage } from "@/app/_components/admin/new-user";
import { useDocumentTitle } from "@/app/_hooks/use-document-title";
import { useT } from "@/app/_lib/i18n";

/** Beheer › Gebruikers › Nieuwe gebruiker (statisch segment, gaat voor /admin/users/[id]). */
export default function AdminNewUserPage() {
  useDocumentTitle(useT().accounts.create.docTitle);
  return <NewUserPage />;
}
