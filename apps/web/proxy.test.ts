// Security-review punt 7: CSP met nonce per request (proxy.ts) en de vaste headers (next.config.ts).
import { buildCustomRoute } from "next/dist/lib/build-custom-route";
import { NextRequest, NextResponse } from "next/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { headerRules } from "./next.config";
import { contentSecurityPolicy, newNonce, proxy, withCsp } from "./proxy";

const directive = (csp: string, name: string) => csp.split("; ").find((d) => d.startsWith(`${name} `)) ?? "";

/** De requestheaders die Next aan de render doorgeeft (zoals NextResponse.next({ request }) ze codeert). */
function forwarded(res: Response): Record<string, string> {
  const keys = (res.headers.get("x-middleware-override-headers") ?? "").split(",").filter(Boolean);
  return Object.fromEntries(keys.map((k) => [k, res.headers.get(`x-middleware-request-${k}`) ?? ""]));
}

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("contentSecurityPolicy", () => {
  it("scripts alleen met de nonce, geen 'unsafe-inline'", () => {
    const csp = contentSecurityPolicy("abc123==", false);
    expect(directive(csp, "script-src")).toBe("script-src 'self' 'nonce-abc123==' 'strict-dynamic'");
    expect(csp).not.toMatch(/script-src[^;]*'unsafe-inline'/);
    expect(csp).not.toContain("'unsafe-eval'");
    expect(csp).not.toContain(" ws:");
  });

  it("frame-ancestors none, phpMyAdmin/bijlagen same-origin, node-FQDN voor up-/downloads en websockets", () => {
    const csp = contentSecurityPolicy("n", false);
    expect(csp).toContain("frame-ancestors 'none'");
    expect(directive(csp, "frame-src")).toBe("frame-src 'self'");
    expect(directive(csp, "connect-src")).toBe("connect-src 'self' https: wss:");
    expect(directive(csp, "worker-src")).toBe("worker-src 'self' blob:");
    expect(csp).toContain("object-src 'none'");
    expect(csp).toContain("base-uri 'self'");
    // Monaco komt uit public/monaco: geen CDN.
    expect(csp).not.toContain("jsdelivr");
  });

  it("dev: unsafe-eval en ws: voor next dev", () => {
    const csp = contentSecurityPolicy("n", true);
    expect(directive(csp, "script-src")).toContain("'unsafe-eval'");
    expect(directive(csp, "connect-src")).toContain("ws:");
  });

  it("nonce: 128 bit, base64, elke keer anders", () => {
    const seen = new Set(Array.from({ length: 200 }, () => newNonce()));
    expect(seen.size).toBe(200);
    for (const n of seen) expect(n).toMatch(/^[A-Za-z0-9+/]{22}==$/);
  });
});

describe("withCsp", () => {
  const csp = contentSecurityPolicy("NONCE", false);

  it("next: CSP op het antwoord en als requestheader, plus x-nonce (zelfde codering als NextResponse.next({ request }))", () => {
    const req = new NextRequest("http://panel.test/servers", { headers: { cookie: "panel_session=x", accept: "text/html" } });
    const res = withCsp(req, NextResponse.next(), "NONCE", csp);
    expect(res.headers.get("content-security-policy")).toBe(csp);
    const h = new Headers(req.headers);
    h.set("content-security-policy", csp);
    h.set("x-nonce", "NONCE");
    const ref = NextResponse.next({ request: { headers: h } });
    expect(forwarded(res)).toEqual(forwarded(ref));
    expect(forwarded(res)).toMatchObject({ "x-nonce": "NONCE", "content-security-policy": csp, cookie: "panel_session=x" });
  });

  it("rewrite (webmail): rewrite blijft, nonce gaat mee", () => {
    const req = new NextRequest("http://mail.panel.test/");
    const res = withCsp(req, NextResponse.rewrite(new URL("/webmail", req.url)), "NONCE", csp);
    expect(res.headers.get("x-middleware-rewrite")).toBe("http://mail.panel.test/webmail");
    expect(forwarded(res)["x-nonce"]).toBe("NONCE");
  });

  it("bestaande requestheader-overrides van de inner proxy blijven", () => {
    const req = new NextRequest("http://panel.test/", { headers: { "x-a": "1" } });
    const inner = NextResponse.next({ request: { headers: new Headers({ "x-b": "2" }) } });
    expect(forwarded(withCsp(req, inner, "NONCE", csp))).toEqual({ "x-b": "2", "content-security-policy": csp, "x-nonce": "NONCE" });
  });

  it("redirect en 404: alleen de CSP-antwoordheader", () => {
    const req = new NextRequest("http://panel.test/servers");
    const redirect = withCsp(req, NextResponse.redirect(new URL("/login", req.url)), "NONCE", csp);
    expect(redirect.status).toBe(307);
    expect(redirect.headers.get("content-security-policy")).toBe(csp);
    expect(redirect.headers.get("x-middleware-override-headers")).toBeNull();
  });

  it("/api/*: ongemoeid (eigen CSP van routes, bv. webmail-bijlagen, blijft mogelijk)", () => {
    for (const path of ["/api/trpc/auth.me", "/api/webmail/attachments/download", "/api"]) {
      const res = withCsp(new NextRequest(`http://panel.test${path}`), NextResponse.next(), "NONCE", csp);
      expect(res.headers.get("content-security-policy")).toBeNull();
      expect(res.headers.get("x-middleware-override-headers")).toBeNull();
    }
  });
});

