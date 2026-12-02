/**
 * Controles van het node-domein voor de join-wizard, de node-pagina en join.sh (GET /api/join/checks).
 *
 * Praktijkprobleem: een node achter Nginx Proxy Manager bleef op "Certificaat" hangen omdat de proxy host in NPM naar
 * de verkeerde poort stuurde en de DNS nog niet klopte. Het panel kijkt daarom van buitenaf, zoals Let's Encrypt en
 * bezoekers dat doen:
 * - dns / dns6: A (en AAAA) van het node-domein bij de publieke resolvers 1.1.1.1 en 8.8.8.8 (mail/check-resolvers.ts,
 *   nooit de systeemresolver) tegen het IP dat join.sh meldde (of dat van de relay-node);
 * - http / https: `http(s)://<fqdn>/.well-known/panel-node/<nonce>`. Alleen de daemon van déze node kent het node-token
 *   en antwoordt met HMAC-SHA256(token, "panel-node:"+nonce) (daemon/internal/api/nodecheck.go). Zo zie je of DNS,
 *   port-forward, NPM of relay en Caddy samen bij de goede daemon uitkomen;
 * - npm: wat de daemon over NPM meldt (NPM_CADDY_ADDR en waar de proxy hosts naartoe sturen, conflicten, SSL).
 *
 * De logica (`runChecks`) is puur met injecteerbare resolver en fetch (tests: join-checks.test.ts); `nodeReachability`
 * vult de invoer uit de database en cachet 5 s per node.
 */
import type { NodeCheck, NodeReachability } from "@panel/api";
import { createHmac, randomBytes } from "node:crypto";
import { eq } from "drizzle-orm";
import { getDb, schema } from "./db";
import { getEnv } from "./env";
import { decrypt } from "./lib/crypto";
import { isCloudflareIp } from "./lib/dns";
import { publicResolvers, type ResolverAnswer } from "./mail/check-resolvers";

type NodeRow = typeof schema.nodes.$inferSelect;
type HttpMode = NodeReachability["httpMode"];

export const NODE_CHECK_PATH = "/.well-known/panel-node/";
/** Standaard NPM_CADDY_ADDR (deploy/docker-compose.node.yml). */
export const DEFAULT_NPM_CADDY_ADDR = "172.17.0.1:8081";

export interface CheckInput {
  fqdn: string;
  expectedIp: string | null;
  expectedIp6: string | null;
  /** Waarschuwen voor een AAAA-record als er geen IPv6 bekend is (niet voor de lokale node: daar kent het panel hem niet). */
  strictAaaa?: boolean;
  httpMode: HttpMode;
  /** Caddy op 80/443 (of NPM/relay ervoor); uit = alleen https op publicPort. */
  supportsDomains: boolean;
  publicPort: number;
  /** Node-token voor het bewijs; null = alleen kijken wie er antwoordt. */
  token: string | null;
  npm: {
    configured: boolean;
    report: { state: string; error: string | null; caddyAddr: string | null; forward: string | null; conflicts: string[]; hosts: Array<{ host: string; ssl: string; error: string | null }> } | null;
  } | null;
  only?: "dns";
}

export interface CheckDeps {
  addr(name: string, v6: boolean): Promise<ResolverAnswer[]>;
  fetch: typeof fetch;
  nonce?: () => string;
  timeoutMs?: number;
}

export const nodeCheckProof = (token: string, nonce: string) => createHmac("sha256", token).update(`panel-node:${nonce}`).digest("hex");

const portOf = (addr: string | null | undefined) => (addr ? (/:(\d{1,5})$/.exec(addr)?.[1] ?? null) : null);
const uniq = (xs: string[]) => [...new Set(xs.map((x) => x.toLowerCase()))].sort();

function check(id: NodeCheck["id"], status: NodeCheck["status"], code: string, params: Record<string, string>, detail: string): NodeCheck {
  return { id, status, code, params, detail };
}

// ---------- DNS ----------

