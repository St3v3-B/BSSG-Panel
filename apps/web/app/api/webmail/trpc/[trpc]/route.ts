// tRPC-endpoint van de webmail (los van /api/trpc): eigen router en context (cookie webmail_session).
// Alleen op het mail-domein (zie server/webmail/site.ts); de proxy controleert dat ook al.
import { fetchRequestHandler } from "@trpc/server/adapters/fetch";
import { webmailContextFor, webmailRouter } from "@/lib/webmail-router";
import { notFound, sameOrigin, webmailReachable } from "@/server/webmail/site";

export const dynamic = "force-dynamic";

const handler = (req: Request) => {
  if (!webmailReachable(req)) return notFound();
  if (req.method === "POST" && !sameOrigin(req)) return new Response("Forbidden", { status: 403 });
  return fetchRequestHandler({
    endpoint: "/api/webmail/trpc",
    req,
    router: webmailRouter,
    createContext: ({ resHeaders }) => webmailContextFor(req, resHeaders),
    onError: ({ error, path }) => {
      if (error.code === "INTERNAL_SERVER_ERROR") console.error(`[webmail-trpc] ${path}:`, error.message);
    },
  });
};

export { handler as GET, handler as POST };
