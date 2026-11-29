"use client";
import type { Me } from "@panel/api";
import { useParams } from "next/navigation";
import { choiceText } from "@/app/_components/onboarding/server-chooser";
import { findChoice } from "@/app/_components/onboarding/server-wizard-state";
import { ServerWizard } from "@/app/_components/onboarding/server-wizard";
import { useServerCatalog } from "@/app/_components/onboarding/use-server-catalog";
import { PageHeader } from "@/app/_components/page-header";
import { Skeleton } from "@/app/_components/ui/skeleton";
import { useDocumentTitle } from "@/app/_hooks/use-document-title";
import { trpc } from "@/lib/trpc";
import { useT } from "@/app/_lib/i18n";

/** Wizard "Nieuwe server" voor één keuze: een template-slug, `php` of `app-<id>` (Minecraft heeft /servers/new/minecraft). */
export default function NewServerWizardPage() {
  const { template } = useParams<{ template: string }>();
  const me = trpc.auth.me.useQuery(undefined, { staleTime: 30_000 });
  return me.data ? <WizardPage me={me.data} choiceKey={decodeURIComponent(template)} /> : <Skeleton className="h-96 rounded-2xl" />;
}

function WizardPage({ me, choiceKey }: { me: Me; choiceKey: string }) {
  const x = useT().swz;
  const choice = findChoice(useServerCatalog(me).catalog, choiceKey);
  const title = choice ? x.wizardTitle(choiceText(choice, x).name) : x.title;
  useDocumentTitle(title);
  return (
    <>
      <PageHeader title={title} description={x.wizardDescription} />
      <ServerWizard key={choiceKey} me={me} choiceKey={choiceKey} />
    </>
  );
}