async function dnsCheck(i: CheckInput, d: CheckDeps, v6: boolean): Promise<NodeCheck | null> {
  const id = v6 ? "dns6" : "dns";
  const type = v6 ? "AAAA" : "A";
  const expected = v6 ? i.expectedIp6?.toLowerCase() ?? null : i.expectedIp;
  const answers = await d.addr(i.fqdn, v6);
  const okAnswers = answers.filter((a) => !a.error);
  const found = uniq(okAnswers.flatMap((a) => a.values));
  const p = { fqdn: i.fqdn, type, expected: expected ?? "", found: found.join(", ") };
  if (v6 && !expected) {
    // Geen IPv6 bekend: alleen waarschuwen als er toch een AAAA-record is (Let's Encrypt en bezoekers met IPv6 gaan daarheen).
    if (!found.length || i.strictAaaa === false) return null;
    return check(id, "warn", "dns6_unexpected", p, `${i.fqdn} has an AAAA record (${p.found}), but the panel knows no IPv6 address of this node. Let's Encrypt and visitors with IPv6 use it: remove it, or make sure that address reaches this node.`);
  }
  if (!okAnswers.length) {
    const errs = answers.map((a) => `${a.server}: ${a.error}`).join("; ");
    return check(id, "warn", "dns_error", { ...p, error: errs }, `The public resolvers did not answer for ${i.fqdn} (${errs}).`);
  }
  if (!expected) {
    if (!found.length) return check(id, "fail", "dns_missing_unknown", p, `${i.fqdn} has no ${type} record yet. The IP address appears as soon as the join script runs on the node.`);
    return check(id, "warn", "dns_ip_unknown", p, `${i.fqdn} points to ${p.found}; the panel does not know the node's IP address yet (it appears when the join script runs).`);
  }
  const relay = i.httpMode === "relay" ? " (the relay node: HTTP(S) of this node runs through it)" : "";
  if (!found.length) return check(id, "fail", "dns_missing", p, `${i.fqdn} has no ${type} record at 1.1.1.1/8.8.8.8. Create: ${i.fqdn} ${type} ${expected}${relay} (DNS only, not proxied).`);
  if (found.some((ip) => isCloudflareIp(ip))) return check(id, "fail", "dns_cloudflare_proxy", p, `${i.fqdn} points to Cloudflare (${p.found}): switch the proxy (orange cloud) off; it must point to ${expected} directly.`);
  const all = okAnswers.every((a) => a.values.map((x) => x.toLowerCase()).includes(expected));
  if (all && found.length === 1) return check(id, "ok", "dns_ok", p, `${i.fqdn} ${type} ${expected} (1.1.1.1 and 8.8.8.8).`);
  if (all) return check(id, "warn", "dns_extra", p, `${i.fqdn} points to ${p.found}: besides ${expected} there are other addresses. Remove the others, or some requests (and Let's Encrypt) go to another machine.`);
  if (okAnswers.some((a) => a.values.map((x) => x.toLowerCase()).includes(expected))) {
    const per = okAnswers.map((a) => `${a.server}: ${a.values.join(", ") || "none"}`).join(" / ");
    return check(id, "warn", "dns_propagating", { ...p, answers: per }, `Not every public resolver sees ${expected} yet (${per}): the change is still propagating; wait for the TTL of the old record.`);
  }
  return check(id, "fail", "dns_wrong", p, `${i.fqdn} points to ${p.found}, but must point to ${expected}${relay}. Change the ${type} record.`);
}

// ---------- HTTP(S) ----------

type Probe =
  | { kind: "proof"; ok: boolean }
  | { kind: "redirect"; location: string }
  | { kind: "status"; status: number; server: string }
  | { kind: "tls"; error: string }
  | { kind: "unreachable"; error: string };

function errText(e: unknown): { tls: boolean; text: string } {
  const err = e as { name?: string; message?: string; cause?: { code?: string; message?: string } };
  if (err?.name === "TimeoutError" || err?.name === "AbortError") return { tls: false, text: "timeout" };
  const code = err?.cause?.code ?? "";
  const msg = err?.cause?.message ?? err?.message ?? String(e);
  const tls = /CERT|TLS|SSL|SELF_SIGNED|UNABLE_TO_|EPROTO|altname/i.test(`${code} ${msg}`);
  return { tls, text: code && !msg.includes(code) ? `${code}: ${msg}` : msg };
}

