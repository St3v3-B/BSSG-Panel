import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CHECKLIST_KEY, MemoryStatusStore, INTERVAL_MS, checklistState, dismissChecklist, initChecklist, overview, registerCheck, registeredChecks, runChecks, runFix, setIgnored, setStatusStore, systemStatusTick, unregisterCheck, type CheckDefinition } from "./registry";

let store: MemoryStatusStore;
const T0 = new Date("2026-12-02T10:00:00Z");

function reg(def: Partial<CheckDefinition> & Pick<CheckDefinition, "id" | "run">) {
  registerCheck({ title: def.id, category: "panel", scope: "global", ...def } as CheckDefinition);
}

beforeEach(() => {
  store = new MemoryStatusStore();
  setStatusStore(store);
  for (const d of registeredChecks()) unregisterCheck(d.id);
});
afterEach(() => setStatusStore(null));

describe("check registry", () => {
  it("runs every check per target, caches with timestamps and sorts red first", async () => {
    let calls = 0;
    reg({ id: "a.ok", run: async () => (calls++, { status: "ok", message: "fine" }) });
    reg({
      id: "b.multi",
      category: "node",
      scope: "node",
      targets: async () => [{ kind: "node", id: 1, name: "node1" }, { kind: "node", id: 2, name: "node2" }],
      run: async (t) => [
        { id: "b.multi.x", status: t.kind === "node" && t.id === 2 ? "fail" : "ok", message: "x", params: { n: 1, skip: null } },
        { id: "b.multi.y", status: "warn", message: "y", category: "security", checklist: true },
      ],
    });
    reg({ id: "c.none", run: async () => null });
    await runChecks({}, T0);
    const o = await overview();
    expect(o.lastRunAt).toEqual(T0);
    expect(o.results.map((r) => `${r.key}=${r.status}`)).toEqual(["b.multi.x|node:2=fail", "b.multi.y|node:1=warn", "b.multi.y|node:2=warn", "b.multi.x|node:1=ok", "a.ok|global=ok"]);
    const x = o.results[0]!;
    expect(x).toMatchObject({ checkId: "b.multi.x", category: "node", target: { kind: "node", id: 2, name: "node2" }, params: { n: "1" }, checkedAt: T0, ignored: false });
    expect(o.results.find((r) => r.checkId === "b.multi.y")).toMatchObject({ category: "security", checklist: true });
    expect(o.checks.map((c) => c.id)).toEqual(["a.ok", "b.multi", "c.none"]);

    // Lezen draait niets opnieuw (cache).
    await overview();
    expect(calls).toBe(1);
  });

  it("turns errors and timeouts into unknown without breaking the run", async () => {
    reg({ id: "boom", run: async () => Promise.reject(new Error("kapot")) });
    reg({ id: "slow", timeoutMs: 20, run: () => new Promise((r) => setTimeout(() => r({ status: "ok", message: "late" }), 500)) });
    reg({ id: "fine", run: async () => ({ status: "ok", message: "ok" }) });
    await runChecks({}, T0);
    const by = Object.fromEntries((await overview()).results.map((r) => [r.checkId, r]));
    expect(by.boom).toMatchObject({ status: "unknown", message: "kapot", messageKey: "check_error" });
    expect(by.slow!.status).toBe("unknown");
    expect(by.slow!.message).toMatch(/timeout/);
    expect(by.fine!.status).toBe("ok");
  });

  it("partial runs replace only that check/target; a full run drops vanished targets", async () => {
    let nodes = [1, 2];
    let status: "ok" | "fail" = "ok";
    reg({ id: "n", scope: "node", targets: async () => nodes.map((id) => ({ kind: "node" as const, id, name: `n${id}` })), run: async () => ({ status, message: status }) });
    reg({ id: "g", run: async () => ({ status, message: status }) });
    await runChecks({}, T0);
    status = "fail";
    const T1 = new Date(T0.getTime() + 1000);
    await runChecks({ checkId: "n", target: { kind: "node", id: 2, name: "n2" } }, T1);
    let o = await overview();
    expect(o.lastRunAt).toEqual(T0); // gedeeltelijke ronde telt niet als volledige
    expect(Object.fromEntries(o.results.map((r) => [r.key, r.status]))).toEqual({ "n|node:1": "ok", "n|node:2": "fail", "g|global": "ok" });
    expect(o.results.find((r) => r.key === "n|node:2")!.checkedAt).toEqual(T1);
    nodes = [1];
    await runChecks({}, T1);
    o = await overview();
    expect(o.results.map((r) => r.key).sort()).toEqual(["g|global", "n|node:1"]);
  });

  it("ignore moves a result to the bottom; fix runs the action and re-checks", async () => {
    let ntp = false;
    reg({
      id: "host",
      scope: "node",
      checklist: true,
      targets: async () => [{ kind: "node", id: 1, name: "n1" }],
      run: async () => [
        { id: "host.time", status: ntp ? "ok" : "fail", message: "t", fixAction: ntp ? null : { kind: "action", id: "enable_ntp" } },
        { id: "host.ssh", status: "warn", message: "s", commands: ["sudo true"] },
      ],
      fix: { enable_ntp: async () => void (ntp = true) },
    });
    await runChecks({}, T0);
    await setIgnored("host.time|node:1", true);
    let o = await overview();
    expect(o.results.at(-1)).toMatchObject({ key: "host.time|node:1", ignored: true });
    await setIgnored("host.time|node:1", false);
    await expect(runFix("host.ssh|node:1")).rejects.toThrow("FIX_NOT_AVAILABLE");
    const fixed = await runFix("host.time|node:1");
    expect(fixed).toMatchObject({ status: "ok", fixAction: null });
    expect(await runFix("nope|global")).toBeNull();
    o = await overview();
    expect(o.results.find((r) => r.key === "host.ssh|node:1")!.commands).toEqual(["sudo true"]);
  });

  it("checklist banner: only after a fresh install, until everything is green or ignored", async () => {
    let ssh: "ok" | "warn" = "warn";
    reg({ id: "host", scope: "node", checklist: true, targets: async () => [{ kind: "node", id: 1, name: "n1" }], run: async () => [{ id: "host.ssh", status: ssh, message: "s" }, { id: "host.fw", status: "fail", message: "f" }] });
    reg({ id: "other", run: async () => ({ status: "fail", message: "not part of the checklist" }) });

    // Bestaande installatie: geen banner.
    expect(await initChecklist(async () => false)).toBe(false);
    await runChecks({}, T0);
    expect(await checklistState()).toEqual({ show: false, open: 2, total: 2 });

    // Verse installatie.
    store.data.delete(CHECKLIST_KEY);
    expect(await initChecklist(async () => true)).toBe(true);
    expect(await initChecklist(async () => false)).toBe(true); // alleen de eerste keer bepaald
    expect(await checklistState()).toEqual({ show: true, open: 2, total: 2 });
    await setIgnored("host.fw|node:1", true);
    expect(await checklistState()).toEqual({ show: true, open: 1, total: 2 });
    ssh = "ok";
    await runChecks({}, T0);
    expect(await checklistState()).toEqual({ show: false, open: 0, total: 2 });
    // Klaar: komt niet terug, ook niet als iets later weer rood wordt.
    await setIgnored("host.fw|node:1", false);
    expect((await checklistState()).show).toBe(false);

    // Verbergen.
    store.data.set(CHECKLIST_KEY, { pending: true });
    expect((await checklistState()).show).toBe(true);
    await dismissChecklist();
    expect((await checklistState()).show).toBe(false);
  });

  it("tick runs at most every interval", async () => {
    let calls = 0;
    reg({ id: "t", run: async () => (calls++, { status: "ok", message: "" }) });
    const t0 = T0.getTime();
    expect(await systemStatusTick(t0)).toBe(true);
    await (async () => { while ((await overview()).running) await new Promise((r) => setTimeout(r, 5)); })();
    expect(calls).toBe(1);
    expect(await systemStatusTick(t0 + 30_000)).toBe(false); // < 1 min
    expect(await systemStatusTick(t0 + 5 * 60_000)).toBe(false); // ronde nog vers
    expect(await systemStatusTick(t0 + INTERVAL_MS + 60_000)).toBe(true);
  });

  it("rejects invalid ids and domain checks without targets", () => {
    expect(() => reg({ id: "Bad Id", run: async () => null })).toThrow();
    expect(() => registerCheck({ id: "d.x", title: "d", category: "dns", scope: "domain", run: async () => null })).toThrow();
  });
});
