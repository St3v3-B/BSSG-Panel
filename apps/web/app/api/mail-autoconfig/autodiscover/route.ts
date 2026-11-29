// Outlook POX-autodiscover. Bereikt via de herschrijving in server/proxy.ts vanaf /autodiscover/autodiscover.xml
// (elke spelling) op autodiscover.<domein> en MAIL_HOSTNAME.
import { handleAutodiscover } from "@/server/mail/autoconfig";

export const dynamic = "force-dynamic";

export function POST(req: Request): Promise<Response> {
  return handleAutodiscover(req);
}

export function GET(): Response {
  return new Response("Method Not Allowed", { status: 405, headers: { allow: "POST", "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" } });
}
