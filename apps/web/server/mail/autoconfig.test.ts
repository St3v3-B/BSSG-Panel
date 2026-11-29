/**
 * Mail-autoconfig: XML-antwoorden (Thunderbird, Outlook, Apple), alleen voor actieve, geverifieerde domeinen, veilig
 * parsen, begrensde body, proxy-herschrijvingen en de sync van de domeinset naar de daemon.
 */
import { eq } from "drizzle-orm";
import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it } from "vitest";
import { getDb, schema } from "../db";
import { authProxy } from "../proxy";
import { useHarness } from "../test/harness";
import {
  autoconfigHostDomain,
  autoconfigTarget,
  clearAutoconfigCache,
  handleAutodiscover,
  handleMobileconfig,
  handleThunderbird,
  MAX_AUTODISCOVER_BODY,
  normEmail,
  parseAutodiscoverRequest,
  resetAutoconfigSync,
  stableUuid,
  syncAutoconfig,
  thunderbirdXml,
} from "./autoconfig";

const MAIL = "mail.panel.test";
const h = useHarness({ env: { MAIL_HOSTNAME: MAIL } });

const OUTLOOK_REQ = (email: string, schemaUrl = "http://schemas.microsoft.com/exchange/autodiscover/outlook/responseschema/2006a") =>
  `<?xml version="1.0" encoding="utf-8"?>
<Autodiscover xmlns="http://schemas.microsoft.com/exchange/autodiscover/outlook/requestschema/2006">
  <Request>
    <EMailAddress>${email}</EMailAddress>
    <AcceptableResponseSchema>${schemaUrl}</AcceptableResponseSchema>
  </Request>
</Autodiscover>`;

const POINTS = { autoconfig: { status: "ok", actual: ["mail.panel.test"] }, autodiscover: { status: "missing", actual: [] } };

async function seed() {
  const db = getDb();
  await db.delete(schema.mailDomains);
  await db.insert(schema.mailDomains).values([
    { domain: "klant.test", verifiedAt: new Date(), dnsLastCheck: POINTS },
    { domain: "nieuw.test", verifiedAt: null, verifyToken: "x", dnsLastCheck: POINTS },
    { domain: "uit.test", verifiedAt: new Date(), active: false, dnsLastCheck: POINTS },
    // Geverifieerd, maar autoconfig./autodiscover. wijzen (nog) niet hierheen: wel antwoorden via MAIL_HOSTNAME, geen route.
    { domain: "zonder.test", verifiedAt: new Date(), dnsLastCheck: { autoconfig: { status: "missing", actual: [] } } },
  ]);
  clearAutoconfigCache();
}

