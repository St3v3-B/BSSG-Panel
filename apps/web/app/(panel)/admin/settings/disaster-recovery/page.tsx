"use client";
import { DisasterRecoveryAdmin } from "@/app/_components/disaster-recovery/disaster-recovery";
import { useDocumentTitle } from "@/app/_hooks/use-document-title";
import { useT } from "@/app/_lib/i18n";

export default function DisasterRecoveryPage() {
  const t = useT();
  useDocumentTitle(t.dr.title);
  return <DisasterRecoveryAdmin />;
}
