// Diagnose van het node-domein (join-wizard / join.sh): pure logica met nep-resolver en nep-fetch.
import { describe, expect, it } from "vitest";
import { checksText, nodeCheckProof, runChecks, type CheckDeps, type CheckInput } from "./join-checks";
import type { ResolverAnswer } from "./mail/check-resolvers";

const NONCE = "nonce-0123456789abcdef";
const TOKEN = "t".repeat(40);
const FQDN = "node2.panel.test";

function resolver(a: Record<string, string[]>, aaaa: Record<string, string[]> = {}): CheckDeps["addr"] {
  return async (name, v6) => ["1.1.1.1", "8.8.8.8"].map((server): ResolverAnswer => ({ server, values: (v6 ? aaaa : a)[`${server}|${name}`] ?? (v6 ? aaaa : a)[name] ?? [], ttl: 300 }));
}

type Reply = { status: number; json?: unknown; headers?: Record<string, string> } | { error: Error };
function fetcher(replies: Record<string, Reply>): CheckDeps["fetch"] {
  return (async (url: string | URL | Request) => {
    const u = new URL(String(url));
    const r = replies[`${u.protocol}//${u.host}`];
    if (!r) throw Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNREFUSED", message: "connect ECONNREFUSED" } });
    if ("error" in r) throw r.error;
    return new Response(r.json === undefined ? "<html>x</html>" : JSON.stringify(r.json), { status: r.status, headers: { "content-type": r.json === undefined ? "text/html" : "application/json", ...(r.headers ?? {}) } });
  }) as CheckDeps["fetch"];
}
const proof = (token = TOKEN) => ({ status: 200, json: { service: "panel-daemon", proof: nodeCheckProof(token, NONCE) } });

const base: CheckInput = { fqdn: FQDN, expectedIp: "203.0.113.20", expectedIp6: null, httpMode: "direct", supportsDomains: true, publicPort: 443, token: TOKEN, npm: null };
const deps = (a: CheckDeps["addr"], f: CheckDeps["fetch"]): CheckDeps => ({ addr: a, fetch: f, nonce: () => NONCE });
const byId = (r: Awaited<ReturnType<typeof runChecks>>) => Object.fromEntries(r.checks.map((c) => [c.id, c]));

