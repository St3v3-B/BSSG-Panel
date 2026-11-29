// Download van een backup op een SFTP-, FTP- of SMB-locatie (S3 gaat via een presigned URL). Zie server/routers/backups.ts.
import { createContext } from "@/server/context";
import { streamBackupDownload } from "@/server/routers/backups";

export const dynamic = "force-dynamic";

export async function GET(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const id = Number((await params).id);
  if (!Number.isInteger(id) || id < 1) return new Response(JSON.stringify({ error: "BAD_REQUEST" }), { status: 400, headers: { "content-type": "application/json" } });
  return streamBackupDownload(req, id, (r) => createContext(r, new Headers()));
}
