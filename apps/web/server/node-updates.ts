/**
 * Nodes mee-updaten met het panel (Beheer › Updates). Het doel is altijd de release die het panel zelf draait
 * (PANEL_VERSION + PANEL_COMMIT). Het panel stuurt een remote node POST /api/node-update; de daemon start daar
 * deploy/node-update.sh als eigen systemd-unit (cosign-controle, daemon + Caddy vervangen, herstart, terugrol als de
 * nieuwe daemon niet binnen HELPER_TIMEOUT_S online komt). Het panel volgt de run via GET /api/node-update en zet hem op
 * failed als de node na PANEL_DEADLINE_MS nog niets definitiefs meldt.
 *
 * Opslag (settings): `node_updates_settings` ({ auto, window }) en per node `node_update_run:<id>` (laatste run).
 * Activiteitenlog: admin.node.update.start, admin.node.update.{success,failed,rolled_back}.
 */
import type { DaemonSchemas, NodeUpdateNode, NodeUpdateRun, NodeUpdateSettings, NodeUpdatesOverview, NodeUpdateWindow } from "@panel/api";
import { TRPCError } from "@trpc/server";
import { asc, eq, like } from "drizzle-orm";
import { logActivity } from "./activity";
import { DaemonHttpError, DaemonUnreachableError, daemonFor, toTrpcError } from "./daemon";
import { getDb, schema } from "./db";
import { getNodesLive, isStale } from "./node-cache";
import { daemonCommitOf, isOutdated, panelCommit } from "./node-version";
import { reportError } from "./observability/errors";
import { publish } from "./realtime/bus";
import { runningRelease } from "./release-info";
import { publicPanelUrl } from "./routers/nodes";

export const NODE_UPDATE_TZ = "Europe/Amsterdam";
/** Zo lang wacht de helper op de nieuwe daemon voordat hij terugrolt. */
export const HELPER_TIMEOUT_S = 180;
/** Zo lang mag een run duren (downloads + herstart + terugrol) voordat het panel hem als mislukt ziet. */
export const PANEL_DEADLINE_MS = 20 * 60_000;

/** Run zoals opgeslagen (datums als ISO-tekst). */
export interface StoredRun {
  state: NodeUpdateRun["state"];
  from: string | null;
  to: string;
  toCommit: string | null;
  step: string;
  error: string | null;
  logTail: string;
  trigger: "manual" | "auto";
  startedAt: string;
  finishedAt: string | null;
  deadline: string;
}

type DaemonStatus = DaemonSchemas["NodeUpdateStatus"];
export type Observation = { kind: "status"; status: DaemonStatus } | { kind: "unreachable" };

// ---------- onderhoudsvenster (puur) ----------

const minutes = (hhmm: string) => Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3, 5));

