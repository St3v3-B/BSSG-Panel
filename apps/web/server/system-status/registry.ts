/**
 * Check-registry van Beheer › Systeemstatus (docs/system-status.md).
 *
 * Een check registreert zich met `registerCheck({ id, title, category, scope, run, ... })`. De registry bepaalt de
 * doelen (globaal, elke node of elk domein), draait `run` per doel met een timeout, en bewaart de uitslagen met
 * tijdstempel in `settings` (`system_status_results`), zodat de pagina alleen de cache leest. Elke 15 minuten opnieuw
 * (scheduler → systemStatusTick) en via "Nu controleren" (runChecks). Negeren staat in `system_status_ignored`.
 *
 * Een check die niet van toepassing is (bv. mail uit) geeft `null` terug: dan is er geen uitslag.
 * Een fout of timeout in `run` wordt een uitslag `unknown` met de foutmelding, nooit een crash van de ronde.
 */
import type { SystemCheckCategory, SystemCheckFix, SystemCheckResult, SystemCheckStatus, SystemCheckTarget, SystemChecklistState, SystemStatusOverview } from "@panel/api";
import { eq, inArray } from "drizzle-orm";
import { getDb, schema } from "../db";

export type CheckScope = SystemCheckTarget["kind"];

/** Uitslag van `run`. Bij meerdere uitslagen per doel (bv. de host-checks) geeft elke uitslag een eigen `id`. */
export interface CheckOutcome {
  status: SystemCheckStatus;
  message: string;
  /** Vertaalsleutel onder `systemStatus.msg` in de UI (nl+en), met `params`; zonder vertaling toont de UI `message`. */
  messageKey?: string;
  params?: Record<string, string | number | null | undefined>;
  fixHint?: string;
  fixHintKey?: string;
  /** Commando's om te kopiëren (nooit automatisch uitgevoerd). */
  commands?: string[];
  /** Link naar de pagina waar het opgelost wordt, of een actie uit `fix` van de check. */
  fixAction?: SystemCheckFix | null;
  /** Alleen bij meerdere uitslagen per doel: eigen check-id (bv. `host.firewall`), titel, categorie. */
  id?: string;
  title?: string;
  category?: SystemCheckCategory;
  checklist?: boolean;
}

export interface CheckContext {
  now: Date;
}

export interface CheckDefinition {
  /** Uniek, met een punt als scheiding (`node.online`, `mail.checks`, `host`). */
  id: string;
  title: string;
  category: SystemCheckCategory;
  scope: CheckScope;
  /**
   * Doelen. Standaard: scope `global` → één, `node` → alle nodes. Bij scope `domain` verplicht. Een lege lijst = geen
   * uitslagen.
   */
  targets?: () => Promise<SystemCheckTarget[]>;
  run: (target: SystemCheckTarget, ctx: CheckContext) => Promise<CheckOutcome | CheckOutcome[] | null>;
  /**
   * Veilige, omkeerbare herstelacties (id → functie), alleen voor uitslagen met `fixAction: { kind: "action", id }`.
   * Na de actie draait de registry de check voor dat doel opnieuw.
   */
  fix?: Record<string, (target: SystemCheckTarget, result: SystemCheckResult) => Promise<void>>;
  /** Hoort bij de checklist na installatie (banner). */
  checklist?: boolean;
  /** Timeout per doel (standaard 20 s). */
  timeoutMs?: number;
}

/** Bewaarde uitslag: de uitslag plus de bron (check-definitie + doel) voor gedeeltelijke rondes. */
type Stored = Omit<SystemCheckResult, "ignored" | "checkedAt"> & { source: string; checkedAt: string };
interface StoredRun {
  lastRunAt: string | null;
  results: Stored[];
}
interface ChecklistFlags {
  /** Na een verse installatie: banner tonen tot alles groen of genegeerd is. */
  pending: boolean;
  dismissed?: boolean;
}

/** Opslag van JSON-waarden (standaard de settings-tabel; tests: geheugen). */
export interface StatusStore {
  get<T>(key: string): Promise<T | null>;
  set(key: string, value: unknown): Promise<void>;
}

