/** Hulpmiddelen voor de browsertests. Hergebruikt de API-helpers van de integratietest. */
import { test as base, expect, type BrowserContext, type Page } from "@playwright/test";
import { closeSync, existsSync, openSync, readFileSync, writeFileSync } from "node:fs";
import { adminLogin, client, env, login, waitFor } from "../integration/helpers";

export { expect };
export const USER = { id: "200000000000000010", name: "webbaas" };

const DAEMON_HTTP = () => env("IT_DAEMON_URL");
const NODE = () => env("NODE_DOMAIN");

/**
 * De browser kan `wss://node1.test` / `https://node1.test` niet bereiken (dat is Caddy in
 * productie). We leiden die verzoeken naar de echte daemon op 127.0.0.1; de daemon blijft echt.
 */
export async function routeDaemon(page: Page) {
  await page.routeWebSocket(new RegExp(`^wss?://${NODE()}/`), (ws) => {
    const url = ws.url().replace(/^wss?:\/\/[^/]+/, DAEMON_HTTP().replace(/^http/, "ws"));
    const up = new WebSocket(url);
    const queue: Array<string | Buffer> = [];
    up.addEventListener("open", () => queue.splice(0).forEach((m) => up.send(m)));
    up.addEventListener("message", (e) => ws.send(typeof e.data === "string" ? e.data : Buffer.from(e.data as ArrayBuffer)));
    // Daemon onbereikbaar (bv. herstart): een mislukte handshake geeft alleen "error"; de pagina moet dan een close zien.
    up.addEventListener("error", () => ws.close({ code: 1011, reason: "upstream unreachable" }));
    up.addEventListener("close", (e) => ws.close({ code: e.code === 1005 ? 1000 : [1000, 1001, 1002, 1003, 1007, 1008, 1009, 1010, 1011].includes(e.code) || (e.code >= 3000 && e.code <= 4999) ? e.code : 1011, reason: e.reason }));
    ws.onMessage((m) => (up.readyState === WebSocket.OPEN ? up.send(m) : queue.push(m)));
    ws.onClose(() => up.close());
  });
  await page.route(new RegExp(`^https?://${NODE()}/`), async (route) => {
    const req = route.request();
    const cors = { "access-control-allow-origin": req.headers()["origin"] ?? "*", "access-control-allow-headers": "*", "access-control-allow-methods": "*" };
    if (req.method() === "OPTIONS") return route.fulfill({ status: 204, headers: cors });
    const res = await fetch(req.url().replace(/^https?:\/\/[^/]+/, DAEMON_HTTP()), {
      method: req.method(),
      headers: Object.fromEntries(Object.entries(req.headers()).filter(([k]) => !["host", "origin", "referer", "content-length"].includes(k))),
      body: req.postDataBuffer() ? new Uint8Array(req.postDataBuffer()!) : undefined,
    });
    const headers: Record<string, string> = { ...cors };
    res.headers.forEach((v, k) => { if (!["content-encoding", "transfer-encoding", "content-length"].includes(k)) headers[k] = v; });
    await route.fulfill({ status: res.status, headers, body: Buffer.from(await res.arrayBuffer()) });
  });
}

/** Zet de sessiecookie (uit de test-login) in de browsercontext. */
export async function setSession(context: BrowserContext, cookie: string) {
  const base = new URL(env("IT_PANEL_URL").replace("127.0.0.1", "localhost"));
  const cookies = cookie.split("; ").map((c) => {
    const i = c.indexOf("=");
    return { name: c.slice(0, i), value: c.slice(i + 1), url: base.origin };
  });
  await context.addCookies(cookies);
}

/**
 * De rondleiding bij het eerste gebruik zou over elke test heen vallen: markeer hem als gezien (ook toekomstige
 * stappen, versie 1000). 13-onboarding.spec.ts test de rondleiding zelf en zet hem daar weer terug.
 */
export async function skipTours(api: ReturnType<typeof client>, admin = false) {
  for (const tour of admin ? (["user", "admin"] as const) : (["user"] as const)) await api.account.saveTour.mutate({ tour, version: 1000, status: "skipped" });
}

