/** Nodes die servers, sites en databases mogen hosten: alles behalve DNS-only nodes (role "dns"). Voor keuzelijsten. */
export const hostNodes = <T extends { role?: string }>(nodes: T[]): T[] => nodes.filter((n) => n.role !== "dns");
