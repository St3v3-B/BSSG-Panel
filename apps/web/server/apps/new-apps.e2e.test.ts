/**
 * DokuWiki, Shaarli, MyBB and Matomo for real: download + digest from GitHub, then run on the PHP image with the template's
 * startup the way the daemon does (uid 1000, read-only rootfs) with a throw-away MariaDB.
 * Opt-in: APPS_E2E=1 TEST_AGENT=apps pnpm --filter @panel/web vitest run server/apps/new-apps.e2e
 */
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmodSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseTemplate } from "@panel/api";
import { afterAll, describe, expect, it } from "vitest";
import { AGENT } from "../test/docker-pg";
import { appById } from "./catalog";
import { install } from "./engine";
import { localTarget } from "./local-target";

const run = process.env.APPS_E2E ? describe : describe.skip;
const inst = `${AGENT}-newapps-${process.pid}-${randomBytes(3).toString("hex")}`;
const labels = ["--label", "panel.test=true", "--label", `panel.instance=${inst}`];
const docker = (...a: string[]) => execFileSync("docker", a, { encoding: "utf8", timeout: 600_000, stdio: ["ignore", "pipe", "pipe"] }).trim();
const parsed = parseTemplate(readFileSync(join(__dirname, "../../../../templates/web/php-8.3.yaml"), "utf8"));
if (!parsed.ok) throw new Error(parsed.errors.join("; "));
const tpl = parsed.spec;
const expand = (s: string, vars: Record<string, string>) => s.replace(/\{\{([A-Z0-9_]+)\}\}/g, (_, k) => vars[k] ?? "");
const vols: string[] = [];

async function site(id: string) {
  const vol = mkdtempSync(join(tmpdir(), `app-${id}-`));
  vols.push(vol);
  chmodSync(vol, 0o755);
  const vars: Record<string, string> = { SERVER_MEMORY: "512", TZ: "Europe/Amsterdam" };
  for (const v of tpl.variables) vars[v.key] = v.default;
  const env = Object.entries({ HOME: "/home/container", ...vars }).flatMap(([k, v]) => ["-e", `${k}=${v}`]);
  docker("run", "--rm", "--user", "0:0", ...labels, ...env, "-v", `${vol}:/home/container`, "-w", "/home/container", "--entrypoint", "/bin/sh", tpl.install!.image, "-c", tpl.install!.script);
  const out = await install({
    def: appById(id)!, target: localTarget(vol), replaceExisting: false, siteName: "Mijn */ 'site'", domains: ["app.panel.test"],
    admin: { username: "Boss", email: "boss@panel.test" }, tmpName: ".panel-app-1", step: () => {},
    provisionDb: async () => ({ db: { host: "panel-mariadb", port: 3306, name: "s1", user: "u1", password: "pw" }, rollback: async () => {} }),
  });
  execFileSync("chown", ["-R", "1000:1000", vol]);
  const name = `${inst}-${id}`;
  docker("run", "-d", "--name", name, "--user", "1000:1000", "--read-only", "--tmpfs", "/tmp:rw,exec,nosuid,nodev,size=256m,mode=1777", "--cap-drop", "ALL", ...labels, ...env, "-v", `${vol}:/home/container`, "-w", "/home/container", "-p", "127.0.0.1::8080", "--entrypoint", "/bin/sh", tpl.image, "-c", expand(tpl.startup, vars));
  const base = `http://127.0.0.1:${docker("port", name, "8080/tcp").split("\n")[0]!.split(":").pop()}`;
  for (let i = 0; i < 120 && !/PHP-FPM and nginx ready/.test(docker("logs", name)); i++) await new Promise((r) => setTimeout(r, 500));
  return { vol, out, base };
}
const basic = (u: string, p: string) => ({ authorization: `Basic ${Buffer.from(`${u}:${p}`).toString("base64")}` });
/** Cookies of `r` over the ones in `old` (same name: the new value wins; deleted ones go). */
const jar = (r: Response, old = "") => {
  const m = new Map(old.split("; ").filter(Boolean).map((c) => [c.slice(0, c.indexOf("=")), c]));
  for (const c of r.headers.getSetCookie().map((x) => x.split(";")[0]!)) {
    if (c.endsWith("=deleted")) m.delete(c.slice(0, c.indexOf("=")));
    else m.set(c.slice(0, c.indexOf("=")), c);
  }
  return [...m.values()].join("; ");
};

