"use client";
import { MinecraftWizard } from "@/app/_components/onboarding/mc-wizard";
import { PageHeader } from "@/app/_components/page-header";
import { Skeleton } from "@/app/_components/ui/skeleton";
import { useDocumentTitle } from "@/app/_hooks/use-document-title";
import { trpc } from "@/lib/trpc";
import { useT } from "@/app/_lib/i18n";

export default function NewMinecraftServerPage() {
  const w = useT().onb.wizard;
  useDocumentTitle(w.title);
  const me = trpc.auth.me.useQuery(undefined, { staleTime: 30_000 });
  return (
    <>
      <PageHeader title={w.title} description={w.description} />
      {me.data ? <MinecraftWizard me={me.data} /> : <Skeleton className="h-96 rounded-2xl" />}
    </>
  );
}
