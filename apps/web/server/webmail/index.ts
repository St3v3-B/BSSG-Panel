/** Webmail-backend (router /api/webmail/trpc). Nog een skelet: alle procedures NOT_IMPLEMENTED. */
import { notImplementedWebmail, type WebmailCtx, type WebmailImplementation } from "@panel/api/webmail";
import { clientIp } from "../login";

export const webmailImplementation: WebmailImplementation = notImplementedWebmail();

export async function createWebmailContext(req: Request, resHeaders: Headers): Promise<WebmailCtx> {
  return { session: null, ip: clientIp(req), userAgent: req.headers.get("user-agent"), resHeaders };
}
