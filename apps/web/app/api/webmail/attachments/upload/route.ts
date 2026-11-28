// POST /api/webmail/attachments/upload — multipart, veld `file` (meerdere toegestaan). Antwoord: {uploads: WebmailUpload[]}.
// Max. 25 MB samen per sessie; tijdelijk bewaard (TTL 2 uur), alleen bruikbaar door dezelfde webmail-sessie.
import { WEBMAIL_MAX_ATTACHMENTS_BYTES } from "@panel/api/webmail-schemas";
import { mockRegisterUpload } from "@panel/api/mock/webmail";
import { webmailMock } from "@/lib/webmail-router";
import { guard, json, readLimited } from "@/server/webmail/http";
import { saveUpload, sessionUploads, UploadLimitError } from "@/server/webmail/uploads";

export const dynamic = "force-dynamic";

/** Ruimte voor multipart-overhead bovenop de 25 MB. */
const OVERHEAD = 1024 * 1024;

export async function POST(req: Request): Promise<Response> {
  const g = await guard(req);
  if ("response" in g) return g.response;
  const { session } = g;
  const declared = Number(req.headers.get("content-length") ?? 0);
  if (declared > WEBMAIL_MAX_ATTACHMENTS_BYTES + OVERHEAD) return json(413, { error: "ATTACHMENTS_TOO_LARGE" });
  if (!/^multipart\/form-data/i.test(req.headers.get("content-type") ?? "")) return json(415, { error: "MULTIPART_REQUIRED" });
  const raw = await readLimited(req, WEBMAIL_MAX_ATTACHMENTS_BYTES + OVERHEAD);
  if (!raw) return json(413, { error: "ATTACHMENTS_TOO_LARGE" });
  let form: FormData;
  try {
    form = await new Response(raw, { headers: { "content-type": req.headers.get("content-type")! } }).formData();
  } catch {
    return json(400, { error: "INVALID_MULTIPART" });
  }
  const files = form.getAll("file").filter((f): f is File => typeof f === "object" && f !== null && "arrayBuffer" in f);
  if (!files.length) return json(400, { error: "NO_FILE" });
  let used = (await sessionUploads(session.sessionId)).reduce((n, u) => n + u.size, 0);
  const incoming = files.reduce((n, f) => n + f.size, 0);
  if (used + incoming > WEBMAIL_MAX_ATTACHMENTS_BYTES) return json(413, { error: "ATTACHMENTS_TOO_LARGE" });
  const uploads = [];
  try {
    for (const f of files) {
      const u = await saveUpload(session.sessionId, { filename: f.name, contentType: f.type, data: new Uint8Array(await f.arrayBuffer()) }, used);
      used += u.size;
      if (webmailMock) mockRegisterUpload(webmailMock, u);
      uploads.push(u);
    }
  } catch (e) {
    if (e instanceof UploadLimitError) return json(413, { error: "ATTACHMENTS_TOO_LARGE" });
    throw e;
  }
  return json(200, { uploads });
}
