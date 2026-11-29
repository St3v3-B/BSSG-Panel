/** Observability: metrics, monitoring, foutenoverzicht (schrappen, groeperen, melden) en uptime-checks (SSRF, drempel, statuspagina). */
import { createServer, type Server } from "node:http";
import { createServer as createTcpServer, type AddressInfo } from "node:net";
import { GET as metricsGet } from "@/app/api/metrics/route";
import { POST as nodeErrors } from "@/app/api/remote/node/errors/route";
import { POST as event } from "@/app/api/remote/servers/[uuid]/event/route";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { getDb, schema } from "./db";
import { delivery, flushNotify, resetNotify } from "./notify";
import { reportError } from "./observability/errors";
import { isLocalRequest } from "./observability/metrics-route";
import { history, resetMonitoring, sampleMonitoring, snapshot } from "./observability/monitoring";
import { probe, probeHooks } from "./observability/probe";
import { BUCKETS, observeProcedure, percentile, PromWriter, resetRegistry, takeWindow } from "./observability/registry";
import { causeOf, scrub } from "./observability/scrub";
import { ensureAutoChecks, resetUptime, runCheck, uptimeDeps, uptimeTick } from "./observability/uptime";
import { invalidateStatus } from "./status-pages";
import { OWNER, useHarness, type TestUser } from "./test/harness";

const h = useHarness();
let admin: TestUser, player: TestUser, stranger: TestUser;
let game = "", site = "";
let gameId = 0, siteId = 0, domainId = 0, allocId = 0;

const post = (path: string, body: unknown, token = h.env.NODE_TOKEN) =>
  new Request(`http://panel.test${path}`, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify(body) });
const adminInbox = async (ev: string) => {
  await flushNotify();
  return (await getDb().select().from(schema.notifications).where(eq(schema.notifications.userId, admin.id))).filter((n) => n.event === ev);
};

beforeAll(async () => {
  delivery.inline = true;
  admin = await h.user({ discordId: OWNER, name: "eigenaar", admin: true, totp: true });
  player = await h.user({ discordId: "293000000000000001", name: "speler" });
  stranger = await h.user({ discordId: "293000000000000002", name: "vreemde" });
  const limits = { cpuPct: 100, ramMb: 512, swapMb: 0, diskMb: 1024 };
  allocId = await h.allocation(36001, "203.0.113.60");
  const g = await admin.api.admin.servers.create({ name: "Spel", ownerId: player.id, nodeId: h.localNodeId, templateId: await h.templateId("testgame"), limits, allocationIds: [allocId], variables: {}, startOnInstall: false });
  const s = await admin.api.admin.servers.create({ name: "Site", ownerId: player.id, nodeId: h.localNodeId, templateId: await h.templateId("testweb"), limits, allocationIds: [], variables: {}, startOnInstall: false });
  game = g.uuid;
  site = s.uuid;
  const db = getDb();
  gameId = (await db.select().from(schema.servers).where(eq(schema.servers.uuid, game)))[0]!.id;
  siteId = (await db.select().from(schema.servers).where(eq(schema.servers.uuid, site)))[0]!.id;
  const [d] = await db.insert(schema.domains).values({ serverId: siteId, hostname: "shop.panel.test", verifiedAt: new Date() }).returning();
  domainId = d!.id;
});
beforeEach(async () => {
  resetNotify();
  resetUptime();
  await getDb().delete(schema.notifications);
});

// ---------- schrappen ----------

