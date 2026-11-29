/** account.push.* (Web Push-apparaten), usage.mine en admin.usage.*. */
import type { Implementation } from "@panel/api";
import { TRPCError } from "@trpc/server";
import { logActivity } from "../activity";
import { forbidApiKey } from "../apikey";
import { pushConfig, pushToUsers, subscribe, unsubscribe } from "../push";
import { usageReport, usageUsers } from "../usage";

const ok = { ok: true as const };

export const pushAccount: Implementation["account"]["push"] = {
  config: async ({ ctx }) => {
    forbidApiKey(ctx);
    return pushConfig(ctx.session!.userId);
  },
  subscribe: async ({ input, ctx }) => {
    forbidApiKey(ctx);
    const d = await subscribe(ctx.session!.userId, input, ctx.userAgent);
    await logActivity({ action: "account.push.subscribe", userId: ctx.session!.userId, metadata: { id: d.id, service: d.service }, ip: ctx.ip, ctx });
    return d;
  },
  unsubscribe: async ({ input, ctx }) => {
    forbidApiKey(ctx);
    await unsubscribe(ctx.session!.userId, input);
    return ok;
  },
  test: async ({ ctx }) => {
    forbidApiKey(ctx);
    const cfg = await pushConfig(ctx.session!.userId);
    if (!cfg.devices.length) throw new TRPCError({ code: "PRECONDITION_FAILED", message: "NO_PUSH_DEVICES" });
    return pushToUsers([ctx.session!.userId], { title: "Test notification", body: "Push notifications from the panel work on this device.", link: "/account", tag: "push-test", level: "success" });
  },
};

export const usage: Implementation["usage"] = {
  mine: ({ input, ctx }) => usageReport(ctx.session!.userId, input.range),
};

export const usageAdmin: Implementation["admin"]["usage"] = {
  users: ({ input }) => usageUsers(input),
  user: ({ input }) => usageReport(input.userId, input.range),
};
