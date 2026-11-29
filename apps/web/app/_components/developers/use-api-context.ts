"use client";
/** Gegevens voor de API-pagina: OpenAPI-document, eigen servers met rechten, admin-status en functies. */
import { useEffect, useMemo, useState } from "react";
import type { Permission, ServerSummary } from "@panel/api";
import { ALL_PERMISSIONS } from "@panel/api/schemas";
import { trpc } from "@/lib/trpc";
import { useFeatures } from "@/app/_components/setup/use-features";
import type { ApiAccess, OpenApiDoc } from "./openapi-doc";

export function useOpenApiDoc(): { doc: OpenApiDoc | null; error: boolean } {
  const [doc, setDoc] = useState<OpenApiDoc | null>(null);
  const [error, setError] = useState(false);
  useEffect(() => {
    let stop = false;
    fetch("/api/v1/openapi.json")
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error(String(r.status)))))
      .then((j: OpenApiDoc) => !stop && setDoc(j))
      .catch(() => !stop && setError(true));
    return () => {
      stop = true;
    };
  }, []);
  return { doc, error };
}

export interface ApiServer {
  server: ServerSummary;
  /** null = nog aan het laden (subuser-server) */
  permissions: Permission[] | null;
}

/** Eigen servers (alle rechten) en subuser-servers (rechten uit servers.get). */
export function useApiServers(): { servers: ApiServer[] | null; error: unknown } {
  const list = trpc.servers.list.useQuery();
  const shared = (list.data ?? []).filter((s) => !s.isOwner);
  const details = trpc.useQueries((t) => shared.map((s) => t.servers.get({ uuid: s.uuid }, { staleTime: 60_000, retry: false })));
  const perms = new Map(shared.map((s, i) => [s.uuid, details[i]?.data?.permissions ?? (details[i]?.error ? [] : null)]));
  const servers = list.data ? list.data.map((s) => ({ server: s, permissions: s.isOwner ? [...ALL_PERMISSIONS] : (perms.get(s.uuid) ?? null) })) : null;
  return { servers, error: list.error };
}

export function useApiAccess(servers: ApiServer[] | null): ApiAccess {
  const me = trpc.auth.me.useQuery(undefined, { staleTime: 30_000, retry: false });
  const features = useFeatures();
  const isAdmin = !!me.data?.isAdmin;
  const key = (servers ?? []).map((s) => `${s.server.uuid}:${s.permissions?.join(",") ?? "?"}`).join("|");
  const permissions = useMemo(() => new Set((servers ?? []).flatMap((s) => s.permissions ?? [])), [key]); // eslint-disable-line react-hooks/exhaustive-deps -- op inhoud, niet op identiteit
  return useMemo(() => ({ permissions, isAdmin, features }), [permissions, isAdmin, features]);
}
