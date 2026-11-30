/** Pakketten: validatie, opslaan (met onderdelen), mapping en de limieten die voor een pakketserver gelden. */
import { MAX_PLAN_SERVERS, type Plan, type PlanInput, type PlanItemInput } from "@panel/api";
import { TRPCError } from "@trpc/server";
import { and, asc, count, eq, inArray, ne } from "drizzle-orm";
import { getDb, schema, type Db } from "../db";
import { assertHostNode } from "../node-role";

type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];
export type PlanRow = typeof schema.plans.$inferSelect;
export type PlanItemRow = typeof schema.planItems.$inferSelect;

const invalid = (what: string) => new TRPCError({ code: "BAD_REQUEST", message: `PLAN_INVALID: ${what}` });

/** Regels die zod niet uitdrukt. Gooit BAD_REQUEST `PLAN_INVALID: items.<index>.<veld>` (of `items` voor het totaal). */
export async function validatePlan(p: PlanInput): Promise<void> {
  if (p.items.reduce((n, i) => n + i.quantity, 0) > MAX_PLAN_SERVERS) throw invalid("items");
  const ids = p.items.flatMap((i) => (i.id ? [i.id] : []));
  if (new Set(ids).size !== ids.length) throw invalid("items");
  const db = getDb();
  const allTpl = [...new Set(p.items.flatMap((i) => i.templateIds))];
  const tpls = allTpl.length ? await db.select({ id: schema.templates.id, type: schema.templates.type }).from(schema.templates).where(inArray(schema.templates.id, allTpl)) : [];
  const tplType = new Map(tpls.map((t) => [t.id, t.type]));
  const allNodes = [...new Set(p.items.flatMap((i) => i.nodeIds ?? []))];
  const nodes = allNodes.length
    ? await db.select({ id: schema.nodes.id, name: schema.nodes.name, role: schema.nodes.role, supportsDomains: schema.nodes.supportsDomains }).from(schema.nodes).where(inArray(schema.nodes.id, allNodes))
    : [];
  const nodeBy = new Map(nodes.map((n) => [n.id, n]));
  for (const [idx, i] of p.items.entries()) {
    const at = (f: string) => invalid(`items.${idx}.${f}`);
    if (i.type === "game" && i.allocations < 1) throw at("allocations");
    if (i.type === "web" && i.allocations !== 0) throw at("allocations");
    if (new Set(i.templateIds).size !== i.templateIds.length) throw at("templateIds");
    if (i.templateIds.some((t) => tplType.get(t) !== i.type)) throw at("templateIds");
    if (i.nodeIds) {
      if (new Set(i.nodeIds).size !== i.nodeIds.length) throw at("nodeIds");
      const ns = i.nodeIds.map((n) => nodeBy.get(n));
      if (ns.some((n) => !n)) throw at("nodeIds");
      for (const n of ns) assertHostNode(n!);
      if (i.type === "web" && !ns.some((n) => n!.supportsDomains)) throw at("nodeIds");
    }
  }
}

const itemValues = (i: PlanItemInput, planId: number, position: number) => ({
  planId,
  position,
  type: i.type,
  label: i.label,
  templateIds: i.templateIds,
  nodeIds: i.nodeIds,
  ramMb: i.ramMb,
  cpuPct: i.cpuPct,
  diskMb: i.diskMb,
  maxDatabases: i.maxDatabases,
  maxBackups: i.maxBackups,
  allocations: i.allocations,
  quantity: i.quantity,
});

/** Onderdelen met lopende (niet beëindigde) abonnementen. */
async function itemsInUse(tx: Tx, itemIds: number[]): Promise<Set<number>> {
  if (!itemIds.length) return new Set();
  const rows = await tx
    .selectDistinct({ id: schema.subscriptionServers.planItemId })
    .from(schema.subscriptionServers)
    .innerJoin(schema.subscriptions, eq(schema.subscriptions.id, schema.subscriptionServers.subscriptionId))
    .where(and(inArray(schema.subscriptionServers.planItemId, itemIds), ne(schema.subscriptions.status, "canceled")));
  return new Set(rows.map((r) => r.id!));
}

