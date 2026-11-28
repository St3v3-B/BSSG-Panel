"use client";
/**
 * Eigen tRPC-client voor de webmail (endpoint /api/webmail/trpc, cookie `webmail_session`), los van het panel.
 * In mock-modus (PANEL_MOCK=1) beantwoordt dezelfde route de mock; de client hoeft dat niet te weten.
 */
import type { WebmailRouter } from "@panel/api/webmail";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { httpBatchLink, type TRPCClient } from "@trpc/client";
import { webmailTrpc } from "@/lib/webmail-trpc";
import { useState, type ReactNode } from "react";
import superjson from "superjson";

/** Zelfde client-instantie als @/lib/webmail-trpc (contract-typen). */
export const wm = webmailTrpc;

export const WEBMAIL_TRPC_URL = "/api/webmail/trpc";

export function makeWebmailQueryClient() {
  return new QueryClient({
    defaultOptions: {
      queries: { staleTime: 20_000, gcTime: 15 * 60_000, retry: (n, err) => n < 1 && !/UNAUTHORIZED/.test(String((err as { data?: { code?: string } })?.data?.code ?? "")), refetchOnWindowFocus: true },
      mutations: { retry: false },
    },
  });
}

// Eén client per tabblad: de LocaleProvider mount bij een taalwissel alles opnieuw; de cache blijft zo staan.
let browserQc: QueryClient | null = null;
let browserClient: TRPCClient<WebmailRouter> | null = null;

export function WebmailTRPCProvider({ children, client: given, queryClient: givenQc }: { children: ReactNode; client?: TRPCClient<WebmailRouter>; queryClient?: QueryClient }) {
  const [queryClient] = useState(() => givenQc ?? (typeof window === "undefined" ? makeWebmailQueryClient() : (browserQc ??= makeWebmailQueryClient())));
  const [client] = useState(
    () =>
      given ??
      (typeof window === "undefined"
        ? wm.createClient({ links: [httpBatchLink({ url: WEBMAIL_TRPC_URL, transformer: superjson })] })
        : (browserClient ??= wm.createClient({ links: [httpBatchLink({ url: WEBMAIL_TRPC_URL, transformer: superjson })] }))),
  );
  return (
    <wm.Provider client={client} queryClient={queryClient}>
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    </wm.Provider>
  );
}
