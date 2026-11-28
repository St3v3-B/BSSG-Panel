// PWA-manifest van de webmail. Op het mail-domein herschrijft de proxy /manifest.webmanifest hierheen,
// zodat de standaard <link rel="manifest"> op de webmail-pagina's dit manifest krijgt.
import { notFound, webmailReachable } from "@/server/webmail/site";

export const dynamic = "force-dynamic";

export function GET(req: Request): Response {
  if (!webmailReachable(req)) return notFound();
  const manifest = {
    name: "Webmail",
    short_name: "Mail",
    description: "Mail lezen en versturen.",
    id: "/",
    start_url: "/",
    scope: "/",
    display: "standalone",
    orientation: "any",
    background_color: "#0f0e1a",
    theme_color: "#0f0e1a",
    icons: [
      { src: "/brand/icon-192.png", sizes: "192x192", type: "image/png", purpose: "any" },
      { src: "/brand/icon-512.png", sizes: "512x512", type: "image/png", purpose: "any" },
      { src: "/brand/icon-512.png", sizes: "512x512", type: "image/png", purpose: "maskable" },
    ],
  };
  return new Response(JSON.stringify(manifest), { headers: { "content-type": "application/manifest+json; charset=utf-8", "cache-control": "public, max-age=3600" } });
}
