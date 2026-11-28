/** Webmail-backend (router /api/webmail/trpc, cookie webmail_session). Zie router.ts. */
import type { WebmailCtx, WebmailImplementation, WebmailSessionCtx } from "@panel/api/webmail";
import { ensureBooted } from "../boot";
import { clientIp } from "../login";
import { setWebmailReqInfo, webmailProcedures } from "./router";
import { loadWebmailSession, webmailCookieSecure, webmailTokenFrom } from "./session";

export const webmailImplementation: WebmailImplementation = webmailProcedures;

/** Sessie uit het cookie (of null). Ook voor de route handlers. */
export async function webmailSessionFrom(req: Request): Promise<WebmailSessionCtx | null> {
  await ensureBooted();
  const token = webmailTokenFrom(req);
  return token ? loadWebmailSession(token) : null;
}

export async function createWebmailContext(req: Request, resHeaders: Headers): Promise<WebmailCtx> {
  setWebmailReqInfo(resHeaders, webmailCookieSecure(req));
  return { session: await webmailSessionFrom(req), ip: clientIp(req), userAgent: req.headers.get("user-agent"), resHeaders };
}
