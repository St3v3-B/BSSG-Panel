/**
 * Foutenoverzicht (Beheer > Fouten): crashes, mislukte jobs, fouten die daemons melden en 5xx van het panel,
 * gegroepeerd op bron + soort + oorzaak (zie ./scrub). Een nieuwe groep, of een opgeloste die terugkomt, levert een
 * admin-melding `error_new` (via notify, met de gewone ontdubbeling). Vastleggen gooit nooit.
 */
import type { ErrorGroup, ErrorGroupDetail, ErrorSource, Implementation } from "@panel/api";
import { TRPCError } from "@trpc/server";
import { and, desc, eq, ilike, inArray, isNotNull, isNull, lt, or, sql, type SQL } from "drizzle-orm";
import { createHash } from "node:crypto";
import { logActivity } from "../activity";
import { getDb, schema } from "../db";
import { causeOf, scrub } from "./scrub";

export interface ErrorInput {
  source: ErrorSource;
  /** Korte soort binnen de bron (bv. `oom`, `caddy_sync`, het procedurepad). */
  kind: string;
  message: string;
  serverId?: number | null;
  serverUuid?: string | null;
  nodeId?: number | null;
  link?: string | null;
  /** Aantal voorvallen (daemons sturen samengevoegde fouten). */
  count?: number;
  at?: Date;
}

const MAX_SAMPLES = 10;

export const fingerprintOf = (source: string, kind: string, cause: string) => createHash("sha256").update(`${source}\n${kind}\n${cause}`).digest("hex").slice(0, 40);

/** Testhaak: waar de melding van een nieuwe fout heen gaat (standaard notify). */
export const errorHooks: { notify: (g: { id: number; source: ErrorSource; kind: string; cause: string; count: number; reopened: boolean; serverUuid: string | null; serverName: string | null }) => Promise<void> } = {
  notify: async (g) => {
    const { notify } = await import("../notify");
    await notify({ kind: "error_new", groupId: g.id, source: g.source, errorKind: g.kind, cause: g.cause, count: g.count, reopened: g.reopened }, { server: null, hooks: [], admin: true, users: [] });
  },
};

let busy = 0;

/** Legt een fout vast (en meldt een nieuwe soort). Geeft de groep-id, of null bij een storing. */
export async function recordError(e: ErrorInput): Promise<number | null> {
  // Geen herhaling als het vastleggen zelf een fout oplevert die weer vastgelegd zou worden.
  if (busy > 20) return null;
  busy++;
  try {
    const db = getDb();
    let serverId = e.serverId ?? null;
    let serverName: string | null = null;
    let serverUuid = e.serverUuid ?? null;
    if (serverId === null && serverUuid) {
      const [s] = await db.select({ id: schema.servers.id, name: schema.servers.name }).from(schema.servers).where(eq(schema.servers.uuid, serverUuid));
      serverId = s?.id ?? null;
      serverName = s?.name ?? null;
    } else if (serverId !== null) {
      const [s] = await db.select({ uuid: schema.servers.uuid, name: schema.servers.name }).from(schema.servers).where(eq(schema.servers.id, serverId));
      serverUuid = s?.uuid ?? null;
      serverName = s?.name ?? null;
      if (!s) serverId = null;
    }
    const kind = scrub(e.kind, 100) || "unknown";
    const message = scrub(e.message) || "(no message)";
    const cause = causeOf(e.message);
    const fp = fingerprintOf(e.source, kind, cause);
    const at = e.at ?? new Date();
    const count = Math.max(1, Math.min(1_000_000, Math.floor(e.count ?? 1)));
    const sample = { at: at.toISOString(), message, serverId };
    const g = schema.errorGroups;
    const [row] = await db
      .insert(g)
      .values({ fingerprint: fp, source: e.source, kind, cause, lastMessage: message, count, firstSeenAt: at, lastSeenAt: at, serverId, nodeId: e.nodeId ?? null, link: e.link ?? null, samples: [sample] })
      .onConflictDoUpdate({
        target: g.fingerprint,
        set: {
          count: sql`${g.count} + ${count}`,
          lastSeenAt: sql`greatest(${g.lastSeenAt}, excluded.last_seen_at)`,
          lastMessage: message,
          serverId: sql`coalesce(excluded.server_id, ${g.serverId})`,
          nodeId: sql`coalesce(excluded.node_id, ${g.nodeId})`,
          link: sql`coalesce(excluded.link, ${g.link})`,
          samples: sql`(select coalesce(jsonb_agg(x), '[]'::jsonb) from (select x from jsonb_array_elements(excluded.samples || ${g.samples}) x limit ${MAX_SAMPLES}) t)`,
          resolvedAt: null,
          resolvedBy: null,
        },
      })
      .returning({ id: g.id });
    if (!row) return null;
    return row.id;
  } catch (err) {
    console.error("[errors] record:", err);
    return null;
  } finally {
    busy--;
  }
}

