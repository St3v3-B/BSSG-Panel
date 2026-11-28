/**
 * Tijdelijke bijlagen van de webmail: op schijf in WEBMAIL_UPLOAD_DIR (standaard <tmpdir>/panel-webmail-uploads),
 * per upload `<id>.bin` + `<id>.json` (eigenaar = webmail-sessie, naam, type, grootte, verloop). TTL 2 uur; verlopen
 * uploads worden bij elke nieuwe upload opgeruimd. Max. 25 MB samen per sessie (zoveel past in één bericht).
 */
import { mkdir, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WEBMAIL_MAX_ATTACHMENTS_BYTES, type WebmailUpload } from "@panel/api/webmail";
import { randomToken } from "../lib/crypto";

export const UPLOAD_TTL_MS = 2 * 3600_000;

interface Meta {
  id: string;
  sessionId: string;
  filename: string;
  contentType: string;
  size: number;
  expiresAt: string;
}

export const uploadDir = () => process.env.WEBMAIL_UPLOAD_DIR || join(tmpdir(), "panel-webmail-uploads");
const ID_RE = /^[A-Za-z0-9_-]{16,64}$/;

async function ensureDir(): Promise<string> {
  const d = uploadDir();
  await mkdir(d, { recursive: true, mode: 0o700 });
  return d;
}

/** Bestandsnaam zonder pad, stuurtekens of aanhalingstekens; max. 200 tekens. */
export function cleanFilename(name: string): string {
  const base = name.split(/[\\/]/).pop() ?? "";
  const c = base.replace(/[\u0000-\u001f\u007f"]/g, "").trim().slice(0, 200);
  return c && c !== "." && c !== ".." ? c : "bijlage";
}

export function cleanContentType(t: string | null | undefined): string {
  const v = (t ?? "").split(";")[0]!.trim().toLowerCase();
  return /^[a-z0-9][a-z0-9.+-]*\/[a-z0-9][a-z0-9.+-]*$/.test(v) && v.length <= 100 ? v : "application/octet-stream";
}

async function readMeta(id: string): Promise<Meta | null> {
  if (!ID_RE.test(id)) return null;
  try {
    const m = JSON.parse(await readFile(join(uploadDir(), `${id}.json`), "utf8")) as Meta;
    if (new Date(m.expiresAt).getTime() < Date.now()) {
      await removeUpload(id);
      return null;
    }
    return m;
  } catch {
    return null;
  }
}

const toUpload = (m: Meta): WebmailUpload => ({ id: m.id, filename: m.filename, contentType: m.contentType, size: m.size, expiresAt: new Date(m.expiresAt) });

export async function removeUpload(id: string): Promise<void> {
  if (!ID_RE.test(id)) return;
  await rm(join(uploadDir(), `${id}.bin`), { force: true });
  await rm(join(uploadDir(), `${id}.json`), { force: true });
}

/** Ruimt verlopen uploads op en geeft de levende uploads van deze sessie. */
export async function sessionUploads(sessionId: string): Promise<WebmailUpload[]> {
  const d = await ensureDir();
  const out: WebmailUpload[] = [];
  for (const f of await readdir(d)) {
    if (!f.endsWith(".json")) {
      // Verweesde .bin (bv. afgebroken upload) na de TTL weg.
      if (f.endsWith(".bin")) {
        const s = await stat(join(d, f)).catch(() => null);
        if (s && Date.now() - s.mtimeMs > UPLOAD_TTL_MS) await rm(join(d, f), { force: true });
      }
      continue;
    }
    const m = await readMeta(f.slice(0, -5));
    if (m && m.sessionId === sessionId) out.push(toUpload(m));
  }
  return out;
}

export class UploadLimitError extends Error {}

/** Bewaart een upload; gooit UploadLimitError als de sessie samen boven 25 MB komt. */
export async function saveUpload(sessionId: string, file: { filename: string; contentType: string; data: Uint8Array }, alreadyUsed: number): Promise<WebmailUpload> {
  if (alreadyUsed + file.data.byteLength > WEBMAIL_MAX_ATTACHMENTS_BYTES) throw new UploadLimitError("ATTACHMENTS_TOO_LARGE");
  const d = await ensureDir();
  const id = randomToken(24);
  const meta: Meta = { id, sessionId, filename: cleanFilename(file.filename), contentType: cleanContentType(file.contentType), size: file.data.byteLength, expiresAt: new Date(Date.now() + UPLOAD_TTL_MS).toISOString() };
  await writeFile(join(d, `${id}.bin`), file.data, { mode: 0o600 });
  await writeFile(join(d, `${id}.json`), JSON.stringify(meta), { mode: 0o600 });
  return toUpload(meta);
}

/** Upload van deze sessie (anders null: een andere sessie ziet hem nooit). */
export async function getUpload(sessionId: string, id: string): Promise<(WebmailUpload & { data: Buffer }) | null> {
  const m = await readMeta(id);
  if (!m || m.sessionId !== sessionId) return null;
  try {
    return { ...toUpload(m), data: await readFile(join(uploadDir(), `${id}.bin`)) };
  } catch {
    return null;
  }
}

/** Verwijdert een upload van deze sessie; false als hij niet (meer) bestaat of van een ander is. */
export async function deleteUpload(sessionId: string, id: string): Promise<boolean> {
  const m = await readMeta(id);
  if (!m || m.sessionId !== sessionId) return false;
  await removeUpload(id);
  return true;
}