/** Minuten sinds middernacht in tz (standaard Europe/Amsterdam, met zomertijd). */
export function minutesOfDay(now: Date, tz = NODE_UPDATE_TZ): number {
  const parts = new Intl.DateTimeFormat("en-GB", { timeZone: tz, hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).formatToParts(now);
  const get = (t: string) => Number(parts.find((p) => p.type === t)?.value ?? 0);
  return get("hour") * 60 + get("minute");
}

/** Binnen het venster [start, end)? null = altijd; start > end loopt over middernacht; start = end = de hele dag. */
export function inWindow(now: Date, window: NodeUpdateWindow | null, tz = NODE_UPDATE_TZ): boolean {
  if (!window) return true;
  const s = minutes(window.start);
  const e = minutes(window.end);
  if (s === e) return true;
  const m = minutesOfDay(now, tz);
  return s < e ? m >= s && m < e : m >= s || m < e;
}

// ---------- planning (puur) ----------

export interface PlanNode {
  id: number;
  isLocal: boolean;
  online: boolean;
  commit: string | null;
  support: NodeUpdateNode["support"];
  run: StoredRun | null;
}

/**
 * Welke nodes de scheduler nu automatisch bijwerkt: automatisch aan, panelversie bekend, binnen het venster, remote,
 * online, achter op het panel, niet bekend als oud (support "no"), geen lopende run, en nog geen poging naar deze
 * versie (een mislukte of teruggerolde automatische update wordt niet herhaald; dat doet de admin met de knop).
 */
export function planAutoUpdates(p: { settings: NodeUpdateSettings; panelVersion: string | null; panelCommit: string | null; now: Date; nodes: PlanNode[] }): number[] {
  if (!p.settings.auto || !p.panelVersion || !p.panelCommit || !inWindow(p.now, p.settings.window)) return [];
  return p.nodes
    .filter((n) => !n.isLocal && n.online && n.support !== "no" && n.commit !== null && isOutdated(n.commit, p.panelCommit))
    .filter((n) => n.run?.state !== "running" && n.run?.to !== p.panelVersion)
    .map((n) => n.id);
}

const FINAL = new Set(["success", "failed", "rolled_back"]);

/** Volgende toestand van een lopende run na een waarneming van de node. */
export function resolveRun(run: StoredRun, obs: Observation, now: Date): StoredRun {
  if (run.state !== "running") return run;
  const late = now.getTime() > Date.parse(run.deadline);
  const fail = (error: string, step = run.step): StoredRun => ({ ...run, state: "failed", step, error, finishedAt: now.toISOString() });
  if (obs.kind === "unreachable") {
    // Tijdens de herstart even onbereikbaar is normaal; na de deadline niet meer.
    return late ? fail("NODE_OFFLINE: the node did not come back online after the update") : { ...run, step: run.step === "queued" ? run.step : "restart" };
  }
  const st = obs.status;
  if (st.to !== run.to || st.state === "idle") return late ? fail("NO_STATUS: the node reports no update to this version") : run;
  const next: StoredRun = { ...run, step: st.step || run.step, logTail: st.log_tail ?? run.logTail, from: run.from ?? (st.from || null) };
  if (FINAL.has(st.state)) return { ...next, state: st.state as StoredRun["state"], error: st.error ?? null, finishedAt: st.finished ?? now.toISOString() };
  return late ? { ...fail("TIMEOUT: the update did not finish in time", next.step), logTail: next.logTail } : next;
}

export function runOut(r: StoredRun): NodeUpdateRun {
  return { state: r.state, from: r.from, to: r.to, step: r.step, error: r.error, logTail: r.logTail, trigger: r.trigger, startedAt: new Date(r.startedAt), finishedAt: r.finishedAt ? new Date(r.finishedAt) : null };
}

/** Handmatig commando (als root op de node) voor nodes zonder update-endpoint. */
export function manualCommand(panelUrl: string, version: string | null): string | null {
  return version ? `curl -fsSL ${panelUrl.replace(/\/+$/, "")}/join | sudo bash -s -- --update ${version}` : null;
}

// ---------- opslag ----------

const SETTINGS_KEY = "node_updates_settings";
const RUN_PREFIX = "node_update_run:";
const DEFAULT_SETTINGS: NodeUpdateSettings = { auto: false, window: { start: "03:00", end: "05:00" } };

export async function getNodeUpdateSettings(): Promise<NodeUpdateSettings> {
  const [row] = await getDb().select().from(schema.settings).where(eq(schema.settings.key, SETTINGS_KEY));
  const v = row?.value as Partial<NodeUpdateSettings> | undefined;
  return v && typeof v.auto === "boolean" ? { auto: v.auto, window: v.window ?? null } : DEFAULT_SETTINGS;
}

export async function setNodeUpdateSettings(v: NodeUpdateSettings): Promise<void> {
  await getDb().insert(schema.settings).values({ key: SETTINGS_KEY, value: v }).onConflictDoUpdate({ target: schema.settings.key, set: { value: v } });
}

async function loadRuns(): Promise<Map<number, StoredRun>> {
  const rows = await getDb().select().from(schema.settings).where(like(schema.settings.key, `${RUN_PREFIX}%`));
  return new Map(rows.map((r) => [Number(r.key.slice(RUN_PREFIX.length)), r.value as StoredRun]));
}

async function saveRun(nodeId: number, run: StoredRun): Promise<void> {
  const key = `${RUN_PREFIX}${nodeId}`;
  await getDb().insert(schema.settings).values({ key, value: run }).onConflictDoUpdate({ target: schema.settings.key, set: { value: run } });
}

// ---------- nodes ----------

type NodeRow = typeof schema.nodes.$inferSelect;

/** Ondersteunt de daemon POST /api/node-update? Gecachet (10 min), alleen voor bereikbare nodes gevraagd. */
const supportCache = new Map<number, { v: "yes" | "no"; at: number }>();
export const resetNodeUpdateCache = () => supportCache.clear();

async function observe(n: NodeRow): Promise<{ support: NodeUpdateNode["support"]; obs: Observation }> {
  try {
    const status = await daemonFor(n).getNodeUpdate();
    supportCache.set(n.id, { v: "yes", at: Date.now() });
    return { support: "yes", obs: { kind: "status", status } };
  } catch (e) {
    if (e instanceof DaemonHttpError && (e.status === 404 || e.status === 405)) {
      supportCache.set(n.id, { v: "no", at: Date.now() });
      return { support: "no", obs: { kind: "unreachable" } };
    }
    return { support: "unknown", obs: { kind: "unreachable" } };
  }
}

const tail = (s: string, n = 20) => s.split("\n").slice(-n).join("\n");

async function logFinal(n: NodeRow, r: StoredRun): Promise<void> {
  await logActivity({ action: `admin.node.update.${r.state}`, metadata: { id: n.id, name: n.name, from: r.from, to: r.to, trigger: r.trigger, step: r.step, error: r.error, log: tail(r.logTail) } });
  if (r.state !== "success") await reportError({ source: "update", kind: r.state === "failed" ? "node_update" : "node_update_rolled_back", message: `${n.name}: ${r.error ?? r.state}`, nodeId: n.id, link: "/admin/settings/updates" });
  publish({ type: "updates.changed" }, { kind: "admins" });
}

/** Werkt lopende runs bij met wat de nodes melden; geeft de (bijgewerkte) runs en de support per node terug. */
async function refresh(nodes: NodeRow[], now = new Date()) {
  const runs = await loadRuns();
  const support = new Map<number, NodeUpdateNode["support"]>();
  await Promise.all(
    nodes.map(async (n) => {
      if (n.isLocal) return void support.set(n.id, "local");
      const cached = supportCache.get(n.id);
      const run = runs.get(n.id) ?? null;
      if (run?.state !== "running" && cached && Date.now() - cached.at < 10 * 60_000) return void support.set(n.id, cached.v);
      const o = await observe(n);
      support.set(n.id, o.support === "unknown" && cached ? cached.v : o.support);
      if (run?.state !== "running") return;
      const next = resolveRun(run, o.obs, now);
      if (JSON.stringify(next) === JSON.stringify(run)) return;
      runs.set(n.id, next);
      await saveRun(n.id, next);
      if (next.state !== "running") await logFinal(n, next);
    }),
  );
  return { runs, support };
}

async function nodeRows(): Promise<NodeRow[]> {
  return getDb().select().from(schema.nodes).orderBy(asc(schema.nodes.id));
}

async function liveInfo(nodes: NodeRow[]) {
  const live = await getNodesLive(nodes.map((n) => n.id));
  return new Map(
    nodes.map((n) => {
      const l = live.get(n.id) ?? null;
      const online = !!l && l.online && !isStale(l);
      return [n.id, { online, commit: daemonCommitOf(l?.system?.version ?? n.daemonVersion, l?.system?.commit) }];
    }),
  );
}

export async function nodeUpdatesOverview(now = new Date()): Promise<NodeUpdatesOverview> {
  const nodes = await nodeRows();
  const [settings, info, { runs, support }] = await Promise.all([getNodeUpdateSettings(), liveInfo(nodes), refresh(nodes, now)]);
  const version = runningRelease();
  return {
    panelVersion: version,
    panelCommit: panelCommit(),
    settings,
    inWindow: inWindow(now, settings.window),
    manualCommand: manualCommand(publicPanelUrl(), version),
    nodes: nodes.map((n) => {
      const i = info.get(n.id)!;
      const r = runs.get(n.id);
      return { id: n.id, name: n.name, isLocal: n.isLocal, online: i.online, commit: i.commit, outdated: isOutdated(i.commit), support: support.get(n.id) ?? "unknown", run: r ? runOut(r) : null };
    }),
  };
}

const precondition = (m: string) => new TRPCError({ code: "PRECONDITION_FAILED", message: m });

/** Start de update van één remote node naar de panelversie. */
export async function startNodeUpdate(n: NodeRow, trigger: "manual" | "auto", who: { userId: number | null; ip: string | null }, now = new Date()): Promise<StoredRun> {
  if (n.isLocal) throw new TRPCError({ code: "BAD_REQUEST", message: "LOCAL_NODE" });
  const version = runningRelease();
  if (!version) throw precondition("NO_PANEL_VERSION");
  const runs = await loadRuns();
  if (runs.get(n.id)?.state === "running") throw precondition("NODE_UPDATE_RUNNING");
  const commit = panelCommit();
  const info = (await liveInfo([n])).get(n.id)!;
  try {
    await daemonFor(n).startNodeUpdate({ version, ...(commit && commit.length >= 7 ? { commit } : {}), timeout_seconds: HELPER_TIMEOUT_S });
  } catch (e) {
    if (e instanceof DaemonHttpError && (e.status === 404 || e.status === 405)) {
      supportCache.set(n.id, { v: "no", at: Date.now() });
      throw precondition("NODE_UPDATE_UNSUPPORTED");
    }
    if (e instanceof DaemonHttpError && e.status === 409) throw precondition("NODE_UPDATE_RUNNING");
    if (e instanceof DaemonUnreachableError) throw toTrpcError(e);
    throw e instanceof DaemonHttpError ? precondition(`NODE_UPDATE_FAILED: ${e.message}`) : toTrpcError(e);
  }
  supportCache.set(n.id, { v: "yes", at: Date.now() });
  const run: StoredRun = { state: "running", from: info.commit, to: version, toCommit: commit, step: "queued", error: null, logTail: "", trigger, startedAt: now.toISOString(), finishedAt: null, deadline: new Date(now.getTime() + PANEL_DEADLINE_MS).toISOString() };
  await saveRun(n.id, run);
  await logActivity({ action: "admin.node.update.start", userId: who.userId, ip: who.ip, metadata: { id: n.id, name: n.name, from: info.commit, to: version, trigger } });
  publish({ type: "updates.changed" }, { kind: "admins" });
  return run;
}

export async function updateNodeById(id: number, who: { userId: number | null; ip: string | null }): Promise<NodeUpdateRun> {
  const [n] = await getDb().select().from(schema.nodes).where(eq(schema.nodes.id, id));
  if (!n) throw new TRPCError({ code: "NOT_FOUND", message: "NODE_NOT_FOUND" });
  return runOut(await startNodeUpdate(n, "manual", who));
}

/** "Alle nodes bijwerken": elke remote node die achterloopt en online is. */
export async function updateAllNodes(who: { userId: number | null; ip: string | null }) {
  const nodes = (await nodeRows()).filter((n) => !n.isLocal);
  const info = await liveInfo(nodes);
  const started: number[] = [];
  const skipped: Array<{ id: number; reason: string }> = [];
  for (const n of nodes) {
    const i = info.get(n.id)!;
    if (!isOutdated(i.commit)) continue;
    if (!i.online) {
      skipped.push({ id: n.id, reason: "OFFLINE" });
      continue;
    }
    try {
      await startNodeUpdate(n, "manual", who);
      started.push(n.id);
    } catch (e) {
      skipped.push({ id: n.id, reason: e instanceof TRPCError ? e.message : String(e) });
    }
  }
  return { started, skipped };
}

let lastTick = 0;
/** Alleen tests. */
export const resetNodeUpdatesTick = () => void (lastTick = 0);

/** Scheduler (elke minuut): lopende runs bijwerken en automatische updates starten. */
export async function nodeUpdatesTick(now = new Date()): Promise<number[]> {
  if (now.getTime() - lastTick < 55_000) return [];
  lastTick = now.getTime();
  const nodes = await nodeRows();
  const [settings, info, { runs, support }] = await Promise.all([getNodeUpdateSettings(), liveInfo(nodes), refresh(nodes, now)]);
  const ids = planAutoUpdates({
    settings,
    panelVersion: runningRelease(),
    panelCommit: panelCommit(),
    now,
    nodes: nodes.map((n) => ({ id: n.id, isLocal: n.isLocal, online: info.get(n.id)!.online, commit: info.get(n.id)!.commit, support: support.get(n.id) ?? "unknown", run: runs.get(n.id) ?? null })),
  });
  const started: number[] = [];
  for (const id of ids) {
    const n = nodes.find((x) => x.id === id)!;
    try {
      await startNodeUpdate(n, "auto", { userId: null, ip: null }, now);
      started.push(id);
    } catch (e) {
      // Niet elke minuut opnieuw: de mislukte start telt als poging naar deze versie.
      const error = e instanceof Error ? e.message : String(e);
      const run: StoredRun = { state: "failed", from: info.get(id)!.commit, to: runningRelease()!, toCommit: panelCommit(), step: "start", error, logTail: "", trigger: "auto", startedAt: now.toISOString(), finishedAt: now.toISOString(), deadline: now.toISOString() };
      await saveRun(id, run);
      await logFinal(n, run);
    }
  }
  return started;
}
