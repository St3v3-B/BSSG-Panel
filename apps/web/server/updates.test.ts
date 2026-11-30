import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { OWNER, useHarness, type TestUser } from "./test/harness";
import { githubTransport, githubRepo, resetCiCache, resetSummaryCache, summarizeRuns } from "./updates";
import { refreshNodeNow } from "./node-cache";
import { daemonCommitOf, isOutdated } from "./node-version";

const h = useHarness();
let admin: TestUser, player: TestUser;

const sha = (c: string) => c.repeat(40);
const ORIGIN = "git@github.com:harbor-panel/Harbor-Panel.git";
let upgradeRunning = false;
let started: unknown[] = [];
let ghCalls: string[] = [];
let ghRuns: Record<string, Array<{ status: string; conclusion: string | null }>> = {};
const realFetch = githubTransport.fetch;

beforeAll(async () => {
  admin = await h.user({ discordId: OWNER, name: "eigenaar", admin: true, totp: true });
  player = await h.user({ discordId: "290000000000000021", name: "speler" });
});

let systemCommit: string | null = null;
let statusCalls: string[] = [];

beforeEach(() => {
  resetCiCache();
  resetSummaryCache();
  systemCommit = null;
  statusCalls = [];
  upgradeRunning = false;
  started = [];
  ghCalls = [];
  ghRuns = { [sha("a")]: [{ status: "completed", conclusion: "success" }], [sha("b")]: [{ status: "in_progress", conclusion: null }] };
  h.daemon.override = (r) => {
    if (r.path === "/api/system" && systemCommit !== null) {
      return { status: 200, body: { version: "0.1.0-dev", commit: systemCommit, disk_quota_mode: "soft", cpu_count: 4, memory_total_bytes: 1, memory_used_bytes: 0, disk_total_bytes: 1, disk_free_bytes: 1, docker_version: "27.0", server_count: 0 } };
    }
    if (r.path.startsWith("/api/panel-upgrade/status")) {
      statusCalls.push(r.path);
      return {
        status: 200,
        body: {
          current: { sha: sha("c"), date: "2026-11-26T10:00:00+01:00", message: "current" },
          commits: [
            { sha: sha("b"), date: "2026-11-27T10:00:00+01:00", message: "second", author: "Sanne" },
            { sha: sha("a"), date: "2026-11-27T09:00:00+01:00", message: "first", author: null },
          ],
          fetch_error: null,
          origin: ORIGIN,
          upgrade: { state: "success", from: sha("c"), to: sha("b"), ref: "origin/main", step: "done", started: "2026-11-26T12:00:00Z", finished: "2026-11-26T12:05:00Z" },
          log_tail: "line1\nline2",
          daemon_version: "9.9",
          daemon_commit: sha("c"),
        },
      };
    }
    if (r.path === "/api/panel-upgrade" && r.method === "POST") {
      const ref = (r.body as { ref?: string }).ref;
      if (upgradeRunning) return { status: 409, body: { error: "conflict", message: "an upgrade is already running" } };
      started.push(ref);
      return { status: 202, body: { unit: "panel-upgrade-20261127T100000Z", started_at: "2026-11-27T10:00:00Z" } };
    }
    return undefined;
  };
  githubTransport.fetch = (async (url: RequestInfo | URL) => {
    const u = String(url);
    ghCalls.push(u);
    const m = /commits\/([0-9a-f]+)\/check-runs/.exec(u);
    return new Response(JSON.stringify({ check_runs: ghRuns[m![1]!] ?? [] }), { status: 200 });
  }) as typeof fetch;
});
afterEach(() => {
  githubTransport.fetch = realFetch;
  delete process.env.PANEL_GITHUB_REPO;
  delete process.env.PANEL_COMMIT;
});