export const RESULTS_KEY = "system_status_results";
export const IGNORED_KEY = "system_status_ignored";
export const CHECKLIST_KEY = "system_checklist";
export const INTERVAL_MS = 15 * 60_000;
const DEFAULT_TIMEOUT_MS = 20_000;

const settingsStore: StatusStore = {
  async get<T>(key: string) {
    const [r] = await getDb().select().from(schema.settings).where(eq(schema.settings.key, key));
    return (r?.value ?? null) as T | null;
  },
  async set(key, value) {
    await getDb()
      .insert(schema.settings)
      .values({ key, value })
      .onConflictDoUpdate({ target: schema.settings.key, set: { value, updatedAt: new Date() } });
  },
};

export class MemoryStatusStore implements StatusStore {
  readonly data = new Map<string, unknown>();
  async get<T>(key: string) {
    return (this.data.has(key) ? structuredClone(this.data.get(key)) : null) as T | null;
  }
  async set(key: string, value: unknown) {
    this.data.set(key, structuredClone(value));
  }
}

const g = globalThis as unknown as {
  __systemChecks?: Map<string, CheckDefinition>;
  __systemStatus?: { store: StatusStore; running: Promise<void> | null; lastTick: number };
};
const defs = (g.__systemChecks ??= new Map());
const state = (g.__systemStatus ??= { store: settingsStore, running: null, lastTick: 0 });

/** Registreert (of vervangt) een check. */
export function registerCheck(def: CheckDefinition): void {
  if (!/^[a-z0-9][a-z0-9_.-]{0,79}$/.test(def.id)) throw new Error(`invalid check id: ${def.id}`);
  if (def.scope === "domain" && !def.targets) throw new Error(`check ${def.id}: scope domain needs targets()`);
  defs.set(def.id, def);
}

export function unregisterCheck(id: string): void {
  defs.delete(id);
}

export function registeredChecks(): CheckDefinition[] {
  return [...defs.values()];
}

/** Alleen tests: andere opslag (geheugen) en schone toestand. */
export function setStatusStore(store: StatusStore | null): void {
  state.store = store ?? settingsStore;
  state.running = null;
  state.lastTick = 0;
}

export function targetKey(t: SystemCheckTarget): string {
  return t.kind === "global" ? "global" : t.kind === "node" ? `node:${t.id}` : `domain:${t.name}`;
}

async function defaultTargets(def: CheckDefinition): Promise<SystemCheckTarget[]> {
  if (def.targets) return def.targets();
  if (def.scope === "global") return [{ kind: "global" }];
  const rows = await getDb().select({ id: schema.nodes.id, name: schema.nodes.name }).from(schema.nodes).orderBy(schema.nodes.id);
  return rows.map((n) => ({ kind: "node" as const, id: n.id, name: n.name }));
}

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    p.finally(() => clearTimeout(timer)),
    new Promise<T>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`timeout after ${Math.round(ms / 1000)} s`)), ms);
      timer.unref?.();
    }),
  ]);
}

const strParams = (p: CheckOutcome["params"]): Record<string, string> => Object.fromEntries(Object.entries(p ?? {}).filter(([, v]) => v !== null && v !== undefined).map(([k, v]) => [k, String(v)]));

function toStored(def: CheckDefinition, target: SystemCheckTarget, o: CheckOutcome, now: Date): Stored {
  const checkId = o.id ?? def.id;
  return {
    source: `${def.id}|${targetKey(target)}`,
    key: `${checkId}|${targetKey(target)}`,
    checkId,
    category: o.category ?? def.category,
    target,
    status: o.status,
    title: o.title ?? def.title,
    message: o.message,
    messageKey: o.messageKey ?? null,
    params: strParams(o.params),
    fixHint: o.fixHint ?? null,
    fixHintKey: o.fixHintKey ?? null,
    commands: o.commands ?? [],
    fixAction: o.fixAction ?? null,
    checklist: o.checklist ?? def.checklist ?? false,
    checkedAt: now.toISOString(),
  };
}