/**
 * Zoals recordError, en meldt het aan admins als het een nieuwe groep is of een opgeloste groep terugkomt.
 * (Opgelost-zijn moet vóór de upsert bekend zijn: die zet resolved_at terug op null.)
 */
export async function reportError(e: ErrorInput): Promise<number | null> {
  try {
    const kind = scrub(e.kind, 100) || "unknown";
    const cause = causeOf(e.message);
    const fp = fingerprintOf(e.source, kind, cause);
    const [before] = await getDb().select({ id: schema.errorGroups.id, resolvedAt: schema.errorGroups.resolvedAt }).from(schema.errorGroups).where(eq(schema.errorGroups.fingerprint, fp));
    const id = await recordError(e);
    if (id !== null && (!before || before.resolvedAt)) {
      const [g] = await getDb()
        .select({ g: schema.errorGroups, uuid: schema.servers.uuid, name: schema.servers.name })
        .from(schema.errorGroups)
        .leftJoin(schema.servers, eq(schema.servers.id, schema.errorGroups.serverId))
        .where(eq(schema.errorGroups.id, id));
      if (g) await errorHooks.notify({ id, source: g.g.source as ErrorSource, kind: g.g.kind, cause: g.g.cause, count: g.g.count, reopened: !!before, serverUuid: g.uuid, serverName: g.name }).catch((err) => console.error("[errors] notify:", err));
    }
    return id;
  } catch (err) {
    console.error("[errors] report:", err);
    return null;
  }
}

/** Fire-and-forget (bijvoorbeeld uit de tRPC-waarnemer). */
export function reportErrorLater(e: ErrorInput): void {
  void reportError(e);
}

// ---------- procedures ----------

type GroupRow = typeof schema.errorGroups.$inferSelect;
const resolver = schema.users;

async function views(rows: GroupRow[]): Promise<ErrorGroup[]> {
  if (!rows.length) return [];
  const db = getDb();
  const serverIds = [...new Set(rows.map((r) => r.serverId).filter((x): x is number => x !== null))];
  const nodeIds = [...new Set(rows.map((r) => r.nodeId).filter((x): x is number => x !== null))];
  const userIds = [...new Set(rows.map((r) => r.resolvedBy).filter((x): x is number => x !== null))];
  const servers = serverIds.length ? await db.select({ id: schema.servers.id, uuid: schema.servers.uuid, name: schema.servers.name }).from(schema.servers).where(inArray(schema.servers.id, serverIds)) : [];
  const nodes = nodeIds.length ? await db.select({ id: schema.nodes.id, name: schema.nodes.name }).from(schema.nodes).where(inArray(schema.nodes.id, nodeIds)) : [];
  const users = userIds.length ? await db.select({ id: resolver.id, name: resolver.name }).from(resolver).where(inArray(resolver.id, userIds)) : [];
  const sBy = new Map(servers.map((s) => [s.id, s]));
  const nBy = new Map(nodes.map((n) => [n.id, n]));
  const uBy = new Map(users.map((u) => [u.id, u]));
  return rows.map((r) => {
    const s = r.serverId !== null ? sBy.get(r.serverId) : undefined;
    const n = r.nodeId !== null ? nBy.get(r.nodeId) : undefined;
    return {
      id: r.id,
      source: r.source as ErrorSource,
      kind: r.kind,
      cause: r.cause,
      lastMessage: r.lastMessage,
      count: r.count,
      firstSeenAt: r.firstSeenAt,
      lastSeenAt: r.lastSeenAt,
      resolvedAt: r.resolvedAt,
      resolvedBy: r.resolvedBy !== null ? (uBy.get(r.resolvedBy)?.name ?? null) : null,
      server: s ? { uuid: s.uuid, name: s.name } : null,
      node: n ? { id: n.id, name: n.name } : null,
      link: r.link,
    };
  });
}