describe("admin.updates", () => {
  it("status: versie, beschikbare commits met CI, laatste run en log; CI gecachet", async () => {
    process.env.PANEL_COMMIT = sha("c");
    process.env.PANEL_COMMIT_DATE = "2026-11-26T10:00:00+01:00";
    process.env.PANEL_COMMIT_MESSAGE = "current";
    const s = await admin.api.admin.updates.status({});
    expect(s).toMatchObject({ enabled: true, canUpgrade: true, daemonVersion: "9.9", githubRepo: "harbor-panel/Harbor-Panel", error: null, logTail: "line1\nline2" });
    expect(s.current).toEqual({ sha: sha("c"), date: "2026-11-26T10:00:00+01:00", message: "current" });
    expect(s.available.map((a) => [a.message, a.ci])).toEqual([["second", "pending"], ["first", "success"]]);
    expect(s.upgrade).toMatchObject({ state: "success", to: sha("b") });
    expect(ghCalls).toHaveLength(2);
    expect(ghCalls[0]).toContain("/repos/harbor-panel/Harbor-Panel/commits/");
    await admin.api.admin.updates.status({ refresh: false });
    expect(ghCalls.length).toBe(2); // second call served from the cache
  });

  it("GitHub onbereikbaar: ci unknown, status werkt nog", async () => {
    githubTransport.fetch = (async () => {
      throw new Error("offline");
    }) as typeof fetch;
    const s = await admin.api.admin.updates.status({});
    expect(s.available.map((a) => a.ci)).toEqual(["unknown", "unknown"]);
  });

  it("alleen admin", async () => {
    await expect(player.api.admin.updates.status({})).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(player.api.admin.updates.start({ onlyIfCiGreen: false })).rejects.toMatchObject({ code: "FORBIDDEN" });
  });

  it("start: CI niet groen blokkeert, uitgezet niet; ref wordt gevalideerd", async () => {
    await expect(admin.api.admin.updates.start({ onlyIfCiGreen: true })).rejects.toMatchObject({ code: "PRECONDITION_FAILED", message: "CI_NOT_GREEN" });
    expect(started).toEqual([]);
    await expect(admin.api.admin.updates.start({ ref: "main; reboot", onlyIfCiGreen: false })).rejects.toMatchObject({ code: "BAD_REQUEST", message: "INVALID_REF" });
    expect((await admin.api.admin.updates.start({ onlyIfCiGreen: false })).unit).toBe("panel-upgrade-20261127T100000Z");
    expect(started).toEqual(["origin/main"]);
    // een groene commit mag op CI
    expect(await admin.api.admin.updates.start({ ref: sha("a"), onlyIfCiGreen: true })).toBeTruthy();
    expect(started).toEqual(["origin/main", sha("a")]);
    const log = await admin.api.admin.activity.search({ action: "admin.updates.start" });
    expect(log.items.length).toBeGreaterThanOrEqual(2);
  });

  it("start: al bezig → UPGRADE_RUNNING", async () => {
    upgradeRunning = true;
    await expect(admin.api.admin.updates.start({ onlyIfCiGreen: false })).rejects.toMatchObject({ code: "PRECONDITION_FAILED", message: "UPGRADE_RUNNING" });
  });

  it("setEnabled(false) blokkeert start en staat in de status; weer aan kan", async () => {
    await admin.api.admin.updates.setEnabled({ enabled: false });
    expect((await admin.api.admin.updates.status({})).enabled).toBe(false);
    await expect(admin.api.admin.updates.start({ onlyIfCiGreen: false })).rejects.toMatchObject({ message: "UPDATES_DISABLED" });
    await admin.api.admin.updates.setEnabled({ enabled: true });
    expect((await admin.api.admin.updates.status({})).enabled).toBe(true);
    expect((await admin.api.admin.activity.search({ action: "admin.updates.setEnabled" })).items).toHaveLength(2);
  });

  it("daemon zonder checkout (404 not_local) of onbereikbaar: canUpgrade false met reden", async () => {
    h.daemon.override = (r) => (r.path.startsWith("/api/panel-upgrade") ? { status: 404, body: { error: "not_local", message: "x" } } : undefined);
    const s = await admin.api.admin.updates.status({});
    expect(s).toMatchObject({ canUpgrade: false, available: [] });
    expect(s.error).toMatch(/NOT_LOCAL/i);
  });

  it("afgeronde upgrade komt één keer in het activiteitenlog", async () => {
    // Ook gelijktijdig (twee open tabbladen die pollen): één regel.
    await Promise.all([admin.api.admin.updates.status({}), admin.api.admin.updates.status({}), admin.api.admin.updates.status({})]);
    await admin.api.admin.updates.status({});
    await new Promise((r) => setTimeout(r, 100));
    expect((await admin.api.admin.activity.search({ action: "admin.updates.success" })).items).toHaveLength(1);
  });
});