/** Eén check voor één doel; fouten worden een uitslag `unknown`. */
async function runOne(def: CheckDefinition, target: SystemCheckTarget, now: Date): Promise<Stored[]> {
  try {
    const out = await withTimeout(def.run(target, { now }), def.timeoutMs ?? DEFAULT_TIMEOUT_MS);
    if (!out) return [];
    return (Array.isArray(out) ? out : [out]).map((o) => toStored(def, target, o, now));
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    return [toStored(def, target, { status: "unknown", message: msg, messageKey: "check_error", params: { error: msg } }, now)];
  }
}

async function loadRun(): Promise<StoredRun> {
  const v = await state.store.get<StoredRun>(RESULTS_KEY);
  return v && Array.isArray(v.results) ? v : { lastRunAt: null, results: [] };
}

/**
 * Controleert nu. Zonder filter: alle checks voor alle doelen (vervangt de hele cache, ook uitslagen van verdwenen
 * nodes/domeinen). Met `checkId` en/of `target`: alleen die (de rest van de cache blijft).
 */
export async function runChecks(filter: { checkId?: string; target?: SystemCheckTarget } = {}, now = new Date()): Promise<void> {
  const full = !filter.checkId && !filter.target;
  if (full && state.running) return state.running;
  const job = (async () => {
    // checkId mag ook een sub-id zijn (host.firewall → de definitie "host").
    const selected = registeredChecks().filter((d) => !filter.checkId || d.id === filter.checkId || filter.checkId.startsWith(`${d.id}.`));
    const sources = new Set<string>();
    const fresh: Stored[] = [];
    await Promise.all(
      selected.map(async (def) => {
        let targets = await defaultTargets(def).catch(() => [] as SystemCheckTarget[]);
        if (filter.target) targets = targets.filter((t) => targetKey(t) === targetKey(filter.target!));
        await Promise.all(
          targets.map(async (t) => {
            sources.add(`${def.id}|${targetKey(t)}`);
            fresh.push(...(await runOne(def, t, now)));
          }),
        );
      }),
    );
    const prev = await loadRun();
    const kept = full ? [] : prev.results.filter((r) => !sources.has(r.source));
    const results = [...kept, ...fresh];
    await state.store.set(RESULTS_KEY, { lastRunAt: full ? now.toISOString() : prev.lastRunAt, results } satisfies StoredRun);
    await settleChecklist(results);
  })();
  if (full) {
    state.running = job.finally(() => {
      state.running = null;
    });
    return state.running;
  }
  return job;
}

async function ignoredKeys(): Promise<Set<string>> {
  const v = await state.store.get<string[]>(IGNORED_KEY);
  return new Set(Array.isArray(v) ? v : []);
}

const RANK: Record<SystemCheckStatus, number> = { fail: 0, warn: 1, unknown: 2, ok: 3 };

/** Rood bovenaan, dan oranje, onbekend en groen; genegeerd helemaal onderaan. */
export function sortResults(rs: SystemCheckResult[]): SystemCheckResult[] {
  return [...rs].sort((a, b) => Number(a.ignored) - Number(b.ignored) || RANK[a.status] - RANK[b.status] || a.category.localeCompare(b.category) || a.key.localeCompare(b.key));
}

async function currentResults(): Promise<{ run: StoredRun; results: SystemCheckResult[] }> {
  const [run, ignored] = await Promise.all([loadRun(), ignoredKeys()]);
  const results = run.results.map(({ source: _s, ...r }) => ({ ...r, checkedAt: new Date(r.checkedAt), ignored: ignored.has(r.key) }));
  return { run, results: sortResults(results) };
}

function checklistOf(results: SystemCheckResult[], flags: ChecklistFlags | null): SystemChecklistState {
  const items = results.filter((r) => r.checklist);
  const open = items.filter((r) => r.status !== "ok" && !r.ignored).length;
  return { show: !!flags?.pending && !flags.dismissed && open > 0, open, total: items.length };
}