async function probe(url: string, token: string | null, nonce: string, d: CheckDeps): Promise<Probe> {
  let res: Response;
  try {
    res = await d.fetch(url, { redirect: "manual", signal: AbortSignal.timeout(d.timeoutMs ?? 8000), headers: { "user-agent": "panel-node-check" }, cache: "no-store" });
  } catch (e) {
    const x = errText(e);
    return x.tls ? { kind: "tls", error: x.text } : { kind: "unreachable", error: x.text };
  }
  const server = res.headers.get("server") ?? "";
  if (res.status >= 300 && res.status < 400) {
    await res.body?.cancel().catch(() => {});
    return { kind: "redirect", location: res.headers.get("location") ?? "" };
  }
  if (res.status === 200) {
    const body = (await res.json().catch(() => null)) as { service?: unknown; proof?: unknown } | null;
    if (body?.service === "panel-daemon" && typeof body.proof === "string") return { kind: "proof", ok: !token || body.proof === nodeCheckProof(token, nonce) };
    return { kind: "status", status: 200, server };
  }
  await res.body?.cancel().catch(() => {});
  return { kind: "status", status: res.status, server };
}

/** Waar NPM naartoe moet sturen: NPM_CADDY_ADDR van de node, anders de bekende forward, anders de standaard. */
function npmTarget(i: CheckInput): { addr: string; port: string; known: boolean } {
  const r = i.npm?.report;
  const addr = r?.caddyAddr || r?.forward || null;
  return { addr: addr ?? DEFAULT_NPM_CADDY_ADDR, port: portOf(addr) ?? portOf(DEFAULT_NPM_CADDY_ADDR)!, known: !!addr };
}

function npmNotForwarded(i: CheckInput, id: "http" | "https", status: number, server: string): NodeCheck {
  const t = npmTarget(i);
  const p = { fqdn: i.fqdn, target: t.addr, port: t.port, status: String(status), server };
  const where = t.known ? "" : " (NPM_CADDY_ADDR in /etc/panel/panel.env on the node; default 172.17.0.1:8081)";
  if (status >= 502 && status <= 504)
    return check(id, "fail", "npm_not_forwarded", p, `NPM does not forward ${i.fqdn} to ${t.addr}${where}: NPM gets no answer from its forward target (HTTP ${status}). In NPM, set the forward port of the proxy host ${i.fqdn} to ${t.port} (forward host ${t.addr.replace(/:\d+$/, "")}).`);
  return check(id, "fail", "npm_no_proxy_host", p, `NPM answers for ${i.fqdn} with HTTP ${status}${server ? ` (${server})` : ""}, not this node: NPM has no working proxy host for ${i.fqdn} to ${t.addr}${where}. Create it, or set its forward port to ${t.port}.`);
}

function httpResult(i: CheckInput, pr: Probe, scheme: "http" | "https", port: number): NodeCheck {
  const id = scheme;
  const label = scheme === "http" ? "port 80" : `port ${port}`;
  const p: Record<string, string> = { fqdn: i.fqdn, port: String(port) };
  const via = i.httpMode === "npm" ? "Nginx Proxy Manager" : i.httpMode === "relay" ? "the relay node" : "this node";
  switch (pr.kind) {
    case "proof":
      return pr.ok
        ? check(id, "ok", `${scheme}_ok`, p, `${scheme}://${i.fqdn}${scheme === "https" && port !== 443 ? `:${port}` : ""} reaches the daemon of this node${scheme === "https" ? " with a valid certificate" : ""}.`)
        : check(id, "fail", `${scheme}_wrong_node`, p, `${scheme}://${i.fqdn} reaches a panel daemon, but not the one of this node: the DNS record or a forward points to another node.`);
    case "redirect":
      if (scheme === "http" && pr.location.startsWith(`https://${i.fqdn}`)) return check(id, "ok", "http_redirect", { ...p, location: pr.location }, `http://${i.fqdn} answers with a redirect to https (${via}).`);
      return check(id, "fail", `${scheme}_redirect_other`, { ...p, location: pr.location }, `${scheme}://${i.fqdn} redirects to ${pr.location || "an unknown location"} instead of reaching this node.`);
    case "tls":
      return check(id, "fail", "https_cert", { ...p, error: pr.error }, `No valid certificate for ${i.fqdn} yet (${pr.error}). ${i.httpMode === "npm" ? "NPM" : "Caddy"} requests it from Let's Encrypt once DNS points here and port 80 reaches ${i.httpMode === "npm" ? "NPM" : "Caddy"}; that can take a few minutes.`);
    case "unreachable":
      return check(id, "fail", `${scheme}_unreachable`, { ...p, error: pr.error }, `The panel cannot reach ${scheme}://${i.fqdn}${scheme === "https" && port !== 443 ? `:${port}` : ""} (${pr.error}). Open ${label}/tcp in the firewall of ${via} and at your provider, and check the port forward.`);
    case "status":
      if (i.httpMode === "npm") return npmNotForwarded(i, id, pr.status, pr.server);
      if (pr.status >= 502 && pr.status <= 504)
        return check(id, "fail", `${scheme}_bad_gateway`, { ...p, status: String(pr.status), server: pr.server }, `${scheme}://${i.fqdn} gives HTTP ${pr.status}: a proxy in front of the node cannot reach it (is the daemon running? systemctl status panel-daemon).`);
      return check(id, "fail", `${scheme}_other`, { ...p, status: String(pr.status), server: pr.server }, `Something else answers on ${label} for ${i.fqdn} (HTTP ${pr.status}${pr.server ? `, ${pr.server}` : ""}): another web server, or a port forward to another machine.`);
  }
}

