/**
 * Bereikbaarheid van game-poorten (allocations) en SFTP van buitenaf: "zet poort X/TCP door naar <LAN-IP>".
 *
 * Meetpunt: het panel zelf als de node op een andere host staat en een ander publiek IP heeft. Staan panel en node op
 * dezelfde host (de lokale node) of delen ze een publiek IP (bv. allebei thuis achter dezelfde router), dan zegt een
 * meting vanaf het panel niets (NAT-hairpin), en meet een andere online node met een ander IP via de daemon
 * (`POST /api/system/probe`). Is er geen geschikt meetpunt, dan zeggen we dat eerlijk (`NO_EXTERNAL_VANTAGE`).
 *
 * TCP = connect-test (geweigerd of geen antwoord = dicht). UDP is best effort: een antwoord = open, ICMP unreachable =
 * dicht; geen antwoord = dicht alleen bij een Bedrock-ping (Geyser/Bedrock antwoordt altijd), anders onbekend.
 * Alleen gemeten als de server draait (zonder container zijn de poorten niet gepubliceerd); slapend = alleen TCP.
 * Tegen SSRF: het doel is altijd het publieke IP van de node zelf (of een publiek allocation-IP), en zowel het panel
 * (observability/probe.resolveTarget) als de daemon weigeren niet-publieke adressen.
 */
import { createSocket } from "node:dgram";
import { connect, isIP } from "node:net";
import type { PortCheckEntry, PortCheckResult, ServerStatus } from "@panel/api";
import { asc } from "drizzle-orm";
import { daemonFor, DaemonHttpError } from "./daemon";
import { getDb, schema } from "./db";
import { getNodesLive, isStale } from "./node-cache";
import { resolveTarget } from "./observability/probe";
import { portCheckCache } from "./port-check-cache";
import { nodeIp } from "./relay";
import type { ServerBundle } from "./servers-data";
import { mapServerPorts } from "./spec";
import { isPrivateAddress } from "./webmail/image-proxy";

type NodeRow = typeof schema.nodes.$inferSelect;

export type RawState = "open" | "refused" | "timeout" | "error";
export interface ProbeTarget {
  port: number;
  proto: "tcp" | "udp";
  kind?: "generic" | "bedrock";
}
export interface RawResult {
  port: number;
  proto: "tcp" | "udp";
  state: RawState;
  latencyMs: number;
  error: string | null;
}

const PROBE_TIMEOUT_MS = 3000;
const PARALLEL = 5;
/** checkPorts binnen deze tijd na de vorige meting: de gecachete uitkomst. */
export const PORT_CHECK_MIN_INTERVAL_MS = 20_000;

// ---------- meten vanaf het panel ----------

const errCode = (e: unknown) => (e as { code?: string })?.code ?? "";

function classify(e: unknown): RawState {
  const c = errCode(e);
  if (c === "ECONNREFUSED") return "refused";
  if (c === "ETIMEDOUT" || c === "EHOSTUNREACH" || c === "ENETUNREACH") return "timeout";
  return "error";
}

function tcpProbe(ip: string, port: number, timeoutMs: number): Promise<RawState> {
  return new Promise((resolve) => {
    const sock = connect({ host: ip, port });
    const done = (s: RawState) => {
      clearTimeout(t);
      sock.destroy();
      resolve(s);
    };
    const t = setTimeout(() => done("timeout"), timeoutMs);
    sock.once("connect", () => done("open"));
    sock.once("error", (e) => done(classify(e)));
  });
}

const RAKNET_MAGIC = Buffer.from("00ffff00fefefefefdfdfdfd12345678", "hex");

/** Bedrock: RakNet unconnected ping; anders een Source-query (A2S_INFO). Zelfde datagrammen als de daemon. */
export function udpPayload(kind: ProbeTarget["kind"]): Buffer {
  if (kind === "bedrock") {
    const b = Buffer.alloc(33);
    b[0] = 0x01;
    b.writeBigUInt64BE(BigInt(Date.now()), 1);
    RAKNET_MAGIC.copy(b, 9);
    b.write("HarborPr", 25, "latin1");
    return b;
  }
  return Buffer.concat([Buffer.from([0xff, 0xff, 0xff, 0xff, 0x54]), Buffer.from("Source Engine Query\0", "latin1")]);
}

function udpProbe(ip: string, port: number, kind: ProbeTarget["kind"], timeoutMs: number): Promise<RawState> {
  return new Promise((resolve) => {
    const sock = createSocket(isIP(ip) === 6 ? "udp6" : "udp4");
    let finished = false;
    const timers: NodeJS.Timeout[] = [];
    const done = (s: RawState) => {
      if (finished) return;
      finished = true;
      timers.forEach(clearTimeout);
      try {
        sock.close();
      } catch {
        /* al dicht */
      }
      resolve(s);
    };
    const send = () => {
      if (!finished) sock.send(udpPayload(kind), (e) => e && done(classify(e)));
    };
    sock.on("message", () => done("open"));
    sock.on("error", (e) => done(classify(e)));
    timers.push(setTimeout(() => done("timeout"), timeoutMs));
    sock.connect(port, ip, () => {
      send();
      // Tweede poging tegen pakketverlies.
      timers.push(setTimeout(send, Math.floor(timeoutMs / 2)));
    });
  });
}