/**
 * Pakket opslaan (nieuw als `id` null). Onderdelen met een `id` worden bijgewerkt (de bestaande servers houden hun
 * limieten; nieuwe limieten gelden voor nieuwe abonnementen, databases/backups meteen), zonder `id` toegevoegd, en
 * ontbrekende verwijderd. Een onderdeel met lopende abonnementen verwijderen of van type veranderen → CONFLICT
 * `PLAN_ITEM_IN_USE`; een `id` van een ander pakket → `PLAN_INVALID: items.<index>.id`.
 */
export async function savePlan(id: number | null, input: PlanInput): Promise<PlanRow> {
  await validatePlan(input);
  const { items, ...rest } = input;
  return getDb().transaction(async (tx) => {
    let plan: PlanRow;
    if (id === null) {
      [plan] = (await tx.insert(schema.plans).values(rest).returning()) as [PlanRow];
    } else {
      const [p] = await tx.update(schema.plans).set({ ...rest, updatedAt: new Date() }).where(eq(schema.plans.id, id)).returning();
      if (!p) throw new TRPCError({ code: "NOT_FOUND", message: "PLAN_NOT_FOUND" });
      plan = p;
    }
    const existing = id === null ? [] : await tx.select().from(schema.planItems).where(eq(schema.planItems.planId, plan.id)).for("update");
    const byId = new Map(existing.map((e) => [e.id, e]));
    const kept = new Set<number>();
    for (const [idx, i] of items.entries()) if (i.id !== undefined && !byId.has(i.id)) throw invalid(`items.${idx}.id`);
    const used = await itemsInUse(tx, existing.map((e) => e.id));
    for (const i of items) {
      if (i.id === undefined) continue;
      kept.add(i.id);
      if (used.has(i.id) && byId.get(i.id)!.type !== i.type) throw new TRPCError({ code: "CONFLICT", message: "PLAN_ITEM_IN_USE" });
    }
    const removed = existing.filter((e) => !kept.has(e.id));
    if (removed.some((e) => used.has(e.id))) throw new TRPCError({ code: "CONFLICT", message: "PLAN_ITEM_IN_USE" });
    if (removed.length) await tx.delete(schema.planItems).where(inArray(schema.planItems.id, removed.map((e) => e.id)));
    for (const [pos, i] of items.entries()) {
      if (i.id !== undefined) await tx.update(schema.planItems).set(itemValues(i, plan.id, pos)).where(eq(schema.planItems.id, i.id));
      else await tx.insert(schema.planItems).values(itemValues(i, plan.id, pos));
    }
    return plan;
  });
}

/** Onderdelen per pakket, op volgorde. */
export async function itemsOf(db: Db | Tx, planIds: number[]): Promise<Map<number, PlanItemRow[]>> {
  const out = new Map<number, PlanItemRow[]>(planIds.map((id) => [id, []]));
  if (!planIds.length) return out;
  const rows = await db.select().from(schema.planItems).where(inArray(schema.planItems.planId, planIds)).orderBy(asc(schema.planItems.position), asc(schema.planItems.id));
  for (const r of rows) out.get(r.planId)?.push(r);
  return out;
}