// ---------- NPM (wat de daemon meldt) ----------

function npmCheck(i: CheckInput): NodeCheck {
  const r = i.npm?.report;
  const t = npmTarget(i);
  const p: Record<string, string> = { fqdn: i.fqdn, target: t.addr, port: t.port };
  if (!i.npm?.configured) return check("npm", "warn", "npm_not_configured", p, `Set the NPM login in Admin > Nodes > this node > Nginx Proxy Manager; the daemon then creates the proxy host ${i.fqdn} -> ${t.addr} in NPM.`);
  if (!r) return check("npm", "skip", "npm_no_report", p, "The node has not reported on Nginx Proxy Manager yet (is the daemon running in HTTP_MODE=npm?).");
  if (r.state !== "ok") return check("npm", "fail", "npm_state", { ...p, state: r.state, error: r.error ?? "" }, `The daemon cannot manage NPM: ${r.state}${r.error ? ` (${r.error})` : ""}.`);
  const fp = portOf(r.forward);
  if (r.caddyAddr && fp && fp !== portOf(r.caddyAddr))
    return check("npm", "fail", "npm_forward_mismatch", { ...p, forward: r.forward ?? "", caddyAddr: r.caddyAddr }, `The proxy hosts in NPM forward to ${r.forward}, but Caddy on the node listens on ${r.caddyAddr}. Empty the forward port in Admin > Nodes > this node > Nginx Proxy Manager, or set it to ${portOf(r.caddyAddr)}.`);
  if (r.conflicts.map((x) => x.toLowerCase()).includes(i.fqdn))
    return check("npm", "fail", "npm_conflict", p, `NPM already has a proxy host for ${i.fqdn} that the panel does not manage; the panel leaves it alone. Delete it in NPM (the daemon then creates its own), or set its forward to ${t.addr}.`);
  const h = r.hosts.find((x) => x.host.toLowerCase() === i.fqdn);
  if (!h) return check("npm", "warn", "npm_host_pending", p, `The daemon has not created the proxy host ${i.fqdn} in NPM yet (within a minute).`);
  if (h.ssl === "dns_wrong" || h.ssl === "failed") return check("npm", "warn", "npm_ssl", { ...p, ssl: h.ssl, error: h.error ?? "" }, `NPM could not get a certificate for ${i.fqdn} (${h.ssl}${h.error ? `: ${h.error}` : ""}).`);
  return check("npm", "ok", "npm_ok", { ...p, forward: r.forward ?? t.addr }, `NPM forwards ${i.fqdn} to ${r.forward ?? t.addr} (certificate: ${h.ssl}).`);
}

// ---------- samen ----------

