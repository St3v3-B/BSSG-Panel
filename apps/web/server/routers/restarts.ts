/** restarts.*: herstart met aftellen (recht `power`). Zie ../countdown.ts. */
import type { Implementation } from "@panel/api";
import { TRPCError } from "@trpc/server";
import { logActivity } from "../activity";
import { cancelCountdown, countdownStatus, countdownSupported, startCountdown } from "../countdown";
import { requireServer } from "../servers-data";

export const restarts: Implementation["restarts"] = {
  status: async ({ input, ctx }) => {
    const a = await requireServer(ctx, input.uuid, "any");
    return countdownStatus(a.bundle.server.id);
  },

  start: async ({ input, ctx }) => {
    const a = await requireServer(ctx, input.uuid, "power", { mutates: true });
    if (!countdownSupported(a.bundle)) throw new TRPCError({ code: "BAD_REQUEST", message: "COUNTDOWN_NOT_SUPPORTED" });
    const st = await startCountdown(a.bundle, input.countdown, { userId: ctx.session!.userId });
    await logActivity({ action: "server.restart_countdown.start", userId: ctx.session!.userId, serverId: a.bundle.server.id, metadata: { warnings: input.countdown.warnings, immediate: st === null }, ip: ctx.ip, ctx });
    return st;
  },

  cancel: async ({ input, ctx }) => {
    const a = await requireServer(ctx, input.uuid, "power", { mutates: true });
    const done = await cancelCountdown(a.bundle);
    if (!done) throw new TRPCError({ code: "NOT_FOUND", message: "COUNTDOWN_NOT_FOUND" });
    await logActivity({ action: "server.restart_countdown.cancel", userId: ctx.session!.userId, serverId: a.bundle.server.id, metadata: {}, ip: ctx.ip, ctx });
    return { ok: true as const };
  },
};
