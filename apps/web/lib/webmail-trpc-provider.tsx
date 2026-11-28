"use client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { httpBatchLink } from "@trpc/client";
import { useState, type ReactNode } from "react";
import superjson from "superjson";
import { webmailTrpc } from "./webmail-trpc";

export function WebmailTRPCProvider({ children }: { children: ReactNode }) {
  const [queryClient] = useState(() => new QueryClient({ defaultOptions: { queries: { staleTime: 10_000, gcTime: 10 * 60_000, retry: 1 } } }));
  const [client] = useState(() => webmailTrpc.createClient({ links: [httpBatchLink({ url: "/api/webmail/trpc", transformer: superjson })] }));
  return (
    <webmailTrpc.Provider client={client} queryClient={queryClient}>
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    </webmailTrpc.Provider>
  );
}