describe("admin.updates.summary", () => {
  it("telt panel-updates; fetch hooguit eens per 6 uur, daarna uit de checkout", async () => {
    process.env.PANEL_COMMIT = sha("c");
    const s = await admin.api.admin.updates.summary();
    expect(s).toMatchObject({ panelCommit: sha("c"), panelUpdates: 2, latest: { sha: sha("b"), message: "second" } });
    expect(s.checkedAt).toBeInstanceOf(Date);
    expect(statusCalls).toHaveLength(1);
    expect(statusCalls[0]).toMatch(/refresh=true|fetch=1|fetch=true/);
    resetCiCache();
    await admin.api.admin.updates.summary(); // binnen de TTL: geen nieuwe daemon-aanroep
    expect(statusCalls).toHaveLength(1);
    expect(ghCalls).toHaveLength(0); // geen CI-aanroepen voor de samenvatting
  });

  it("daemon zonder checkout: panelUpdates null, geen fout", async () => {
    h.daemon.override = (r) => (r.path.startsWith("/api/panel-upgrade/status") ? { status: 404, body: { error: "not_local", message: "no checkout" } } : undefined);
    const s = await admin.api.admin.updates.summary();
    expect(s).toMatchObject({ panelUpdates: null, latest: null, outdatedNodes: [] });
  });

  it("node met een andere commit dan het panel staat in outdatedNodes en krijgt outdated in de health", async () => {
    process.env.PANEL_COMMIT = sha("c");
    systemCommit = sha("d");
    await refreshNodeNow(h.localNodeId);
    const s = await admin.api.admin.updates.summary();
    expect(s.outdatedNodes).toEqual([expect.objectContaining({ id: h.localNodeId, isLocal: true, commit: sha("d") })]);
    const n = await admin.api.admin.nodes.get({ id: h.localNodeId });
    expect(n.health).toMatchObject({ commit: sha("d"), outdated: true });

    systemCommit = sha("c");
    await refreshNodeNow(h.localNodeId);
    expect((await admin.api.admin.updates.summary()).outdatedNodes).toEqual([]);
  });

  it("alleen admin", async () => {
    await expect(player.api.admin.updates.summary()).rejects.toMatchObject({ code: "FORBIDDEN" });
  });
});