describe("persoonsgegevens en geheimen uit foutteksten", () => {
  it("scrub haalt e-mail, IP's, tokens, wachtwoorden, webhooks en sleutels weg", () => {
    const raw = [
      "user jan@voorbeeld.nl from 198.51.100.7 and [2001:db8::1]:443",
      "postgres://admin:hunter2@db.internal:5432/x",
      "Authorization: Bearer abcdefghijklmnopqrstuvwxyz123456",
      "password=Geheim123 token: 'xyz' api_key=AKIA1234567890",
      "https://discord.com/api/webhooks/123456789012345678/abcDEF-ghi",
      "eyJhbGciOiJFZERTQSJ9.eyJzdWIiOiIxMjMifQ.c2lnbmF0dXJl",
      "AGE-SECRET-KEY-1QQQQQQQQQQQQQQQQQQQQQQQQQQQQQ",
      "discord 200000000000000001 sha 3f1c2a9b8d7e6f50415263748596a7b8c9d0e1f2a3b4c5d6",
    ].join("\n");
    const out = scrub(raw);
    for (const secret of ["jan@voorbeeld.nl", "198.51.100.7", "2001:db8::1", "hunter2", "abcdefghijklmnopqrstuvwxyz123456", "Geheim123", "AKIA1234567890", "abcDEF-ghi", "eyJhbGci", "AGE-SECRET-KEY", "200000000000000001", "3f1c2a9b8d7e"]) expect(out).not.toContain(secret);
    expect(out).toContain("[email]");
    expect(out).toContain("[ip]");
    expect(out).toContain("[redacted]");
    // Gewone tekst blijft leesbaar.
    expect(scrub("exit code 137 at 12:30:45")).toBe("exit code 137 at 12:30:45");
  });

  it("oorzaak: uuid's, getallen en hosts genormaliseerd", () => {
    expect(causeOf("panel-0b7c2d1e-1111-4222-8333-444455556666: exit 1")).toBe(causeOf("panel-1b7c2d1e-1111-4222-8333-444455556667: exit 2"));
    expect(causeOf("dial tcp shop.panel.test:443: refused")).toBe(causeOf("dial tcp blog.panel.test:443: refused"));
    expect(causeOf("disk full")).not.toBe(causeOf("permission denied"));
  });
});

// ---------- registry ----------

describe("metrics per procedure", () => {
  it("tellers, histogram en venster", () => {
    resetRegistry();
    observeProcedure("servers.list", 12, null);
    observeProcedure("servers.list", 600, "INTERNAL_SERVER_ERROR");
    observeProcedure("servers.get", 2, "NOT_FOUND");
    const w = takeWindow();
    expect(w).toMatchObject({ requests: 3, errors: 1 });
    expect(takeWindow().requests).toBe(0);
    expect(percentile([1, 2, 3, 4, 100], 0.95)).toBe(100);
    const pw = new PromWriter();
    pw.gauge("x", "h", 1, { a: 'q"' });
    expect(pw.toString()).toBe('# HELP x h\n# TYPE x gauge\nx{a="q\\""} 1\n');
    expect(BUCKETS[0]).toBe(0.01);
  });
});

// ---------- /api/metrics ----------

describe("/api/metrics", () => {
  const req = (o: { host?: string; token?: string; xff?: boolean; node?: number } = {}) =>
    new Request(`http://${o.host ?? "127.0.0.1:3000"}/api/metrics${o.node ? `?node=${o.node}` : ""}`, {
      headers: { host: o.host ?? "127.0.0.1:3000", ...(o.token ? { authorization: `Bearer ${o.token}` } : {}), ...(o.xff ? { "x-forwarded-for": "198.51.100.9" } : {}) },
    });

  it("localhost zonder token; via een proxy of andere host niet; token; uit = 404", async () => {
    expect(isLocalRequest(req())).toBe(true);
    expect(isLocalRequest(req({ host: "[::1]:3000" }))).toBe(true);
    expect(isLocalRequest(req({ xff: true }))).toBe(false);
    expect(isLocalRequest(req({ host: "panel.test" }))).toBe(false);

    const r = await metricsGet(req());
    expect(r.status).toBe(200);
    expect(r.headers.get("content-type")).toContain("version=0.0.4");
    const body = await r.text();
    for (const k of ["panel_up 1", "panel_active_sessions", 'panel_servers{status="offline"}', 'panel_node_online{node="', "panel_outbox_pending", "panel_mail_quarantine", "panel_uptime_checks"]) expect(body).toContain(k);
    expect(body).not.toContain(player.discordId);
    expect((await metricsGet(req({ xff: true }))).status).toBe(401);
    expect((await metricsGet(req({ host: "panel.test" }))).status).toBe(401);

    // Niet-admin mag de instellingen niet zien.
    await expect(player.api.admin.monitoring.metricsSettings()).rejects.toMatchObject({ code: "FORBIDDEN" });
    const { token } = await admin.api.admin.monitoring.regenerateMetricsToken();
    expect(await admin.api.admin.monitoring.metricsSettings()).toMatchObject({ tokenSet: true, tokenHint: token.slice(0, 7), enabled: true });
    expect((await metricsGet(req({ host: "panel.test", xff: true, token }))).status).toBe(200);
    expect((await metricsGet(req({ host: "panel.test", xff: true, token: "fout" }))).status).toBe(401);
    // Lokaal uit: zonder token geweigerd.
    await admin.api.admin.monitoring.setMetricsSettings({ enabled: true, allowLocal: false });
    expect((await metricsGet(req())).status).toBe(401);
    // Daemon-metrics via het panel (nep-daemon kent /api/metrics niet → 502).
    expect([200, 502]).toContain((await metricsGet(req({ token, node: h.localNodeId }))).status);
    expect((await metricsGet(req({ token, node: 999999 }))).status).toBe(404);
    await admin.api.admin.monitoring.setMetricsSettings({ enabled: false, allowLocal: true });
    expect((await metricsGet(req({ token }))).status).toBe(404);
    const cleared = await admin.api.admin.monitoring.clearMetricsToken();
    expect(cleared.tokenSet).toBe(false);
    await admin.api.admin.monitoring.setMetricsSettings({ enabled: true, allowLocal: true });
  });
});

