"use client";
/** Data voor "Nieuwe server": quotum, (admin) templates en functies, omgezet naar de keuzes van deze gebruiker. */
import type { Me } from "@panel/api";
import { useMemo } from "react";
import { trpc } from "@/lib/trpc";
import { useFeatures } from "@/app/_components/setup/use-features";
import { buildCatalog, type Catalog, type TemplateLite } from "./server-wizard-state";
import { canCreateMinecraft } from "./wizard-state";

export const isFullAdmin = (me: Pick<Me, "isAdmin" | "totpEnabled" | "totpVerified">) => me.isAdmin && me.totpEnabled && me.totpVerified;

export function useServerCatalog(me: Me) {
  const admin = isFullAdmin(me);
  const quota = trpc.account.quota.useQuery(undefined, { retry: false });
  const adminTemplates = trpc.admin.templates.list.useQuery(undefined, { enabled: admin });
  const features = useFeatures();
  const templates: TemplateLite[] = useMemo(() => (admin ? (adminTemplates.data ?? []) : (quota.data?.templates ?? [])), [admin, adminTemplates.data, quota.data]);
  const catalog: Catalog = useMemo(() => buildCatalog(templates, features, quota.data, admin), [templates, features, quota.data, admin]);
  const loading = quota.isPending || (admin && adminTemplates.isPending);
  const error = admin ? adminTemplates.error : null;
  const o = quota.data;
  return {
    admin,
    quota: o ?? null,
    quotaQuery: quota,
    catalog,
    loading,
    error,
    allowed: canCreateMinecraft(me, o),
    quotaFull: !admin && !!o && o.usage.servers >= o.quota.maxServers,
  };
}
