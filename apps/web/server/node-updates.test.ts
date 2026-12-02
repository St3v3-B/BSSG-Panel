import { and, eq, like } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { getDb, schema } from "./db";
import { daemonUrlOverrides } from "./daemon";
import { refreshNodeNow } from "./node-cache";
import { inWindow, manualCommand, minutesOfDay, nodeUpdatesTick, planAutoUpdates, resetNodeUpdateCache, resetNodeUpdatesTick, resolveRun, type PlanNode, type StoredRun } from "./node-updates";
import { FakeDaemon } from "./test/fake-daemon";
import { OWNER, useHarness, type TestUser } from "./test/harness";

const PANEL_C = "a".repeat(40);
const OLD_C = "b".repeat(40);

describe("onderhoudsvenster (Europe/Amsterdam)", () => {
  it("rekent in Amsterdamse tijd, ook met zomertijd", () => {
    expect(minutesOfDay(new Date("2026-01-15T02:30:00Z"))).toBe(3 * 60 + 30); // CET = UTC+1
    expect(minutesOfDay(new Date("2026-07-15T02:30:00Z"))).toBe(4 * 60 + 30); // CEST = UTC+2
  });
  it("venster binnen een dag, over middernacht, hele dag en altijd", () => {
    const w = { start: "03:00", end: "05:00" };
    expect(inWindow(new Date("2026-01-15T02:00:00Z"), w)).toBe(true); // 03:00
    expect(inWindow(new Date("2026-01-15T03:59:00Z"), w)).toBe(true); // 04:59
    expect(inWindow(new Date("2026-01-15T04:00:00Z"), w)).toBe(false); // 05:00 (einde telt niet mee)
    expect(inWindow(new Date("2026-07-15T02:00:00Z"), w)).toBe(true); // 04:00 zomertijd
    expect(inWindow(new Date("2026-07-15T03:00:00Z"), w)).toBe(false); // 05:00 zomertijd
  });
  it("over middernacht", () => {
    const w = { start: "23:00", end: "01:00" };
    expect(inWindow(new Date("2026-01-15T22:30:00Z"), w)).toBe(true); // 23:30
    expect(inWindow(new Date("2026-01-15T23:30:00Z"), w)).toBe(true); // 00:30
    expect(inWindow(new Date("2026-01-15T12:00:00Z"), w)).toBe(false);
    expect(inWindow(new Date("2026-01-15T12:00:00Z"), { start: "06:00", end: "06:00" })).toBe(true);
    expect(inWindow(new Date("2026-01-15T12:00:00Z"), null)).toBe(true);
  });
});

const run = (o: Partial<StoredRun> = {}): StoredRun => ({
  state: "running", from: OLD_C, to: "1.2.3", toCommit: PANEL_C, step: "queued", error: null, logTail: "", trigger: "manual",
  startedAt: "2026-01-15T02:00:00Z", finishedAt: null, deadline: "2026-01-15T02:20:00Z", ...o,
});
const status = (o: Record<string, unknown>) => ({ state: "running", from: OLD_C, to: "1.2.3", commit: PANEL_C, step: "verify", started: null, finished: null, error: null, log_tail: "log", daemon_version: "x", daemon_commit: OLD_C, ...o }) as never;

