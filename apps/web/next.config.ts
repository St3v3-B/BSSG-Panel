import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { NextConfig } from "next";

const here = dirname(fileURLToPath(import.meta.url));

/**
 * Vaste beveiligingsheaders voor alles wat Next serveert. De Content-Security-Policy van de pagina's staat niet hier:
 * die zet proxy.ts per request met een nonce (scripts zonder 'unsafe-inline').
 *
 * Let op: een header uit headers() (of uit proxy.ts) gaat in Next vóór dezelfde header van een route handler (die
 * wordt dan niet meer gezet, zie next/dist/server/send-response.js). Routes die zelf een document met eigen
 * CSP/Referrer-Policy/framing teruggeven (OWN) zijn daarom uitgezonderd van wat ze zelf zetten.
 */
// Webmail-bijlagen (lightbox-iframe, `frame-ancestors 'self'`) en de afbeeldingsproxy (sandbox, no-referrer).
const OWN = "webmail/(?:attachments/download|image-proxy)(?:/|$)";

export const securityHeaders = [
  { key: "X-Content-Type-Options", value: "nosniff" },
  { key: "Strict-Transport-Security", value: "max-age=31536000; includeSubDomains" },
];
export const framingHeaders = [
  { key: "X-Frame-Options", value: "DENY" },
  { key: "Referrer-Policy", value: "same-origin" },
];

/** CSP voor /api/* (behalve OWN): JSON en downloads hoeven niets te laden of te tonen. */
export const apiContentSecurityPolicy = "default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'";

export const headerRules = [
  { source: "/:path*", headers: securityHeaders },
  { source: `/:path((?!api/${OWN}).*)`, headers: framingHeaders },
  { source: `/api/:path((?!${OWN}).*)`, headers: [{ key: "Content-Security-Policy", value: apiContentSecurityPolicy }] },
];

const config: NextConfig = {
  output: "standalone",
  // Monorepo: tracing vanaf de root, zodat packages/* in de standalone-build komen.
  outputFileTracingRoot: join(here, "../.."),
  transpilePackages: ["@panel/api", "@panel/db"],
  poweredByHeader: false,
  // Comprimeren doet Caddy (zstd/gzip, alleen tekst, niet voor streams en downloads: deploy/caddy/global.d/encode/),
  // niet het Node-proces van het panel.
  compress: false,
  // Alleen `next dev`: ook via 127.0.0.1 openen (WSL, testomgevingen); anders blokkeert Next de dev-bronnen en hydrateert de pagina niet.
  allowedDevOrigins: ["127.0.0.1"],
  async headers() {
    return headerRules;
  },
};

export default config;
