// PWA-manifest van de webmail. Op het mail-domein herschrijft de proxy /manifest.webmanifest hierheen.
export const dynamic = "force-static";

export function GET(): Response {
  const manifest = {
    name: "Mail",
    short_name: "Mail",
    description: "Webmail",
    id: "/",
    start_url: "/",
    scope: "/",
    display: "standalone",
    orientation: "any",
    background_color: "#0f0e1a",
    theme_color: "#0f0e1a",
    categories: ["productivity", "communication"],
    icons: [
      { src: "/brand/icon-192.png", sizes: "192x192", type: "image/png", purpose: "any" },
      { src: "/brand/icon-512.png", sizes: "512x512", type: "image/png", purpose: "any" },
      { src: "/brand/icon-512.png", sizes: "512x512", type: "image/png", purpose: "maskable" },
    ],
  };
  return new Response(JSON.stringify(manifest), { headers: { "content-type": "application/manifest+json; charset=utf-8", "cache-control": "public, max-age=3600" } });
}
