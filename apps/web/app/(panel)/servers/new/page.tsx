"use client";
import { ServerChooser } from "@/app/_components/onboarding/server-chooser";
import { PageHeader } from "@/app/_components/page-header";
import { Skeleton } from "@/app/_components/ui/skeleton";
import { useDocumentTitle } from "@/app/_hooks/use-document-title";
import { trpc } from "@/lib/trpc";
import { useT } from "@/app/_lib/i18n";

/** Keuzescherm "Nieuwe server": Minecraft, andere games, websites en one-click apps. */
export default function NewServerPage() {
  const x = useT().swz;
  useDocumentTitle(x.title);
  const me = trpc.auth.me.useQuery(undefined, { staleTime: 30_000 });
  return (
    <>
      <PageHeader title={x.title} description={x.description} />
      {me.data ? <ServerChooser me={me.data} /> : <Skeleton className="h-96 rounded-2xl" />}
    </>
  );
}
