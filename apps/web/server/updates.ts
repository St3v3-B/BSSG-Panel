/**
 * Panel-updates (Admin > Settings > Updates): status van de lokale daemon (git), CI-status per commit
 * van GitHub (publieke API, zonder token, gecachet) en het starten van deploy/upgrade.sh via de daemon.
 */
import { panelVersionLabel, type AvailableUpdate, type CiStatus, type PanelCommit, type UpdatesStatus, type UpdatesSummary, type UpgradeRun } from "@panel/api";
import { TRPCError } from "@trpc/server";
import { eq, sql } from "drizzle-orm";
import { logActivity } from "./activity";
import { DaemonHttpError, call, daemonFor, toTrpcError } from "./daemon";
import { getDb, schema } from "./db";
import { notify } from "./notify";
import { publish } from "./realtime/bus";
import { reportError } from "./observability/errors";
import { runningRelease } from "./release-info";

/** Alleen tests: vervangt de GitHub-aanroepen. */
export const githubTransport = { fetch: (...a: Parameters<typeof fetch>) => fetch(...a) };

const REF_RE = /^(origin\/main|[0-9a-f]{7,40})$/;
export const validRef = (r: string) => REF_RE.test(r);

// ---------- instelling ----------

export async function updatesEnabled(): Promise<boolean> {
  const [row] = await getDb().select().from(schema.settings).where(eq(schema.settings.key, "updates_enabled"));
  return row?.value !== false; // standaard aan
}

export async function setUpdatesEnabled(enabled: boolean): Promise<void> {
  await getDb().insert(schema.settings).values({ key: "updates_enabled", value: enabled }).onConflictDoUpdate({ target: schema.settings.key, set: { value: enabled } });
}

// ---------- GitHub ----------

