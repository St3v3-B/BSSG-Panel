/** admin.systemStatus.* (Beheer › Systeemstatus). */
import type { Implementation } from "@panel/api";
import { TRPCError } from "@trpc/server";
import { logActivity } from "../activity";
import { toTrpcError } from "../daemon";
import { checklistState, dismissChecklist, findResult, FixNotAvailable, overview, runChecks, runFix, setIgnored } from "./index";

type A = Implementation["admin"]["systemStatus"];
const ok = { ok: true as const };
const notFound = () => new TRPCError({ code: "NOT_FOUND", message: "CHECK_NOT_FOUND" });

export const systemStatusAdmin = {
  list: () => overview(),
  run: async ({ input, ctx }) => {
    await runChecks({ checkId: input?.checkId, target: input?.target });
    await logActivity({ action: "admin.system_status.run", userId: ctx.session!.userId, metadata: { checkId: input?.checkId ?? null, target: input?.target ?? null }, ip: ctx.ip, ctx });
    return overview();
  },
  ignore: async ({ input, ctx }) => {
    if (!(await findResult(input.key))) throw notFound();
    await setIgnored(input.key, input.ignored);
    await logActivity({ action: "admin.system_status.ignore", userId: ctx.session!.userId, metadata: { key: input.key, ignored: input.ignored }, ip: ctx.ip, ctx });
    return ok;
  },
  fix: async ({ input, ctx }) => {
    let r;
    try {
      r = await runFix(input.key);
    } catch (e) {
      if (e instanceof FixNotAvailable) throw new TRPCError({ code: "BAD_REQUEST", message: "FIX_NOT_AVAILABLE" });
      throw toTrpcError(e);
    }
    if (!r) throw notFound();
    await logActivity({ action: "admin.system_status.fix", userId: ctx.session!.userId, metadata: { key: input.key, status: r.status }, ip: ctx.ip, ctx });
    return r;
  },
  checklist: () => checklistState(),
  dismissChecklist: async ({ ctx }) => {
    await dismissChecklist();
    await logActivity({ action: "admin.system_status.checklist", userId: ctx.session!.userId, metadata: { dismissed: true }, ip: ctx.ip, ctx });
    return ok;
  },
} satisfies A;