run("new one-click apps (Docker)", () => {
  afterAll(() => {
    const ids = docker("ps", "-aq", "--filter", "label=panel.test=true", "--filter", `label=panel.instance=${inst}`).split("\n").filter(Boolean);
    if (ids.length) docker("rm", "-f", "-v", ...ids);
    for (const v of vols) rmSync(v, { recursive: true, force: true });
  });

  it("DokuWiki: configured, login works, internals private", async () => {
    const { out, base } = await site("dokuwiki");
    expect(out.version).toMatch(/^\d{4}-/);
    const page = await fetch(`${base}/doku.php?do=login`);
    const html = await page.text();
    expect(page.status, html.slice(0, 500)).toBe(200);
    expect(html).not.toContain("do=register");
    const tok = /name="sectok" value="([^"]*)"/.exec(html)?.[1] ?? "";
    const login = async (p: string) => {
      const r = await fetch(`${base}/doku.php`, { method: "POST", redirect: "manual", headers: { cookie: jar(page), "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ sectok: tok, id: "start", do: "login", u: "boss", p }) });
      return (await fetch(`${base}/doku.php?do=admin`, { headers: { cookie: jar(r, jar(page)) } })).text();
    };
    expect(await login(out.adminPassword!)).toContain("do=logout");
    expect(await login("wrong")).not.toContain("do=logout");
    for (const p of ["/conf/users.auth.php", "/data/pages/wiki/welcome.txt"]) expect((await fetch(base + p)).status).toBe(403);
    expect((await fetch(`${base}/install.php`)).status).toBe(404);
  }, 600_000);

  it("Shaarli: configured, login works, internals private", async () => {
    const { out, base } = await site("shaarli");
    const page = await fetch(`${base}/login`);
    const html = await page.text();
    expect(page.status, html.slice(0, 500)).toBe(200);
    expect(html).not.toContain("setlogin");
    const tok = /name="token" value="([^"]*)"/.exec(html)?.[1] ?? "";
    const r = await fetch(`${base}/login`, { method: "POST", redirect: "manual", headers: { cookie: jar(page), "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ login: "Boss", password: out.adminPassword!, token: tok }) });
    expect(r.status).toBe(302);
    expect((await fetch(`${base}/admin/tools`, { redirect: "manual", headers: { cookie: jar(r, jar(page)) } })).status).toBe(200);
    expect((await fetch(`${base}/admin/tools`, { redirect: "manual" })).status).not.toBe(200);
    expect((await fetch(`${base}/data/config.json.php`)).status).toBe(403);
  }, 600_000);

  it.each(["mybb", "matomo"])("%s: the wizard is only reachable with the generated account", async (id) => {
    const { vol, out, base } = await site(id);
    const url = base + (id === "mybb" ? "/install/index.php" : "/index.php");
    expect((await fetch(url)).status).toBe(401);
    expect((await fetch(url, { headers: basic("Boss", "x") })).status).toBe(401);
    const r = await fetch(url, { headers: basic("Boss", out.adminPassword!) });
    const html = await r.text();
    expect(r.status, html.slice(0, 800)).toBe(200);
    expect(html).toMatch(id === "mybb" ? /MyBB Installation/i : /Matomo/);
    expect(html).not.toMatch(/Fatal error/);
    if (id === "mybb") expect(readdirSync(join(vol, "public/install")).filter((f) => /^setup-[0-9a-f]{32}\.php$/.test(f))).toHaveLength(1);
    else expect((await fetch(`${base}/config/global.ini.php`)).status).toBe(403);
  }, 600_000);
});