export async function toPlans(rows: PlanRow[]): Promise<Plan[]> {
  if (!rows.length) return [];
  const db = getDb();
  const items = await itemsOf(db, rows.map((r) => r.id));
  const ids = [...new Set([...items.values()].flat().flatMap((r) => r.templateIds))];
  const tpls = ids.length ? await db.select({ id: schema.templates.id, name: schema.templates.name }).from(schema.templates).where(inArray(schema.templates.id, ids)) : [];
  const names = new Map(tpls.map((t) => [t.id, t.name]));
  const counts = await db
    .select({ planId: schema.subscriptions.planId, n: count() })
    .from(schema.subscriptions)
    .where(and(inArray(schema.subscriptions.planId, rows.map((r) => r.id)), ne(schema.subscriptions.status, "canceled")))
    .groupBy(schema.subscriptions.planId);
  const active = new Map(counts.map((c) => [c.planId, c.n]));
  return rows.map((r) => ({
    id: r.id,
    name: r.name,
    description: r.description,
    items: (items.get(r.id) ?? []).map((i) => ({
      id: i.id,
      type: i.type,
      label: i.label,
      templateIds: i.templateIds,
      nodeIds: i.nodeIds,
      ramMb: i.ramMb,
      cpuPct: i.cpuPct,
      diskMb: i.diskMb,
      maxDatabases: i.maxDatabases,
      maxBackups: i.maxBackups,
      allocations: i.allocations,
      quantity: i.quantity,
      // Verwijderde templates vallen weg.
      templates: i.templateIds.filter((id) => names.has(id)).map((id) => ({ id, name: names.get(id)! })),
    })),
    mailDomains: r.mailDomains,
    mailMailboxes: r.mailMailboxes,
    mailAliases: r.mailAliases,
    mailStorageMb: r.mailStorageMb,
    maxDnsZones: r.maxDnsZones,
    mailSendLimitHour: r.mailSendLimitHour,
    mailSendLimitDay: r.mailSendLimitDay,
    priceCents: r.priceCents,
    currency: r.currency,
    visible: r.visible,
    sortOrder: r.sortOrder,
    activeSubscriptions: active.get(r.id) ?? 0,
  }));
}

/** Limieten die voor een pakketserver gelden (van zijn onderdeel; 0 als het onderdeel verwijderd is), of null als de server niet bij een pakket hoort. */
export async function planLimitsForServer(db: Db | Tx, serverId: number): Promise<{ maxDatabases: number; maxBackups: number } | null> {
  const [r] = await db
    .select({ slot: schema.subscriptionServers.id, maxDatabases: schema.planItems.maxDatabases, maxBackups: schema.planItems.maxBackups })
    .from(schema.subscriptionServers)
    .leftJoin(schema.planItems, eq(schema.planItems.id, schema.subscriptionServers.planItemId))
    .where(eq(schema.subscriptionServers.serverId, serverId));
  if (!r) return null;
  return { maxDatabases: r.maxDatabases ?? 0, maxBackups: r.maxBackups ?? 0 };
}

/** Hoort de server bij een pakket (abonnement)? Dan gelden de pakketlimieten en telt hij niet mee voor een quotum. */
export async function isPlanServer(db: Db | Tx, serverId: number): Promise<boolean> {
  return (await planLimitsForServer(db, serverId)) !== null;
}

const planLimit = (what: string) => new TRPCError({ code: "PRECONDITION_FAILED", message: `PLAN_LIMIT: ${what}` });

/** Pakketserver: maximaal `maxDatabases` databases. Binnen een transactie aanroepen (de serverrij wordt vergrendeld). */
export async function assertPlanDatabaseRoom(tx: Tx, serverId: number): Promise<boolean> {
  const plan = await planLimitsForServer(tx, serverId);
  if (!plan) return false;
  await tx.select({ id: schema.servers.id }).from(schema.servers).where(eq(schema.servers.id, serverId)).for("update");
  const [c] = await tx.select({ n: count() }).from(schema.databases).where(eq(schema.databases.serverId, serverId));
  if ((c?.n ?? 0) + 1 > plan.maxDatabases) throw planLimit("databases");
  return true;
}

/** Pakketserver: maximaal `maxBackups` bewaarde volledige backups (mislukte tellen niet; incrementele houdt het retentiebeleid in toom). */
export async function assertPlanBackupRoom(serverId: number): Promise<void> {
  const db = getDb();
  const plan = await planLimitsForServer(db, serverId);
  if (!plan) return;
  const [c] = await db.select({ n: count() }).from(schema.backups).where(and(eq(schema.backups.serverId, serverId), ne(schema.backups.status, "failed"), eq(schema.backups.kind, "full")));
  if ((c?.n ?? 0) + 1 > plan.maxBackups) throw planLimit("backups");
}