// ---------- monitoring ----------

describe("monitoring", () => {
  it("sampler schrijft meetreeksen; overview en history", async () => {
    resetMonitoring();
    const t0 = Date.UTC(2026, 10, 29, 10, 0, 0);
    observeProcedure("servers.list", 20, null);
    expect(await sampleMonitoring(t0)).toBeGreaterThan(5);
    expect(await sampleMonitoring(t0 + 10_000)).toBe(0); // zelfde minuut
    observeProcedure("servers.list", 30, null);
    await sampleMonitoring(t0 + 60_000);
    const hist = await history("6h", t0 + 120_000);
    expect(hist.times).toHaveLength(72);
    expect(hist.series["trpc.requests"]?.some((v) => v !== null)).toBe(true);
    expect(hist.series["servers.total"]?.some((v) => v === 2)).toBe(true);
    const snap = await snapshot();
    expect(snap.serversByStatus).toHaveProperty("offline");
    const ov = await admin.api.admin.monitoring.overview({ range: "24h" });
    expect(ov.nodes.length).toBeGreaterThan(0);
    expect(ov.history.times).toHaveLength(96);
    await expect(player.api.admin.monitoring.overview({ range: "24h" })).rejects.toMatchObject({ code: "FORBIDDEN" });
  });
});

// ---------- foutenoverzicht ----------

