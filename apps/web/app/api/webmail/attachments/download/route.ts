// GET /api/webmail/attachments/download?folder=…&uid=…&part=…[&inline=1] — bijlage van een bericht in de eigen
// mailbox, gestreamd via de daemon. `inline=1` alleen voor pdf en gangbare afbeeldingen; de rest altijd als download.
import { WebmailAttachmentRef } from "@panel/api/webmail-schemas";
import { mockAttachmentContent } from "@panel/api/mock/webmail";
import { webmailMock } from "@/lib/webmail-router";
import { DaemonUnreachableError } from "@/server/daemon/client";
import { webmailDaemon, WebmailDaemonError } from "@/server/webmail/daemon";
import { contentDisposition, guard, json } from "@/server/webmail/http";
import { cleanContentType, cleanFilename } from "@/server/webmail/uploads";

export const dynamic = "force-dynamic";

const INLINE_TYPES = new Set(["application/pdf", "image/png", "image/jpeg", "image/gif", "image/webp"]);

function headersFor(contentType: string, filename: string, inline: boolean, length: string | null): Headers {
  const type = cleanContentType(contentType);
  const asInline = inline && INLINE_TYPES.has(type);
  const h = new Headers({
    "content-type": asInline ? type : type.startsWith("text/") || type.includes("html") || type.includes("xml") || type.includes("javascript") ? "application/octet-stream" : type,
    "content-disposition": contentDisposition(asInline ? "inline" : "attachment", cleanFilename(filename)),
    "x-content-type-options": "nosniff",
    "cache-control": "private, no-store",
    "referrer-policy": "no-referrer",
    // Een PDF-viewer werkt niet met `sandbox`; afbeeldingen en downloads wel.
    "content-security-policy": type === "application/pdf" && asInline ? "default-src 'none'; object-src 'self'; frame-ancestors 'self'" : "default-src 'none'; img-src 'self'; style-src 'unsafe-inline'; sandbox; frame-ancestors 'self'",
  });
  if (length && /^\d+$/.test(length)) h.set("content-length", length);
  return h;
}

export async function GET(req: Request): Promise<Response> {
  const g = await guard(req);
  if ("response" in g) return g.response;
  const q = new URL(req.url).searchParams;
  const ref = WebmailAttachmentRef.safeParse({ folder: q.get("folder"), uid: Number(q.get("uid")), part: q.get("part") });
  if (!ref.success) return json(400, { error: "INVALID" });
  const inline = q.get("inline") === "1";
  const { folder, uid, part } = ref.data;

  if (webmailMock) {
    const a = mockAttachmentContent(webmailMock, folder, uid, part);
    if (!a) return json(404, { error: "WEBMAIL_NOT_FOUND" });
    return new Response(a.data, { status: 200, headers: headersFor(a.contentType, a.filename, inline, String(a.data.byteLength)) });
  }

  try {
    const d = await webmailDaemon();
    const res = await d.attachment(g.session.address, folder, uid, part, req.signal);
    const fn = /filename\*=UTF-8''([^;]+)/i.exec(res.headers.get("content-disposition") ?? "")?.[1] ?? /filename="?([^";]+)"?/i.exec(res.headers.get("content-disposition") ?? "")?.[1] ?? "bijlage";
    let name = fn;
    try {
      name = decodeURIComponent(fn);
    } catch {
      /* laat staan */
    }
    return new Response(res.body, { status: 200, headers: headersFor(res.headers.get("content-type") ?? "application/octet-stream", name, inline, res.headers.get("content-length")) });
  } catch (e) {
    if (e instanceof WebmailDaemonError && e.status === 404) return json(404, { error: "WEBMAIL_NOT_FOUND" });
    if (e instanceof WebmailDaemonError && e.code === "mail_not_running") return json(409, { error: "MAIL_NOT_RUNNING" });
    if (e instanceof DaemonUnreachableError) return json(502, { error: "DAEMON_UNREACHABLE" });
    if (e instanceof WebmailDaemonError) return json(502, { error: "IMAP_ERROR" });
    throw e;
  }
}