/** Alles groen of genegeerd: de checklist is klaar, de banner komt niet meer terug. */
async function settleChecklist(stored?: Stored[]): Promise<void> {
  const flags = await state.store.get<ChecklistFlags>(CHECKLIST_KEY);
  if (!flags?.pending) return;
  const ignored = await ignoredKeys();
  const items = (stored ?? (await loadRun()).results).filter((r) => r.checklist);
  if (items.length && items.every((r) => r.status === "ok" || ignored.has(r.key))) await state.store.set(CHECKLIST_KEY, { ...flags, pending: false });
}

export async function overview(): Promise<SystemStatusOverview> {
  const [{ run, results }, flags] = await Promise.all([currentResults(), state.store.get<ChecklistFlags>(CHECKLIST_KEY)]);
  return {
    results,
    lastRunAt: run.lastRunAt ? new Date(run.lastRunAt) : null,
    running: !!state.running,
    checklist: checklistOf(results, flags),
    checks: registeredChecks().map((d) => ({ id: d.id, category: d.category, scope: d.scope })),
  };
}

export async function checklistState(): Promise<SystemChecklistState> {
  const [{ results }, flags] = await Promise.all([currentResults(), state.store.get<ChecklistFlags>(CHECKLIST_KEY)]);
  return checklistOf(results, flags);
}

export async function findResult(key: string): Promise<SystemCheckResult | null> {
  return (await currentResults()).results.find((r) => r.key === key) ?? null;
}

export async function setIgnored(key: string, ignored: boolean): Promise<void> {
  const set = await ignoredKeys();
  if (ignored) set.add(key);
  else set.delete(key);
  await state.store.set(IGNORED_KEY, [...set].sort());
  await settleChecklist();
}

export async function dismissChecklist(): Promise<void> {
  const flags = (await state.store.get<ChecklistFlags>(CHECKLIST_KEY)) ?? { pending: false };
  await state.store.set(CHECKLIST_KEY, { ...flags, dismissed: true });
}

/**
 * Bij de start (boot): bestaat de checklist-vlag nog niet, dan is dit een verse installatie als de wizard nog niet
 * voltooid is en er geen servers zijn → banner aan. Bestaande installaties krijgen hem niet (de pagina wel).
 */
export async function initChecklist(isFresh: () => Promise<boolean>): Promise<boolean> {
  const cur = await state.store.get<ChecklistFlags>(CHECKLIST_KEY);
  if (cur) return cur.pending;
  const pending = await isFresh();
  await state.store.set(CHECKLIST_KEY, { pending } satisfies ChecklistFlags);
  return pending;
}

/** Voert de veilige actie van een uitslag uit en controleert die check voor dat doel opnieuw. */
export async function runFix(key: string): Promise<SystemCheckResult | null> {
  const res = await findResult(key);
  if (!res) return null;
  if (res.fixAction?.kind !== "action") throw new FixNotAvailable();
  const sourceId = registeredChecks().find((d) => d.id === res.checkId || res.checkId.startsWith(`${d.id}.`));
  const fn = sourceId?.fix?.[res.fixAction.id];
  if (!sourceId || !fn) throw new FixNotAvailable();
  await fn(res.target, res);
  await runChecks({ checkId: sourceId.id, target: res.target });
  return findResult(key);
}

export class FixNotAvailable extends Error {
  constructor() {
    super("FIX_NOT_AVAILABLE");
  }
}

/** Vanuit de scheduler: elke INTERVAL_MS een volledige ronde op de achtergrond (de tik wacht er niet op). */
export async function systemStatusTick(now = Date.now()): Promise<boolean> {
  if (now - state.lastTick < 60_000) return false;
  state.lastTick = now;
  const run = await loadRun();
  if (run.lastRunAt && now - new Date(run.lastRunAt).getTime() < INTERVAL_MS) return false;
  void runChecks({}, new Date(now)).catch((e) => console.error("[system-status] run failed:", e));
  return true;
}

/** Alleen tests: ruim een sleutel op (bv. na een test met de echte opslag). */
export async function clearStoredStatus(): Promise<void> {
  await getDb().delete(schema.settings).where(inArray(schema.settings.key, [RESULTS_KEY, IGNORED_KEY, CHECKLIST_KEY]));
}
