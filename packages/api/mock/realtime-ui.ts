/** Mock voor Web Push (account.push), het commandopalet (search.global) en het verbruiksoverzicht (usage, admin.usage). */
import { TRPCError } from "@trpc/server";
import { ALL_PERMISSIONS } from "../schemas";
import type * as s from "../schemas";
import type { Implementation } from "../trpc-builder";
import { mockHistory } from "./stats";

type I = Implementation;
type Ctx = Parameters<I["search"]["global"]>[0]["ctx"];

interface MockServer {
  uuid: string;
  name: string;
  type: s.ServerType;
  status: s.ServerStatus;
  ownerId: number;
  owner: s.UserPublic;
  limits: s.Limits;
  permissions: s.Permission[];
  primaryAddress: string | null;
  templateName: string;
}

interface Deps {
  servers: () => MockServer[];
  users: () => s.UserPublic[];
  databases: () => s.Database[];
  domains: () => s.Domain[];
  backups: () => s.Backup[];
  nextId: () => number;
}

/** Vaste publieke VAPID-sleutel voor de mock (65 bytes, base64url); de mock verstuurt niets. */
const MOCK_VAPID = "BEl62iUYgUivxIkv69yViEuiBIa-Ib9-SkvMeAtA3LFgDzkrxZJjSgSnfckjBJuBkr3qBUYIHBQFLXYp5Nksh8U";

const MOCK_MAILBOXES = [
  { id: 1, address: "info@harbor-panel.test", domainId: 1, ownerId: 1 },
  { id: 2, address: "sanne@harbor-panel.test", domainId: 1, ownerId: 1 },
  { id: 3, address: "hallo@speler.test", domainId: 2, ownerId: 2 },
];

const RANGE_OF: Record<s.UsageRange, s.StatsRange> = { "24h": "24h", "7d": "7d", "30d": "30d" };
const MB = 1024 * 1024;

