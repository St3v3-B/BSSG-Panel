/** Gemeenschappelijk voor de webmail-route handlers (bijlagen, afbeeldingsproxy). */
import type { WebmailSessionCtx } from "@panel/api/webmail";
import { mockWebmailSession } from "@panel/api/mock/webmail";
import { webmailSessionFrom } from "./index";
import { notFound, sameOrigin, webmailReachable } from "./site";

export const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", "cache-control": "no-store", ...headers } });

export const isMock = () => process.env.PANEL_MOCK === "1";

/**
 * Controleert site (mail-domein), same-origin (bij POST) en sessie. Geeft de sessie of een kant-en-klare
 * foutresponse (404 buiten het mail-domein, 403 cross-origin, 401 zonder sessie).
 */
export async function guard(req: Request): Promise<{ session: WebmailSessionCtx } | { response: Response }> {
  if (!webmailReachable(req)) return { response: notFound() };
  if (req.method !== "GET" && req.method !== "HEAD" && !sameOrigin(req)) return { response: json(403, { error: "FORBIDDEN" }) };
  const session = isMock() ? mockWebmailSession() : await webmailSessionFrom(req);
  if (!session) return { response: json(401, { error: "UNAUTHORIZED" }) };
  return { session };
}

/** Content-Disposition met een veilige ASCII-naam plus RFC 5987 voor UTF-8. */
export function contentDisposition(kind: "inline" | "attachment", filename: string): string {
  const ascii = filename.replace(/[^\x20-\x7e]/g, "_").replace(/["\\]/g, "_") || "bijlage";
  return `${kind}; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(filename)}`;
}

/** Leest een body tot `max` bytes; daarna een fout (ook zonder Content-Length). */
export async function readLimited(req: Request, max: number): Promise<Uint8Array<ArrayBuffer> | null> {
  if (!req.body) return new Uint8Array();
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let n = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    n += value.byteLength;
    if (n > max) {
      await reader.cancel().catch(() => {});
      return null;
    }
    chunks.push(value);
  }
  const out = new Uint8Array(n);
  let o = 0;
  for (const c of chunks) {
    out.set(c, o);
    o += c.byteLength;
  }
  return out;
}