describe("planning", () => {
  const node = (o: Partial<PlanNode>): PlanNode => ({ id: 2, isLocal: false, online: true, commit: OLD_C, support: "yes", run: null, ...o });
  const base = { settings: { auto: true, window: { start: "03:00", end: "05:00" } }, panelVersion: "1.2.3", panelCommit: PANEL_C, now: new Date("2026-01-15T02:30:00Z") };
  it("alleen remote, online, achterlopende nodes binnen het venster", () => {
    expect(planAutoUpdates({ ...base, nodes: [node({}), node({ id: 1, isLocal: true }), node({ id: 3, online: false }), node({ id: 4, commit: PANEL_C }), node({ id: 5, support: "no" }), node({ id: 6, commit: null }), node({ id: 7, support: "unknown" })] })).toEqual([2, 7]);
    expect(planAutoUpdates({ ...base, now: new Date("2026-01-15T12:00:00Z"), nodes: [node({})] })).toEqual([]);
    expect(planAutoUpdates({ ...base, settings: { auto: false, window: null }, nodes: [node({})] })).toEqual([]);
    expect(planAutoUpdates({ ...base, panelVersion: null, nodes: [node({})] })).toEqual([]);
  });
  it("geen tweede automatische poging naar dezelfde versie, wel naar een nieuwe", () => {
    expect(planAutoUpdates({ ...base, nodes: [node({ run: run({ state: "rolled_back" }) })] })).toEqual([]);
    expect(planAutoUpdates({ ...base, nodes: [node({ run: run({ state: "running", to: "1.2.2" }) })] })).toEqual([]);
    expect(planAutoUpdates({ ...base, nodes: [node({ run: run({ state: "failed", to: "1.2.2" }) })] })).toEqual([2]);
  });
});

describe("voortgang, terugrol en timeout", () => {
  const before = new Date("2026-01-15T02:05:00Z");
  const after = new Date("2026-01-15T02:30:00Z");
  it("neemt stap en log van de node over", () => {
    expect(resolveRun(run(), { kind: "status", status: status({ step: "health" }) }, before)).toMatchObject({ state: "running", step: "health", logTail: "log" });
  });
  it("teruggerold en mislukt komen met de fout van de node", () => {
    const r = resolveRun(run(), { kind: "status", status: status({ state: "rolled_back", error: "did not come online", finished: "2026-01-15T02:04:00Z" }) }, before);
    expect(r).toMatchObject({ state: "rolled_back", error: "did not come online", finishedAt: "2026-01-15T02:04:00Z" });
    expect(resolveRun(r, { kind: "unreachable" }, after)).toBe(r); // definitief blijft definitief
    expect(resolveRun(run(), { kind: "status", status: status({ state: "success" }) }, before).state).toBe("success");
  });
  it("onbereikbaar tijdens de herstart is normaal, na de deadline niet", () => {
    expect(resolveRun(run({ step: "health" }), { kind: "unreachable" }, before)).toMatchObject({ state: "running", step: "restart" });
    expect(resolveRun(run(), { kind: "unreachable" }, after)).toMatchObject({ state: "failed", error: expect.stringContaining("NODE_OFFLINE") });
  });
  it("blijft hangen of meldt een andere run: na de deadline mislukt", () => {
    expect(resolveRun(run(), { kind: "status", status: status({ state: "running" }) }, after)).toMatchObject({ state: "failed", error: expect.stringContaining("TIMEOUT") });
    expect(resolveRun(run(), { kind: "status", status: status({ state: "idle", to: "" }) }, before).state).toBe("running");
    expect(resolveRun(run(), { kind: "status", status: status({ state: "success", to: "1.0.0" }) }, after)).toMatchObject({ state: "failed", error: expect.stringContaining("NO_STATUS") });
  });
  it("handmatig commando", () => {
    expect(manualCommand("https://panel.test/", "1.2.3")).toBe("curl -fsSL https://panel.test/join | sudo bash -s -- --update 1.2.3");
    expect(manualCommand("https://panel.test", null)).toBeNull();
  });
});