export async function asUser(context: BrowserContext, discordId = USER.id, name = USER.name, opts: { tour?: boolean } = {}) {
  const s = await login(discordId, name);
  if (!opts.tour) await skipTours(s.api);
  await setSession(context, s.cookie);
  return s;
}

/**
 * Admin-sessie, één keer geverifieerd en daarna hergebruikt: een TOTP-code mag maar één keer
 * gebruikt worden en te veel pogingen geven TOO_MANY_ATTEMPTS, dus niet elke test opnieuw inloggen.
 */
export async function adminSession() {
  const f = `${env("IT_WORK")}/admin-cookie`;
  if (existsSync(f)) {
    const cookie = readFileSync(f, "utf8");
    const api = client({ cookie });
    const me = await api.auth.me.query().catch(() => null);
    if (me?.isAdmin && me.totpVerified) return { cookie, api };
  }
  const s = await adminLogin();
  writeFileSync(f, s.cookie);
  return s;
}

/** Admin: eigenaar met 2FA, in dezelfde sessie geverifieerd. */
export async function asAdmin(context: BrowserContext, opts: { tour?: boolean } = {}) {
  const s = await adminSession();
  if (!opts.tour) await skipTours(s.api, true);
  await setSession(context, s.cookie);
  return s;
}

/** Console-errors die geen applicatiefout zijn (bv. een bewust gestopte daemon in een reconnect-test). */
export const IGNORED_CONSOLE = [/WebSocket connection to/, /Failed to load resource/, /net::ERR_/];

export const test = base.extend<{ page: Page; pageErrors: string[]; consoleErrors: string[] }>({
  pageErrors: [async ({}, use) => { await use([]); }, { auto: false }],
  consoleErrors: [async ({}, use) => { await use([]); }, { auto: false }],
  page: async ({ page, pageErrors, consoleErrors }, use, info) => {
    const base0 = new URL(env("IT_PANEL_URL").replace("127.0.0.1", "localhost")).origin;
    // Elke onverwachte exception in de pagina laat de test falen.
    page.on("pageerror", (e) => pageErrors.push(`${e.name}: ${e.message}`));
    page.on("console", (m) => {
      if (m.type() === "error" && !IGNORED_CONSOLE.some((r) => r.test(m.text()))) consoleErrors.push(m.text());
    });
    const failed: string[] = [];
    page.on("requestfailed", (r) => failed.push(`${r.method()} ${r.url().slice(0, 150)} ${r.failure()?.errorText}`));
    page.on("response", (r) => { if (r.status() >= 400 && r.url().startsWith(base0)) failed.push(`${r.status()} ${r.url().slice(0, 150)}`); });
    await routeDaemon(page);
    // RAM- en schijfvelden hebben een GB|MB-schakelaar; de specs vullen MB in.
    // Alleen op echte pagina's: een iframe dat niet laadt (phpMyAdmin op /databases, buiten spec 11 niet aanwezig) is een
    // chrome-error-document, en daar gooit localStorage een SecurityError.
    await page.addInitScript(() => { if (location.protocol.startsWith("http")) localStorage.setItem("panel.sizeUnit", "MB"); });
    // Scripts, stijlen en leesverzoeken (GET) van de pagina haalt Node op, niet Chromium: anders breekt zo'n ERR_NETWORK_CHANGED
    // (zie hieronder) ook die af en blijft de pagina half geladen. maxRetries: opnieuw bij ECONNRESET (het panel sloot net een
    // hergebruikte verbinding); veilig, want GET wijzigt niets. Schrijfverzoeken gaan ongewijzigd via Chromium. Een echte fout
    // (status 400 of hoger, server weg) blijft een fout. /api/events (stream) loopt niet via deze route.
    await page.route((u) => u.href.startsWith(base0) && /^\/(_next\/static|api\/trpc)\//.test(u.pathname), async (route) => {
      if (route.request().method() !== "GET") return route.fallback();
      const response = await route.fetch({ timeout: 0, maxRedirects: 0, maxRetries: 3 }).catch((e: unknown) => {
        failed.push(`route.fetch ${String(e).slice(0, 200)}`);
        return null;
      });
      await (response ? route.fulfill({ response }) : route.abort()).catch(() => {}); // pagina al dicht
    });
    // Chromium breekt een navigatie af met ERR_NETWORK_CHANGED zodra Docker een interface aanmaakt (een
    // servercontainer die start, ook van andere agents op deze machine). Dat is geen fout van het panel: opnieuw.
    for (const k of ["goto", "reload"] as const) {
      const orig = page[k].bind(page) as (...a: unknown[]) => Promise<unknown>;
      (page as unknown as Record<string, unknown>)[k] = async (...a: unknown[]) => {
        for (let i = 0; ; i++) {
          try {
            return await orig(...a);
          } catch (e) {
            if (i >= 3 || !/ERR_NETWORK_CHANGED/.test(String(e))) throw e;
            await new Promise((r) => setTimeout(r, 500));
          }
        }
      };
    }
    await use(page);
    if (failed.length || consoleErrors.length || pageErrors.length) await info.attach("browser-problems.txt", { body: JSON.stringify({ failed, consoleErrors, pageErrors }, null, 1) });
    expect(pageErrors, "uncaught exceptions in the page").toEqual([]);
  },
});

