/**
 * Setup-modus in de Next-proxy (apps/web/proxy.ts, vóór de auth-proxy): zolang de installatiewizard niet voltooid
 * is gaan alle pagina's naar /setup (statische bestanden en /api/* niet; tijdens `in_progress` mag /login ook, zodat
 * de wizard-admin opnieuw kan inloggen). Na voltooien is /setup een 404. De echte afdwinging zit in de
 * procedure-poort (server/setup/guard.ts); dit bepaalt alleen welke pagina de browser krijgt.
 */
import { NextResponse, type NextRequest } from "next/server";
import { isWebmailRequest } from "../webmail/site";
import { getSetupState } from "./state";

const isSetupPath = (p: string) => p === "/setup" || p.startsWith("/setup/");

export async function setupProxy(req: NextRequest): Promise<NextResponse | null> {
  if (process.env.PANEL_MOCK === "1") return null;
  // Het webmail-domein (MAIL_HOSTNAME) heeft zijn eigen routering in de auth-proxy.
  if (isWebmailRequest(req.headers)) return null;
  const { pathname } = req.nextUrl;
  if (pathname.startsWith("/api/") || pathname.startsWith("/_next/") || pathname === "/manifest.webmanifest" || /\.[a-z0-9]{2,5}$/i.test(pathname)) return null;
  let state: Awaited<ReturnType<typeof getSetupState>>;
  try {
    state = await getSetupState();
  } catch (e) {
    // Database (nog) niet bereikbaar: gewoon doorlaten; de procedures weigeren dan zelf.
    console.error("[setup] proxy: setup state unavailable:", e instanceof Error ? e.message : e);
    return null;
  }
  if (state === "complete") {
    // Geen route met deze naam: Next toont de 404-pagina (status 404).
    return isSetupPath(pathname) ? NextResponse.rewrite(new URL("/_setup-not-found", req.url)) : null;
  }
  if (isSetupPath(pathname)) return NextResponse.next();
  // Uitnodigingslinks (/invite/<token>) zijn er pas na de wizard; de pagina toont dan gewoon "ongeldig", zonder omleiding.
  if (pathname.startsWith("/invite/")) return null;
  if (state === "in_progress" && pathname === "/login") return null;
  const url = req.nextUrl.clone();
  url.pathname = "/setup";
  url.search = "";
  return NextResponse.redirect(url);
}
