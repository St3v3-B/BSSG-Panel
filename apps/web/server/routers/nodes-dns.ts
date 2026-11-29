/** admin.nodes.dnsStatus/setDns/rotateDnsTsig/checkDnsPort: de node als secundaire nameserver (zie ../dns-secondary). */
import type { Implementation } from "@panel/api";
import { logActivity } from "../activity";
import { checkPort, dnsStatus, rotateTsig, setDns } from "../dns-secondary";
import { nodeById } from "./admin";

export const nodeDns: Pick<Implementation["admin"]["nodes"], "dnsStatus" | "setDns" | "rotateDnsTsig" | "checkDnsPort"> = {
  dnsStatus: async ({ input }) => dnsStatus(await nodeById(input.id)),

  setDns: async ({ input, ctx }) => {
    const n = await nodeById(input.id);
    const { errors } = await setDns(n, { enabled: input.enabled, hostname: input.hostname, ipv4: input.ipv4, ipv6: input.ipv6 });
    await logActivity({ action: "admin.node.dns", userId: ctx.session!.userId, metadata: { id: n.id, enabled: input.enabled, hostname: input.hostname, ipv4: input.ipv4, ipv6: input.ipv6 }, ip: ctx.ip, ctx });
    const st = await dnsStatus(n);
    if (errors.length) st.warnings.push({ kind: "listener_failed", message: `The primary could not be updated: ${errors.join("; ").slice(0, 300)}` });
    return st;
  },

  rotateDnsTsig: async ({ input, ctx }) => {
    const n = await nodeById(input.id);
    const { errors } = await rotateTsig(n);
    // Nooit het geheim in het activiteitenlog.
    await logActivity({ action: "admin.node.dns_rotate", userId: ctx.session!.userId, metadata: { id: n.id }, ip: ctx.ip, ctx });
    const st = await dnsStatus(n);
    if (errors.length) st.warnings.push({ kind: "listener_failed", message: `The primary could not be updated: ${errors.join("; ").slice(0, 300)}` });
    return st;
  },

  checkDnsPort: async ({ input }) => checkPort(await nodeById(input.id)),
};
