/** servers.portCheck/checkPorts en admin.nodes.checkSftpPort: bereikbaarheid van buitenaf (zie ../port-check). */
import type { Implementation } from "@panel/api";
import { checkNodeSftp, checkServerPortsThrottled } from "../port-check";
import { portCheckCache } from "../port-check-cache";
import { liveViews, requireServer } from "../servers-data";
import { nodeById } from "./admin";

export const portCheckServers: Pick<Implementation["servers"], "portCheck" | "checkPorts"> = {
  portCheck: async ({ ctx, input }) => {
    await requireServer(ctx, input.uuid, "any");
    return portCheckCache.server(input.uuid);
  },
  checkPorts: async ({ ctx, input }) => {
    const { bundle } = await requireServer(ctx, input.uuid, "any");
    const live = (await liveViews([bundle])).get(bundle.server.uuid);
    return checkServerPortsThrottled(bundle, live?.status ?? bundle.server.status);
  },
};

export const portCheckNodes: Pick<Implementation["admin"]["nodes"], "checkSftpPort"> = {
  checkSftpPort: async ({ input }) => checkNodeSftp(await nodeById(input.id)),
};
