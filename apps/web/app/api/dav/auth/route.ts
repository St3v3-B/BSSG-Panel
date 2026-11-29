// forward_auth van Caddy voor agenda en contacten (https://<MAIL_HOSTNAME>/dav/, zie deploy/caddy/mail/on-site.caddy):
// Basic-gegevens van de mailbox → 200 met X-Remote-User, anders 401. Alleen met X-Panel-Site: dav (zie server/mail/dav.ts).
import { handleDavAuth } from "@/server/mail/dav";

export const dynamic = "force-dynamic";

export function GET(req: Request): Promise<Response> {
  return handleDavAuth(req);
}