describe("pure functies", () => {
  it("e-mailadres en hostnaam", () => {
    expect(normEmail(" Jan@Klant.Test ")).toEqual({ email: "jan@klant.test", domain: "klant.test" });
    for (const bad of ["", "jan", "@klant.test", "jan@", "jan@klant", "a..b@klant.test", "jan@kl ant.test", "<x>@klant.test", `${"a".repeat(65)}@klant.test`]) expect(normEmail(bad), bad).toBeNull();
    const env = { PANEL_DOMAIN: "panel.test", NODE_DOMAIN: "node1.test", MAIL_HOSTNAME: MAIL };
    expect(autoconfigHostDomain("autoconfig.klant.test", env)).toBe("klant.test");
    expect(autoconfigHostDomain("AUTODISCOVER.klant.test:443", env)).toBe("klant.test");
    expect(autoconfigHostDomain("www.klant.test", env)).toBeNull();
    expect(autoconfigHostDomain("panel.test", env)).toBeNull();
    expect(autoconfigHostDomain("autoconfig.panel.test", { ...env, PANEL_DOMAIN: "autoconfig.panel.test" })).toBeNull();
    expect(autoconfigTarget("/mail/config-v1.1.xml")).toBe("/api/mail-autoconfig/config");
    expect(autoconfigTarget("/.well-known/autoconfig/mail/config-v1.1.xml")).toBe("/api/mail-autoconfig/config");
    expect(autoconfigTarget("/Autodiscover/Autodiscover.xml")).toBe("/api/mail-autoconfig/autodiscover");
    expect(autoconfigTarget("/autodiscover/autodiscover.xml")).toBe("/api/mail-autoconfig/autodiscover");
    expect(autoconfigTarget("/")).toBeNull();
    expect(stableUuid("a")).toMatch(/^[0-9A-F]{8}-[0-9A-F]{4}-4[0-9A-F]{3}-[89AB][0-9A-F]{3}-[0-9A-F]{12}$/);
    expect(stableUuid("a")).toBe(stableUuid("a"));
  });

  it("Thunderbird-XML: IMAP 993 SSL, SMTP 465 SSL en 587 STARTTLS, gebruikersnaam het volledige adres", () => {
    const x = thunderbirdXml("klant.test", MAIL);
    expect(x).toContain("<domain>klant.test</domain>");
    expect(x).toMatch(/<incomingServer type="imap">\s*<hostname>mail\.panel\.test<\/hostname>\s*<port>993<\/port>\s*<socketType>SSL<\/socketType>/);
    expect(x).toMatch(/<port>465<\/port>\s*<socketType>SSL<\/socketType>/);
    expect(x).toMatch(/<port>587<\/port>\s*<socketType>STARTTLS<\/socketType>/);
    expect(x.match(/<username>%EMAILADDRESS%<\/username>/g)).toHaveLength(3);
  });

  it("autodiscover-vraag veilig parsen", () => {
    expect(parseAutodiscoverRequest(OUTLOOK_REQ("jan@klant.test"))).toBe("jan@klant.test");
    // Met namespace-prefix en zonder schema.
    expect(parseAutodiscoverRequest(`<a:Autodiscover xmlns:a="x"><a:Request><a:EMailAddress>jan@klant.test</a:EMailAddress></a:Request></a:Autodiscover>`)).toBe("jan@klant.test");
    // ActiveSync (mobilesync) bieden we niet.
    expect(parseAutodiscoverRequest(OUTLOOK_REQ("jan@klant.test", "http://schemas.microsoft.com/exchange/autodiscover/mobilesync/responseschema/2006"))).toBeNull();
    // Entiteiten, DOCTYPE, CDATA: geweigerd.
    expect(parseAutodiscoverRequest(`<?xml version="1.0"?><!DOCTYPE a [<!ENTITY x SYSTEM "file:///etc/passwd">]><Autodiscover><Request><EMailAddress>&x;</EMailAddress></Request></Autodiscover>`)).toBeNull();
    expect(parseAutodiscoverRequest(`<Autodiscover><Request><EMailAddress><![CDATA[jan@klant.test]]></EMailAddress></Request></Autodiscover>`)).toBeNull();
    expect(parseAutodiscoverRequest(`<Autodiscover><Request><EMailAddress>jan&amp;@klant.test</EMailAddress></Request></Autodiscover>`)).toBeNull();
    expect(parseAutodiscoverRequest("geen xml")).toBeNull();
    expect(parseAutodiscoverRequest("x".repeat(MAX_AUTODISCOVER_BODY + 1))).toBeNull();
  });
});