describe("helpers", () => {
  it("daemonCommitOf en isOutdated", () => {
    expect(daemonCommitOf("0.1.0-dev", sha("a"))).toBe(sha("a"));
    expect(daemonCommitOf("0.1.0-1edb165cf2b6724abeb959b6f65c03b5ef84bc5b")).toBe("1edb165cf2b6724abeb959b6f65c03b5ef84bc5b");
    expect(daemonCommitOf("0.1.0-dev")).toBeNull();
    expect(daemonCommitOf(null, "")).toBeNull();
    expect(daemonCommitOf("fake-1.0", "not-a-sha")).toBeNull();
    expect(isOutdated(sha("a"), sha("a"))).toBe(false);
    expect(isOutdated("aaaaaaa", sha("a"))).toBe(false); // korte sha
    expect(isOutdated(sha("b"), sha("a"))).toBe(true);
    expect(isOutdated(null, sha("a"))).toBe(false);
    expect(isOutdated(sha("b"), null)).toBe(false);
  });

  it("githubRepo: uit https/ssh-remote, env wint", () => {
    expect(githubRepo("https://github.com/St3v3-B/Harbor-Panel.git")).toBe("St3v3-B/Harbor-Panel");
    expect(githubRepo("git@github-harbor-panel:St3v3-B/Harbor-Panel.git")).toBe("St3v3-B/Harbor-Panel");
    expect(githubRepo(ORIGIN)).toBe("harbor-panel/Harbor-Panel");
    expect(githubRepo("https://github.com/harbor-panel/Harbor-Panel")).toBe("harbor-panel/Harbor-Panel");
    expect(githubRepo("https://gitlab.com/a/b")).toBeNull();
    process.env.PANEL_GITHUB_REPO = "foo/bar";
    expect(githubRepo(ORIGIN)).toBe("foo/bar");
  });
  it("summarizeRuns", () => {
    expect(summarizeRuns([])).toBe("none");
    expect(summarizeRuns([{ status: "completed", conclusion: "success" }, { status: "queued", conclusion: null }])).toBe("pending");
    expect(summarizeRuns([{ status: "completed", conclusion: "success" }, { status: "completed", conclusion: "failure" }])).toBe("failure");
    expect(summarizeRuns([{ status: "completed", conclusion: "skipped" }, { status: "completed", conclusion: "success" }])).toBe("success");
  });
});

describe("melding panel_update (scheduler)", () => {
  it("één melding per versie naar de admins, niet naar gewone gebruikers", async () => {
    const { updatesTick, resetUpdatesTick } = await import("./updates");
    const { delivery, resetNotify } = await import("./notify");
    const { getDb, schema } = await import("./db");
    const { eq } = await import("drizzle-orm");
    delivery.inline = true;
    resetNotify();
    resetUpdatesTick();
    process.env.PANEL_COMMIT = sha("c");
    expect(await updatesTick()).toBe(true);
    const inbox = await getDb().select().from(schema.notifications).where(eq(schema.notifications.event, "panel_update"));
    expect(inbox.map((n) => n.userId)).toEqual([admin.id]);
    expect(inbox[0]!.link).toBe("/admin/settings/updates");
    resetUpdatesTick();
    resetSummaryCache();
    expect(await updatesTick()).toBe(false); // zelfde versie: niet opnieuw
    expect(await updatesTick()).toBe(false); // binnen het halfuur: niets
  });
});