const cursorOf = (r: GroupRow) => `${r.lastSeenAt.getTime()}:${r.id}`;

export const errorsAdmin: Implementation["admin"]["errors"] = {
  list: async ({ input }) => {
    const g = schema.errorGroups;
    const conds: (SQL | undefined)[] = [];
    if (input.status === "open") conds.push(isNull(g.resolvedAt));
    if (input.status === "resolved") conds.push(isNotNull(g.resolvedAt));
    if (input.source) conds.push(eq(g.source, input.source));
    if (input.search) {
      const q = `%${input.search.replace(/[%_\\]/g, (c) => `\\${c}`)}%`;
      conds.push(or(ilike(g.cause, q), ilike(g.kind, q), ilike(g.lastMessage, q)));
    }
    if (input.cursor) {
      const [t, id] = input.cursor.split(":").map(Number);
      if (Number.isFinite(t) && Number.isFinite(id)) conds.push(or(lt(g.lastSeenAt, new Date(t!)), and(eq(g.lastSeenAt, new Date(t!)), lt(g.id, id!))));
    }
    const rows = await getDb().select().from(g).where(and(...conds)).orderBy(desc(g.lastSeenAt), desc(g.id)).limit(input.limit + 1);
    const more = rows.length > input.limit;
    const page = rows.slice(0, input.limit);
    return { items: await views(page), nextCursor: more ? cursorOf(page[page.length - 1]!) : null };
  },
  get: async ({ input }) => {
    const [r] = await getDb().select().from(schema.errorGroups).where(eq(schema.errorGroups.id, input.id));
    if (!r) throw new TRPCError({ code: "NOT_FOUND", message: "ERROR_GROUP_NOT_FOUND" });
    const [v] = await views([r]);
    const ids = [...new Set(r.samples.map((x) => x.serverId).filter((x): x is number => x !== null))];
    const servers = ids.length ? await getDb().select({ id: schema.servers.id, uuid: schema.servers.uuid, name: schema.servers.name }).from(schema.servers).where(inArray(schema.servers.id, ids)) : [];
    const by = new Map(servers.map((s) => [s.id, { uuid: s.uuid, name: s.name }]));
    const detail: ErrorGroupDetail = { ...v!, samples: r.samples.map((x) => ({ at: new Date(x.at), message: x.message, server: x.serverId !== null ? (by.get(x.serverId) ?? null) : null })) };
    return detail;
  },
  summary: async () => {
    const g = schema.errorGroups;
    const rows = await getDb().select({ source: g.source, n: sql<number>`count(*)::int` }).from(g).where(isNull(g.resolvedAt)).groupBy(g.source);
    return { open: rows.reduce((a, r) => a + r.n, 0), bySource: Object.fromEntries(rows.map((r) => [r.source, r.n])) };
  },
  resolve: async ({ input, ctx }) => {
    const g = schema.errorGroups;
    const done = await getDb().update(g).set({ resolvedAt: new Date(), resolvedBy: ctx.session!.userId }).where(and(inArray(g.id, input.ids), isNull(g.resolvedAt))).returning({ id: g.id });
    await logActivity({ action: "admin.errors.resolve", userId: ctx.session!.userId, metadata: { ids: done.map((d) => d.id) }, ip: ctx.ip });
    return { ok: true };
  },
  reopen: async ({ input, ctx }) => {
    const [r] = await getDb().update(schema.errorGroups).set({ resolvedAt: null, resolvedBy: null }).where(eq(schema.errorGroups.id, input.id)).returning({ id: schema.errorGroups.id });
    if (!r) throw new TRPCError({ code: "NOT_FOUND", message: "ERROR_GROUP_NOT_FOUND" });
    await logActivity({ action: "admin.errors.reopen", userId: ctx.session!.userId, metadata: { id: r.id }, ip: ctx.ip });
    return { ok: true };
  },
};

/** Opgeloste groepen die 90 dagen niet meer voorkwamen weg. */
export async function cleanupErrors(now = new Date()): Promise<void> {
  const g = schema.errorGroups;
  await getDb().delete(g).where(and(isNotNull(g.resolvedAt), lt(g.lastSeenAt, new Date(now.getTime() - 90 * 86_400_000))));
}
