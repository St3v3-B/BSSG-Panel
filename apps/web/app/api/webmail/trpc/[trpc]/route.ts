// tRPC-endpoint van de webmail (los van /api/trpc): eigen router en context (cookie webmail_session).
import { fetchRequestHandler } from "@trpc/server/adapters/fetch";
import { webmailContextFor, webmailRouter } from "@/lib/webmail-router";

export const dynamic = "force-dynamic";

const handler = (req: Request) =>
  fetchRequestHandler({
    endpoint: "/api/webmail/trpc",
    req,
    router: webmailRouter,
    createContext: ({ resHeaders }) => webmailContextFor(req, resHeaders),
    onError: ({ error, path }) => {
      if (error.code === "INTERNAL_SERVER_ERROR") console.error(`[webmail-trpc] ${path}:`, error.message);
    },
  });

export { handler as GET, handler as POST };
