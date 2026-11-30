/**
 * Nep-Cloudflare (API v4, alleen DNS-records) op 127.0.0.1 met een willekeurige poort, zoals in mail/mail.test.ts:
 * GET op naam (en optioneel type), POST, PUT en DELETE. Zet `setCloudflareBase` zelf; `stop` zet hem terug.
 */
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { setCloudflareBase } from "../lib/cloudflare";

export interface FakeCfRecord {
  id: string;
  zone: string;
  type: string;
  name: string;
  content?: string;
  priority?: number;
  proxied?: boolean;
  data?: { priority?: number; weight?: number; port?: number; target?: string };
}

export interface FakeCloudflare {
  records: FakeCfRecord[];
  /** Aantal schrijfacties (POST/PUT/DELETE). */
  writes: () => number;
  /** Zet het volgende verzoek op een fout (Cloudflare onbereikbaar). */
  failNext: (n?: number) => void;
  stop: () => Promise<void>;
}

export async function startFakeCloudflare(token: string): Promise<FakeCloudflare> {
  const records: FakeCfRecord[] = [];
  let next = 1;
  let writes = 0;
  let fail = 0;
  const server: Server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : undefined;
    const send = (status: number, j: unknown) => res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(j));
    if (fail > 0) {
      fail--;
      return send(500, { success: false, errors: [{ code: 10000, message: "fake outage" }], result: null });
    }
    if (req.headers.authorization !== `Bearer ${token}`) return send(403, { success: false, errors: [{ code: 9109, message: "Invalid access token" }], result: null });
    const u = new URL(req.url!, "http://x");
    const m = /^\/zones\/([\w-]+)\/dns_records(?:\/([\w-]+))?$/.exec(u.pathname);
    if (!m) return send(404, { success: false, errors: [{ code: 7003, message: "no route" }], result: null });
    const [, z, rid] = m;
    if (req.method === "GET")
      return send(200, { success: true, result: records.filter((r) => r.zone === z && r.name === u.searchParams.get("name") && (!u.searchParams.get("type") || r.type === u.searchParams.get("type"))) });
    writes++;
    if (req.method === "POST") {
      const r: FakeCfRecord = { id: `r${next++}`, zone: z!, ...body };
      records.push(r);
      return send(200, { success: true, result: r });
    }
    const i = records.findIndex((r) => r.id === rid && r.zone === z);
    if (i < 0) return send(404, { success: false, errors: [{ code: 81044, message: "Record does not exist." }], result: null });
    if (req.method === "DELETE") records.splice(i, 1);
    if (req.method === "PUT") records[i] = { id: rid!, zone: z!, ...body };
    return send(200, { success: true, result: { id: rid } });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  setCloudflareBase(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
  return {
    records,
    writes: () => writes,
    failNext: (n = 1) => void (fail = n),
    stop: async () => {
      setCloudflareBase(null);
      await new Promise<void>((r) => server.close(() => r()));
    },
  };
}