export async function runChecks(i: CheckInput, d: CheckDeps): Promise<{ ok: boolean; checks: NodeCheck[] }> {
  const fqdn = i.fqdn.toLowerCase();
  const inp = { ...i, fqdn };
  const checks: NodeCheck[] = [];
  const [a, aaaa] = await Promise.all([dnsCheck(inp, d, false), dnsCheck(inp, d, true)]);
  if (a) checks.push(a);
  if (aaaa) checks.push(aaaa);
  if (i.only !== "dns") {
    const nonce = d.nonce?.() ?? randomBytes(18).toString("base64url");
    const path = `${NODE_CHECK_PATH}${nonce}`;
    if (i.supportsDomains) {
      const [h, s] = await Promise.all([probe(`http://${fqdn}${path}`, i.token, nonce, d), probe(`https://${fqdn}${path}`, i.token, nonce, d)]);
      const http = httpResult(inp, h, "http", 80);
      checks.push(http);
      let https = httpResult(inp, s, "https", 443);
      // Zelfde NPM-fout op http en https: één keer melden. Certificaat nog niet klaar terwijl http werkt = bezig.
      if (https.code === http.code && http.code.startsWith("npm_")) https = { ...https, status: "skip", detail: "See http." };
      else if (https.code === "https_cert" && http.status === "ok") https = { ...https, status: "warn" };
      checks.push(https);
    } else {
      checks.push(httpResult(inp, await probe(`https://${fqdn}:${i.publicPort}${path}`, i.token, nonce, d), "https", i.publicPort));
    }
    if (i.httpMode === "npm") checks.push(npmCheck(inp));
  }
  return { ok: checks.every((c) => c.status === "ok" || c.status === "skip"), checks };
}

/** Tekstvorm voor join.sh: `<OK|WARN|FAIL|SKIP> <id>: <uitleg>`. */
export const checksText = (checks: NodeCheck[]) => checks.map((c) => `${c.status.toUpperCase()} ${c.id}: ${c.detail.replace(/\s+/g, " ")}`).join("\n") + "\n";

// ---------- invoer uit de database ----------

let deps: CheckDeps = { addr: publicResolvers.addr, fetch: (...a) => fetch(...a) };
/** Alleen voor tests. */
export function setCheckDeps(d: Partial<CheckDeps> | null): void {
  deps = d ? { ...deps, ...d } : { addr: publicResolvers.addr, fetch: (...a) => fetch(...a) };
  cache.clear();
}

export const httpModeOf = (n: Pick<NodeRow, "httpRelayNodeId" | "npmSettings" | "npmStatus">): HttpMode =>
  n.httpRelayNodeId ? "relay" : n.npmSettings || n.npmStatus?.httpMode === "npm" ? "npm" : "direct";

/** IPv6 van de node als die bekend is: door join.sh gemeld, of van zijn nameserver-rij. */
export async function nodeIpv6(n: NodeRow): Promise<string | null> {
  if (n.httpRelayNodeId) return null;
  if (n.joinOptions?.ipv6) return n.joinOptions.ipv6;
  const [ns] = await getDb().select({ ipv6: schema.dnsNameservers.ipv6 }).from(schema.dnsNameservers).where(eq(schema.dnsNameservers.nodeId, n.id));
  return ns?.ipv6 ?? null;
}

const cache = new Map<string, { at: number; out: NodeReachability }>();

export async function nodeReachability(n: NodeRow, o: { fresh?: boolean; only?: "dns" } = {}): Promise<NodeReachability> {
  const key = `${n.id}:${o.only ?? "all"}`;
  const hit = cache.get(key);
  // Ook met fresh hooguit één echte controle per 5 s per node (knop, join.sh en de wizard tegelijk).
  if (hit && Date.now() - hit.at < 5000) return hit.out;
  if (hit && !o.fresh && Date.now() - hit.at < 20_000) return hit.out;
  const { expectedNodeIp } = await import("./join");
  const env = getEnv();
  const r = n.npmStatus;
  const input: CheckInput = {
    fqdn: n.fqdn,
    expectedIp: await expectedNodeIp(n),
    expectedIp6: n.isLocal ? null : await nodeIpv6(n),
    strictAaaa: !n.isLocal,
    httpMode: httpModeOf(n),
    supportsDomains: n.supportsDomains,
    publicPort: n.publicPort,
    token: n.isLocal ? env.NODE_TOKEN : n.tokenEnc ? decrypt(n.tokenEnc) : null,
    npm: { configured: !!n.npmSettings, report: r ? { state: r.state, error: r.error, caddyAddr: r.caddyAddr ?? null, forward: r.forward ?? null, conflicts: r.conflicts, hosts: r.hosts } : null },
    only: o.only,
  };
  const res = await runChecks(input, deps);
  const out: NodeReachability = { fqdn: n.fqdn, httpMode: input.httpMode, expectedIp: input.expectedIp, ok: res.ok, checks: res.checks, checkedAt: new Date() };
  cache.set(key, { at: Date.now(), out });
  if (cache.size > 500) cache.delete(cache.keys().next().value!);
  return out;
}
