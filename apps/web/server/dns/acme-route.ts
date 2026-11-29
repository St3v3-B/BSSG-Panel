/** Route handler voor /api/remote/acme-dns/... (de beperkte PowerDNS-API voor Caddy; zie acme.ts). */
import { ensureBooted } from "../boot";
import { limitPerIp } from "../http-limits";
import { handleAcmeDns } from "./acme";
import { PdnsError, PdnsUnreachableError } from "./pdns";

const json = (status: number, body?: unknown) =>
  status === 204 ? new Response(null, { status }) : new Response(JSON.stringify(body ?? {}), { status, headers: { "content-type": "application/json" } });

export async function acmeDnsRoute(req: Request): Promise<Response> {
  try {
    await ensureBooted();
    const url = new URL(req.url);
    const path = url.pathname.replace(/^.*\/api\/remote\/acme-dns/, "");
    let body: unknown = undefined;
    if (req.method === "PATCH") {
      const text = await req.text();
      if (text.length > 16_384) return json(413, { error: "too large" });
      try {
        body = JSON.parse(text);
      } catch {
        return json(400, { error: "invalid JSON" });
      }
    }
    const r = await handleAcmeDns(req.method, path, url.searchParams, req.headers.get("x-api-key"), body);
    if (r.status === 401) {
      // Alleen ongeldige tokens tellen per IP (raden).
      const limited = await limitPerIp(req, "acme-dns-bad-token", 30);
      if (limited) return limited;
    }
    return json(r.status, r.body);
  } catch (e) {
    if (e instanceof PdnsUnreachableError) return json(503, { error: "DNS server unreachable" });
    if (e instanceof PdnsError) return json(e.status === 422 ? 422 : 502, { error: e.message });
    console.error("[acme-dns]", e);
    return json(500, { error: "internal" });
  }
}
