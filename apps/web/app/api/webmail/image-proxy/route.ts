// GET /api/webmail/image-proxy?url=… — externe afbeelding uit een mail, via het panel (zie server/webmail/image-proxy.ts).
// Alleen met een webmail-sessie (geen open proxy). In mockmodus een vaste placeholder.
import { mockPng } from "@panel/api/mock/webmail";
import { fetchImage, ImageProxyError } from "@/server/webmail/image-proxy";
import { guard, isMock, json } from "@/server/webmail/http";

export const dynamic = "force-dynamic";

const imageHeaders = (type: string, length: number) =>
  new Headers({
    "content-type": type,
    "content-length": String(length),
    "cache-control": "private, max-age=86400, immutable",
    "x-content-type-options": "nosniff",
    "content-security-policy": "default-src 'none'; sandbox",
    "content-disposition": "inline",
    "referrer-policy": "no-referrer",
    "cross-origin-resource-policy": "same-origin",
  });

export async function GET(req: Request): Promise<Response> {
  const g = await guard(req);
  if ("response" in g) return g.response;
  const url = new URL(req.url).searchParams.get("url");
  if (!url) return json(400, { error: "invalid_url" });
  if (isMock()) {
    const png = mockPng();
    return new Response(png, { status: 200, headers: imageHeaders("image/png", png.byteLength) });
  }
  try {
    const img = await fetchImage(url);
    return new Response(new Uint8Array(img.body), { status: 200, headers: imageHeaders(img.contentType, img.body.byteLength) });
  } catch (e) {
    if (e instanceof ImageProxyError) return json(e.status, { error: e.reason });
    return json(502, { error: "fetch_failed" });
  }
}
