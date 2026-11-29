"use client";
import { ApiHub } from "@/app/_components/developers/api-hub";
import { useDocumentTitle } from "@/app/_hooks/use-document-title";
import { useT } from "@/app/_lib/i18n";

export default function DevelopersPage() {
  const t = useT();
  useDocumentTitle(t.devaccess.hub.title);
  return <ApiHub />;
}