describe("admin.updates.nodes / updateNode / updateAllNodes", () => {
  const h = useHarness();
  let admin: TestUser, player: TestUser, d2: FakeDaemon, node2 = 0;
  let nodeStatus: Record<string, unknown> | null = null;
  let supported = true;
  let started: unknown[] = [];
  const env = { v: process.env.PANEL_VERSION, c: process.env.PANEL_COMMIT };

  beforeAll(async () => {
    admin = await h.user({ discordId: OWNER, name: "eigenaar", admin: true, totp: true });
    player = await h.user({ discordId: "292000000000000021", name: "speler" });
    const n = await admin.api.admin.nodes.create({ name: "node2", fqdn: "node2.test", daemonPort: 8080, sftpPort: 2023, maxRamMb: 0, maxDiskMb: 0, s3TargetId: null });
    node2 = n.node.id;
    d2 = new FakeDaemon(n.token);
    daemonUrlOverrides.set(node2, await d2.start());
    process.env.PANEL_VERSION = "1.2.3";
    process.env.PANEL_COMMIT = PANEL_C;
  });
  afterAll(async () => {
    daemonUrlOverrides.delete(node2);
    await d2.stop();
    process.env.PANEL_VERSION = env.v;
    process.env.PANEL_COMMIT = env.c;
  });
  beforeEach(async () => {
    resetNodeUpdateCache();
    resetNodeUpdatesTick();
    nodeStatus = null;
    supported = true;
    started = [];
    await getDb().delete(schema.settings).where(like(schema.settings.key, "node_update%"));
    d2.override = (r) => {
      if (r.path === "/api/system") return { status: 200, body: { version: "0.1.0-dev", commit: nodeStatus?.state === "success" ? PANEL_C : OLD_C, disk_quota_mode: "soft", cpu_count: 4, memory_total_bytes: 1, memory_used_bytes: 0, disk_total_bytes: 1, disk_free_bytes: 1, docker_version: "27.0", server_count: 0 } };
      if (r.path.startsWith("/api/node-update")) {
        if (!supported) return { status: 404, body: undefined };
        if (r.method === "POST") {
          if (nodeStatus?.state === "running") return { status: 409, body: { error: "conflict", message: "running" } };
          started.push(r.body);
          nodeStatus = { state: "running", from: OLD_C, to: (r.body as { version: string }).version, commit: PANEL_C, step: "queued", started: null, finished: null, error: null, log_tail: "", daemon_version: "x", daemon_commit: OLD_C };
          return { status: 202, body: { unit: "panel-node-update-x", started_at: new Date().toISOString() } };
        }
        return { status: 200, body: nodeStatus ?? { state: "idle", from: "", to: "", commit: "", step: "", started: null, finished: null, error: null, log_tail: "", daemon_version: "x", daemon_commit: OLD_C } };
      }
      return undefined;
    };
    await refreshNodeNow(node2);
  });

  it("alleen admins", async () => {
    await expect(player.api.admin.updates.nodes()).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(player.api.admin.updates.updateNode({ id: node2 })).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(player.api.admin.updates.updateAllNodes()).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(player.api.admin.updates.setNodeSettings({ auto: true, window: null })).rejects.toMatchObject({ code: "FORBIDDEN" });
  });

  it("lijst, update starten, voortgang en resultaat in het activiteitenlog", async () => {
    const o = await admin.api.admin.updates.nodes();
    expect(o).toMatchObject({ panelVersion: "1.2.3", panelCommit: PANEL_C, settings: { auto: false }, manualCommand: expect.stringContaining("--update 1.2.3") });
    expect(o.nodes.find((n) => n.id === node2)).toMatchObject({ outdated: true, support: "yes", online: true, run: null });
    expect(o.nodes.find((n) => n.id === h.localNodeId)).toMatchObject({ support: "local" });
    await expect(admin.api.admin.updates.updateNode({ id: h.localNodeId })).rejects.toMatchObject({ code: "BAD_REQUEST", message: "LOCAL_NODE" });

    const r = await admin.api.admin.updates.updateNode({ id: node2 });
    expect(r).toMatchObject({ state: "running", to: "1.2.3", from: OLD_C, trigger: "manual" });
    expect(started).toEqual([{ version: "1.2.3", commit: PANEL_C, timeout_seconds: 180 }]);
    expect(d2.requests.find((q) => q.method === "POST" && q.path === "/api/node-update")?.auth).toBe(`Bearer ${d2.token}`);
    await expect(admin.api.admin.updates.updateNode({ id: node2 })).rejects.toMatchObject({ code: "PRECONDITION_FAILED", message: "NODE_UPDATE_RUNNING" });

    nodeStatus = { ...nodeStatus!, step: "health", log_tail: "== verify\n== health" };
    expect((await admin.api.admin.updates.nodes()).nodes.find((n) => n.id === node2)!.run).toMatchObject({ state: "running", step: "health", logTail: expect.stringContaining("== health") });

    nodeStatus = { ...nodeStatus!, state: "success", step: "health", finished: "2026-12-02T03:04:00Z" };
    await refreshNodeNow(node2);
    const done = (await admin.api.admin.updates.nodes()).nodes.find((n) => n.id === node2)!;
    expect(done).toMatchObject({ outdated: false, run: { state: "success" } });
    const acts = await getDb().select().from(schema.activityLog).where(like(schema.activityLog.action, "admin.node.update.%"));
    expect(acts.map((a) => a.action)).toEqual(expect.arrayContaining(["admin.node.update.start", "admin.node.update.success"]));
    expect(acts.filter((a) => a.action === "admin.node.update.success")).toHaveLength(1);
  });

  it("oude daemon zonder endpoint: NODE_UPDATE_UNSUPPORTED en het handmatige commando", async () => {
    supported = false;
    await expect(admin.api.admin.updates.updateNode({ id: node2 })).rejects.toMatchObject({ code: "PRECONDITION_FAILED", message: "NODE_UPDATE_UNSUPPORTED" });
    const o = await admin.api.admin.updates.nodes();
    expect(o.nodes.find((n) => n.id === node2)).toMatchObject({ support: "no", outdated: true });
    expect(o.manualCommand).toMatch(/\/join \| sudo bash -s -- --update 1\.2\.3$/);
    const r = await admin.api.admin.updates.updateAllNodes();
    expect(r.started).toEqual([]);
    expect(r.skipped).toEqual([{ id: node2, reason: "NODE_UPDATE_UNSUPPORTED" }]);
  });

  it("alle nodes bijwerken", async () => {
    const r = await admin.api.admin.updates.updateAllNodes();
    expect(r).toEqual({ started: [node2], skipped: [] });
  });

  it("automatisch: alleen binnen het venster en één poging per versie", async () => {
    await admin.api.admin.updates.setNodeSettings({ auto: true, window: { start: "03:00", end: "05:00" } });
    const acts = await getDb().select().from(schema.activityLog).where(and(eq(schema.activityLog.action, "admin.updates.setNodeSettings")));
    expect(acts.length).toBeGreaterThan(0);
    expect(await nodeUpdatesTick(new Date("2026-01-15T12:00:00Z"))).toEqual([]);
    resetNodeUpdatesTick();
    expect(await nodeUpdatesTick(new Date("2026-01-15T02:30:00Z"))).toEqual([node2]);
    expect(started).toHaveLength(1);
    // De node rolt terug: geen nieuwe automatische poging naar 1.2.3.
    nodeStatus = { ...nodeStatus!, state: "rolled_back", error: "did not come online", finished: "2026-01-15T02:34:00Z" };
    resetNodeUpdatesTick();
    expect(await nodeUpdatesTick(new Date("2026-01-15T02:40:00Z"))).toEqual([]);
    const run = (await admin.api.admin.updates.nodes()).nodes.find((n) => n.id === node2)!.run;
    expect(run).toMatchObject({ state: "rolled_back", trigger: "auto", error: "did not come online" });
    const rb = await getDb().select().from(schema.activityLog).where(eq(schema.activityLog.action, "admin.node.update.rolled_back"));
    expect(rb.at(-1)?.metadata).toMatchObject({ to: "1.2.3", error: "did not come online", trigger: "auto" });
  });
});
