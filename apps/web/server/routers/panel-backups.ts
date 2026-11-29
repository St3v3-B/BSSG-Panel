/** admin.panelBackups: disaster recovery (zie server/panel-backups.ts en docs/disaster-recovery.md). */
import { checkAccess, type Ctx, type Implementation } from "@panel/api";
import { TRPCError } from "@trpc/server";
import { logActivity } from "../activity";
import { localLocationDaemon } from "../backups";
import { toTrpcError } from "../daemon";
import { s3Credentials, isS3 } from "../lib/s3";
import {
  backupOut,
  cancelBackup,
  checkKey,
  deleteBackup,
  downloadUrl,
  generateKey,
  getBackup,
  listBackups,
  overview,
  startPanelBackup,
  updateSettings,
} from "../panel-backups";

const uid = (ctx: Ctx) => ctx.session!.userId;
const ok = { ok: true as const };

export const panelBackups: Implementation["admin"]["panelBackups"] = {
  overview: () => overview(),
  list: () => listBackups(),
  create: async ({ input, ctx }) => backupOut(await startPanelBackup({ s3TargetId: input.s3TargetId, name: input.name, trigger: "manual", userId: uid(ctx) })),
  cancel: async ({ input, ctx }) => {
    await cancelBackup(input.id, uid(ctx));
    return ok;
  },
  delete: async ({ input, ctx }) => {
    await deleteBackup(await getBackup(input.id), input.force, uid(ctx));
    return ok;
  },
  downloadUrl: async ({ input, ctx }) => {
    const d = await downloadUrl(input.id);
    await logActivity({ action: "admin.panel_backup.download", userId: uid(ctx), metadata: { id: input.id }, ip: ctx.ip, ctx });
    return { url: d.url, expiresAt: d.expiresAt, filename: d.filename, sha256: d.sha256, md5: d.md5 };
  },
  updateSettings: ({ input, ctx }) => updateSettings(input, uid(ctx)),
  generateKey: ({ input, ctx }) => generateKey(input.replace, uid(ctx)),
  checkKey: ({ input }) => checkKey(input.key),
};

const HTTP_OF: Record<string, number> = { UNAUTHORIZED: 401, FORBIDDEN: 403, NOT_FOUND: 404, CONFLICT: 409, PRECONDITION_FAILED: 412 };

/** Route /api/panel-backups/[id]/download: een panelbackup op SFTP/FTP/SMB via de lokale daemon (alleen admins). */
export async function streamPanelBackupDownload(req: Request, id: number, ctxFor: (req: Request) => Promise<Ctx>): Promise<Response> {
  try {
    const ctx = await ctxFor(req);
    checkAccess("admin", ctx);
    const d = await downloadUrl(id);
    if (isS3(d.target)) throw new TRPCError({ code: "CONFLICT", message: "USE_PRESIGNED_URL" });
    const res = await (await localLocationDaemon()).downloadBackupObject(s3Credentials(d.target), d.row.key, req.signal, undefined, { sha256: d.sha256, md5: d.md5 });
    await logActivity({ action: "admin.panel_backup.download", userId: uid(ctx), metadata: { id }, ip: ctx.ip, ctx });
    const headers = new Headers({
      "content-type": "application/octet-stream",
      "content-disposition": `attachment; filename="${d.filename}"`,
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
    });
    const len = res.headers.get("content-length");
    if (len) headers.set("content-length", len);
    return new Response(res.body, { status: 200, headers });
  } catch (e) {
    const err: TRPCError = e instanceof TRPCError ? e : (toTrpcError(e) as TRPCError);
    return new Response(JSON.stringify({ error: err.message || err.code }), { status: HTTP_OF[err.code] ?? 502, headers: { "content-type": "application/json" } });
  }
}