describe("proxy", () => {
  it("elke request een eigen nonce, gelijk in de CSP en in x-nonce", async () => {
    vi.stubEnv("PANEL_MOCK", "1");
    const a = await proxy(new NextRequest("http://panel.test/"));
    const b = await proxy(new NextRequest("http://panel.test/"));
    const nonceOf = (r: Response) => /'nonce-([^']+)'/.exec(r.headers.get("content-security-policy") ?? "")?.[1];
    expect(nonceOf(a)).toBeTruthy();
    expect(nonceOf(a)).not.toBe(nonceOf(b));
    expect(forwarded(a)["x-nonce"]).toBe(nonceOf(a));
    expect(forwarded(a)["content-security-policy"]).toBe(a.headers.get("content-security-policy"));
  });

  it("webmail op het mail-domein: herschreven én met nonce", async () => {
    vi.stubEnv("MAIL_HOSTNAME", "mail.panel.test");
    const res = await proxy(new NextRequest("http://mail.panel.test/", { headers: { host: "mail.panel.test", "x-panel-site": "webmail" } }));
    expect(res.headers.get("x-middleware-rewrite")).toMatch(/\/webmail$/);
    expect(forwarded(res)["x-nonce"]).toBeTruthy();
  });
});

describe("next.config headers()", () => {
  // Zoals Next de regels in routes-manifest.json zet (zelfde regex).
  const rules = headerRules.map((r) => ({ ...r, re: new RegExp(buildCustomRoute("header", r).regex) }));
  const headersFor = (path: string) => Object.fromEntries(rules.filter((r) => r.re.test(path)).flatMap((r) => r.headers.map((h) => [h.key, h.value])));

  it("pagina's: vaste headers, geen CSP (die zet proxy.ts met nonce)", () => {
    for (const path of ["/", "/servers/abc", "/databases", "/webmail", "/login"]) {
      const h = headersFor(path);
      expect(h).toMatchObject({ "X-Content-Type-Options": "nosniff", "X-Frame-Options": "DENY", "Referrer-Policy": "same-origin" });
      expect(h["Strict-Transport-Security"]).toMatch(/^max-age=31536000/);
      expect(h["Content-Security-Policy"]).toBeUndefined();
    }
  });

  it("/api/*: CSP zonder bronnen", () => {
    for (const path of ["/api/trpc/auth.me", "/api/remote/jwt-key", "/api/webmail/trpc/x", "/api/webmail/attachments/upload"]) {
      expect(headersFor(path)["Content-Security-Policy"]).toBe("default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'");
      expect(headersFor(path)["X-Frame-Options"]).toBe("DENY");
    }
  });

  it("webmail-bijlagen en afbeeldingsproxy houden hun eigen CSP/Referrer-Policy/framing", () => {
    for (const path of ["/api/webmail/attachments/download", "/api/webmail/image-proxy"]) {
      const h = headersFor(path);
      expect(h["Content-Security-Policy"]).toBeUndefined();
      expect(h["X-Frame-Options"]).toBeUndefined();
      expect(h["Referrer-Policy"]).toBeUndefined();
      expect(h["X-Content-Type-Options"]).toBe("nosniff");
    }
    expect(headersFor("/api/webmail/attachments/downloadx")["Content-Security-Policy"]).toBeDefined();
  });
});
