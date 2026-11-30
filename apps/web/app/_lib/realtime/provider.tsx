"use client";
/**
 * Realtime in de UI: één verbinding per tabblad (in de AppShell), gebeurtenissen werken de react-query-caches bij.
 * Zolang de verbinding er is pollen de schermen veel minder (zie `useLiveInterval`); valt hij weg, dan pollen ze
 * weer zoals vroeger. Na herverbinden worden de actieve queries ververst (gemiste gebeurtenissen).
 */
import type { ServerSummary } from "@panel/api";
import type { RealtimeEvent } from "@panel/api/realtime";
import { useQueryClient, type InfiniteData, type QueryClient } from "@tanstack/react-query";
import { getQueryKey } from "@trpc/react-query";
import { createContext, useContext, useEffect, useState, type ReactNode } from "react";
import { trpc } from "@/lib/trpc";
import { connectRealtime, type LiveState, type RealtimeOptions } from "./connection";

type Utils = ReturnType<typeof trpc.useUtils>;

const LiveContext = createContext<LiveState>("offline");

/** Werkt de caches bij voor één gebeurtenis. */
export function applyRealtimeEvent(utils: Utils, qc: QueryClient, e: RealtimeEvent): void {
  switch (e.type) {
    case "server.status":
      utils.servers.get.setData({ uuid: e.uuid }, (d) => (d && d.status !== e.status ? { ...d, status: e.status } : d));
      // Alle varianten van servers.list (eigen en "alle servers" voor admins).
      qc.setQueriesData<ServerSummary[]>({ queryKey: getQueryKey(trpc.servers.list) }, (l) => (l?.some((s) => s.uuid === e.uuid && s.status !== e.status) ? l.map((s) => (s.uuid === e.uuid ? { ...s, status: e.status } : s)) : l));
      // Beheer > Servers (oneindige lijst, ook de kaartweergave).
      qc.setQueriesData<InfiniteData<{ items: ServerSummary[] }>>({ queryKey: getQueryKey(trpc.admin.servers.list) }, (d) =>
        d?.pages?.some((p) => p.items.some((s) => s.uuid === e.uuid && s.status !== e.status))
          ? { ...d, pages: d.pages.map((p) => ({ ...p, items: p.items.map((s) => (s.uuid === e.uuid ? { ...s, status: e.status } : s)) })) }
          : d,
      );
      if (e.status === "offline" || e.status === "sleeping") utils.servers.stats.setData({ uuid: e.uuid }, null);
      break;
    case "server.stats":
      utils.servers.stats.setData({ uuid: e.uuid }, e.stats);
      break;
    case "stats.tick":
      void utils.servers.statsSparklines.invalidate();
      void utils.servers.statsHistory.invalidate();
      break;
    case "backup.progress":
      utils.backups.progress.setData({ uuid: e.uuid }, e.progress ? { ...e.progress, startedAt: new Date(e.progress.startedAt) } : null);
      break;
    case "backup.changed":
      void utils.backups.list.invalidate({ uuid: e.uuid });
      void utils.backups.progress.invalidate({ uuid: e.uuid });
      break;
    case "notification":
      void utils.inbox.unreadCount.invalidate();
      void utils.inbox.list.invalidate();
      break;
    case "updates.changed":
      void utils.admin.updates.summary.invalidate();
      void utils.admin.updates.status.invalidate();
      break;
    case "node.status":
      void utils.admin.dashboard.invalidate();
      void utils.admin.nodes.list.invalidate();
      void utils.servers.list.invalidate();
      void utils.admin.servers.list.invalidate();
      break;
    case "domain.changed":
      // Automatische verificatie (of gestopt na 14 dagen): de lijsten met dit domein verversen.
      if (e.kind === "web") {
        if (e.uuid) void utils.domains.list.invalidate({ uuid: e.uuid });
        void utils.servers.list.invalidate();
      } else if (e.kind === "mail") {
        void utils.myMail.domains.invalidate();
        void utils.mail.domains.invalidate();
      } else {
        void utils.dns.zones.list.invalidate();
        void utils.dns.zones.get.invalidate({ id: e.id });
      }
      break;
    case "hello":
      break;
  }
}

export function RealtimeProvider({ children, options }: { children: ReactNode; options?: Partial<RealtimeOptions> }) {
  const utils = trpc.useUtils();
  const qc = useQueryClient();
  const [state, setState] = useState<LiveState>("connecting");
  useEffect(() => {
    const c = connectRealtime({
      ...options,
      onEvent: (e) => applyRealtimeEvent(utils, qc, e),
      onState: setState,
      onResync: () => void utils.invalidate(),
    });
    return () => c.close();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- één verbinding per mount
  }, []);
  return <LiveContext.Provider value={state}>{children}</LiveContext.Provider>;
}

export const useLiveState = () => useContext(LiveContext);
/** Is het realtime-kanaal verbonden? Buiten de provider: nee (dus gewoon pollen). */
export const useLive = () => useContext(LiveContext) === "live";

/**
 * Polling-interval: `fallback` zonder verbinding, `live` (of uit, `false`) als push het bijhoudt.
 * Voor react-query's `refetchInterval`.
 */
export function useLiveInterval(fallback: number, live: number | false): number | false {
  return useLive() ? live : fallback;
}
