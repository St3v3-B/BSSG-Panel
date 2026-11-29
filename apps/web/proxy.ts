// Eigenaar: orchestrator (skelet). De logica zit in server/proxy.ts (panel-api) en server/setup/proxy.ts (wizard);
// de CSP met nonce per request staat hier (security-review punt 7).
import { NextResponse, type NextRequest } from "next/server";
import { authProxy } from "@/server/proxy";
import { setupProxy } from "@/server/setup/proxy";

/** Nieuwe nonce per request: 16 willekeurige bytes, base64. */
export function newNonce(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return btoa(String.fromCharCode(...bytes));
}

/**
 * CSP voor de pagina's van het panel (en de webmail op het mail-domein).
 *
 * - script-src: alleen scripts met de nonce van dit request. Next zet die zelf op zijn bootstrap- en chunk-scripts
 *   (het leest hem uit de CSP-requestheader); onze eigen inline scripts (thema) krijgen hem via `x-nonce`.
 *   'strict-dynamic': scripts die een vertrouwd script laadt mogen ook (Next-chunks, de AMD-loader van Monaco uit
 *   /monaco/vs en zijn chunks). 'self' is de fallback voor browsers zonder CSP3 (die negeren hem anders).
 * - style-src houdt 'unsafe-inline': React zet style-attributen (style={{…}}), en die dekt een nonce niet.
 * - connect-src https:/wss:: up-/downloads en de console-/webmail-websocket gaan naar de node-FQDN, een ander domein
 *   (en per node anders), dus geen vaste lijst.
 * - frame-src 'self': phpMyAdmin (/phpmyadmin/ op /databases) en bijlagen in de webmail zijn same-origin; de
 *   mailweergave is een srcdoc-iframe (erft deze CSP; de sandbox staat geen scripts toe).
 * - worker-src 'self' blob:: Monaco-workers.
 * - Dev (`next dev`): 'unsafe-eval' (React-debug) en ws: (HMR).
 */
export function contentSecurityPolicy(nonce: string, dev = process.env.NODE_ENV !== "production"): string {
  return [
    "default-src 'self'",
    `script-src 'self' 'nonce-${nonce}' 'strict-dynamic'${dev ? " 'unsafe-eval'" : ""}`,
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob: https:",
    "font-src 'self' data:",
    `connect-src 'self' https: wss:${dev ? " ws:" : ""}`,
    "frame-src 'self'",
    "worker-src 'self' blob:",
    "frame-ancestors 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    "object-src 'none'",
  ].join("; ");
}

/** API-routes renderen geen pagina's: geen nonce, en een eigen CSP (bv. bijlagen) blijft staan. */
const isApi = (pathname: string) => pathname === "/api" || pathname.startsWith("/api/");

/**
 * Zet de CSP op het antwoord van de auth-/setup-proxy, en bij doorlaten (`next`) of herschrijven (`rewrite`) ook de
 * requestheaders `content-security-policy` + `x-nonce` voor de render. Next's interne velden: requestheaders gaan
 * als `x-middleware-request-*` mee (zie NextResponse.next({ request })); eventuele overrides van de inner proxy
 * blijven behouden.
 */
export function withCsp(req: NextRequest, res: NextResponse, nonce: string, csp: string): NextResponse {
  if (isApi(req.nextUrl.pathname)) return res;
  res.headers.set("Content-Security-Policy", csp);
  if (!res.headers.has("x-middleware-next") && !res.headers.has("x-middleware-rewrite")) return res; // redirect, 404
  const override = res.headers.get("x-middleware-override-headers");
  const keys = override != null ? override.split(",").filter(Boolean) : [...req.headers.keys()];
  if (override == null) for (const [k, v] of req.headers) res.headers.set(`x-middleware-request-${k}`, v);
  res.headers.set("x-middleware-request-content-security-policy", csp);
  res.headers.set("x-middleware-request-x-nonce", nonce);
  res.headers.set("x-middleware-override-headers", [...new Set([...keys, "content-security-policy", "x-nonce"])].join(","));
  return res;
}

export async function proxy(req: NextRequest) {
  const res = (await setupProxy(req)) ?? authProxy(req);
  const nonce = newNonce();
  return withCsp(req, res, nonce, contentSecurityPolicy(nonce));
}

// Alles behalve Next's eigen statische bestanden: ook /api/trpc en /api/remote, zodat die op het mail-domein
// 404 geven (authProxy laat /api/ op het panel-domein ongemoeid).
export const config = {
  matcher: ["/((?!_next/static|_next/image).*)"],
};