async function pool<T, R>(items: readonly T[], n: number, fn: (x: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let i = 0;
  await Promise.all(
    Array.from({ length: Math.min(n, items.length) }, async () => {
      while (i < items.length) {
        const k = i++;
        out[k] = await fn(items[k]!);
      }
    }),
  );
  return out;
}

/** Meet vanaf het panel. Gooit nooit: een geweigerd adres geeft `error` per poort. */
export async function probeFromPanel(host: string, targets: readonly ProbeTarget[], timeoutMs = PROBE_TIMEOUT_MS): Promise<RawResult[]> {
  let ip: string;
  try {
    ip = await resolveTarget(host);
  } catch (e) {
    const msg = ((e as Error).message ?? String(e)).slice(0, 200);
    return targets.map((t) => ({ port: t.port, proto: t.proto, state: "error", latencyMs: 0, error: msg }));
  }
  return pool(targets, PARALLEL, async (t) => {
    const start = performance.now();
    const state = t.proto === "tcp" ? await tcpProbe(ip, t.port, timeoutMs) : await udpProbe(ip, t.port, t.kind, timeoutMs);
    return { port: t.port, proto: t.proto, state, latencyMs: Math.round(performance.now() - start), error: null };
  });
}

/** Meet vanaf een node (daemon); max 20 poorten per aanroep. Gooit bij een onbereikbare/oude daemon of 429. */
async function probeFromNode(node: NodeRow, host: string, targets: readonly ProbeTarget[], timeoutMs = PROBE_TIMEOUT_MS): Promise<RawResult[]> {
  const out: RawResult[] = [];
  for (let i = 0; i < targets.length; i += 20) {
    const chunk = targets.slice(i, i + 20);
    const r = await daemonFor(node).portProbe({ host, targets: chunk.map((t) => ({ port: t.port, proto: t.proto, ...(t.kind ? { kind: t.kind } : {}) })), timeout_ms: timeoutMs });
    if (r.results.length !== chunk.length) throw new Error("bad probe response");
    out.push(...r.results.map((x) => ({ port: x.port, proto: x.proto, state: x.state, latencyMs: x.latency_ms, error: x.error ?? null })));
  }
  return out;
}

/** Vervangbaar in tests. */
export const portCheckDeps = {
  fromPanel: probeFromPanel,
  fromNode: probeFromNode,
  nodeIp: (n: NodeRow) => nodeIp(n),
  /** LAN-IP uit de node-cache (`/api/system`), anders live opgevraagd; null = onbekend. */
  lanIp: async (n: NodeRow): Promise<string | null> => {
    const live = (await getNodesLive([n.id])).get(n.id);
    if (live?.system?.lan_ip) return live.system.lan_ip;
    return daemonFor(n)
      .system(3000)
      .then((s) => s.lan_ip ?? null)
      .catch(() => null);
  },
  /** Online volgens de node-cache. */
  online: async (ids: number[]): Promise<Set<number>> => {
    const lives = await getNodesLive(ids);
    const now = Date.now();
    return new Set(ids.filter((id) => {
      const l = lives.get(id);
      return !!l && l.online && !isStale(l, now);
    }));
  },
};

/** Automatische test na een start (niet in unit-tests: die hebben geen echte nodes). */
export const portCheckHooks = { auto: !process.env.VITEST, autoDelayMs: 5_000 };

// ---------- meetpunt kiezen ----------

export type Vantage = { kind: "panel" } | { kind: "node"; node: NodeRow };

const ipOf = (n: NodeRow) => portCheckDeps.nodeIp(n).catch(() => null);

/**
 * Meetpunten in volgorde van voorkeur. Het panel draait op de host van de lokale node: zijn publieke IP is dat van
 * de lokale node. Andere nodes alleen als ze online zijn en een (bekend) ander IP hebben dan het doel.
 */
export async function vantagesFor(target: NodeRow, targetIp: string): Promise<Vantage[]> {
  const db = getDb();
  const nodes = await db.select().from(schema.nodes).orderBy(asc(schema.nodes.id));
  const local = nodes.find((n) => n.isLocal) ?? null;
  const out: Vantage[] = [];
  // Eén meetpunt per publiek IP (een tweede node achter hetzelfde IP meet niets anders).
  const seen = new Set<string>([targetIp]);
  if (!target.isLocal) {
    const panelIp = local ? await ipOf(local) : null;
    if (panelIp !== targetIp) {
      out.push({ kind: "panel" });
      if (panelIp) seen.add(panelIp);
    }
  }
  const others = nodes.filter((n) => n.id !== target.id && (n.isLocal || n.tokenEnc));
  const online = await portCheckDeps.online(others.map((n) => n.id));
  for (const n of others) {
    if (!online.has(n.id)) continue;
    // Op dezelfde host als het panel: dat meetpunt is het panel zelf al.
    if (n.isLocal && out.some((v) => v.kind === "panel")) continue;
    const ip = await ipOf(n);
    if (!ip || seen.has(ip)) continue;
    seen.add(ip);
    out.push({ kind: "node", node: n });
  }
  return out;
}

// ---------- uitkomst ----------

export interface CheckTarget extends ProbeTarget {
  role: PortCheckEntry["role"];
  label: string | null;
  /** Publiek adres om te testen. */
  host: string;
  forwardTo: string | null;
}

/** Ruwe meting → open/dicht/onbekend (zie de kop van dit bestand). */
export function interpret(t: Pick<CheckTarget, "proto" | "kind">, raw: RawResult | null): Pick<PortCheckEntry, "state" | "reason"> {
  if (!raw) return { state: "unknown", reason: null };
  switch (raw.state) {
    case "open":
      return { state: "open", reason: null };
    case "refused":
      return { state: "closed", reason: "refused" };
    case "timeout":
      if (t.proto === "tcp") return { state: "closed", reason: "timeout" };
      return t.kind === "bedrock" ? { state: "closed", reason: "no_reply" } : { state: "unknown", reason: "no_reply" };
    default:
      return { state: "unknown", reason: "error" };
  }
}

const usableIp = (ip: string) => !!ip && ip !== "0.0.0.0" && ip !== "::";

async function measure(node: NodeRow, targets: CheckTarget[], lanIp: string | null, opts: { skipped?: (t: CheckTarget) => boolean } = {}): Promise<PortCheckResult> {
  const behindNat = !!lanIp && isPrivateAddress(lanIp) && !lanIp.startsWith("127.");
  const base = { lanIp, behindNat, checkedAt: new Date() };
  const entry = (t: CheckTarget, r: Pick<PortCheckEntry, "state" | "reason">, latencyMs: number | null): PortCheckEntry => ({
    port: t.port, protocol: t.proto, role: t.role, label: t.label, state: r.state, reason: r.reason, host: t.host, forwardTo: t.forwardTo, latencyMs,
  });
  const todo = targets.filter((t) => !opts.skipped?.(t));
  if (!todo.length) return { ...base, vantage: null, unavailable: targets.length ? "SERVER_OFFLINE" : "NO_PORTS", ports: targets.map((t) => entry(t, { state: "unknown", reason: null }, null)) };
  const hosts = [...new Set(todo.map((t) => t.host))];
  const results = new Map<CheckTarget, RawResult>();
  let used: Vantage | null = null;
  for (const host of hosts) {
    const group = todo.filter((t) => t.host === host);
    const probes = group.map(({ port, proto, kind }) => ({ port, proto, ...(kind ? { kind } : {}) }));
    for (const v of await vantagesFor(node, host)) {
      try {
        const raw = v.kind === "panel" ? await portCheckDeps.fromPanel(host, probes) : await portCheckDeps.fromNode(v.node, host, probes);
        group.forEach((t, i) => results.set(t, raw[i]!));
        used ??= v;
        break;
      } catch (e) {
        if (!(e instanceof DaemonHttpError) || e.status !== 404) console.warn(`[port-check] meetpunt ${v.kind === "node" ? v.node.name : "panel"}:`, (e as Error).message);
      }
    }
  }
  return {
    ...base,
    vantage: used ? (used.kind === "panel" ? { kind: "panel", nodeName: null } : { kind: "node", nodeName: used.node.name }) : null,
    unavailable: !used ? "NO_EXTERNAL_VANTAGE" : todo.length < targets.length ? "SERVER_OFFLINE" : null,
    ports: targets.map((t) => {
      const raw = results.get(t);
      return entry(t, raw ? interpret(t, raw) : { state: "unknown", reason: null }, raw && raw.state === "open" ? raw.latencyMs : null);
    }),
  };
}

const noIp = (lanIp: string | null, targets: CheckTarget[]): PortCheckResult => ({
  vantage: null,
  unavailable: "NODE_IP_UNKNOWN",
  lanIp,
  behindNat: !!lanIp && isPrivateAddress(lanIp),
  ports: targets.map((t) => ({ port: t.port, protocol: t.proto, role: t.role, label: t.label, state: "unknown", reason: null, host: null, forwardTo: t.forwardTo, latencyMs: null })),
  checkedAt: new Date(),
});

// ---------- servers ----------

/** De te testen poorten van een server: elke allocation met het protocol uit de template (beide = TCP én UDP). */
export function serverTargets(b: Pick<ServerBundle, "template" | "allocations" | "server">, publicIp: string, lanIp: string | null): CheckTarget[] {
  if (b.server.type !== "game") return [];
  const mapped = mapServerPorts(b.template, b.allocations);
  const out: CheckTarget[] = [];
  for (const a of b.allocations) {
    const m = mapped.allocations.find((p) => p.ip === a.ip && p.port === a.port);
    const protocol = m?.protocol ?? a.protocol;
    const role = a.id === b.server.bedrockAllocationId ? ("bedrock" as const) : ("game" as const);
    // Een allocation op een eigen publiek IP: dat testen; op 0.0.0.0 of een LAN-adres: het publieke IP van de node.
    const privateAlloc = usableIp(a.ip) && isPrivateAddress(a.ip);
    const host = usableIp(a.ip) && !privateAlloc ? a.ip : publicIp;
    const forwardTo = privateAlloc && !a.ip.startsWith("127.") ? a.ip : lanIp;
    for (const proto of protocol === "both" ? (["tcp", "udp"] as const) : [protocol]) {
      out.push({ port: a.port, proto, kind: proto === "udp" ? (role === "bedrock" ? "bedrock" : "generic") : undefined, role, label: m?.name ?? null, host, forwardTo });
    }
  }
  return out;
}

const RUNNING: readonly ServerStatus[] = ["online", "sleeping"];
const inflight = new Map<string, Promise<PortCheckResult>>();

function once<T extends PortCheckResult>(key: string, fn: () => Promise<T>): Promise<PortCheckResult> {
  const cur = inflight.get(key);
  if (cur) return cur;
  const p = fn().finally(() => inflight.delete(key));
  inflight.set(key, p);
  return p;
}

/** Test de poorten van een server en cachet de uitkomst. `status` = de live status (alleen draaiend wordt gemeten). */
export function checkServerPorts(b: ServerBundle, status: ServerStatus): Promise<PortCheckResult> {
  return once(`s:${b.server.uuid}`, async () => {
    const lanIp = await portCheckDeps.lanIp(b.node).catch(() => null);
    let publicIp: string;
    try {
      publicIp = await portCheckDeps.nodeIp(b.node);
    } catch {
      const r = noIp(lanIp, serverTargets(b, "", lanIp));
      portCheckCache.setServer(b.server.uuid, r);
      return r;
    }
    const targets = serverTargets(b, publicIp, lanIp);
    const running = RUNNING.includes(status);
    // Slapend luistert de daemon alleen op TCP (Minecraft-wekker).
    const r = await measure(b.node, targets, lanIp, { skipped: (t) => !running || (status === "sleeping" && t.proto === "udp") });
    portCheckCache.setServer(b.server.uuid, r);
    return r;
  });
}

/** Cache of nieuwe meting (binnen PORT_CHECK_MIN_INTERVAL_MS de cache). */
export async function checkServerPortsThrottled(b: ServerBundle, status: ServerStatus): Promise<PortCheckResult> {
  const c = portCheckCache.server(b.server.uuid);
  if (c && Date.now() - c.checkedAt.getTime() < PORT_CHECK_MIN_INTERVAL_MS) return c;
  return checkServerPorts(b, status);
}

/** Na een start (status online): even wachten tot de poorten echt open zijn, dan testen. Best effort. */
export function schedulePortCheckAfterStart(uuid: string): void {
  if (!portCheckHooks.auto) return;
  setTimeout(() => {
    void (async () => {
      const { fetchServerByUuid } = await import("./servers-data");
      const b = await fetchServerByUuid(uuid);
      if (!b || b.server.type !== "game" || !b.allocations.length) return;
      await checkServerPorts(b, "online");
    })().catch((e) => console.warn("[port-check] na start:", (e as Error).message));
  }, portCheckHooks.autoDelayMs).unref();
}

// ---------- SFTP van een node ----------

export function checkNodeSftp(node: NodeRow): Promise<PortCheckResult> {
  return once(`n:${node.id}`, async () => {
    const lanIp = await portCheckDeps.lanIp(node).catch(() => null);
    const t = (host: string): CheckTarget => ({ port: node.sftpPort, proto: "tcp", role: "sftp", label: null, host, forwardTo: lanIp });
    let publicIp: string;
    try {
      publicIp = await portCheckDeps.nodeIp(node);
    } catch {
      const r = noIp(lanIp, [t("")]);
      portCheckCache.setNode(node.id, r);
      return r;
    }
    const r = await measure(node, [t(publicIp)], lanIp);
    portCheckCache.setNode(node.id, r);
    return r;
  });
}
