/** Routering panel ↔ webmail in server/proxy.ts (en de matcher in apps/web/proxy.ts). */
import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { config } from "../../proxy";
import { authProxy } from "../proxy";

const MAIL = "mail.panel.test";

function req(path: string, o: { host?: string; site?: string | null; cookie?: string } = {}): NextRequest {
  const host = o.host ?? MAIL;
  const headers: Record<string, string> = { host };
  if (o.site !== null) headers["x-panel-site"] = o.site ?? "webmail";
  if (o.cookie) headers.cookie = o.cookie;
  return new NextRequest(`http://${host}${path}`, { headers });
}
const rewriteOf = (r: Response) => {
  const v = r.headers.get("x-middleware-rewrite");
  return v ? new URL(v).pathname + new URL(v).search : null;
};
const passes = (r: Response) => r.headers.get("x-middleware-next") === "1";

beforeEach(() => {
  vi.stubEnv("MAIL_HOSTNAME", MAIL);
  vi.stubEnv("PANEL_DOMAIN", "panel.test");
  vi.stubEnv("PANEL_MOCK", "");
  vi.stubEnv("WEBMAIL_DEV_HOST", "");
});
afterEach(() => vi.unstubAllEnvs());

describe("mail-domein (X-Panel-Site: webmail + Host = MAIL_HOSTNAME)", () => {
  it("pagina's worden herschreven naar /webmail", () => {
    expect(rewriteOf(authProxy(req("/")))).toBe("/webmail");
    expect(rewriteOf(authProxy(req("/inbox?x=1")))).toBe("/webmail/inbox?x=1");
    // Een panelpagina bestaat hier niet: ze wordt een (onbekende) webmail-pagina, nooit het panel.
    expect(rewriteOf(authProxy(req("/admin")))).toBe("/webmail/admin");
    expect(rewriteOf(authProxy(req("/login")))).toBe("/webmail/login");
    expect(rewriteOf(authProxy(req("/manifest.webmanifest")))).toBe("/webmail/manifest.webmanifest");
  });

  it("toegestaan: /webmail/**, /api/webmail/**, /_next/**, statische bestanden", () => {
    for (const p of ["/webmail", "/webmail/inbox", "/api/webmail/trpc/auth.me", "/api/webmail/attachments/upload", "/_next/static/chunks/a.js", "/favicon.ico", "/brand/icon-192.png"]) {
      const r = authProxy(req(p));
      expect(passes(r) && !rewriteOf(r), p).toBe(true);
    }
  });

  it("panel-API's en andere /api: 404", () => {
    for (const p of ["/api/trpc/auth.me", "/api/remote/jwt-key", "/api/auth/discord/login", "/api/auth/test/login", "/api", "/api/pma/exchange"]) expect(authProxy(req(p)).status, p).toBe(404);
  });

  it("header met een ander Host (panel-domein) telt niet als webmail", () => {
    const r = authProxy(req("/webmail", { host: "panel.test" }));
    expect(r.status).toBe(404);
    expect(authProxy(req("/api/webmail/trpc/auth.me", { host: "panel.test" })).status).toBe(404);
    // Andere headerwaarde: geen webmail.
    expect(authProxy(req("/webmail", { site: "panel" })).status).toBe(404);
  });

  it("zonder MAIL_HOSTNAME is er geen webmail", () => {
    vi.stubEnv("MAIL_HOSTNAME", "");
    expect(authProxy(req("/webmail")).status).toBe(404);
  });
});

describe("panel-domein", () => {
  it("/webmail en /api/webmail zonder header: 404", () => {
    for (const p of ["/webmail", "/webmail/inbox", "/api/webmail/trpc/auth.me", "/api/webmail/image-proxy"]) expect(authProxy(req(p, { host: "panel.test", site: null })).status, p).toBe(404);
    // Ook op het mail-domein zonder header (Caddy zet hem altijd; zonder is het niet via de mail-site gekomen).
    expect(authProxy(req("/webmail", { site: null })).status).toBe(404);
  });

  it("gewone panelroutes blijven werken", () => {
    expect(authProxy(req("/api/trpc/auth.me", { host: "panel.test", site: null })).status).not.toBe(404);
    const r = authProxy(req("/servers", { host: "panel.test", site: null }));
    expect(r.status).toBe(307);
    expect(r.headers.get("location")).toContain("/login");
    expect(passes(authProxy(req("/servers", { host: "panel.test", site: null, cookie: "panel_session=x" })))).toBe(true);
    expect(authProxy(req("/webmailer", { host: "panel.test", site: null, cookie: "panel_session=x" })).status).not.toBe(404);
  });

  it("PANEL_MOCK opent /webmail alleen buiten productie", () => {
    vi.stubEnv("PANEL_MOCK", "1");
    expect(passes(authProxy(req("/webmail", { host: "localhost", site: null })))).toBe(true);
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("PANEL_DOMAIN", "panel.example.com");
    expect(authProxy(req("/webmail", { host: "localhost", site: null })).status).toBe(404);
  });

  it("WEBMAIL_DEV_HOST telt als webmail (niet in productie)", () => {
    vi.stubEnv("WEBMAIL_DEV_HOST", "127.0.0.1");
    expect(rewriteOf(authProxy(req("/", { host: "127.0.0.1:3100", site: null })))).toBe("/webmail");
    expect(authProxy(req("/api/trpc/auth.me", { host: "127.0.0.1:3100", site: null })).status).toBe(404);
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("PANEL_DOMAIN", "panel.example.com");
    expect(rewriteOf(authProxy(req("/", { host: "127.0.0.1:3100", site: null })))).toBeNull();
  });
});

describe("matcher", () => {
  it("de proxy draait ook voor /api/trpc, /api/remote en /api/webmail", () => {
    const re = new RegExp(`^${config.matcher[0]!}$`);
    for (const p of ["/api/trpc/auth.me", "/api/remote/jwt-key", "/api/webmail/trpc/x", "/", "/favicon.ico"]) expect(re.test(p), p).toBe(true);
    for (const p of ["/_next/static/a.js", "/_next/image"]) expect(re.test(p), p).toBe(false);
  });
});
