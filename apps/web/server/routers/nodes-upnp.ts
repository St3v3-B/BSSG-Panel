/** admin.nodes.upnp/setUpnp: poorten openen in de router van een node. De daemon bewaart de keuze en doet het werk. */
import type { DaemonSchemas, Implementation, NodeUpnpStatus } from "@panel/api";
import { TRPCError } from "@trpc/server";
import { inArray } from "drizzle-orm";
import { logActivity } from "../activity";
import { call, daemonFor, DaemonHttpError } from "../daemon";
import { getDb, schema } from "../db";
import { nodeById } from "./admin";

const off = { enabled: false, games: true, sftp: true, web: true, mail: false };
const unsupported: NodeUpnpStatus = { supported: false, settings: off, state: "off", error: null, lanIp: null, gateway: null, externalIp: null, doubleNat: false, leftover: 0, checkedAt: null, ports: [] };
const tooOld = (e: unknown) => e instanceof DaemonHttpError && (e.status === 404 || e.status === 501);

async function out(st: DaemonSchemas["UpnpStatus"]): Promise<NodeUpnpStatus> {
  const uuids = [...new Set(st.ports.flatMap((p) => (p.server_uuid ? [p.server_uuid] : [])))];
  const rows = uuids.length ? await getDb().select({ uuid: schema.servers.uuid, name: schema.servers.name }).from(schema.servers).where(inArray(schema.servers.uuid, uuids)) : [];
  const names = new Map(rows.map((r) => [r.uuid, r.name]));
  const { enabled, games, sftp, web, mail } = st.settings;
  return {
    supported: true,
    // Nog nooit ingesteld: een zinnig voorstel voor de vinkjes.
    settings: !enabled && !games && !sftp && !web && !mail ? off : { enabled, games, sftp, web, mail },
    state: st.state,
    error: st.error ?? null,
    lanIp: st.lan_ip ?? null,
    gateway: st.gateway ?? null,
    externalIp: st.external_ip ?? null,
    doubleNat: st.double_nat,
    leftover: st.leftover,
    checkedAt: st.checked_at ? new Date(st.checked_at) : null,
    ports: st.ports.map((p) => ({ port: p.port, proto: p.proto, kind: p.kind, serverName: (p.server_uuid && names.get(p.server_uuid)) || null, state: p.state, error: p.error ?? null })),
  };
}

export const upnpNodes: Pick<Implementation["admin"]["nodes"], "upnp" | "setUpnp"> = {
  upnp: async ({ input }) => {
    const n = await nodeById(input.id);
    const st = await call(async () => {
      try {
        return await daemonFor(n).upnp();
      } catch (e) {
        if (tooOld(e)) return null;
        throw e;
      }
    });
    return st ? out(st) : unsupported;
  },
  setUpnp: async ({ input, ctx }) => {
    const n = await nodeById(input.id);
    const st = await call(async () => {
      try {
        return await daemonFor(n).setUpnp(input.settings);
      } catch (e) {
        if (tooOld(e)) throw new TRPCError({ code: "PRECONDITION_FAILED", message: "UPNP_UNSUPPORTED: update the daemon on this node first" });
        throw e;
      }
    });
    await logActivity({ action: "admin.node.upnp", userId: ctx.session!.userId, metadata: { id: n.id, ...input.settings }, ip: ctx.ip, ctx });
    return out(st);
  },
};
