/**
 * Auth-middleware (Next.js "proxy"), aangeroepen vanuit apps/web/proxy.ts. Eigenaar: panel-api.
 * Alleen een lichte check: zonder sessiecookie gaan pagina's naar /login. De echte controle
 * (sessie geldig, TOTP, admin) zit in de tRPC-context en de procedures.
 *
 * Webmail (zie server/webmail/site.ts): op het mail-domein wordt alles herschreven naar /webmail/… en zijn alleen
 * /webmail/**, /api/webmail/**, /_next/** en statische bestanden bereikbaar; panelroutes (ook /api/trpc) geven 404.
 * Op het panel-domein geven /webmail/** en /api/webmail/** 404.
 *
 * Mail-autoconfig (server/mail/autoconfig.ts): op `autoconfig.<domein>`/`autodiscover.<domein>` (routes van de daemon)
 * zijn alleen de autoconfig-paden bereikbaar (herschreven naar /api/mail-autoconfig/*), al het andere 404. Op het
 * mail-domein worden dezelfde paden herschreven vóór de webmail.
 */
import { NextResponse, type NextRequest } from "next/server";
import { autoconfigHostDomain, autoconfigTarget, MTA_STS_API, mtaStsHostDomain } from "./mail/autoconfig-paths";
import { isWebmailRequest, webmailMockOpen } from "./webmail/site";

// /manifest.webmanifest: de browser haalt het PWA-manifest ook zonder sessie op (de extensie is te lang voor de regex hieronder);
// een redirect naar /login gaf in `next dev` een herlaadlus (elke manifest-aanvraag renderde /login opnieuw → HMR "restart").
// /invite/<token>: uitnodigingslink voor een nieuw account (zonder sessie; zie server/accounts.ts).
const PUBLIC_PREFIXES = ["/login", "/api/", "/_next/", "/join", "/status/", "/verify-email", "/invite/", "/manifest.webmanifest"];

const under = (pathname: string, prefix: string) => pathname === prefix || pathname.startsWith(`${prefix}/`);
/** Statische bestanden uit public/ die ook op het mail-domein mogen (iconen, lettertypen). */
const WEBMAIL_STATIC = /^\/[A-Za-z0-9._/-]+\.(ico|png|svg|jpe?g|webp|woff2?)$/;

const notFound = () => new NextResponse("Not Found", { status: 404, headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" } });

function autoconfigRewrite(req: NextRequest): NextResponse | null {
  const target = autoconfigTarget(req.nextUrl.pathname);
  return target ? NextResponse.rewrite(new URL(`${target}${req.nextUrl.search}`, req.url)) : null;
}

/** Mail-domein: herschrijven of 404. */
export function webmailProxy(req: NextRequest): NextResponse {
  const { pathname } = req.nextUrl;
  const ac = autoconfigRewrite(req);
  if (ac) return ac;
  if (under(pathname, "/_next") || under(pathname, "/api/webmail") || under(pathname, "/webmail")) return NextResponse.next();
  if (pathname.startsWith("/api/") || pathname === "/api") return notFound();
  if (pathname === "/manifest.webmanifest") return NextResponse.rewrite(new URL(`/webmail/manifest.webmanifest${req.nextUrl.search}`, req.url));
  if (WEBMAIL_STATIC.test(pathname) && !pathname.includes("..")) return NextResponse.next();
  // Alles anders is een webmail-pagina: / → /webmail, /instellingen → /webmail/instellingen (onbekend = 404 van Next).
  return NextResponse.rewrite(new URL(`/webmail${pathname === "/" ? "" : pathname}${req.nextUrl.search}`, req.url));
}

export function authProxy(req: NextRequest): NextResponse {
  const { pathname, search } = req.nextUrl;
  if (isWebmailRequest(req.headers)) return webmailProxy(req);
  // autoconfig.<domein> / autodiscover.<domein>: alleen de autoconfig-paden.
  if (autoconfigHostDomain(req.headers.get("host"))) return autoconfigRewrite(req) ?? notFound();
  // mta-sts.<domein>: alleen de MTA-STS-policy (RFC 8461), de rest 404.
  if (mtaStsHostDomain(req.headers.get("host"))) {
    return pathname === "/.well-known/mta-sts.txt" ? NextResponse.rewrite(new URL(MTA_STS_API, req.url)) : notFound();
  }
  // Panel-domein: de webmail bestaat hier niet (behalve in mockmodus tijdens ontwikkeling).
  if ((under(pathname, "/webmail") || under(pathname, "/api/webmail")) && !webmailMockOpen()) return notFound();
  if (process.env.PANEL_MOCK === "1") return NextResponse.next();
  if (PUBLIC_PREFIXES.some((p) => pathname === p.replace(/\/$/, "") || pathname.startsWith(p))) return NextResponse.next();
  // Bestanden uit public/ (logo, iconen) zijn openbaar.
  if (/\.[a-z0-9]{2,5}$/i.test(pathname)) return NextResponse.next();
  if (req.cookies.has("panel_session")) return NextResponse.next();
  const url = req.nextUrl.clone();
  url.pathname = "/login";
  url.search = pathname === "/" ? "" : `?redirectTo=${encodeURIComponent(pathname + search)}`;
  return NextResponse.redirect(url);
}
