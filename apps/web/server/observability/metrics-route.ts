/**
 * GET /api/metrics (Prometheus-tekstformaat). Toegang:
 * - `Authorization: Bearer <token>` met het token uit Beheer > Monitoring (alleen de SHA-256 staat in settings), of
 * - zonder token "vanaf localhost": rechtstreeks op 127.0.0.1:3000 (Host localhost/127.0.0.1/[::1]) en zonder
 *   X-Forwarded-For/X-Real-IP/Forwarded. Via Caddy (of NPM) komt er altijd zo'n header mee, dus dat telt nooit als lokaal.
 * - Uit in Beheer → 404. Verkeerde tokens tellen per IP (429 na te veel pogingen).
 * `?node=<id>` geeft de metrics van die daemon (het panel haalt ze met het node-token op), zodat Prometheus geen
 * node-tokens hoeft te kennen.
 */
import { eq } from "drizzle-orm";
import { ensureBooted } from "../boot";
import { daemonFor } from "../daemon";
import { getDb, schema } from "../db";
import { limitPerIp } from "../http-limits";
import { safeEqual, sha256 } from "../lib/crypto";
import { getMetricsStored, prometheusText } from "./monitoring";

const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);

export function isLocalRequest(req: Request): boolean {
  if (req.headers.has("x-forwarded-for") || req.headers.has("x-real-ip") || req.headers.has("forwarded") || req.headers.has("x-forwarded-host")) return false;
  const host = (req.headers.get("host") ?? "").toLowerCase();
  const name = host.startsWith("[") ? host.slice(0, host.indexOf("]") + 1) : host.split(":")[0]!;
  return LOCAL_HOSTS.has(name);
}

const text = (status: number, body: string) => new Response(body, { status, headers: { "content-type": status === 200 ? "text/plain; version=0.0.4; charset=utf-8" : "text/plain; charset=utf-8", "cache-control": "no-store" } });

export async function metricsHandler(req: Request): Promise<Response> {
  try {
    await ensureBooted();
    const cfg = await getMetricsStored();
    if (!cfg.enabled) return text(404, "not found\n");
    const m = /^Bearer\s+(\S+)$/i.exec(req.headers.get("authorization") ?? "");
    let ok = false;
    if (m && cfg.tokenHash) ok = safeEqual(sha256(m[1]!), cfg.tokenHash);
    if (!ok && !m && cfg.allowLocal) ok = isLocalRequest(req);
    if (!ok) {
      if (m) {
        const limited = await limitPerIp(req, "metrics-bad-token", 30);
        if (limited) return limited;
      }
      return new Response("unauthorized\n", { status: 401, headers: { "www-authenticate": 'Bearer realm="metrics"', "content-type": "text/plain; charset=utf-8" } });
    }
    const nodeParam = new URL(req.url).searchParams.get("node");
    if (nodeParam !== null) {
      const id = Number(nodeParam);
      if (!Number.isInteger(id) || id <= 0) return text(400, "bad node\n");
      const [node] = await getDb().select().from(schema.nodes).where(eq(schema.nodes.id, id));
      if (!node) return text(404, "unknown node\n");
      try {
        return text(200, await daemonFor(node).metrics(10_000));
      } catch {
        return text(502, "node unreachable\n");
      }
    }
    return text(200, await prometheusText());
  } catch (e) {
    console.error("[metrics]", e);
    return text(500, "internal error\n");
  }
}