/** `owner/naam` uit PANEL_GITHUB_REPO, anders uit de git-remote (https of ssh). */
export function githubRepo(origin: string | null | undefined): string | null {
  const env = process.env.PANEL_GITHUB_REPO?.trim();
  if (env) return /^[\w.-]+\/[\w.-]+$/.test(env) ? env : null;
  const m = /(?:github\.com|@github[\w.-]*)[:/]([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/.exec(origin ?? "");
  return m ? `${m[1]}/${m[2]}` : null;
}

/**
 * Overstap naar de GitHub-organisatie (docs/development.md, "Move to the harbor-panel organisation"): zolang
 * `harbor-panel/Harbor-Panel` nog niet bestaat (tussen release 0.9.1 en de overdracht) antwoordt de API daar met 404.
 * Dan vragen we dezelfde URL bij de vorige plek, `St3v3-B/Harbor-Panel`; na de overdracht stuurt GitHub die door. Zo
 * geeft de update-checker in die periode gewoon "geen update"/CI onbekend en geen fout. TODO: verwijderen na 1.0.
 */
export const GITHUB_REPO_FALLBACK: Record<string, string> = { "harbor-panel/harbor-panel": "St3v3-B/Harbor-Panel" };

const GITHUB_HEADERS = { accept: "application/vnd.github+json", "user-agent": "panel-updates", "x-github-api-version": "2022-11-28" };

/** GET `https://api.github.com/repos/<repo>/<path>`; bij 404 op de repo van de organisatie de vorige plek. */
export async function githubApi(repo: string, path: string): Promise<Response> {
  const get = (r: string) => githubTransport.fetch(`https://api.github.com/repos/${r}/${path}`, { headers: GITHUB_HEADERS, signal: AbortSignal.timeout(8_000) });
  const res = await get(repo);
  const fallback = GITHUB_REPO_FALLBACK[repo.toLowerCase()];
  if (res.status !== 404 || !fallback) return res;
  return get(fallback);
}

const ciCache = new Map<string, { status: CiStatus; at: number }>();
const CI_FINAL_TTL = 60 * 60_000;
const CI_SOFT_TTL = 60_000;
export const resetCiCache = () => (ciCache.clear(), releaseCache.clear());

// ---------- release klaar? ----------

/**
 * Een nieuwe versie wordt pas aangeboden als de GitHub-release `v<versie>` zijn bestanden heeft: SHA256SUMS (daemon-binaries
 * en IMAGES) én de cosign-handtekening daarvan (`SHA256SUMS.sigstore.json`). De release-workflow uploadt die twee als
 * laatste, na de ondertekende images; zonder handtekening zou install.sh (PANEL_VERIFY) de daemon weigeren.
 * Gecachet: klaar 1 uur, niet klaar of onbekend 2 minuten. Zonder repo (geen GitHub-origin) altijd klaar.
 */
const releaseCache = new Map<string, { ready: boolean; at: number }>();
export const RELEASE_ASSETS = ["SHA256SUMS", "SHA256SUMS.sigstore.json"] as const;
export async function releaseReady(repo: string | null, version: string): Promise<boolean> {
  if (!repo || process.env.PANEL_UPDATES_SKIP_RELEASE_CHECK === "1") return true;
  const key = `${repo}@${version}`;
  const hit = releaseCache.get(key);
  const now = Date.now();
  if (hit && now - hit.at < (hit.ready ? 60 * 60_000 : 2 * 60_000)) return hit.ready;
  let ready = false;
  try {
    const res = await githubApi(repo, `releases/tags/v${encodeURIComponent(version)}`);
    if (res.ok) {
      const names = new Set((((await res.json()) as { assets?: Array<{ name?: string }> }).assets ?? []).map((a) => a.name));
      ready = RELEASE_ASSETS.every((n) => names.has(n));
    }
  } catch {
    /* niet bereikbaar: nog niet aanbieden */
  }
  releaseCache.set(key, { ready, at: now });
  return ready;
}

/** Houdt een nieuwe versie achter zolang de release nog niet klaar is (zie releaseReady). */
async function gateRelease(v: VersionInfo, st: { latest_version?: string | null } | null, repo: string | null): Promise<VersionInfo> {
  // Alleen versies uit VERSION.md (niet het oude commit-getal zonder releases).
  if (v.upToDate !== false || !v.latestVersion || v.latestVersion !== st?.latest_version) return v;
  if (await releaseReady(repo, v.latestVersion)) return v;
  return { ...v, latestVersion: v.currentVersion, behind: 0, upToDate: true };
}

interface CheckRun { status: string; conclusion: string | null }

export function summarizeRuns(runs: CheckRun[]): CiStatus {
  if (runs.length === 0) return "none";
  if (runs.some((r) => r.status !== "completed")) return "pending";
  if (runs.some((r) => ["failure", "cancelled", "timed_out", "action_required", "startup_failure", "stale"].includes(r.conclusion ?? ""))) return "failure";
  return "success";
}

export async function ciFor(repo: string | null, sha: string): Promise<CiStatus> {
  if (!repo || !/^[0-9a-f]{7,40}$/.test(sha)) return "unknown";
  const key = `${repo}@${sha}`;
  const hit = ciCache.get(key);
  const now = Date.now();
  if (hit && now - hit.at < (hit.status === "success" || hit.status === "failure" ? CI_FINAL_TTL : CI_SOFT_TTL)) return hit.status;
  let status: CiStatus = "unknown";
  try {
    const res = await githubApi(repo, `commits/${sha}/check-runs?per_page=100`);
    if (res.ok) status = summarizeRuns(((await res.json()) as { check_runs?: CheckRun[] }).check_runs ?? []);
  } catch {
    /* unknown */
  }
  ciCache.set(key, { status, at: now });
  return status;
}

// ---------- versie ----------

export function runningVersion(): PanelCommit | null {
  const sha = process.env.PANEL_COMMIT?.trim();
  if (!sha || sha === "unknown") return null;
  return { sha, date: process.env.PANEL_COMMIT_DATE?.trim() || null, message: process.env.PANEL_COMMIT_MESSAGE?.trim() ?? "" };
}

export { runningRelease } from "./release-info";

const VERSION_RE = /^\d+\.\d+\.\d+$/;
/** Vergelijkt twee MAJOR.MINOR.PATCH-versies numeriek: -1, 0 of 1. */
export function compareVersions(a: string, b: string): number {
  const pa = a.split(".").map(Number);
  const pb = b.split(".").map(Number);
  for (let i = 0; i < 3; i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d) return d < 0 ? -1 : 1;
  }
  return 0;
}

/** Oud versienummer (git rev-list --count), alleen nog als fallback zonder VERSION.md; null = onbekend. */
export function runningNumber(): number | null {
  const n = Number(process.env.PANEL_COMMIT_NUMBER?.trim());
  return Number.isInteger(n) && n > 0 ? n : null;
}

const sameSha = (a: string, b: string) => a.length >= 7 && b.length >= 7 && (a.startsWith(b) || b.startsWith(a));

interface DaemonVersionFields {
  current: { sha: string };
  commits?: unknown[] | null;
  current_number?: number | null;
  latest_number?: number | null;
  behind?: number | null;
  last_fetch?: string | null;
  current_version?: string | null;
  latest_version?: string | null;
}

export type VersionInfo = Pick<UpdatesStatus, "currentVersion" | "latestVersion" | "behind" | "upToDate" | "checkedAt">;

/**
 * Versies en achterstand uit de daemonstatus. Met VERSION.md: alleen een hogere versie op origin/main is een update
 * (pushes zonder nieuw versienummer niet). De versie die draait is de ingebakken PANEL_VERSION, anders die van de
 * checkout. Zonder VERSION.md (oude checkouts) geldt het oude commit-getal.
 */
export function versionInfo(st: DaemonVersionFields | null, fallbackCheckedAt: number | null = null): VersionInfo {
  const running = runningVersion();
  const checkoutIsRunning = !running || sameSha(running.sha, st?.current.sha ?? "");
  const checkedAtV = st?.last_fetch ? new Date(st.last_fetch) : fallbackCheckedAt !== null ? new Date(fallbackCheckedAt) : null;
  const checkedAtOk = checkedAtV && !Number.isNaN(checkedAtV.getTime()) ? checkedAtV : null;
  const curRel = runningRelease() ?? (checkoutIsRunning && st?.current_version && VERSION_RE.test(st.current_version) ? st.current_version : null);
  const latRel = st?.latest_version && VERSION_RE.test(st.latest_version) ? st.latest_version : null;
  if (latRel) {
    const newer = curRel === null || compareVersions(latRel, curRel) > 0;
    const behind = !newer ? 0 : checkoutIsRunning && typeof st?.behind === "number" && st.behind > 0 ? st.behind : Math.max(1, st?.commits?.length ?? 1);
    return { currentVersion: curRel, latestVersion: latRel, behind, upToDate: !newer, checkedAt: checkedAtOk };
  }
  const current = runningNumber() ?? (checkoutIsRunning ? (st?.current_number ?? null) : null);
  const latest = st?.latest_number ?? null;
  let behind: number | null = null;
  if (st) {
    if (checkoutIsRunning && typeof st.behind === "number") behind = st.behind;
    else if (current !== null && latest !== null) behind = Math.max(0, latest - current);
    else if (checkoutIsRunning && (st.commits?.length ?? 50) < 50) behind = st.commits!.length;
  }
  const checkedAt = st?.last_fetch ? new Date(st.last_fetch) : fallbackCheckedAt !== null ? new Date(fallbackCheckedAt) : null;
  const currentVersion = panelVersionLabel(current);
  return {
    currentVersion,
    latestVersion: behind === 0 ? currentVersion : panelVersionLabel(latest),
    behind,
    upToDate: behind === null ? null : behind === 0,
    checkedAt: checkedAt && !Number.isNaN(checkedAt.getTime()) ? checkedAt : null,
  };
}

async function localNode() {
  const [n] = await getDb().select().from(schema.nodes).where(eq(schema.nodes.isLocal, true));
  return n ?? null;
}

const STATES = ["idle", "running", "success", "failed", "rolled_back"] as const;
function runOf(u: unknown): UpgradeRun | null {
  if (!u || typeof u !== "object") return null;
  const r = u as Record<string, unknown>;
  const str = (k: string) => (typeof r[k] === "string" && r[k] ? (r[k] as string) : null);
  const state = STATES.find((s) => s === r.state);
  if (!state) return null;
  return { state, from: str("from") ?? "", to: str("to") ?? "", step: str("step") ?? "", started: str("started"), finished: str("finished"), error: str("error") };
}

const msg = (e: unknown) => (e instanceof TRPCError ? e.message : e instanceof Error ? e.message : String(e));

export async function updatesStatus(refresh: boolean): Promise<UpdatesStatus> {
  const enabled = await updatesEnabled();
  const base: UpdatesStatus = {
    enabled,
    current: runningVersion() ?? { sha: "unknown", date: null, message: "" },
    daemonVersion: null,
    daemonCommit: null,
    available: [],
    upgrade: null,
    logTail: "",
    canUpgrade: false,
    error: null,
    githubRepo: githubRepo(null),
    ...versionInfo(null),
  };
  const node = await localNode();
  if (!node) return { ...base, error: "NO_LOCAL_NODE" };
  let st;
  try {
    st = await call(() => daemonFor(node).getPanelUpgradeStatus(refresh));
  } catch (e) {
    const m = msg(e);
    return { ...base, error: /NOT_LOCAL/i.test(m) ? "NOT_LOCAL" : m };
  }
  if (refresh && !st.fetch_error) {
    lastFetchAt = Date.now();
    panelCache = null;
  }
  const repo = githubRepo(st.origin);
  const commits = st.commits ?? [];
  const cis = await Promise.all(commits.slice(0, 20).map((c) => ciFor(repo, c.sha)));
  const available: AvailableUpdate[] = commits.map((c, i) => ({ sha: c.sha, date: c.date ?? null, message: c.message, author: c.author ?? null, ci: cis[i] ?? "unknown" }));
  const upgrade = runOf(st.upgrade);
  void logFinished(upgrade);
  return {
    ...base,
    current: runningVersion() ?? { sha: st.current.sha, date: st.current.date ?? null, message: st.current.message },
    daemonVersion: st.daemon_version || null,
    daemonCommit: st.daemon_commit || null,
    available,
    upgrade,
    logTail: st.log_tail ?? "",
    canUpgrade: true,
    error: st.fetch_error ?? null,
    githubRepo: repo,
    ...(await gateRelease(versionInfo(st, lastFetchAt), st, repo)),
  };
}

/** Eén activiteitenlog-regel per afgeronde upgrade (de pagina pollt; dedupe via een instelling). */
async function logFinished(u: UpgradeRun | null): Promise<void> {
  if (!u || u.state === "running" || u.state === "idle" || !u.started) return;
  const id = `${u.started}/${u.state}`;
  // Atomair: alleen de aanroep die de waarde echt verandert logt (twee gelijktijdige status-polls loggen niet dubbel).
  const won = await getDb()
    .insert(schema.settings)
    .values({ key: "updates_last_logged", value: id })
    .onConflictDoUpdate({ target: schema.settings.key, set: { value: id }, setWhere: sql`${schema.settings.value} is distinct from ${JSON.stringify(id)}::jsonb` })
    .returning({ key: schema.settings.key });
  if (won.length === 0) return;
  await logActivity({ action: `admin.updates.${u.state}`, metadata: { from: u.from, to: u.to, error: u.error } });
  if (u.state === "failed" || u.state === "rolled_back") await reportError({ source: "update", kind: u.state === "failed" ? "panel_upgrade" : "panel_upgrade_rolled_back", message: u.error ?? `${u.state} at step ${u.step || "?"}`, link: "/admin/settings/updates" });
}

const precondition = (m: string) => new TRPCError({ code: "PRECONDITION_FAILED", message: m });

export async function startUpgrade(input: { ref?: string; onlyIfCiGreen: boolean }, who: { userId: number | null; ip: string | null }): Promise<{ unit: string }> {
  if (!(await updatesEnabled())) throw precondition("UPDATES_DISABLED");
  const ref = input.ref?.trim() || "origin/main";
  if (!validRef(ref)) throw new TRPCError({ code: "BAD_REQUEST", message: "INVALID_REF" });
  const node = await localNode();
  if (!node) throw new TRPCError({ code: "NOT_FOUND", message: "NO_LOCAL_NODE" });
  const daemon = daemonFor(node);
  if (input.onlyIfCiGreen) {
    const st = await call(() => daemon.getPanelUpgradeStatus(false));
    const repo = githubRepo(st.origin);
    const sha = ref === "origin/main" ? st.commits?.[0]?.sha : ref;
    if (sha) {
      const ci = await ciFor(repo, sha);
      if (ci !== "success") throw precondition("CI_NOT_GREEN");
    }
  }
  let started;
  try {
    started = await daemon.startPanelUpgrade(ref);
  } catch (e) {
    if (e instanceof DaemonHttpError && e.status === 409) throw precondition("UPGRADE_RUNNING");
    throw toTrpcError(e);
  }
  await logActivity({ action: "admin.updates.start", userId: who.userId, ip: who.ip, metadata: { ref, onlyIfCiGreen: input.onlyIfCiGreen, unit: started.unit } });
  return { unit: started.unit };
}

// ---------- samenvatting (zijbalk, dashboard) ----------

/** Hoe vaak de samenvatting origin ophaalt (git fetch via de lokale daemon), en hoe lang een antwoord geldig blijft. */
const FETCH_EVERY_MS = 6 * 60 * 60_000;
const SUMMARY_TTL_MS = 60_000;
let lastFetchAt: number | null = null;
type PanelPart = Pick<UpdatesSummary, "panelUpdates" | "latest" | "currentVersion" | "latestVersion"> & { checkedAt: Date | null };
let panelCache: { at: number; value: PanelPart } | null = null;
export const resetSummaryCache = () => {
  lastFetchAt = null;
  panelCache = null;
};

async function panelUpdates(now: number): Promise<PanelPart> {
  if (panelCache && now - panelCache.at < SUMMARY_TTL_MS) return panelCache.value;
  let value: PanelPart = { panelUpdates: null, latest: null, currentVersion: runningRelease() ?? panelVersionLabel(runningNumber()), latestVersion: null, checkedAt: lastFetchAt === null ? null : new Date(lastFetchAt) };
  const node = await localNode();
  if (node) {
    const fetch = lastFetchAt === null || now - lastFetchAt >= FETCH_EVERY_MS;
    try {
      const st = await call(() => daemonFor(node).getPanelUpgradeStatus(fetch));
      if (fetch) lastFetchAt = now;
      const c = st.commits?.[0];
      const v = await gateRelease(versionInfo(st, lastFetchAt), st, githubRepo(st.origin));
      // Met versies telt één nieuwe versie als één update (niet het aantal commits).
      const releases = v.latestVersion !== null && /^\d+\.\d+\.\d+$/.test(v.latestVersion);
      value = { panelUpdates: releases ? (v.upToDate === false ? 1 : 0) : (v.behind ?? st.commits?.length ?? 0), latest: c ? { sha: c.sha, date: c.date ?? null, message: c.message } : null, currentVersion: v.currentVersion, latestVersion: v.latestVersion, checkedAt: v.checkedAt };
    } catch {
      /* geen checkout (NOT_LOCAL) of daemon onbereikbaar: onbekend */
    }
  }
  const prev = panelCache?.value;
  panelCache = { at: now, value };
  // Update-badge live bijwerken bij admins die het panel open hebben.
  if (prev && (prev.panelUpdates !== value.panelUpdates || prev.latestVersion !== value.latestVersion)) publish({ type: "updates.changed" }, { kind: "admins" });
  return value;
}

const NOTIFIED_KEY = "panel_update_notified";
let lastUpdatesTick = 0;

/**
 * Vanuit de scheduler (hooguit elk half uur; origin zelf hooguit elke 6 uur): is er een nieuwe panelversie, dan één
 * melding `panel_update` naar de admins (per versie, ook na een herstart niet opnieuw).
 */
export async function updatesTick(now = Date.now()): Promise<boolean> {
  if (now - lastUpdatesTick < 30 * 60_000) return false;
  lastUpdatesTick = now;
  if (!(await updatesEnabled())) return false;
  const p = await panelUpdates(now);
  if (!p.panelUpdates) return false;
  const key = p.latestVersion ?? p.latest?.sha ?? null;
  if (!key) return false;
  const db = getDb();
  const [row] = await db.select().from(schema.settings).where(eq(schema.settings.key, NOTIFIED_KEY));
  if (row?.value === key) return false;
  await db.insert(schema.settings).values({ key: NOTIFIED_KEY, value: key }).onConflictDoUpdate({ target: schema.settings.key, set: { value: key } });
  await notify({ kind: "panel_update", version: p.latestVersion, behind: p.panelUpdates }, { server: null, hooks: [], admin: true });
  return true;
}

/** Alleen tests. */
export const resetUpdatesTick = () => void (lastUpdatesTick = 0);

export async function updatesSummary(outdatedNodes: UpdatesSummary["outdatedNodes"], now = Date.now()): Promise<UpdatesSummary> {
  const p = await panelUpdates(now);
  return { panelCommit: runningVersion()?.sha ?? null, ...p, outdatedNodes };
}