describe("join-checks", () => {
  it("alles goed: DNS klopt, http stuurt door naar https, https geeft het bewijs van deze node", async () => {
    const r = await runChecks(base, deps(resolver({ [FQDN]: ["203.0.113.20"] }), fetcher({ [`http://${FQDN}`]: { status: 308, headers: { location: `https://${FQDN}/.well-known/panel-node/${NONCE}` } }, [`https://${FQDN}`]: proof() })));
    expect(r.ok).toBe(true);
    expect(r.checks.map((c) => `${c.id}:${c.code}`)).toEqual(["dns:dns_ok", "http:http_redirect", "https:https_ok"]);
  });

  it("DNS: ontbreekt, wijst elders heen, nog niet overal, Cloudflare-proxy, IP onbekend", async () => {
    const f = fetcher({});
    const only = { ...base, only: "dns" as const };
    expect(byId(await runChecks(only, deps(resolver({}), f))).dns).toMatchObject({ status: "fail", code: "dns_missing" });
    const wrong = byId(await runChecks(only, deps(resolver({ [FQDN]: ["198.51.100.9"] }), f))).dns!;
    expect(wrong).toMatchObject({ status: "fail", code: "dns_wrong", params: { found: "198.51.100.9", expected: "203.0.113.20" } });
    expect(wrong.detail).toContain("must point to 203.0.113.20");
    expect(byId(await runChecks(only, deps(resolver({ [`1.1.1.1|${FQDN}`]: ["203.0.113.20"], [`8.8.8.8|${FQDN}`]: ["198.51.100.9"] }), f))).dns).toMatchObject({ status: "warn", code: "dns_propagating" });
    expect(byId(await runChecks(only, deps(resolver({ [FQDN]: ["104.16.1.1"] }), f))).dns).toMatchObject({ code: "dns_cloudflare_proxy" });
    expect(byId(await runChecks({ ...only, expectedIp: null }, deps(resolver({}), f))).dns).toMatchObject({ code: "dns_missing_unknown" });
    // only=dns: geen HTTP-verzoeken.
    expect((await runChecks(only, deps(resolver({ [FQDN]: ["203.0.113.20"] }), f))).checks.map((c) => c.id)).toEqual(["dns"]);
  });

  it("AAAA: onbekend IPv6 met een AAAA-record waarschuwt; bekend IPv6 wordt gecontroleerd", async () => {
    const f = fetcher({});
    const a = resolver({ [FQDN]: ["203.0.113.20"] }, { [FQDN]: ["2001:db8::9"] });
    expect(byId(await runChecks({ ...base, only: "dns" }, deps(a, f))).dns6).toMatchObject({ status: "warn", code: "dns6_unexpected" });
    expect(byId(await runChecks({ ...base, only: "dns", strictAaaa: false }, deps(a, f))).dns6).toBeUndefined();
    expect(byId(await runChecks({ ...base, only: "dns", expectedIp6: "2001:DB8::9" }, deps(a, f))).dns6).toMatchObject({ status: "ok", code: "dns_ok" });
  });

  it("NPM stuurt naar de verkeerde poort (502): concrete melding met de poort van NPM_CADDY_ADDR", async () => {
    const npm: CheckInput["npm"] = { configured: true, report: { state: "ok", error: null, caddyAddr: "172.17.0.1:8088", forward: "172.17.0.1:8088", conflicts: [], hosts: [{ host: FQDN, ssl: "pending", error: null }] } };
    const r = await runChecks({ ...base, httpMode: "npm", npm }, deps(resolver({ [FQDN]: ["203.0.113.20"] }), fetcher({ [`http://${FQDN}`]: { status: 502, headers: { server: "openresty" } }, [`https://${FQDN}`]: { status: 502 } })));
    const c = byId(r);
    expect(r.ok).toBe(false);
    expect(c.http).toMatchObject({ status: "fail", code: "npm_not_forwarded", params: { target: "172.17.0.1:8088", port: "8088" } });
    expect(c.http!.detail).toContain(`NPM does not forward ${FQDN} to 172.17.0.1:8088`);
    expect(c.http!.detail).toContain("set the forward port of the proxy host");
    expect(c.https).toMatchObject({ status: "skip" });
    expect(c.npm).toMatchObject({ status: "ok", code: "npm_ok" });
  });

  it("NPM: forward-poort in het panel wijkt af van NPM_CADDY_ADDR, en een eigen proxy host (conflict)", async () => {
    const f = fetcher({ [`http://${FQDN}`]: { status: 502 }, [`https://${FQDN}`]: { status: 502 } });
    const a = resolver({ [FQDN]: ["203.0.113.20"] });
    const report = { state: "ok", error: null, caddyAddr: "172.17.0.1:8088", forward: "172.17.0.1:8081", conflicts: [], hosts: [] };
    const mm = byId(await runChecks({ ...base, httpMode: "npm", npm: { configured: true, report } }, deps(a, f))).npm!;
    expect(mm).toMatchObject({ status: "fail", code: "npm_forward_mismatch", params: { forward: "172.17.0.1:8081", caddyAddr: "172.17.0.1:8088", port: "8088" } });
    const conflict = byId(await runChecks({ ...base, httpMode: "npm", npm: { configured: true, report: { ...report, forward: "172.17.0.1:8088", conflicts: [FQDN] } } }, deps(a, f))).npm!;
    expect(conflict).toMatchObject({ status: "fail", code: "npm_conflict" });
    // Zonder melding van de node: de standaard (8081) en een verwijzing naar NPM_CADDY_ADDR.
    const none = byId(await runChecks({ ...base, httpMode: "npm", npm: { configured: false, report: null } }, deps(a, f)));
    expect(none.http).toMatchObject({ code: "npm_not_forwarded", params: { port: "8081" } });
    expect(none.http!.detail).toContain("NPM_CADDY_ADDR");
    expect(none.npm).toMatchObject({ status: "warn", code: "npm_not_configured" });
    // NPM-standaardpagina (200, geen bewijs): geen proxy host.
    const page = byId(await runChecks({ ...base, httpMode: "npm", npm: { configured: true, report: { ...report, forward: "172.17.0.1:8088" } } }, deps(a, fetcher({ [`http://${FQDN}`]: { status: 200 }, [`https://${FQDN}`]: { status: 200 } }))));
    expect(page.http).toMatchObject({ code: "npm_no_proxy_host" });
  });

  it("verkeerde node, poort dicht, certificaat nog niet klaar, iets anders op poort 80", async () => {
    const a = resolver({ [FQDN]: ["203.0.113.20"] });
    const wrong = byId(await runChecks(base, deps(a, fetcher({ [`http://${FQDN}`]: proof("x".repeat(40)), [`https://${FQDN}`]: proof("x".repeat(40)) }))));
    expect(wrong.http).toMatchObject({ code: "http_wrong_node" });
    const closed = byId(await runChecks(base, deps(a, fetcher({}))));
    expect(closed.http).toMatchObject({ status: "fail", code: "http_unreachable", params: { error: expect.stringContaining("ECONNREFUSED") } });
    const tlsErr = Object.assign(new TypeError("fetch failed"), { cause: { code: "DEPTH_ZERO_SELF_SIGNED_CERT", message: "self-signed certificate" } });
    const cert = byId(await runChecks(base, deps(a, fetcher({ [`http://${FQDN}`]: proof(), [`https://${FQDN}`]: { error: tlsErr } }))));
    expect(cert.http).toMatchObject({ status: "ok", code: "http_ok" });
    expect(cert.https).toMatchObject({ status: "warn", code: "https_cert" });
    const other = byId(await runChecks(base, deps(a, fetcher({ [`http://${FQDN}`]: { status: 404, headers: { server: "Apache" } } }))));
    expect(other.http).toMatchObject({ code: "http_other", params: { status: "404", server: "Apache" } });
  });

  it("zonder domeinondersteuning alleen https op de publieke poort", async () => {
    const r = await runChecks({ ...base, supportsDomains: false, publicPort: 8443 }, deps(resolver({ [FQDN]: ["203.0.113.20"] }), fetcher({ [`https://${FQDN}:8443`]: proof() })));
    expect(r.checks.map((c) => `${c.id}:${c.code}`)).toEqual(["dns:dns_ok", "https:https_ok"]);
  });

  it("bewijs is gelijk aan dat van de daemon (nodecheck.go)", () => {
    expect(nodeCheckProof("tok", "abcdefghijklmnop0123")).toBe("4827899144dd820350cd6c101aa33d7e8c23dd3618cc69800ec68692663d6bd7");
  });

  it("tekstvorm voor join.sh", () => {
    expect(checksText([{ id: "dns", status: "fail", code: "dns_wrong", params: {}, detail: "a\nb" }])).toBe("FAIL dns: a b\n");
  });
});
