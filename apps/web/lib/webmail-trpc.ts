"use client";
/**
 * tRPC-client voor de webmail-UI: `import { webmailTrpc } from "@/lib/webmail-trpc"` en dan
 * `webmailTrpc.messages.list.useQuery({ folder: "INBOX" })`. Endpoint /api/webmail/trpc (zie WebmailTRPCProvider).
 */
import type { WebmailRouter } from "@panel/api/webmail";
import { createTRPCReact } from "@trpc/react-query";

export const webmailTrpc = createTRPCReact<WebmailRouter>();
