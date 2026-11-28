/**
 * Welke site is een verzoek: de webmail (mail-domein) of het panel? Gebruikt door server/proxy.ts én door de
 * webmail-route handlers zelf (dubbele controle). Leest alleen process.env (draait ook in de proxy).
 *
 * Webmail = header `X-Panel-Site: webmail` (Caddy zet hem op de site {$MAIL_HOSTNAME} en overschrijft een
 * binnenkomende waarde) én Host = MAIL_HOSTNAME. Die tweede eis maakt een zelfgezette header op het panel-domein
 * waardeloos. Zonder MAIL_HOSTNAME is er geen webmail.
 *
 * Alleen voor ontwikkeling: `WEBMAIL_DEV_HOST` (bv. `127.0.0.1`) telt als webmail zonder header, en met
 * PANEL_MOCK=1 is /webmail ook op het panel bereikbaar. Beide werken niet als NODE_ENV=production, tenzij
 * PANEL_DOMAIN op .test eindigt.
 */

export const WEBMAIL_SITE_HEADER = "x-panel-site";

function hostOnly(h: string | null): string {
  const v = (h ?? "").trim().toLowerCase();
  if (v.startsWith("[")) return v.slice(1, v.indexOf("]") > 0 ? v.indexOf("]") : undefined);
  return v.replace(/:\d+$/, "");
}

function devAllowed(): boolean {
  return process.env.NODE_ENV !== "production" || (process.env.PANEL_DOMAIN ?? "").toLowerCase().endsWith(".test");
}

export function isWebmailRequest(headers: Headers): boolean {
  const host = hostOnly(headers.get("host"));
  const devHost = (process.env.WEBMAIL_DEV_HOST ?? "").trim().toLowerCase();
  if (devHost && devAllowed() && host === devHost) return true;
  if (headers.get(WEBMAIL_SITE_HEADER)?.trim().toLowerCase() !== "webmail") return false;
  const mailHost = (process.env.MAIL_HOSTNAME ?? "").trim().toLowerCase();
  return !!mailHost && host === mailHost;
}

/** Mockmodus in ontwikkeling: /webmail ook zonder mail-domein. */
export function webmailMockOpen(): boolean {
  return process.env.PANEL_MOCK === "1" && devAllowed();
}

/** Voor route handlers: true als dit verzoek de webmail mag bereiken. */
export function webmailReachable(req: Request): boolean {
  return isWebmailRequest(req.headers) || webmailMockOpen();
}

/** Same-origin-controle voor muterende route handlers (naast SameSite=Strict). Zonder Origin-header: toegestaan. */
export function sameOrigin(req: Request): boolean {
  const origin = req.headers.get("origin");
  if (!origin) return true;
  try {
    return hostOnly(new URL(origin).host) === hostOnly(req.headers.get("host"));
  } catch {
    return false;
  }
}

export const notFound = () => new Response("Not Found", { status: 404, headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" } });
