/**
 * Mock van monitoring, foutenoverzicht en uptime-checks (admin.monitoring, admin.errors, uptime).
 * Meetreeksen zijn deterministische golfjes; checks en fouten leven in het geheugen.
 */
import { TRPCError } from "@trpc/server";
import type * as s from "../schemas";
import type { Implementation } from "../trpc-builder";

type I = Implementation;
type Srv = { uuid: string; name: string; type: "game" | "web"; ownerId: number; primaryAddress: string | null; node: { id: number; name: string } };
type Dom = { id: number; serverUuid: string; hostname: string; redirectTo: string | null };
type Alloc = { id: number; serverUuid: string | null; ip: string; port: number };

const RANGE_S: Record<s.MonitoringRange, [number, number]> = { "6h": [6 * 3600, 300], "24h": [86400, 900], "7d": [7 * 86400, 3600], "14d": [14 * 86400, 7200] };
const wave = (i: number, base: number, amp: number, period = 24) => Math.max(0, Math.round((base + amp * Math.sin((i / period) * Math.PI * 2) + ((i * 7) % 5) * amp * 0.1) * 10) / 10);

export function createObservabilityMock(o: {
  servers: () => Srv[];
  domains: () => Dom[];
  allocations: () => Alloc[];
  nodes: () => Array<{ id: number; name: string }>;
  uid: (ctx: Parameters<I["uptime"]["list"]>[0]["ctx"]) => number;
  isAdmin: (ctx: Parameters<I["uptime"]["list"]>[0]["ctx"]) => boolean;
  nextId: () => number;
}): { monitoring: I["admin"]["monitoring"]; errors: I["admin"]["errors"]; uptime: I["uptime"] } {
  let metrics: s.MetricsSettings = { enabled: true, allowLocal: true, tokenSet: false, tokenHint: null, tokenCreatedAt: null };
  const now = Date.now();
  const ago = (m: number) => new Date(now - m * 60_000);
  const firstSrv = () => o.servers()[0]!;
  let groups: (s.ErrorGroupDetail & { _r?: boolean })[] = [
    { id: 1, source: "server_crash", kind: "oom", cause: "out of memory (OOM-killed)", lastMessage: "exit code 137, out of memory (OOM-killed)", count: 4, firstSeenAt: ago(60 * 30), lastSeenAt: ago(42), resolvedAt: null, resolvedBy: null, server: { uuid: firstSrv().uuid, name: firstSrv().name }, node: null, link: `/servers/${firstSrv().uuid}/console`, samples: [{ at: ago(42), message: "exit code 137, out of memory (OOM-killed)", server: { uuid: firstSrv().uuid, name: firstSrv().name } }] },
    { id: 2, source: "backup", kind: "backup_failed", cause: "upload: s3: <host>: connection refused", lastMessage: "upload: s3: [ip]: connection refused", count: 2, firstSeenAt: ago(60 * 26), lastSeenAt: ago(60 * 2), resolvedAt: null, resolvedBy: null, server: { uuid: firstSrv().uuid, name: firstSrv().name }, node: null, link: `/servers/${firstSrv().uuid}/backups`, samples: [] },
    { id: 3, source: "daemon", kind: "caddy_sync", cause: "dial unix <path>: connect: connection refused", lastMessage: "dial unix /run/panel/caddy-admin.sock: connect: connection refused", count: 11, firstSeenAt: ago(60 * 50), lastSeenAt: ago(60 * 48), resolvedAt: ago(60 * 47), resolvedBy: "sanne", server: null, node: { id: 1, name: "node1" }, link: "/admin/nodes/1", samples: [] },
    { id: 4, source: "panel_5xx", kind: "servers.files.list", cause: "DAEMON_UNREACHABLE", lastMessage: "DAEMON_UNREACHABLE", count: 7, firstSeenAt: ago(300), lastSeenAt: ago(5), resolvedAt: null, resolvedBy: null, server: null, node: null, link: "/admin/activity", samples: [] },
  ];

  type Row = { id: number; serverUuid: string; kind: s.UptimeKind; domainId: number | null; allocationId: number | null; enabled: boolean; auto: boolean; intervalSeconds: 60 | 300 | 900; failThreshold: number; fromNodeId: number | null; lastAt: Date | null; state: s.UptimeState; fails: number };
  const rows: Row[] = [];
  for (const d of o.domains().filter((x) => !x.redirectTo)) rows.push({ id: o.nextId(), serverUuid: d.serverUuid, kind: "http", domainId: d.id, allocationId: null, enabled: true, auto: true, intervalSeconds: 60, failThreshold: 3, fromNodeId: null, lastAt: ago(1), state: "up", fails: 0 });
  const mc = o.servers().find((x) => x.type === "game");
  const mcAlloc = mc && o.allocations().find((a) => a.serverUuid === mc.uuid);
  if (mc && mcAlloc) rows.push({ id: o.nextId(), serverUuid: mc.uuid, kind: "minecraft", domainId: null, allocationId: mcAlloc.id, enabled: true, auto: false, intervalSeconds: 60, failThreshold: 3, fromNodeId: null, lastAt: ago(1), state: "down", fails: 4 });

  const srvOf = (uuid: string) => o.servers().find((x) => x.uuid === uuid) ?? (() => { throw new TRPCError({ code: "NOT_FOUND", message: "SERVER_NOT_FOUND" }); })();
  const canSee = (ctx: Parameters<I["uptime"]["list"]>[0]["ctx"], srv: Srv) => o.isAdmin(ctx) || srv.ownerId === o.uid(ctx);
  const targetOf = (r: Pick<Row, "domainId" | "allocationId">) => {
    if (r.domainId) return o.domains().find((d) => d.id === r.domainId)?.hostname ?? "?";
    const a = o.allocations().find((x) => x.id === r.allocationId);
    return a ? `${a.ip}:${a.port}` : "?";
  };
  const view = (r: Row, ctx: Parameters<I["uptime"]["list"]>[0]["ctx"]): s.UptimeCheck => {
    const srv = srvOf(r.serverUuid);
    const node = o.nodes().find((n) => n.id === r.fromNodeId) ?? null;
    const down = r.state === "down";
    return {
      id: r.id, server: { uuid: srv.uuid, name: srv.name }, kind: r.kind, target: targetOf(r), domainId: r.domainId, allocationId: r.allocationId,
      enabled: r.enabled, auto: r.auto, intervalSeconds: r.intervalSeconds, failThreshold: r.failThreshold, fromNode: node ? { id: node.id, name: node.name } : null,
      state: r.enabled ? r.state : "paused", consecutiveFailures: r.fails, lastCheckedAt: r.lastAt, lastLatencyMs: down ? null : 38 + (r.id % 5) * 9,
      lastError: down ? "connect ECONNREFUSED" : null, uptime24h: down ? 91.2 : 100, uptime7d: down ? 97.8 : 99.95, uptime30d: down ? 99.1 : 99.98,
      days: Array.from({ length: 30 }, (_, k) => (k < 2 ? null : down && k === 29 ? 91.2 : k === 17 ? 98.6 : 100)), canManage: o.isAdmin(ctx) || srv.ownerId === o.uid(ctx),
    };
  };
  const rowOf = (id: number, ctx: Parameters<I["uptime"]["list"]>[0]["ctx"]) => {
    const r = rows.find((x) => x.id === id);
    if (!r) throw new TRPCError({ code: "NOT_FOUND", message: "UPTIME_CHECK_NOT_FOUND" });
    if (!canSee(ctx, srvOf(r.serverUuid))) throw new TRPCError({ code: "FORBIDDEN", message: "NO_ACCESS" });
    return r;
  };

  const monitoring: I["admin"]["monitoring"] = {
    overview: ({ input }) => {
      const [span, step] = RANGE_S[input.range];
      const n = Math.floor(span / step);
      const times = Array.from({ length: n }, (_, i) => new Date(now - (n - i) * step * 1000));
      const nodes = o.nodes();
      const series: Record<string, (number | null)[]> = {
        "trpc.requests": times.map((_, i) => wave(i, 140, 60)),
        "trpc.errors": times.map((_, i) => (i % 17 === 3 ? 2 : 0)),
        "trpc.p95": times.map((_, i) => wave(i, 120, 40, 12)),
        sessions: times.map((_, i) => Math.round(wave(i, 14, 6))),
        realtime: times.map((_, i) => Math.round(wave(i, 22, 9))),
        "servers.online": times.map((_, i) => (i % 40 === 9 ? 2 : 3)),
        "outbox.pending": times.map((_, i) => (i % 23 === 5 ? 3 : 0)),
        "scheduler.lag": times.map((_, i) => wave(i, 0.4, 0.3, 8)),
        "mail.queue": times.map((_, i) => Math.round(wave(i, 3, 3, 10))),
      };
      for (const nd of nodes) {
        series[`node.${nd.id}.cpu`] = times.map((_, i) => wave(i + nd.id * 3, 28, 18));
        series[`node.${nd.id}.ram`] = times.map((_, i) => wave(i + nd.id, 61, 6, 48));
        series[`node.${nd.id}.disk`] = times.map((_, i) => 47 + Math.round((i / n) * 30) / 10);
      }
      return {
        now: {
          activeSessions: 14, realtimeConnections: 23, requestsPerMinute: 152, errorsPerMinute: 0, p95Ms: 118, schedulerLagSeconds: 0.3, schedulesOverdue: 0,
          outboxPending: 0, mailQueue: 4, mailQuarantine: 9, mailLimitHits24h: 1, serversByStatus: { online: 3, offline: 1, installing: 0 },
          openErrors: groups.filter((g) => !g.resolvedAt).length, uptimeDown: rows.filter((r) => r.enabled && r.state === "down").length, backupsFailed24h: 1, verifyFailed7d: 0,
        },
        nodes: nodes.map((nd, i) => ({ id: nd.id, name: nd.name, online: i !== 2, cpuPct: i === 2 ? null : 31 + i * 9, ramPct: i === 2 ? null : 62 - i * 4, diskPct: i === 2 ? null : 49 + i * 7 })),
        backupLocations: [
          { id: 1, name: "Backblaze B2", lastSuccessAt: ago(180), failed24h: 1 },
          { id: 2, name: "NAS (SFTP)", lastSuccessAt: ago(60 * 26), failed24h: 0 },
        ],
        history: { times, stepSeconds: step, series },
      };
    },
    metricsSettings: () => metrics,
    setMetricsSettings: ({ input }) => (metrics = { ...metrics, ...input }),
    regenerateMetricsToken: () => {
      const token = `pm_${"mock".repeat(10)}`;
      metrics = { ...metrics, tokenSet: true, tokenHint: token.slice(0, 7), tokenCreatedAt: new Date() };
      return { token };
    },
    clearMetricsToken: () => (metrics = { ...metrics, tokenSet: false, tokenHint: null, tokenCreatedAt: null }),
  };

  const strip = (g: s.ErrorGroupDetail): s.ErrorGroup => {
    const { samples: _s, ...rest } = g;
    return rest;
  };
  const errors: I["admin"]["errors"] = {
    list: ({ input }) => {
      const q = input.search?.toLowerCase();
      const items = groups
        .filter((g) => (input.status === "all" ? true : input.status === "open" ? !g.resolvedAt : !!g.resolvedAt))
        .filter((g) => !input.source || g.source === input.source)
        .filter((g) => !q || g.cause.toLowerCase().includes(q) || g.kind.toLowerCase().includes(q) || (g.server?.name.toLowerCase().includes(q) ?? false))
        .sort((a, b) => b.lastSeenAt.getTime() - a.lastSeenAt.getTime())
        .map(strip);
      return { items, nextCursor: null };
    },
    get: ({ input }) => groups.find((g) => g.id === input.id) ?? (() => { throw new TRPCError({ code: "NOT_FOUND", message: "ERROR_GROUP_NOT_FOUND" }); })(),
    summary: () => {
      const open = groups.filter((g) => !g.resolvedAt);
      const bySource: Record<string, number> = {};
      for (const g of open) bySource[g.source] = (bySource[g.source] ?? 0) + 1;
      return { open: open.length, bySource };
    },
    resolve: ({ input }) => {
      groups = groups.map((g) => (input.ids.includes(g.id) && !g.resolvedAt ? { ...g, resolvedAt: new Date(), resolvedBy: "sanne" } : g));
      return { ok: true };
    },
    reopen: ({ input }) => {
      groups = groups.map((g) => (g.id === input.id ? { ...g, resolvedAt: null, resolvedBy: null } : g));
      return { ok: true };
    },
  };

  const uptime: I["uptime"] = {
    list: ({ input, ctx }) => rows.filter((r) => (!input.uuid || r.serverUuid === input.uuid) && canSee(ctx, srvOf(r.serverUuid))).map((r) => view(r, ctx)),
    targets: ({ input, ctx }) => {
      const srv = srvOf(input.uuid);
      if (!canSee(ctx, srv)) throw new TRPCError({ code: "FORBIDDEN", message: "NO_ACCESS" });
      const targets: s.UptimeTarget[] = [];
      for (const d of o.domains().filter((x) => x.serverUuid === srv.uuid && !x.redirectTo)) targets.push({ kind: "http", domainId: d.id, allocationId: null, label: d.hostname, exists: rows.some((r) => r.domainId === d.id) });
      if (srv.type === "game")
        for (const a of o.allocations().filter((x) => x.serverUuid === srv.uuid))
          for (const kind of ["minecraft", "tcp"] as const) targets.push({ kind, domainId: null, allocationId: a.id, label: `${a.ip}:${a.port}`, exists: rows.some((r) => r.allocationId === a.id && r.kind === kind) });
      return { targets, probeNodes: o.nodes().filter((n) => n.id !== srv.node.id).map((n) => ({ id: n.id, name: n.name })) };
    },
    create: ({ input, ctx }) => {
      const srv = srvOf(input.uuid);
      if (!canSee(ctx, srv)) throw new TRPCError({ code: "FORBIDDEN", message: "OWNER_ONLY" });
      const okTarget = input.kind === "http" ? o.domains().some((d) => d.id === input.domainId && d.serverUuid === srv.uuid) : o.allocations().some((a) => a.id === input.allocationId && a.serverUuid === srv.uuid);
      if (!okTarget) throw new TRPCError({ code: "BAD_REQUEST", message: "UPTIME_TARGET_INVALID" });
      if (rows.some((r) => r.kind === input.kind && (input.kind === "http" ? r.domainId === input.domainId : r.allocationId === input.allocationId))) throw new TRPCError({ code: "CONFLICT", message: "UPTIME_CHECK_EXISTS" });
      const r: Row = { id: o.nextId(), serverUuid: srv.uuid, kind: input.kind, domainId: input.kind === "http" ? input.domainId! : null, allocationId: input.kind === "http" ? null : input.allocationId!, enabled: true, auto: false, intervalSeconds: input.intervalSeconds, failThreshold: input.failThreshold, fromNodeId: input.fromNodeId, lastAt: null, state: "unknown", fails: 0 };
      rows.push(r);
      return view(r, ctx);
    },
    update: ({ input, ctx }) => {
      const r = rowOf(input.id, ctx);
      if (input.enabled !== undefined) r.enabled = input.enabled;
      if (input.intervalSeconds !== undefined) r.intervalSeconds = input.intervalSeconds;
      if (input.failThreshold !== undefined) r.failThreshold = input.failThreshold;
      if (input.fromNodeId !== undefined) r.fromNodeId = input.fromNodeId;
      return view(r, ctx);
    },
    delete: ({ input, ctx }) => {
      const r = rowOf(input.id, ctx);
      if (r.auto) r.enabled = false;
      else rows.splice(rows.indexOf(r), 1);
      return { ok: true };
    },
    history: ({ input, ctx }) => {
      const r = rowOf(input.id, ctx);
      const [span, step] = input.range === "24h" ? [86400, 900] : input.range === "7d" ? [7 * 86400, 3600] : [30 * 86400, 86400];
      const n = Math.floor(span / step);
      const times = Array.from({ length: n }, (_, i) => new Date(now - (n - i) * step * 1000));
      const down = r.state === "down";
      return {
        times, stepSeconds: step,
        latencyMs: times.map((_, i) => (down && i > n - 3 ? null : wave(i, 45, 12, 16))),
        uptimePct: times.map((_, i) => (down && i > n - 3 ? 0 : i % 29 === 7 ? 93.3 : 100)),
        failures: down ? [{ at: ago(1), error: "connect ECONNREFUSED", fromNode: null }, { at: ago(2), error: "timeout", fromNode: null }] : [],
      };
    },
    checkNow: ({ input, ctx }) => {
      const r = rowOf(input.id, ctx);
      r.lastAt = new Date();
      if (r.state === "unknown") r.state = "up";
      return view(r, ctx);
    },
  };
  return { monitoring, errors, uptime };
}