// ---------- hulpmiddelen voor de feature-specs ----------
import { execFileSync, spawn } from "node:child_process";
import { createServer } from "node:net";

export async function freePorts(n: number): Promise<number[]> {
  const servers = await Promise.all(Array.from({ length: n }, () => new Promise<ReturnType<typeof createServer>>((res) => { const s = createServer(); s.listen(0, "127.0.0.1", () => res(s)); })));
  const ports = servers.map((s) => (s.address() as { port: number }).port);
  await Promise.all(servers.map((s) => new Promise((r) => s.close(r))));
  return ports;
}

/** Eigen S3 (rclone serve s3) met label panel.test + run-instance; ruimt run.sh op via het instance-label. */
export function startS3(): { endpoint: string; bucket: string; accessKey: string; secretKey: string; container: string } {
  const instance = env("PANEL_INSTANCE");
  const container = `qa-s3-${process.pid}-${Date.now() % 100000}`;
  execFileSync("docker", ["run", "-d", "--name", container, "--label", "panel.test=true", "--label", `panel.instance=${instance}`, "-p", "127.0.0.1::9000", "rclone/rclone:latest", "serve", "s3", "/data", "--addr", ":9000", "--auth-key", "AKQA,SKQA-secret-1"]);
  execFileSync("docker", ["exec", container, "mkdir", "-p", "/data/backups"]);
  const port = execFileSync("docker", ["port", container, "9000/tcp"]).toString().split("\n")[0]!.split(":").pop()!.trim();
  return { endpoint: `http://127.0.0.1:${port}`, bucket: "backups", accessKey: "AKQA", secretKey: "SKQA-secret-1", container };
}

/** Pid van de daemon van DEZE run (exact pad van het binaire bestand van deze run). */
export function daemonPids(): number[] {
  try {
    return execFileSync("pgrep", ["-x", "-f", env("IT_DAEMON_BIN")]).toString().split("\n").filter(Boolean).map(Number);
  } catch {
    return [];
  }
}

export async function restartDaemon(downMs = 0) {
  for (const pid of daemonPids()) process.kill(pid, "SIGTERM");
  const end = Date.now() + 20_000;
  while (daemonPids().length && Date.now() < end) await new Promise((r) => setTimeout(r, 200));
  if (downMs) await new Promise((r) => setTimeout(r, downMs));
  // Direct naar een bestand: na een mislukte test vervangt Playwright de worker, en een pipe daarheen zou de daemon met
  // SIGPIPE stoppen zodra hij iets logt.
  const log = openSync(`${env("IT_WORK")}/daemon-qa.log`, "a");
  const d = spawn(env("IT_DAEMON_BIN"), [], { env: process.env, stdio: ["ignore", log, log], detached: true });
  closeSync(log);
  d.unref();
  await waitFor("daemon", async () => (await fetch(`${env("IT_DAEMON_URL")}/api/system`, { headers: { authorization: `Bearer ${env("NODE_TOKEN")}` } })).ok, 40_000, 500);
}
