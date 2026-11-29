/**
 * Metrics van dit panelproces (in het geheugen): tRPC-verzoeken, duur en fouten per procedure. Labels hebben alleen
 * een begrensde verzameling waarden: het procedurepad (uit het contract, ~700 mogelijk; alleen wat echt aangeroepen
 * wordt verschijnt) en de tRPC-foutcode. Geen gebruikers, servers of IP's.
 *
 * Elk panelproces telt voor zichzelf (Prometheus telt meerdere instanties op). De monitoringpagina gebruikt de
 * deltas per minuut uit `takeWindow` (sampler.ts).
 */
import type { TRPCError } from "@trpc/server";

/** Bovengrenzen van de duur-buckets (seconden). */
export const BUCKETS = [0.01, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10] as const;

/** tRPC-code → HTTP-status zoals de fetch-adapter die geeft (alleen 5xx tellen als "fout"). */
const HTTP: Partial<Record<TRPCError["code"], number>> = {
  INTERNAL_SERVER_ERROR: 500,
  NOT_IMPLEMENTED: 501,
  BAD_GATEWAY: 502,
  SERVICE_UNAVAILABLE: 503,
  GATEWAY_TIMEOUT: 504,
};
export const isServerError = (code: TRPCError["code"]) => (HTTP[code] ?? 0) >= 500;

interface Proc {
  /** per code ("OK" bij succes) */
  calls: Map<string, number>;
  buckets: number[];
  sum: number;
  count: number;
}

type Win = { requests: number; errors: number; durations: number[] };
/**
 * Op globalThis: Next bundelt route handlers (tRPC, /api/metrics) en instrumentation apart, met elk hun eigen
 * modules; zo delen ze één teller per proces (zoals realtime/bus).
 */
const G = globalThis as unknown as { __panelMetrics?: { procs: Map<string, Proc>; window: Win; scheduler: SchedulerStats } };
export interface SchedulerStats {
  /** Start van de laatste tik (ms). */
  lastTickAt: number | null;
  /** Hoeveel later dan gepland de laatste tik begon (ms). */
  lagMs: number | null;
  /** Duur van de laatste tik (ms). */
  durationMs: number | null;
  ticks: number;
}
const st = () => (G.__panelMetrics ??= { procs: new Map<string, Proc>(), window: { requests: 0, errors: 0, durations: [] as number[] }, scheduler: { lastTickAt: null, lagMs: null, durationMs: null, ticks: 0 } });
export const schedulerStats = (): SchedulerStats => st().scheduler;
const MAX_PROCS = 2000;
const MAX_WINDOW = 5000;

export function observeProcedure(path: string, ms: number, code: TRPCError["code"] | null): void {
  const { procs, window } = st();
  let p = procs.get(path);
  if (!p) {
    if (procs.size >= MAX_PROCS) return;
    p = { calls: new Map(), buckets: BUCKETS.map(() => 0), sum: 0, count: 0 };
    procs.set(path, p);
  }
  const key = code ?? "OK";
  p.calls.set(key, (p.calls.get(key) ?? 0) + 1);
  const s = ms / 1000;
  for (let i = 0; i < BUCKETS.length; i++) if (s <= BUCKETS[i]!) p.buckets[i]!++;
  p.sum += s;
  p.count++;
  window.requests++;
  if (code && isServerError(code)) window.errors++;
  if (window.durations.length < MAX_WINDOW) window.durations.push(ms);
  else window.durations[Math.floor(Math.random() * MAX_WINDOW)] = ms;
}

/** Geeft het venster sinds de vorige aanroep en begint een nieuw. */
export function takeWindow(): { requests: number; errors: number; p95Ms: number | null } {
  const w = st().window;
  st().window = { requests: 0, errors: 0, durations: [] };
  return { requests: w.requests, errors: w.errors, p95Ms: percentile(w.durations, 0.95) };
}

export function percentile(values: number[], q: number): number | null {
  if (!values.length) return null;
  const v = [...values].sort((a, b) => a - b);
  return Math.round(v[Math.min(v.length - 1, Math.ceil(q * v.length) - 1)]! * 10) / 10;
}

export function procedureSnapshot(): Array<{ path: string; calls: Record<string, number>; buckets: number[]; sum: number; count: number }> {
  return [...st().procs.entries()].map(([path, p]) => ({ path, calls: Object.fromEntries(p.calls), buckets: [...p.buckets], sum: p.sum, count: p.count })).sort((a, b) => a.path.localeCompare(b.path));
}

/** Alleen voor tests. */
export function resetRegistry(): void {
  delete G.__panelMetrics;
}

// ---------- tekstformaat ----------

const esc = (s: string) => s.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, "\\n");
const fmt = (v: number) => (Number.isFinite(v) ? (Number.isInteger(v) ? String(v) : String(Math.round(v * 1e6) / 1e6)) : v > 0 ? "+Inf" : "NaN");

export class PromWriter {
  private out: string[] = [];
  private seen = new Set<string>();
  private head(name: string, type: string, help: string) {
    if (this.seen.has(name)) return;
    this.seen.add(name);
    this.out.push(`# HELP ${name} ${help}`, `# TYPE ${name} ${type}`);
  }
  private line(name: string, labels: Record<string, string> | undefined, v: number) {
    const l = labels && Object.keys(labels).length ? `{${Object.entries(labels).map(([k, x]) => `${k}="${esc(x)}"`).join(",")}}` : "";
    this.out.push(`${name}${l} ${fmt(v)}`);
  }
  gauge(name: string, help: string, v: number, labels?: Record<string, string>) {
    this.head(name, "gauge", help);
    this.line(name, labels, v);
  }
  counter(name: string, help: string, v: number, labels?: Record<string, string>) {
    this.head(name, "counter", help);
    this.line(name, labels, v);
  }
  histogram(name: string, help: string, buckets: readonly number[], counts: number[], sum: number, count: number, labels: Record<string, string>) {
    this.head(name, "histogram", help);
    buckets.forEach((b, i) => this.line(`${name}_bucket`, { ...labels, le: String(b) }, counts[i]!));
    this.line(`${name}_bucket`, { ...labels, le: "+Inf" }, count);
    this.line(`${name}_sum`, labels, sum);
    this.line(`${name}_count`, labels, count);
  }
  toString() {
    return this.out.join("\n") + "\n";
  }
}

export function writeProcedures(w: PromWriter): void {
  for (const p of procedureSnapshot()) {
    for (const [code, n] of Object.entries(p.calls)) w.counter("panel_trpc_requests_total", "tRPC calls by procedure and result code (OK or the tRPC error code).", n, { procedure: p.path, code });
  }
  for (const p of procedureSnapshot()) w.histogram("panel_trpc_duration_seconds", "Duration of tRPC calls by procedure.", BUCKETS, p.buckets, p.sum, p.count, { procedure: p.path });
}
