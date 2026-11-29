/**
 * Rol van een node: `full` (servers, sites, databases, relay) of `dns` (alleen een secundaire nameserver, install.sh/
 * join.sh --dns-only). Een DNS-only node is nooit een host: elke plek die een node kiest of automatisch zoekt gebruikt
 * `hostNodesOnly` (SQL) of `assertHostNode` (directe keuze, PRECONDITION_FAILED `NODE_DNS_ONLY`).
 */
import { TRPCError } from "@trpc/server";
import { count, eq } from "drizzle-orm";
import { getDb, schema } from "./db";

export type NodeRole = "full" | "dns";

export const isDnsOnly = (n: { role: string } | null | undefined): boolean => n?.role === "dns";

/** WHERE-voorwaarde: alleen nodes die servers, sites en databases mogen hosten. */
export const hostNodesOnly = () => eq(schema.nodes.role, "full");

export const dnsOnlyError = (name?: string) =>
  new TRPCError({ code: "PRECONDITION_FAILED", message: `NODE_DNS_ONLY: ${name ? `node ${name}` : "this node"} only runs DNS and never hosts servers, sites or databases` });

/** Gooit NODE_DNS_ONLY als de node alleen DNS is. */
export function assertHostNode<T extends { role: string; name?: string }>(n: T): T {
  if (isDnsOnly(n)) throw dnsOnlyError(n.name);
  return n;
}

/**
 * Rol uit de hello van de daemon (NODE_ROLE). dns: alleen als er geen servers op de node staan (anders blijft hij full en
 * logt het panel een waarschuwing); full: een DNS-only node die opnieuw zonder --dns-only geïnstalleerd is. De lokale
 * node (panelmachine) is altijd full.
 */
export async function applyReportedRole(node: { id: number; name: string; role: string; isLocal: boolean }, reported: NodeRole | undefined): Promise<NodeRole> {
  const cur: NodeRole = node.role === "dns" ? "dns" : "full";
  if (!reported || reported === cur || node.isLocal) return cur;
  const db = getDb();
  if (reported === "dns") {
    const [srv] = await db.select({ n: count() }).from(schema.servers).where(eq(schema.servers.nodeId, node.id));
    if ((srv?.n ?? 0) > 0) {
      console.warn(`[nodes] node ${node.name} reports NODE_ROLE=dns but has ${srv!.n} server(s): it stays a full node`);
      return cur;
    }
  }
  await db.update(schema.nodes).set({ role: reported }).where(eq(schema.nodes.id, node.id));
  return reported;
}
