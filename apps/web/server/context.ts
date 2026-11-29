/** tRPC-context: sessie uit het cookie, admin-schap vers uit admin_discord_ids. */
import type { Ctx } from "@panel/api";
import { apiKeyOf, bearerFrom, limitApiKey, loadApiKeySession } from "./apikey";
import { ensureBooted } from "./boot";
import { limitBadKey, limitTrpc } from "./http-limits";
import { clientIp } from "./login";
import { cookieSecure, loadSession, parseCookies, sessionTokenFrom } from "./session";

/** Extra verzoekinfo die niet in Ctx past (bv. of cookies Secure moeten). */
const reqInfo = new WeakMap<Headers, { secure: boolean; cookie: string | null }>();

export function secureFor(ctx: Ctx): boolean {
  return reqInfo.get(ctx.resHeaders)?.secure ?? true;
}

/** Cookie uit het verzoek (bv. `panel_setup` van de installatiewizard); null zonder verzoek (tests, bot). */
export function requestCookie(ctx: Ctx, name: string): string | null {
  return parseCookies(reqInfo.get(ctx.resHeaders)?.cookie ?? null).get(name) ?? null;
}

export async function createContext(req: Request, resHeaders: Headers): Promise<Ctx> {
  await ensureBooted();
  reqInfo.set(resHeaders, { secure: cookieSecure(req), cookie: req.headers.get("cookie") });
  const token = sessionTokenFrom(req);
  let session = token ? await loadSession(token) : null;
  const bearer = session ? null : bearerFrom(req);
  if (bearer) {
    session = await loadApiKeySession(bearer, resHeaders);
    if (!session) await limitBadKey(req, resHeaders);
  }
  const key = session && bearer ? apiKeyOf({ session, ip: null, userAgent: null, resHeaders }) : null;
  if (key) await limitApiKey(key, resHeaders);
  await limitTrpc(req, session?.userId ?? null, resHeaders);
  return {
    session,
    ip: clientIp(req),
    userAgent: req.headers.get("user-agent"),
    resHeaders,
  };
}