export function createRealtimeUiMock(d: Deps) {
  const uid = (ctx: Ctx) => ctx.session!.userId;
  const fullAdmin = (ctx: Ctx) => !!ctx.session?.isAdmin && !!ctx.session.totpVerified;
  const devices = new Map<number, Array<s.PushDevice & { endpoint: string }>>();
  const mine = (ctx: Ctx) => devices.get(uid(ctx)) ?? [];
  const strip = ({ endpoint: _e, ...x }: s.PushDevice & { endpoint: string }): s.PushDevice => ({ ...x });

  const push: I["account"]["push"] = {
    config: ({ ctx }) => ({ publicKey: MOCK_VAPID, devices: mine(ctx).map(strip) }),
    subscribe: ({ input, ctx }) => {
      const host = new URL(input.endpoint).hostname;
      const list = mine(ctx);
      const prev = list.find((x) => x.endpoint === input.endpoint);
      if (prev) return strip(Object.assign(prev, { name: input.name ?? prev.name }));
      if (list.length >= 20) throw new TRPCError({ code: "CONFLICT", message: "TOO_MANY_DEVICES" });
      const dev = { id: d.nextId(), name: input.name ?? "Browser", service: host, createdAt: new Date(), lastUsedAt: null, lastError: null, endpoint: input.endpoint };
      devices.set(uid(ctx), [...list, dev]);
      return strip(dev);
    },
    unsubscribe: ({ input, ctx }) => {
      devices.set(uid(ctx), mine(ctx).filter((x) => x.id !== input.id && x.endpoint !== input.endpoint));
      return { ok: true as const };
    },
    test: ({ ctx }) => {
      const list = mine(ctx);
      if (!list.length) throw new TRPCError({ code: "PRECONDITION_FAILED", message: "NO_PUSH_DEVICES" });
      for (const x of list) x.lastUsedAt = new Date();
      return { sent: list.length, failed: 0 };
    },
  };

  /** Servers die de gebruiker ziet, met zijn rechten. */
  const visible = (ctx: Ctx) =>
    d
      .servers()
      .map((x) => ({ x, perms: x.ownerId === uid(ctx) || fullAdmin(ctx) ? [...ALL_PERMISSIONS] : x.permissions }))
      .filter(({ x, perms }) => x.ownerId === uid(ctx) || fullAdmin(ctx) || perms.length > 0);

  const search: I["search"] = {
    global: ({ input, ctx }) => {
      const q = input.q.toLowerCase();
      const has = (...v: (string | null | undefined)[]) => v.some((x) => x?.toLowerCase().includes(q));
      const hits: s.SearchHit[] = [];
      const take = <T>(xs: T[]) => xs.slice(0, input.limit);
      const vis = visible(ctx);
      for (const kind of ["server", "website"] as const) {
        for (const { x, perms } of take(vis.filter(({ x }) => (x.type === "web") === (kind === "website") && has(x.name, x.uuid, x.primaryAddress))))
          hits.push({ kind, id: x.uuid, title: x.name, subtitle: x.primaryAddress ?? x.templateName, href: `/servers/${x.uuid}`, serverUuid: x.uuid, status: x.status, permissions: perms });
      }
      const byUuid = new Map(vis.map((v) => [v.x.uuid, v]));
      for (const db of take(d.databases().filter((db) => byUuid.has(db.serverUuid) && has(db.name, db.username))))
        hits.push({ kind: "database", id: String(db.id), title: db.name, subtitle: byUuid.get(db.serverUuid)!.x.name, href: `/servers/${db.serverUuid}/databases`, serverUuid: db.serverUuid, status: null, permissions: byUuid.get(db.serverUuid)!.perms });
      for (const dm of take(d.domains().filter((dm) => byUuid.has(dm.serverUuid) && has(dm.hostname))))
        hits.push({ kind: "domain", id: String(dm.id), title: dm.hostname, subtitle: byUuid.get(dm.serverUuid)!.x.name, href: `/servers/${dm.serverUuid}/domains`, serverUuid: dm.serverUuid, status: null, permissions: byUuid.get(dm.serverUuid)!.perms });
      for (const mb of take(MOCK_MAILBOXES.filter((m) => (m.ownerId === uid(ctx) || fullAdmin(ctx)) && has(m.address))))
        hits.push({ kind: "mailbox", id: String(mb.id), title: mb.address, subtitle: null, href: fullAdmin(ctx) && mb.ownerId !== uid(ctx) ? `/admin/mail/domains/${mb.domainId}` : `/mail/domains/${mb.domainId}`, serverUuid: null, status: null, permissions: [] });
      if (fullAdmin(ctx))
        for (const u of take(d.users().filter((u) => has(u.name, u.discordId))))
          hits.push({ kind: "user", id: String(u.id), title: u.name ?? u.discordId, subtitle: u.discordId, href: `/admin/users/${u.id}`, serverUuid: null, status: null, permissions: [] });
      return { hits };
    },
  };

  const report = (userId: number, range: s.UsageRange): s.UsageReport => {
    const user = d.users().find((u) => u.id === userId);
    if (!user) throw new TRPCError({ code: "NOT_FOUND", message: "USER_NOT_FOUND" });
    const own = d.servers().filter((x) => x.ownerId === userId);
    const hist = own.map((x) => ({ x, h: mockHistory(x, RANGE_OF[range]) }));
    const base = hist[0]?.h ?? mockHistory({ uuid: "00000000-0000-4000-8000-000000000000", status: "offline", limits: { cpuPct: 100, ramMb: 1024, swapMb: 0, diskMb: 1024 } }, RANGE_OF[range]);
    const sum = (vals: (number | null)[]) => (vals.some((v) => v !== null) ? vals.reduce<number>((a, v) => a + (v ?? 0), 0) : null);
    const points: s.UsagePoint[] = base.points.map((p, i) => ({
      t: p.t,
      cpuPct: sum(hist.map(({ h }) => h.points[i]?.cpuPct ?? null)),
      memoryBytes: sum(hist.map(({ h }) => h.points[i]?.memoryBytes ?? null)),
      diskBytes: sum(hist.map(({ h }) => h.points[i]?.diskBytes ?? null)),
    }));
    const avg = (vals: (number | null)[]) => {
      const v = vals.filter((x): x is number => x !== null);
      return v.length ? v.reduce((a, b) => a + b, 0) / v.length : null;
    };
    const last = (vals: (number | null)[]) => [...vals].reverse().find((x) => x !== null) ?? null;
    const backupsOf = (uuid: string) => d.backups().filter((b) => b.serverUuid === uuid && b.status === "completed");
    const servers: s.UsageServer[] = hist.map(({ x, h }) => ({
      uuid: x.uuid,
      name: x.name,
      type: x.type,
      status: x.status,
      cpuAvgPct: avg(h.points.map((p) => p.cpuPct)),
      cpuMaxPct: h.points.reduce<number | null>((a, p) => (p.cpuMaxPct === null ? a : Math.max(a ?? 0, p.cpuMaxPct)), null),
      memoryAvgBytes: avg(h.points.map((p) => p.memoryBytes)),
      memoryMaxBytes: h.points.reduce<number | null>((a, p) => (p.memoryMaxBytes === null ? a : Math.max(a ?? 0, p.memoryMaxBytes)), null),
      diskBytes: last(h.points.map((p) => p.diskBytes)),
      backupBytes: backupsOf(x.uuid).reduce((a, b) => a + (b.sizeBytes ?? 0), 0),
      backupCount: backupsOf(x.uuid).length,
      cpuLimitPct: x.limits.cpuPct,
      memoryLimitBytes: x.limits.ramMb * MB,
      diskLimitBytes: x.limits.diskMb * MB,
    }));
    const backupBytes = servers.reduce((a, x) => a + x.backupBytes, 0);
    const days = range === "24h" ? 1 : range === "7d" ? 7 : 30;
    const today = new Date(new Date().toISOString().slice(0, 10));
    const backupPoints = Array.from({ length: days + 1 }, (_, i) => ({ t: new Date(today.getTime() - (days - i) * 86_400_000), bytes: Math.round(backupBytes * (0.7 + (0.3 * i) / Math.max(1, days))) }));
    return {
      range,
      stepSeconds: base.stepSeconds,
      from: base.from,
      to: base.to,
      user,
      totals: {
        servers: own.length,
        cpuAvgPct: sum(servers.map((x) => x.cpuAvgPct)),
        memoryAvgBytes: sum(servers.map((x) => x.memoryAvgBytes)),
        diskBytes: sum(servers.map((x) => x.diskBytes)),
        backupBytes,
        cpuLimitPct: own.reduce((a, x) => a + x.limits.cpuPct, 0),
        memoryLimitBytes: own.reduce((a, x) => a + x.limits.ramMb * MB, 0),
        diskLimitBytes: own.reduce((a, x) => a + x.limits.diskMb * MB, 0),
      },
      points,
      backupPoints,
      servers,
    };
  };

  const usage: I["usage"] = { mine: ({ input, ctx }) => report(uid(ctx), input.range) };
  const adminUsage: I["admin"]["usage"] = {
    users: ({ input }) => {
      const q = input.search?.toLowerCase();
      const rows: s.UserUsageRow[] = d
        .users()
        .filter((u) => !q || (u.name ?? "").toLowerCase().includes(q) || u.discordId.includes(q))
        .map((u) => {
          const r = report(u.id, input.range);
          return { user: u, servers: r.totals.servers, cpuAvgPct: r.totals.cpuAvgPct, memoryAvgBytes: r.totals.memoryAvgBytes, diskBytes: r.totals.diskBytes, backupBytes: r.totals.backupBytes };
        });
      const key = (r: s.UserUsageRow) => (input.sort === "cpu" ? r.cpuAvgPct : input.sort === "memory" ? r.memoryAvgBytes : input.sort === "backup" ? r.backupBytes : input.sort === "servers" ? r.servers : r.diskBytes) ?? -1;
      rows.sort((a, b) => key(b) - key(a) || a.user.id - b.user.id);
      const start = input.cursor ? Number(input.cursor) : 0;
      return { items: rows.slice(start, start + input.limit), nextCursor: start + input.limit < rows.length ? String(start + input.limit) : null };
    },
    user: ({ input }) => report(input.userId, input.range),
  };

  return { push, search, usage, adminUsage };
}