describe("handlers (echte database)", () => {
  beforeEach(seed);

  it("Thunderbird: alleen bestaande, actieve, geverifieerde domeinen; onbekend lekt niets", async () => {
    const ok = await handleThunderbird(new Request("http://autoconfig.klant.test/mail/config-v1.1.xml?emailaddress=jan%40klant.test", { headers: { host: "autoconfig.klant.test" } }));
    expect(ok.status).toBe(200);
    expect(ok.headers.get("content-type")).toContain("application/xml");
    expect(await ok.text()).toContain("<hostname>mail.panel.test</hostname>");
    // Zonder emailaddress: domein uit de hostnaam.
    expect((await handleThunderbird(new Request("http://autoconfig.klant.test/mail/config-v1.1.xml", { headers: { host: "autoconfig.klant.test" } }))).status).toBe(200);
    // Zonder route (DNS wijst nog niet hierheen) wel via MAIL_HOSTNAME.
    expect((await handleThunderbird(new Request(`http://${MAIL}/.well-known/autoconfig/mail/config-v1.1.xml?emailaddress=a@zonder.test`, { headers: { host: MAIL } }))).status).toBe(200);
    // Op MAIL_HOSTNAME (well-known) met emailaddress.
    expect((await handleThunderbird(new Request(`http://${MAIL}/.well-known/autoconfig/mail/config-v1.1.xml?emailaddress=jan@klant.test`, { headers: { host: MAIL } }))).status).toBe(200);
    const bodies = new Set<string>();
    for (const q of ["jan@nieuw.test", "jan@uit.test", "jan@onbekend.test", "kapot"]) {
      const r = await handleThunderbird(new Request(`http://${MAIL}/.well-known/autoconfig/mail/config-v1.1.xml?emailaddress=${encodeURIComponent(q)}`, { headers: { host: MAIL } }));
      expect(r.status, q).toBe(404);
      bodies.add(await r.text());
    }
    expect(bodies.size).toBe(1);
    expect((await handleThunderbird(new Request(`http://${MAIL}/.well-known/autoconfig/mail/config-v1.1.xml`, { headers: { host: MAIL } }))).status).toBe(404);
  });

  it("Outlook: POX-antwoord met IMAP/SMTP; onbekend en ongeldig krijgen hetzelfde foutantwoord; body begrensd", async () => {
    const post = (body: string, headers: Record<string, string> = {}) =>
      handleAutodiscover(new Request("http://autodiscover.klant.test/autodiscover/autodiscover.xml", { method: "POST", body, headers: { host: "autodiscover.klant.test", "content-type": "text/xml", ...headers } }));
    const ok = await post(OUTLOOK_REQ("Jan@Klant.test"));
    const x = await ok.text();
    expect(ok.status).toBe(200);
    expect(x).toContain("<LoginName>jan@klant.test</LoginName>");
    expect(x).toMatch(/<Type>IMAP<\/Type>\s*<Server>mail\.panel\.test<\/Server>\s*<Port>993<\/Port>/);
    expect(x).toMatch(/<Type>SMTP<\/Type>\s*<Server>mail\.panel\.test<\/Server>\s*<Port>465<\/Port>/);
    expect(x).toMatch(/<Port>587<\/Port>[\s\S]*<Encryption>TLS<\/Encryption>/);

    const strip = (s: string) => s.replace(/Time="[^"]*"/, "");
    const errs = new Set<string>();
    for (const b of [OUTLOOK_REQ("jan@nieuw.test"), OUTLOOK_REQ("jan@uit.test"), OUTLOOK_REQ("jan@onbekend.test"), "<x/>", `<!DOCTYPE x><Autodiscover/>`]) {
      const r = await post(b);
      expect(r.status).toBe(200);
      const t = await r.text();
      expect(t).toContain("<ErrorCode>600</ErrorCode>");
      expect(t).not.toMatch(/nieuw|uit\.test|onbekend|mail\.panel\.test/);
      errs.add(strip(t));
    }
    expect(errs.size).toBe(1);
    expect((await post(OUTLOOK_REQ("jan@klant.test") + " ".repeat(MAX_AUTODISCOVER_BODY))).status).toBe(413);
    // Ook als de content-length liegt (stream zonder lengte).
    const big = new ReadableStream({
      start(c) {
        for (let i = 0; i < 40; i++) c.enqueue(new TextEncoder().encode("x".repeat(1024)));
        c.close();
      },
    });
    const r = await handleAutodiscover(new Request("http://autodiscover.klant.test/autodiscover/autodiscover.xml", { method: "POST", body: big, duplex: "half", headers: { host: "autodiscover.klant.test" } } as RequestInit));
    expect(r.status).toBe(413);
  });

  it("Apple: profiel zonder wachtwoord, alleen voor geverifieerde domeinen", async () => {
    const r = await handleMobileconfig(new Request("http://panel.test/api/mail-autoconfig/mobileconfig?email=jan@klant.test"));
    expect(r.status).toBe(200);
    expect(r.headers.get("content-type")).toBe("application/x-apple-aspen-config");
    expect(r.headers.get("content-disposition")).toContain('filename="jan_klant.test.mobileconfig"');
    const x = await r.text();
    expect(x).toContain("<string>com.apple.mail.managed</string>");
    expect(x).toContain("<key>IncomingMailServerPortNumber</key><integer>993</integer>");
    expect(x).not.toMatch(/Password<\/key><string>/);
    for (const q of ["jan@nieuw.test", "jan@onbekend.test", "", "x"]) expect((await handleMobileconfig(new Request(`http://panel.test/api/mail-autoconfig/mobileconfig?email=${q}`))).status, q).toBe(404);
  });

  it("zonder MAIL_HOSTNAME: 404", async () => {
    const prev = process.env.MAIL_HOSTNAME;
    const { resetEnv } = await import("../env");
    process.env.MAIL_HOSTNAME = "";
    resetEnv();
    try {
      expect((await handleThunderbird(new Request("http://autoconfig.klant.test/mail/config-v1.1.xml", { headers: { host: "autoconfig.klant.test" } }))).status).toBe(404);
    } finally {
      process.env.MAIL_HOSTNAME = prev;
      resetEnv();
    }
  });
});