describe("foutenoverzicht", () => {
  beforeEach(async () => {
    await getDb().delete(schema.errorGroups);
  });

  it("groepeert op oorzaak, schrapt, meldt een nieuwe soort één keer en een terugkerende opgeloste opnieuw", async () => {
    const id1 = await reportError({ source: "backup", kind: "server_backup", message: "upload to 198.51.100.4 failed: password=abc123", serverId: gameId });
    const id2 = await reportError({ source: "backup", kind: "server_backup", message: "upload to 198.51.100.5 failed: password=zzz999", serverId: siteId });
    expect(id1).toBe(id2);
    const list = await admin.api.admin.errors.list({ status: "open" });
    expect(list.items).toHaveLength(1);
    expect(list.items[0]).toMatchObject({ source: "backup", count: 2 });
    expect(JSON.stringify(list)).not.toContain("198.51.100");
    expect(JSON.stringify(list)).not.toContain("abc123");
    expect(await adminInbox("error_new")).toHaveLength(1);

    const detail = await admin.api.admin.errors.get({ id: id1! });
    expect(detail.samples).toHaveLength(2);
    expect(detail.samples.map((s) => s.server?.name).sort()).toEqual(["Site", "Spel"]);
    expect(await admin.api.admin.errors.summary()).toMatchObject({ open: 1, bySource: { backup: 1 } });

    await admin.api.admin.errors.resolve({ ids: [id1!] });
    expect((await admin.api.admin.errors.list({ status: "open" })).items).toHaveLength(0);
    expect((await admin.api.admin.errors.list({ status: "resolved" })).items[0]?.resolvedBy).toBe("eigenaar");
    resetNotify();
    await getDb().delete(schema.notifications);
    await reportError({ source: "backup", kind: "server_backup", message: "upload to 198.51.100.6 failed: password=x" });
    expect((await admin.api.admin.errors.list({ status: "open" })).items[0]?.count).toBe(3);
    const again = await adminInbox("error_new");
    expect(again).toHaveLength(1);
    expect(again[0]!.title).toMatch(/back/i);

    await admin.api.admin.errors.resolve({ ids: [id1!] });
    await admin.api.admin.errors.reopen({ id: id1! });
    expect((await admin.api.admin.errors.list({ status: "open", search: "upload" })).items).toHaveLength(1);
    expect((await admin.api.admin.errors.list({ status: "all", source: "deploy" })).items).toHaveLength(0);
    await expect(player.api.admin.errors.list({ status: "open" })).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(admin.api.admin.errors.get({ id: 999999 })).rejects.toMatchObject({ code: "NOT_FOUND" });
  });

  it("crash (via de daemon) en daemonfouten komen in het overzicht, met link", async () => {
    const r = await event(post(`/api/remote/servers/${game}/event`, { type: "crashed", exit_code: 137, oom: true, log_tail: [], restart: "disabled", restart_attempt: 0 }), { params: Promise.resolve({ uuid: game }) });
    expect(r.status).toBe(204);
    const crashRes = await nodeErrors(
      post("/api/remote/node/errors", { errors: [{ kind: "caddy_sync", message: "dial unix /run/panel/caddy-admin.sock: connect: refused", count: 4, first_at: new Date().toISOString(), last_at: new Date().toISOString() }] }),
      { params: Promise.resolve({}) },
    );
    expect(crashRes.status).toBe(204);
    expect((await nodeErrors(post("/api/remote/node/errors", { errors: [] }, "fout"), { params: Promise.resolve({}) })).status).toBe(401);
    expect((await nodeErrors(post("/api/remote/node/errors", { nope: 1 }), { params: Promise.resolve({}) })).status).toBe(400);
    // Wachten op de fire-and-forget uit notify().
    for (let i = 0; i < 50 && (await getDb().select().from(schema.errorGroups)).length < 2; i++) await new Promise((x) => setTimeout(x, 20));
    const items = (await admin.api.admin.errors.list({ status: "open" })).items;
    const crash = items.find((x) => x.source === "server_crash");
    expect(crash).toMatchObject({ kind: "oom", server: { uuid: game, name: "Spel" }, link: `/servers/${game}` });
    const daemon = items.find((x) => x.source === "daemon");
    expect(daemon).toMatchObject({ kind: "caddy_sync", count: 4, node: { id: h.localNodeId }, link: `/admin/nodes/${h.localNodeId}` });
  });
});

// ---------- uptime ----------

describe("uptime: probes (SSRF)", () => {
  afterAll(() => {
    probeHooks.allowPrivate = false;
    probeHooks.resolve = async (host) => (await import("node:dns/promises")).lookup(host, { all: true, verbatim: true }).then((a) => a.map((x) => x.address));
  });

  it("weigert loopback, privé en interne namen; ook via DNS", async () => {
    probeHooks.allowPrivate = false;
    for (const host of ["127.0.0.1", "10.0.0.5", "169.254.169.254", "::1", "localhost", "db.internal"]) {
      const r = await probe("tcp", host, 80, 1000);
      expect(r, host).toMatchObject({ ok: false, error: expect.stringMatching(/blocked/) });
    }
    probeHooks.resolve = async () => ["10.1.2.3"];
    expect(await probe("https", "rebind.panel.test", 443, 1000)).toMatchObject({ ok: false, error: "blocked address" });
  });

  it("http, tcp en Minecraft-ping werken (testmodus: loopback toegestaan)", async () => {
    probeHooks.allowPrivate = true;
    const web: Server = createServer((q, s) => {
      s.statusCode = q.headers.host?.startsWith("site.panel.test") ? 200 : 500;
      s.end("ok");
    });
    await new Promise<void>((r) => web.listen(0, "127.0.0.1", r));
    const wp = (web.address() as AddressInfo).port;
    probeHooks.resolve = async () => ["127.0.0.1"];
    expect(await probe("http", "site.panel.test", wp, 2000)).toMatchObject({ ok: true, statusCode: 200 });
    expect(await probe("http", "127.0.0.1", wp, 2000)).toMatchObject({ ok: false, statusCode: 500 });
    expect((await probe("tcp", "127.0.0.1", wp, 2000)).ok).toBe(true);
    web.close();
    // Minimale status-server: handshake + verzoek lezen, JSON terug.
    const mc = createTcpServer((c) => {
      c.once("data", () => {
        const js = Buffer.from(JSON.stringify({ version: { name: "1.21", protocol: 767 }, players: { online: 2, max: 20 } }));
        const str = Buffer.concat([Buffer.from([js.length & 0x7f | 0x80, js.length >> 7]), js]);
        const body = Buffer.concat([Buffer.from([0]), str]);
        c.write(Buffer.concat([Buffer.from([body.length & 0x7f | 0x80, body.length >> 7]), body]));
      });
    });
    await new Promise<void>((r) => mc.listen(0, "127.0.0.1", r));
    expect((await probe("minecraft", "127.0.0.1", (mc.address() as AddressInfo).port, 2000)).ok).toBe(true);
    mc.close();
    const closed = await probe("tcp", "127.0.0.1", 1, 1000);
    expect(closed.ok).toBe(false);
  });
});

