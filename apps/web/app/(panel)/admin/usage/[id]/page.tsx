"use client";
import { useParams } from "next/navigation";
import { trpc } from "@/lib/trpc";
import { PageHeader } from "@/app/_components/page-header";
import { UsageOverview } from "@/app/_components/usage/usage-view";
import { displayName } from "@/app/_components/user-avatar";
import { useDocumentTitle } from "@/app/_hooks/use-document-title";
import { useT } from "@/app/_lib/i18n";

export default function AdminUserUsagePage() {
  const t = useT().rt.usage;
  const { id } = useParams<{ id: string }>();
  const userId = Number(id);
  // De naam komt uit hetzelfde rapport (gedeelde cache); tot die er is de algemene titel.
  const r = trpc.admin.usage.user.useQuery({ userId, range: "7d" }, { enabled: Number.isInteger(userId) && userId > 0, retry: false });
  const title = r.data ? t.userTitle(displayName(r.data.user)) : t.adminTitle;
  useDocumentTitle(title);
  return (
    <>
      <PageHeader title={title} description={t.adminDescription} />
      <UsageOverview userId={userId} />
    </>
  );
}