describe("sync naar de daemon", () => {
  beforeEach(async () => {
    await seed();
    resetAutoconfigSync();
  });
  const puts = () => h.daemon.requests.filter((r) => r.method === "PUT" && r.path === "/api/mail/autoconfig");

  it("zet de actieve, geverifieerde domeinen; alleen opnieuw bij een wijziging of na een uur", async () => {
    h.daemon.override = (r) => (r.path === "/api/mail/autoconfig" ? { status: 204 } : undefined);
    const t = Date.now();
    expect(await syncAutoconfig(t)).toBe(true);
    expect(puts().at(-1)!.body).toEqual({ domains: ["klant.test"], mta_sts: [] });
    expect(await syncAutoconfig(t + 15_000)).toBe(false);
    await getDb().update(schema.mailDomains).set({ verifiedAt: new Date() }).where(eqDomain("nieuw.test"));
    expect(await syncAutoconfig(t + 30_000)).toBe(true);
    expect(puts().at(-1)!.body).toEqual({ domains: ["klant.test", "nieuw.test"], mta_sts: [] });
    // DNS van zonder.test wijst nu hierheen (autodiscover): erbij.
    await getDb().update(schema.mailDomains).set({ dnsLastCheck: { autodiscover: { status: "ok", actual: ["203.0.113.10"] } } }).where(eqDomain("zonder.test"));
    expect(await syncAutoconfig(t + 45_000)).toBe(true);
    expect(puts().at(-1)!.body).toEqual({ domains: ["klant.test", "nieuw.test", "zonder.test"], mta_sts: [] });
    expect(await syncAutoconfig(t + 45_000 + 3_600_000)).toBe(true);
    expect(puts()).toHaveLength(4);
  });

  it("daemon onbereikbaar: volgende tik opnieuw; daemon zonder mail (404): stil", async () => {
    let down = true;
    h.daemon.override = (r) => (r.path === "/api/mail/autoconfig" ? (down ? { status: 503, body: { error: "unavailable", message: "x" } } : { status: 204 }) : undefined);
    await expect(syncAutoconfig()).rejects.toThrow();
    down = false;
    expect(await syncAutoconfig()).toBe(true);
    resetAutoconfigSync();
    h.daemon.override = (r) => (r.path === "/api/mail/autoconfig" ? { status: 404, body: { error: "not_local", message: "x" } } : undefined);
    expect(await syncAutoconfig()).toBe(false);
  });
});

describe("proxy", () => {
  const req = (host: string, path: string, site?: string) => new NextRequest(`http://${host}${path}`, { headers: { host, ...(site ? { "x-panel-site": site } : {}) } });
  const rewriteOf = (r: Response) => {
    const v = r.headers.get("x-middleware-rewrite");
    return v ? new URL(v).pathname + new URL(v).search : null;
  };

  it("autoconfig.<domein>: alleen de autoconfig-paden, rest 404", () => {
    expect(rewriteOf(authProxy(req("autoconfig.klant.test", "/mail/config-v1.1.xml?emailaddress=a%40klant.test")))).toBe("/api/mail-autoconfig/config?emailaddress=a%40klant.test");
    expect(rewriteOf(authProxy(req("autodiscover.klant.test", "/Autodiscover/Autodiscover.xml")))).toBe("/api/mail-autoconfig/autodiscover");
    for (const p of ["/", "/login", "/api/trpc/auth.me", "/api/remote/jwt-key", "/webmail", "/api/mail-autoconfig/config", "/favicon.ico"]) expect(authProxy(req("autoconfig.klant.test", p)).status, p).toBe(404);
  });

  it("mail-domein: autoconfig-paden gaan voor de webmail", () => {
    expect(rewriteOf(authProxy(req(MAIL, "/.well-known/autoconfig/mail/config-v1.1.xml?emailaddress=a@klant.test", "webmail")))).toBe("/api/mail-autoconfig/config?emailaddress=a@klant.test");
    expect(rewriteOf(authProxy(req(MAIL, "/autodiscover/autodiscover.xml", "webmail")))).toBe("/api/mail-autoconfig/autodiscover");
    expect(rewriteOf(authProxy(req(MAIL, "/apple/mail.mobileconfig?email=a@klant.test", "webmail")))).toBe("/api/mail-autoconfig/mobileconfig?email=a@klant.test");
    expect(rewriteOf(authProxy(req(MAIL, "/inbox", "webmail")))).toBe("/webmail/inbox");
  });

  it("panel-domein ongemoeid", () => {
    expect(authProxy(req("panel.test", "/autodiscover/autodiscover.xml")).status).not.toBe(404);
    expect(rewriteOf(authProxy(req("panel.test", "/autodiscover/autodiscover.xml")))).toBeNull();
  });
});

const eqDomain = (d: string) => eq(schema.mailDomains.domain, d);