describe("nieuwe versie pas aanbieden als de release klaar is", () => {
  it("zonder SHA256SUMS en zijn handtekening op de GitHub-release geen update; met beide wel", async () => {
    const prev = h.daemon.override!;
    h.daemon.override = (r) => {
      const o = prev(r);
      if (o && r.path.startsWith("/api/panel-upgrade/status")) return { ...o, body: { ...(o.body as object), current_version: "0.3.0", latest_version: "0.4.0", behind: 2 } };
      return o;
    };
    process.env.PANEL_VERSION = "0.3.0";
    let assets: Array<{ name: string }> = [{ name: "panel-daemon-linux-amd64" }];
    const realGh = githubTransport.fetch;
    githubTransport.fetch = (async (url: RequestInfo | URL, init?: RequestInit) => {
      const u = String(url);
      if (u.includes("/releases/tags/v0.4.0")) return new Response(JSON.stringify({ tag_name: "v0.4.0", assets }), { status: 200 });
      return realGh(url, init);
    }) as typeof fetch;
    try {
      let st = await admin.api.admin.updates.status({ refresh: false });
      expect(st).toMatchObject({ currentVersion: "0.3.0", latestVersion: "0.3.0", behind: 0, upToDate: true });
      resetCiCache();
      resetSummaryCache();
      assets = [...assets, { name: "SHA256SUMS" }];
      st = await admin.api.admin.updates.status({ refresh: false });
      expect(st).toMatchObject({ latestVersion: "0.3.0", upToDate: true }); // nog niet ondertekend
      resetCiCache();
      resetSummaryCache();
      assets = [...assets, { name: "SHA256SUMS.sigstore.json" }];
      st = await admin.api.admin.updates.status({ refresh: false });
      expect(st).toMatchObject({ currentVersion: "0.3.0", latestVersion: "0.4.0", behind: 2, upToDate: false });
    } finally {
      delete process.env.PANEL_VERSION;
    }
  });

  // Tussen release 0.9.1 en de overdracht bestaat harbor-panel/Harbor-Panel nog niet (404): dan de vorige plek.
  it("organisatie-repo nog niet daar (404): St3v3-B/Harbor-Panel; beide 404: geen update en geen fout", async () => {
    const prev = h.daemon.override!;
    h.daemon.override = (r) => {
      const o = prev(r);
      if (o && r.path.startsWith("/api/panel-upgrade/status")) return { ...o, body: { ...(o.body as object), current_version: "0.9.1", latest_version: "0.9.2", behind: 1 } };
      return o;
    };
    process.env.PANEL_VERSION = "0.9.1";
    const assets = [{ name: "SHA256SUMS" }, { name: "SHA256SUMS.sigstore.json" }];
    let oldExists = true;
    const calls: string[] = [];
    githubTransport.fetch = (async (url: RequestInfo | URL) => {
      const u = String(url);
      calls.push(u);
      if (u.includes("/repos/harbor-panel/Harbor-Panel/")) return new Response(JSON.stringify({ message: "Not Found" }), { status: 404 });
      if (!oldExists) return new Response(JSON.stringify({ message: "Not Found" }), { status: 404 });
      if (u.includes("/repos/St3v3-B/Harbor-Panel/releases/tags/v0.9.2")) return new Response(JSON.stringify({ tag_name: "v0.9.2", assets }), { status: 200 });
      const m = /commits\/([0-9a-f]+)\/check-runs/.exec(u);
      if (m) return new Response(JSON.stringify({ check_runs: ghRuns[m[1]!] ?? [] }), { status: 200 });
      return new Response("{}", { status: 404 });
    }) as typeof fetch;
    try {
      let st = await admin.api.admin.updates.status({ refresh: false });
      expect(st).toMatchObject({ githubRepo: "harbor-panel/Harbor-Panel", currentVersion: "0.9.1", latestVersion: "0.9.2", upToDate: false, error: null });
      expect(st.available.map((a) => a.ci)).toEqual(["pending", "success"]);
      expect(calls.some((u) => u.includes("/repos/St3v3-B/Harbor-Panel/releases/tags/v0.9.2"))).toBe(true);
      resetCiCache();
      resetSummaryCache();
      oldExists = false;
      st = await admin.api.admin.updates.status({ refresh: false });
      expect(st).toMatchObject({ latestVersion: "0.9.1", behind: 0, upToDate: true, error: null });
      expect(st.available.map((a) => a.ci)).toEqual(["unknown", "unknown"]);
    } finally {
      delete process.env.PANEL_VERSION;
    }
  });

  it("geen terugval voor andere repo's (fork): 404 blijft 404", async () => {
    const { githubApi } = await import("./updates");
    const calls: string[] = [];
    githubTransport.fetch = (async (url: RequestInfo | URL) => {
      calls.push(String(url));
      return new Response("{}", { status: 404 });
    }) as typeof fetch;
    expect((await githubApi("someone/Harbor-Panel", "releases/tags/v1.0.0")).status).toBe(404);
    expect(calls).toEqual(["https://api.github.com/repos/someone/Harbor-Panel/releases/tags/v1.0.0"]);
    calls.length = 0;
    expect((await githubApi("harbor-panel/Harbor-Panel", "releases/tags/v1.0.0")).status).toBe(404);
    expect(calls).toEqual([
      "https://api.github.com/repos/harbor-panel/Harbor-Panel/releases/tags/v1.0.0",
      "https://api.github.com/repos/St3v3-B/Harbor-Panel/releases/tags/v1.0.0",
    ]);
  });
});