describe("uptime-checks", () => {
  const calls: Array<{ kind: string; host: string; port: number }> = [];
  let up = true;
  beforeAll(() => {
    uptimeDeps.probe = async (kind, host, port) => {
      calls.push({ kind, host, port });
      return up ? { ok: true, latencyMs: 25, error: null } : { ok: false, latencyMs: 10, error: "ECONNREFUSED" };
    };
    uptimeDeps.nodeProbe = async () => ({ ok: false, latencyMs: 0, error: "node down" });
  });

  it("standaard aan voor een site met domein; alleen eigen doelen; rechten", async () => {
    expect(await ensureAutoChecks(new Date(), true)).toBe(1);
    expect(await ensureAutoChecks(new Date(), true)).toBe(0);
    const mine = await player.api.uptime.list({});
    expect(mine).toHaveLength(1);
    expect(mine[0]).toMatchObject({ kind: "http", target: "shop.panel.test", auto: true, enabled: true, canManage: true, server: { uuid: site } });
    expect(await stranger.api.uptime.list({})).toHaveLength(0);
    await expect(stranger.api.uptime.list({ uuid: site })).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(stranger.api.uptime.history({ id: mine[0]!.id, range: "24h" })).rejects.toMatchObject({ code: "FORBIDDEN" });

    const t = await player.api.uptime.targets({ uuid: game });
    expect(t.targets.map((x) => x.kind).sort()).toEqual(["minecraft", "tcp"]);
    // Andermans of verzonnen doel: geweigerd (geen vrije host mogelijk).
    await expect(player.api.uptime.create({ uuid: game, kind: "http", domainId })).rejects.toMatchObject({ code: "BAD_REQUEST", message: "UPTIME_TARGET_INVALID" });
    await expect(player.api.uptime.create({ uuid: game, kind: "tcp", allocationId: 999999 })).rejects.toMatchObject({ code: "BAD_REQUEST" });
    await expect(stranger.api.uptime.create({ uuid: game, kind: "tcp", allocationId: allocId })).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(player.api.uptime.create({ uuid: game, kind: "tcp", allocationId: allocId, fromNodeId: h.localNodeId })).rejects.toMatchObject({ code: "BAD_REQUEST", message: "UPTIME_NODE_INVALID" });
    const c = await player.api.uptime.create({ uuid: game, kind: "minecraft", allocationId: allocId, failThreshold: 2 });
    // Documentatie-/privé-adres van de allocation: van buitenaf via de node.
    expect(c).toMatchObject({ target: "node1.test:36001", state: "unknown", failThreshold: 2 });
    await expect(player.api.uptime.create({ uuid: game, kind: "minecraft", allocationId: allocId })).rejects.toMatchObject({ code: "CONFLICT" });

    // Verwijderen van een automatische check zet hem uit (en hij komt niet terug).
    await player.api.uptime.delete({ id: mine[0]!.id });
    expect((await player.api.uptime.list({ uuid: site }))[0]).toMatchObject({ enabled: false, state: "paused" });
    expect(await ensureAutoChecks(new Date(), true)).toBe(0);
    await player.api.uptime.update({ id: mine[0]!.id, enabled: true, intervalSeconds: 300 });
    // Een gewone check verdwijnt echt.
    await player.api.uptime.delete({ id: c.id });
    expect((await player.api.uptime.list({ uuid: game })).length).toBe(0);
  });

  it("drempel: melding na N mislukte checks en bij herstel; uptime en statuspagina", async () => {
    const c = await player.api.uptime.create({ uuid: game, kind: "tcp", allocationId: allocId, failThreshold: 2, intervalSeconds: 60 });
    const db = getDb();
    const row = async () => (await db.select().from(schema.uptimeChecks).where(eq(schema.uptimeChecks.id, c.id)))[0]!;
    const inbox = async () => {
      await flushNotify();
      return (await db.select().from(schema.notifications).where(eq(schema.notifications.userId, player.id))).filter((n) => n.event === "uptime");
    };
    const T = Date.now() - 10 * 60_000;
    up = true;
    await runCheck(await row(), new Date(T));
    expect((await row()).state).toBe("up");
    up = false;
    await runCheck(await row(), new Date(T + 60_000));
    expect((await row()).state).toBe("up"); // nog onder de drempel
    expect(await inbox()).toHaveLength(0);
    await runCheck(await row(), new Date(T + 120_000));
    expect((await row())).toMatchObject({ state: "down", alerted: true, consecutiveFailures: 2 });
    const down = await inbox();
    expect(down).toHaveLength(1);
    expect(down[0]!.title).toBe("Uptime check failed");
    await runCheck(await row(), new Date(T + 180_000));
    expect(await inbox()).toHaveLength(1); // niet opnieuw
    up = true;
    resetNotify();
    await runCheck(await row(), new Date(T + 240_000));
    const after = await inbox();
    expect(after.map((n) => n.title)).toContain("Back online");
    expect(calls.at(-1)).toMatchObject({ kind: "tcp", host: "node1.test", port: 36001 });

    const v = (await player.api.uptime.list({ uuid: game })).find((x) => x.id === c.id)!;
    expect(v.uptime24h).toBe(40); // 2 van de 5 checks geslaagd
    expect(v.days).toHaveLength(30);
    expect(v.lastLatencyMs).toBe(25);
    const hist = await player.api.uptime.history({ id: c.id, range: "24h" });
    expect(hist.times).toHaveLength(96);
    expect(hist.failures).toHaveLength(3);
    expect((await player.api.uptime.history({ id: c.id, range: "30d" })).uptimePct.some((x) => x !== null)).toBe(true);
    // Te snel opnieuw: TOO_MANY_REQUESTS; anders meteen een check.
    await db.update(schema.uptimeChecks).set({ lastCheckedAt: new Date() }).where(eq(schema.uptimeChecks.id, c.id));
    await expect(player.api.uptime.checkNow({ id: c.id })).rejects.toMatchObject({ code: "TOO_MANY_REQUESTS" });
    await db.update(schema.uptimeChecks).set({ lastCheckedAt: new Date(Date.now() - 60_000) }).where(eq(schema.uptimeChecks.id, c.id));
    expect((await player.api.uptime.checkNow({ id: c.id })).state).toBe("up");

    // Ook vanaf een andere node: alleen down als panel én node falen.
    const [other] = await db.insert(schema.nodes).values({ name: "node2", fqdn: "node2.test", tokenHash: "x".repeat(64) }).returning();
    await player.api.uptime.update({ id: c.id, fromNodeId: other!.id });
    up = true;
    const r = await runCheck(await row(), new Date());
    expect(r.state).toBe("up");
    const res = await db.select().from(schema.uptimeResults).where(eq(schema.uptimeResults.checkId, c.id));
    expect(res.filter((x) => x.nodeId === other!.id)).toHaveLength(1);
    await player.api.uptime.update({ id: c.id, fromNodeId: null });

    // Statuspagina: uptimebalk per dienst, zonder adres als de pagina het adres niet toont.
    await player.api.statusPages.setServerPage({ uuid: game, enabled: true, slug: "spel-status", showAddress: false, showPlayers: false });
    invalidateStatus();
    const pub = await (await h.anon()).statusPages.public({ slug: "spel-status" });
    expect(pub.servers[0]!.checks).toHaveLength(1);
    expect(pub.servers[0]!.checks![0]).toMatchObject({ kind: "tcp", label: null, state: "up" });
    expect(JSON.stringify(pub)).not.toContain("203.0.113.60");
  });

  it("tik: claimt vervallen checks één keer", async () => {
    const db = getDb();
    await db.update(schema.uptimeChecks).set({ nextCheckAt: new Date(Date.now() - 1000), enabled: true });
    const n = await uptimeTick(new Date());
    expect(n).toBeGreaterThan(0);
    expect(await uptimeTick(new Date())).toBe(0);
  });
});
