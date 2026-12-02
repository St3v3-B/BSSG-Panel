/** Cache van de bereikbaarheidstests (./port-check), los zodat servers-data hem kan lezen zonder de probe-code. */
import type { PortCheckResult } from "@panel/api";

/** Hoe lang een uitkomst geldt (detailpagina en waarschuwing in het serveroverzicht). */
export const PORT_CHECK_TTL_MS = 10 * 60_000;

const byServer = new Map<string, PortCheckResult>();
const byNode = new Map<number, PortCheckResult>();

const fresh = (r: PortCheckResult | undefined, now: number) => (r && now - r.checkedAt.getTime() < PORT_CHECK_TTL_MS ? r : null);

export const portCheckCache = {
  server: (uuid: string, now = Date.now()) => fresh(byServer.get(uuid), now),
  setServer: (uuid: string, r: PortCheckResult) => void byServer.set(uuid, r),
  node: (id: number, now = Date.now()) => fresh(byNode.get(id), now),
  setNode: (id: number, r: PortCheckResult) => void byNode.set(id, r),
  clear: () => {
    byServer.clear();
    byNode.clear();
  },
};

/** "25565/TCP"-labels van poorten die bij de laatste (verse) test dicht waren; leeg als onbekend. */
export function closedPortsOf(uuid: string): string[] {
  const r = portCheckCache.server(uuid);
  if (!r) return [];
  return r.ports.filter((p) => p.state === "closed").map((p) => `${p.port}/${p.protocol.toUpperCase()}`);
}
