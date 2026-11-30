/**
 * Kern van pakketten en facturatie: server aanmaken voor een pakket (node-keuze), facturen,
 * betalingen verwerken, opschorten/opheffen en de maandelijkse cyclus (`billingTick`).
 *
 * Cyclus (elke scheduler-tik, idempotent en veilig met meerdere panelprocessen):
 * 1. abonnementen waarvan alle geleverde servers weg zijn → beëindigd
 * 2. nooit betaald (eerste factuur verlopen) → beëindigd, servers verwijderd, factuur vervallen
 * 3. opgezegd en periode voorbij → beëindigd, servers opgeschort (`SUBSCRIPTION_ENDED`)
 * 4. (facturatie aan) periode voorbij → nieuwe factuur (vervalt aan het begin van de nieuwe periode)
 * 5. (facturatie aan) open factuur over de vervaldatum → achterstallig, abonnement past_due
 * 6. (facturatie aan) past_due ≥ suspendAfterDays → alle servers stoppen + opschorten (`BILLING_OVERDUE`)
 * 7. deleteAfterDays ingesteld: opgeschort ≥ zoveel dagen achterstand, of zoveel dagen na beëindiging → servers verwijderen
 *
 * Een abonnement heeft nul of meer servers (`subscription_servers`, één per onderdeel en per aantal); alles hierboven
 * geldt voor al zijn servers.
 */
import { assertServerTypeEnabled } from "../setup/features";
import { randomUUID } from "node:crypto";
import { minTemplatePorts, type Ctx, type Invoice, type InvoiceDetail, type OrderInput, type ServerChoice, type Subscription, type SubscriptionServer, type TemplatePort } from "@panel/api";
import { TRPCError } from "@trpc/server";
import { and, asc, eq, inArray, isNotNull, isNull, lte, ne, or, sql, type SQL } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { logActivity } from "../activity";
import { DaemonHttpError, call, daemonFor } from "../daemon";
import { getDb, schema, type Db } from "../db";
import { hostNodesOnly } from "../node-role";
import { getEnv } from "../env";
import { buildServerSpec, templatePorts, validateVariables } from "../spec";
import { notify } from "../notify";
import { pickFreeAllocations } from "../port-pick";
import { fetchServerByUuid, userPublic } from "../servers-data";
import { deleteServerFully } from "../routers/admin";
import { itemsOf, type PlanItemRow, type PlanRow } from "./plans";
import { ProviderError, providerFor } from "./providers";
import { billingActive, getBillingConfig, type BillingConfig } from "./settings";

type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];
type SubRow = typeof schema.subscriptions.$inferSelect;
type InvRow = typeof schema.invoices.$inferSelect;

export const DAY_MS = 86_400_000;
/** Zo lang heeft een nieuwe gebruiker om de eerste factuur te betalen; daarna wordt het abonnement opgeruimd. */
export const FIRST_INVOICE_DAYS = 2;
/** Redenen van opschorting die de facturatie zelf zet (en dus ook weer opheft). */
export const BILLING_REASONS = ["BILLING_UNPAID", "BILLING_OVERDUE", "SUBSCRIPTION_ENDED"] as const;
const PROVISION_LOCK = 0x6269_6c6c; // "bill"

// ---------- klok (tests zetten een nepklok) ----------

let clock: () => Date = () => new Date();
export const billingNow = () => clock();
export function setBillingClock(fn: (() => Date) | null): void {
  clock = fn ?? (() => new Date());
}

// ---------- datums en nummers ----------

/** `months` maanden later op dag `anchorDay` (geknipt op het einde van korte maanden), zelfde tijd (UTC). */
export function addMonths(d: Date, months: number, anchorDay = d.getUTCDate()): Date {
  const y = d.getUTCFullYear();
  const m = d.getUTCMonth() + months;
  const last = new Date(Date.UTC(y, m + 1, 0)).getUTCDate();
  return new Date(Date.UTC(y, m, Math.min(anchorDay, last), d.getUTCHours(), d.getUTCMinutes(), d.getUTCSeconds(), d.getUTCMilliseconds()));
}

const yearIn = (d: Date) => Number(new Intl.DateTimeFormat("en", { timeZone: "Europe/Amsterdam", year: "numeric" }).format(d));

/** Doorlopend nummer per jaar: `<prefix><jaar>-<0001>`. Atomair (upsert op invoice_sequences). */
export async function nextInvoiceNumber(tx: Tx, prefix: string, now: Date): Promise<string> {
  const year = yearIn(now);
  const [r] = await tx
    .insert(schema.invoiceSequences)
    .values({ year, last: 1 })
    .onConflictDoUpdate({ target: schema.invoiceSequences.year, set: { last: sql`${schema.invoiceSequences.last} + 1` } })
    .returning({ last: schema.invoiceSequences.last });
  return `${prefix}${year}-${String(r!.last).padStart(4, "0")}`;
}

async function issueInvoice(
  tx: Tx,
  cfg: BillingConfig,
  o: { sub: SubRow; description: string; periodStart: Date | null; periodEnd: Date | null; dueAt: Date; now: Date },
): Promise<InvRow> {
  const [u] = await tx.select().from(schema.users).where(eq(schema.users.id, o.sub.userId));
  const [inv] = await tx
    .insert(schema.invoices)
    .values({
      number: await nextInvoiceNumber(tx, cfg.invoicePrefix, o.now),
      userId: o.sub.userId,
      subscriptionId: o.sub.id,
      description: o.description,
      amountCents: o.sub.priceCents,
      currency: o.sub.currency,
      status: "open",
      periodStart: o.periodStart,
      periodEnd: o.periodEnd,
      issuedAt: o.now,
      dueAt: o.dueAt,
      customerName: u?.name ?? null,
      customerDiscordId: u?.discordId ?? null,
    })
    .returning();
  return inv!;
}

// ---------- mapping ----------

const owner = alias(schema.users, "sub_owner");
type SlotRow = typeof schema.subscriptionServers.$inferSelect;

/** Staat van een serverplek (zie `subscription_servers`). */
export const slotState = (r: Pick<SlotRow, "serverId" | "provisionedAt">): SubscriptionServer["state"] => (r.serverId ? "delivered" : r.provisionedAt ? "removed" : "failed");

/** Serverplekken per abonnement, in de volgorde van de onderdelen. */
async function slotsOf(subIds: number[]): Promise<Map<number, SubscriptionServer[]>> {
  const out = new Map<number, SubscriptionServer[]>(subIds.map((id) => [id, []]));
  if (!subIds.length) return out;
  const X = schema.subscriptionServers;
  const rows = await getDb()
    .select({ x: X, label: schema.planItems.label, tpl: schema.templates.name, srv: { uuid: schema.servers.uuid, name: schema.servers.name, status: schema.servers.status, suspendedAt: schema.servers.suspendedAt } })
    .from(X)
    .leftJoin(schema.planItems, eq(schema.planItems.id, X.planItemId))
    .leftJoin(schema.templates, eq(schema.templates.id, X.templateId))
    .leftJoin(schema.servers, eq(schema.servers.id, X.serverId))
    .where(inArray(X.subscriptionId, subIds))
    .orderBy(sql`coalesce(${schema.planItems.position}, 1000000)`, asc(X.slot), asc(X.id));
  for (const r of rows) {
    const state = slotState(r.x);
    out.get(r.x.subscriptionId)?.push({
      id: r.x.id,
      itemId: r.x.planItemId,
      type: r.x.type,
      label: r.label ?? "",
      name: r.srv?.name ?? r.x.name,
      templateName: r.tpl,
      state,
      server: state === "delivered" && r.srv?.uuid ? { uuid: r.srv.uuid, name: r.srv.name, status: r.srv.status, suspended: !!r.srv.suspendedAt } : null,
      error: state === "failed" ? (r.x.lastError ?? "PENDING") : null,
    });
  }
  return out;
}

export async function fetchSubscriptions(where: SQL | undefined, opts: { limit?: number } = {}): Promise<Subscription[]> {
  let q = getDb()
    .select({ s: schema.subscriptions, u: owner, p: { id: schema.plans.id, name: schema.plans.name } })
    .from(schema.subscriptions)
    .innerJoin(owner, eq(owner.id, schema.subscriptions.userId))
    .innerJoin(schema.plans, eq(schema.plans.id, schema.subscriptions.planId))
    .where(where)
    .orderBy(sql`${schema.subscriptions.id} desc`)
    .$dynamic();
  if (opts.limit) q = q.limit(opts.limit);
  const rows = await q;
  const slots = await slotsOf(rows.map((r) => r.s.id));
  return rows.map((r) => {
    const servers = slots.get(r.s.id) ?? [];
    const first = servers.find((x) => x.server)?.server;
    return {
      id: r.s.id,
      user: userPublic(r.u),
      plan: r.p,
      server: first ? { uuid: first.uuid, name: first.name } : null,
      servers,
      delivery: r.s.status !== "canceled" && servers.some((x) => x.state === "failed") ? ("partial" as const) : ("complete" as const),
      status: r.s.status,
      free: r.s.free,
      priceCents: r.s.priceCents,
      currency: r.s.currency,
      cancelAtPeriodEnd: r.s.cancelAtPeriodEnd,
      currentPeriodStart: r.s.currentPeriodStart,
      currentPeriodEnd: r.s.currentPeriodEnd,
      pastDueSince: r.s.pastDueSince,
      canceledAt: r.s.canceledAt,
      createdAt: r.s.createdAt,
    };
  });
}

export async function subscriptionById(id: number): Promise<Subscription> {
  const [s] = await fetchSubscriptions(eq(schema.subscriptions.id, id));
  if (!s) throw new TRPCError({ code: "NOT_FOUND", message: "SUBSCRIPTION_NOT_FOUND" });
  return s;
}

/** Bestaande servers (ids) van een abonnement. */
export async function serverIdsOf(db: Db | Tx, subId: number): Promise<number[]> {
  const rows = await db
    .select({ id: schema.subscriptionServers.serverId })
    .from(schema.subscriptionServers)
    .where(and(eq(schema.subscriptionServers.subscriptionId, subId), isNotNull(schema.subscriptionServers.serverId)))
    .orderBy(asc(schema.subscriptionServers.id));
  return rows.map((r) => r.id!);
}

/** Factuuromschrijving: pakketnaam, met de servernaam erbij als het pakket precies één server heeft. */
async function invoiceDescription(db: Db | Tx, planName: string, subId: number): Promise<string> {
  const slots = await db
    .select({ name: schema.subscriptionServers.name, serverName: schema.servers.name })
    .from(schema.subscriptionServers)
    .leftJoin(schema.servers, eq(schema.servers.id, schema.subscriptionServers.serverId))
    .where(eq(schema.subscriptionServers.subscriptionId, subId));
  return slots.length === 1 ? `${planName} (${slots[0]!.serverName ?? slots[0]!.name})` : planName;
}

const invOwner = alias(schema.users, "inv_owner");

export async function fetchInvoices(where: SQL | undefined, limit?: number): Promise<Invoice[]> {
  let q = getDb().select({ i: schema.invoices, u: invOwner }).from(schema.invoices).innerJoin(invOwner, eq(invOwner.id, schema.invoices.userId)).where(where).orderBy(sql`${schema.invoices.id} desc`).$dynamic();
  if (limit) q = q.limit(limit);
  return (await q).map(({ i, u }) => toInvoice(i, u));
}

export function toInvoice(i: InvRow, u: typeof schema.users.$inferSelect): Invoice {
  return {
    id: i.id,
    number: i.number,
    user: userPublic(u),
    subscriptionId: i.subscriptionId,
    description: i.description,
    amountCents: i.amountCents,
    currency: i.currency,
    status: i.status,
    periodStart: i.periodStart,
    periodEnd: i.periodEnd,
    issuedAt: i.issuedAt,
    dueAt: i.dueAt,
    paidAt: i.paidAt,
    provider: i.provider,
  };
}

export async function invoiceDetail(id: number, viewer: { userId: number; fullAdmin: boolean }): Promise<InvoiceDetail> {
  const [r] = await getDb().select({ i: schema.invoices, u: invOwner }).from(schema.invoices).innerJoin(invOwner, eq(invOwner.id, schema.invoices.userId)).where(eq(schema.invoices.id, id));
  if (!r || (r.i.userId !== viewer.userId && !viewer.fullAdmin)) throw new TRPCError({ code: "NOT_FOUND", message: "INVOICE_NOT_FOUND" });
  const cfg = await getBillingConfig();
  return {
    ...toInvoice(r.i, r.u),
    issuer: cfg.issuer,
    customer: { name: r.i.customerName ?? r.u.name, discordId: r.i.customerDiscordId ?? r.u.discordId },
    lines: [{ description: r.i.description, quantity: 1, unitCents: r.i.amountCents, totalCents: r.i.amountCents }],
    canPay: r.i.userId === viewer.userId && billingActive(cfg) && (r.i.status === "open" || r.i.status === "overdue"),
  };
}

// ---------- node-keuze en aanmaken ----------

export interface NodeChoice {
  node: typeof schema.nodes.$inferSelect;
  allocations: Array<typeof schema.allocations.$inferSelect>;
}

/**
 * Kiest de node voor een pakketserver (één onderdeel): binnen `nodeIds` (of alle nodes), websites alleen op nodes met
 * domeinen, genoeg vrije RAM en disk (maxRamMb/maxDiskMb 0 = onbeperkt) en genoeg vrije poorten.
 * Voorkeur: de meeste vrije RAM (onbeperkt eerst), dan het laagste id. Vergrendelt de gekozen poorten.
 * Moet binnen de provisioning-lock draaien (zie provisionSlot).
 */
export async function pickNode(tx: Tx, planIn: Pick<PlanItemRow, "type" | "nodeIds" | "ramMb" | "diskMb" | "allocations">, ports: readonly TemplatePort[] = []): Promise<NodeChoice> {
  // Minstens de verplichte poorten van de template; extra poorten liefst op primair + offset.
  const plan = { ...planIn, allocations: planIn.allocations ? Math.max(planIn.allocations, minTemplatePorts(ports)) : 0 };
  const conds: SQL[] = [];
  if (plan.nodeIds) conds.push(inArray(schema.nodes.id, plan.nodeIds.length ? plan.nodeIds : [-1]));
  if (plan.type === "web") conds.push(eq(schema.nodes.supportsDomains, true));
  // Nodes die nog via join worden opgezet, niet gebruiken.
  conds.push(or(isNull(schema.nodes.joinState), eq(schema.nodes.joinState, "ready"))!);
  // Nodes in onderhoud nemen geen nieuwe servers aan.
  conds.push(isNull(schema.nodes.maintenance));
  conds.push(hostNodesOnly());
  const nodes = await tx.select().from(schema.nodes).where(and(...conds)).orderBy(asc(schema.nodes.id));
  if (!nodes.length) throw new TRPCError({ code: "PRECONDITION_FAILED", message: "NO_CAPACITY" });
  const ids = nodes.map((n) => n.id);
  const used = await tx
    .select({ nodeId: schema.servers.nodeId, ram: sql<number>`coalesce(sum(${schema.servers.ramMb}), 0)::int`, disk: sql<number>`coalesce(sum(${schema.servers.diskMb}), 0)::int` })
    .from(schema.servers)
    .where(inArray(schema.servers.nodeId, ids))
    .groupBy(schema.servers.nodeId);
  const free = await tx
    .select({ nodeId: schema.allocations.nodeId, n: sql<number>`count(*)::int` })
    .from(schema.allocations)
    .where(and(inArray(schema.allocations.nodeId, ids), isNull(schema.allocations.serverId)))
    .groupBy(schema.allocations.nodeId);
  const u = new Map(used.map((r) => [r.nodeId, r]));
  const f = new Map(free.map((r) => [r.nodeId, r.n]));
  const room = (max: number, usedMb: number, want: number) => (max === 0 ? Number.POSITIVE_INFINITY : max - usedMb - want);
  const fits = nodes
    .map((n) => ({ n, ram: room(n.maxRamMb, u.get(n.id)?.ram ?? 0, plan.ramMb), disk: room(n.maxDiskMb, u.get(n.id)?.disk ?? 0, plan.diskMb), ports: f.get(n.id) ?? 0 }))
    .filter((c) => c.ram >= 0 && c.disk >= 0 && c.ports >= plan.allocations)
    .sort((a, b) => b.ram - a.ram || a.n.id - b.n.id);
  for (const c of fits) {
    if (!plan.allocations) return { node: c.n, allocations: [] };
    const picked = await pickFreeAllocations(tx, c.n.id, ports, plan.allocations);
    if (picked.length === plan.allocations) return { node: c.n, allocations: picked };
  }
  throw new TRPCError({ code: "PRECONDITION_FAILED", message: "NO_CAPACITY" });
}

type TemplateRow = typeof schema.templates.$inferSelect;

/** Eén te leveren server: onderdeel, volgnummer binnen het onderdeel, template, naam en variabelen. */
export interface SlotChoice {
  item: PlanItemRow;
  slot: number;
  template: TemplateRow;
  name: string;
  variables: Record<string, string>;
}

const choicesInvalid = () => new TRPCError({ code: "BAD_REQUEST", message: "SERVER_CHOICES_INVALID" });
const templateNotAllowed = () => new TRPCError({ code: "FORBIDDEN", message: "TEMPLATE_NOT_ALLOWED" });
type Order = Pick<OrderInput, "name" | "templateId" | "variables" | "servers">;

/**
 * Bestelling → lijst servers (per onderdeel en per aantal één). Controleert templates, variabelen en namen.
 * De korte vorm (`name`/`templateId`/`variables`) geldt voor de eerste server zonder eigen keuze.
 */
export async function resolveOrder(plan: PlanRow, items: PlanItemRow[], o: Order, opts: { admin: boolean }): Promise<SlotChoice[]> {
  const byItem = new Map<number, ServerChoice[]>();
  for (const c of o.servers) {
    if (!items.some((i) => i.id === c.itemId)) throw choicesInvalid();
    (byItem.get(c.itemId) ?? byItem.set(c.itemId, []).get(c.itemId)!).push(c);
  }
  for (const i of items) if ((byItem.get(i.id)?.length ?? 0) > i.quantity) throw choicesInvalid();
  const total = items.reduce((n, i) => n + i.quantity, 0);
  const wanted: Array<{ item: PlanItemRow; slot: number; templateId: number; name: string; variables: Record<string, string> }> = [];
  let legacy = o.name !== undefined || o.templateId !== undefined || Object.keys(o.variables).length > 0;
  for (const item of items) {
    for (let n = 0; n < item.quantity; n++) {
      const c = byItem.get(item.id)?.[n];
      const l = !c && legacy ? o : null;
      if (l) legacy = false;
      wanted.push({
        item,
        slot: n,
        templateId: c?.templateId ?? l?.templateId ?? item.templateIds[0]!,
        name: (c?.name ?? l?.name ?? (total === 1 ? plan.name : `${plan.name} ${wanted.length + 1}`)).trim().slice(0, 100),
        variables: c?.variables ?? l?.variables ?? {},
      });
    }
  }
  const ids = [...new Set(wanted.map((w) => w.templateId))];
  const tpls = ids.length ? await getDb().select().from(schema.templates).where(inArray(schema.templates.id, ids)) : [];
  const tplBy = new Map(tpls.map((t) => [t.id, t]));
  const out: SlotChoice[] = [];
  for (const w of wanted) {
    const template = tplBy.get(w.templateId);
    if (!w.item.templateIds.includes(w.templateId) || !template || template.type !== w.item.type) throw templateNotAllowed();
    await assertServerTypeEnabled(template.type);
    const errors = validateVariables(template.variables, w.variables, { onlyUserEditable: !opts.admin });
    if (errors.length) throw new TRPCError({ code: "BAD_REQUEST", message: `INVALID_VARIABLES: ${errors.join("; ")}` });
    if (!w.name) throw new TRPCError({ code: "BAD_REQUEST", message: "NAME_EMPTY" });
    out.push({ item: w.item, slot: w.slot, template, name: w.name, variables: w.variables });
  }
  return out;
}

export interface ProvisionInput {
  userId: number;
  plan: PlanRow;
  order: Order;
  /** true: met facturen (eerste factuur open, servers opgeschort tot betaald). */
  paid: boolean;
  /** Door een admin toegekend (mag alle variabelen zetten). */
  grantedBy: number | null;
  ctx: Ctx;
}

export interface ProvisionResult {
  subscriptionId: number;
  serverUuids: string[];
  invoiceId: number | null;
}

const errText = (e: unknown) => (e instanceof Error ? e.message : String(e)).slice(0, 500) || "ERROR";

type SlotOutcome = { ok: true; uuid: string; serverId: number } | { ok: false; error: unknown };

/**
 * Levert één serverplek: node kiezen (binnen de provisioning-lock), server + poorten reserveren, daemon aanmaken.
 * Mislukt het, dan blijft de plek leeg met `last_error` (opnieuw te proberen). null = al geleverd (door een ander proces).
 * Opschorting volgt het abonnement: pending → `BILLING_UNPAID`, suspended → `BILLING_OVERDUE`.
 */
export async function provisionSlot(slotId: number): Promise<SlotOutcome | null> {
  const db = getDb();
  const X = schema.subscriptionServers;
  const [row] = await db
    .select({ x: X, sub: schema.subscriptions, item: schema.planItems, tpl: schema.templates })
    .from(X)
    .innerJoin(schema.subscriptions, eq(schema.subscriptions.id, X.subscriptionId))
    .leftJoin(schema.planItems, eq(schema.planItems.id, X.planItemId))
    .leftJoin(schema.templates, eq(schema.templates.id, X.templateId))
    .where(eq(X.id, slotId));
  if (!row || row.x.serverId || row.x.provisionedAt) return null;
  const fail = async (error: unknown, counted = false): Promise<SlotOutcome> => {
    await db.update(X).set({ lastError: errText(error), ...(counted ? {} : { attempts: sql`${X.attempts} + 1` }) }).where(and(eq(X.id, slotId), isNull(X.serverId)));
    return { ok: false, error };
  };
  if (row.sub.status === "canceled") return fail(new TRPCError({ code: "CONFLICT", message: "SUBSCRIPTION_ENDED" }));
  if (!row.item) return fail(new TRPCError({ code: "PRECONDITION_FAILED", message: "PLAN_ITEM_REMOVED" }));
  if (!row.tpl) return fail(templateNotAllowed());
  const item = row.item;
  const template = row.tpl;
  const variables = row.x.variables ?? {};
  const reason = row.sub.status === "pending" ? "BILLING_UNPAID" : row.sub.status === "suspended" ? "BILLING_OVERDUE" : null;
  const now = billingNow();
  const limits = { cpuPct: item.cpuPct, ramMb: item.ramMb, swapMb: 0, diskMb: item.diskMb };
  const uuid = randomUUID();
  let r: { serverId: number; choice: NodeChoice } | null;
  try {
    r = await db.transaction(async (tx) => {
      // Eén provisioning tegelijk: de capaciteitscontrole en de reservering horen bij elkaar.
      await tx.execute(sql`select pg_advisory_xact_lock(${PROVISION_LOCK})`);
      const [claim] = await tx.select().from(X).where(eq(X.id, slotId)).for("update");
      if (!claim || claim.serverId || claim.provisionedAt) return null;
      const choice = await pickNode(tx, item, templatePorts(template));
      const [srv] = await tx
        .insert(schema.servers)
        .values({
          uuid,
          name: row.x.name,
          ownerId: row.sub.userId,
          nodeId: choice.node.id,
          templateId: template.id,
          type: template.type,
          ...limits,
          status: "installing",
          ...(reason ? { suspendedAt: now, suspendedReason: reason } : {}),
        })
        .returning({ id: schema.servers.id });
      for (const [idx, a] of choice.allocations.entries()) await tx.update(schema.allocations).set({ serverId: srv!.id, isPrimary: idx === 0 }).where(eq(schema.allocations.id, a.id));
      const vars = Object.entries(variables);
      if (vars.length) await tx.insert(schema.serverVariables).values(vars.map(([key, value]) => ({ serverId: srv!.id, key, value })));
      await tx.update(X).set({ serverId: srv!.id, provisionedAt: now, lastError: null, attempts: sql`${X.attempts} + 1` }).where(eq(X.id, slotId));
      return { serverId: srv!.id, choice };
    });
  } catch (e) {
    return fail(e);
  }
  if (!r) return null;
  const { serverId, choice } = r;
  const spec = buildServerSpec({
    uuid,
    template,
    variables,
    limits,
    allocations: choice.allocations.map((a, idx) => ({ ip: a.ip, port: a.port, protocol: a.protocol, isPrimary: idx === 0 })),
    startOnInstall: !reason,
  });
  try {
    await call(() => daemonFor(choice.node).createServer(spec));
  } catch (e) {
    await db.transaction(async (tx) => {
      await tx.update(X).set({ serverId: null, provisionedAt: null }).where(eq(X.id, slotId));
      await tx.update(schema.allocations).set({ serverId: null, isPrimary: false }).where(eq(schema.allocations.serverId, serverId));
      await tx.delete(schema.servers).where(eq(schema.servers.id, serverId));
    });
    return fail(e, true);
  }
  return { ok: true, uuid, serverId };
}

/** Deels geleverd: activiteitenlog en een melding aan de admins (inbox, admin-webhook). */
async function reportPartial(subId: number, o: { planName: string; userId: number; failed: number; total: number; error: string }): Promise<void> {
  await logActivity({ action: "billing.subscription.partial", userId: o.userId, metadata: { subscriptionId: subId, plan: o.planName, failed: o.failed, total: o.total, error: o.error } });
  const [u] = await getDb().select({ name: schema.users.name, discordId: schema.users.discordId }).from(schema.users).where(eq(schema.users.id, o.userId));
  await notify(
    { kind: "plan_delivery", subscriptionId: subId, planName: o.planName, userName: u?.name ?? u?.discordId ?? `#${o.userId}`, missing: o.failed, total: o.total, error: o.error },
    { server: null, hooks: [], admin: true },
  );
}

/**
 * Maakt abonnement (+ eerste factuur) en alle servers van het pakket. Lukt een deel niet, dan blijft de rest staan
 * ("deels geleverd", melding aan de admins). Lukt geen enkele server, dan wordt alles teruggedraaid en volgt de fout.
 */
export async function provisionPlan(i: ProvisionInput): Promise<ProvisionResult> {
  const db = getDb();
  const { plan } = i;
  const items = (await itemsOf(db, [plan.id])).get(plan.id) ?? [];
  const slots = await resolveOrder(plan, items, i.order, { admin: i.grantedBy !== null });
  const cfg = await getBillingConfig();
  const now = billingNow();

  const created = await db.transaction(async (tx) => {
    const [sub] = await tx
      .insert(schema.subscriptions)
      .values({
        userId: i.userId,
        planId: plan.id,
        status: i.paid ? "pending" : "active",
        free: !i.paid,
        priceCents: i.paid ? plan.priceCents : 0,
        currency: plan.currency,
        currentPeriodStart: i.paid ? null : now,
        grantedBy: i.grantedBy,
        createdAt: now,
      })
      .returning();
    const rows = slots.length
      ? await tx
          .insert(schema.subscriptionServers)
          .values(slots.map((c) => ({ subscriptionId: sub!.id, planItemId: c.item.id, slot: c.slot, type: c.item.type, templateId: c.template.id, name: c.name, variables: c.variables, createdAt: now })))
          .returning({ id: schema.subscriptionServers.id })
      : [];
    let invoiceId: number | null = null;
    if (i.paid) {
      const description = slots.length === 1 ? `${plan.name} (${slots[0]!.name})` : plan.name;
      invoiceId = (await issueInvoice(tx, cfg, { sub: sub!, description, periodStart: null, periodEnd: null, dueAt: new Date(now.getTime() + FIRST_INVOICE_DAYS * DAY_MS), now })).id;
    }
    return { subscriptionId: sub!.id, slotIds: rows.map((r) => r.id), invoiceId };
  });

  const outcomes: SlotOutcome[] = [];
  for (const id of created.slotIds) {
    const o = await provisionSlot(id);
    if (o) outcomes.push(o);
  }
  const ok = outcomes.flatMap((o) => (o.ok ? [o] : []));
  const failed = outcomes.flatMap((o) => (o.ok ? [] : [o]));
  if (created.slotIds.length && !ok.length) {
    // Niets geleverd: niets bestellen.
    await db.transaction(async (tx) => {
      if (created.invoiceId) await tx.delete(schema.invoices).where(eq(schema.invoices.id, created.invoiceId));
      await tx.delete(schema.subscriptions).where(eq(schema.subscriptions.id, created.subscriptionId));
    });
    throw failed[0]?.error ?? new TRPCError({ code: "PRECONDITION_FAILED", message: "NO_CAPACITY" });
  }
  await logActivity({
    action: i.grantedBy ? "admin.subscription.grant" : "billing.subscribe",
    userId: i.grantedBy ?? i.userId,
    serverId: ok[0]?.serverId ?? null,
    metadata: { subscriptionId: created.subscriptionId, planId: plan.id, plan: plan.name, serverUuids: ok.map((o) => o.uuid), targetUserId: i.userId, paid: i.paid, failed: failed.length },
    ip: i.ctx.ip,
    ctx: i.ctx,
  });
  if (failed.length) await reportPartial(created.subscriptionId, { planName: plan.name, userId: i.userId, failed: failed.length, total: created.slotIds.length, error: errText(failed[0]!.error) });
  return { subscriptionId: created.subscriptionId, serverUuids: ok.map((o) => o.uuid), invoiceId: created.invoiceId };
}

/** Nog niet geleverde servers van een abonnement opnieuw proberen. CONFLICT `SUBSCRIPTION_ENDED`. */
export async function retryDelivery(subId: number, o: { byUserId: number; ctx: Ctx }): Promise<{ delivered: number; failed: number }> {
  const db = getDb();
  const [sub] = await db.select().from(schema.subscriptions).where(eq(schema.subscriptions.id, subId));
  if (!sub) throw new TRPCError({ code: "NOT_FOUND", message: "SUBSCRIPTION_NOT_FOUND" });
  if (sub.status === "canceled") throw new TRPCError({ code: "CONFLICT", message: "SUBSCRIPTION_ENDED" });
  const X = schema.subscriptionServers;
  const open = await db.select({ id: X.id }).from(X).where(and(eq(X.subscriptionId, subId), isNull(X.serverId), isNull(X.provisionedAt))).orderBy(asc(X.id));
  let delivered = 0;
  let failed = 0;
  const uuids: string[] = [];
  for (const s of open) {
    const r = await provisionSlot(s.id);
    if (r?.ok) {
      delivered++;
      uuids.push(r.uuid);
    } else if (r) failed++;
  }
  await logActivity({ action: "admin.subscription.retry", userId: o.byUserId, metadata: { subscriptionId: subId, delivered, failed, serverUuids: uuids }, ip: o.ctx.ip, ctx: o.ctx });
  return { delivered, failed };
}

// ---------- betalen ----------

/** Betaalpagina voor een open factuur; bewaart de payment-id bij de factuur. */
export async function startCheckout(invoiceId: number, cfg?: BillingConfig): Promise<string> {
  cfg ??= await getBillingConfig();
  const provider = billingActive(cfg) ? providerFor(cfg) : null;
  if (!provider) throw new TRPCError({ code: "PRECONDITION_FAILED", message: "BILLING_DISABLED" });
  const [inv] = await getDb().select().from(schema.invoices).where(eq(schema.invoices.id, invoiceId));
  if (!inv) throw new TRPCError({ code: "NOT_FOUND", message: "INVOICE_NOT_FOUND" });
  if (inv.status !== "open" && inv.status !== "overdue") throw new TRPCError({ code: "CONFLICT", message: "INVOICE_NOT_OPEN" });
  const base = getEnv().PANEL_PUBLIC_URL;
  let r: { paymentId: string; url: string };
  try {
    r = await provider.createCheckout({
      invoiceId: inv.id,
      number: inv.number,
      description: inv.description,
      amountCents: inv.amountCents,
      currency: inv.currency,
      successUrl: `${base}/billing?paid=${inv.id}`,
      cancelUrl: `${base}/billing?canceled=${inv.id}`,
    });
  } catch (e) {
    console.error("[billing] checkout failed:", e);
    throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "PAYMENT_PROVIDER_ERROR", cause: e instanceof ProviderError ? e : undefined });
  }
  await getDb().update(schema.invoices).set({ provider: provider.name, providerPaymentId: r.paymentId, checkoutUrl: r.url }).where(eq(schema.invoices.id, inv.id));
  return r.url;
}

const UNPAID = ["open", "overdue"] as const;

/**
 * Factuur betaald (webhook of admin). Idempotent: een tweede keer doet niets en geeft false.
 * Eerste betaling start de periode en de servers; daarna heft betalen van alle achterstand de opschorting op.
 */
export async function markInvoicePaid(invoiceId: number, o: { provider: string | null; paymentId: string | null; byUserId?: number | null; ctx?: Ctx }): Promise<boolean> {
  const db = getDb();
  const now = billingNow();
  const res = await db.transaction(async (tx) => {
    const [inv] = await tx
      .update(schema.invoices)
      .set({ status: "paid", paidAt: now, ...(o.provider ? { provider: o.provider } : {}), ...(o.paymentId ? { providerPaymentId: o.paymentId } : {}) })
      .where(and(eq(schema.invoices.id, invoiceId), inArray(schema.invoices.status, [...UNPAID])))
      .returning();
    if (!inv) return null;
    if (!inv.subscriptionId) return { inv, start: false, serverIds: [] as number[] };
    const [sub] = await tx.select().from(schema.subscriptions).where(eq(schema.subscriptions.id, inv.subscriptionId)).for("update");
    if (!sub || sub.status === "canceled") return { inv, start: false, serverIds: [] };
    if (sub.status === "pending") {
      const end = addMonths(now, 1);
      await tx.update(schema.subscriptions).set({ status: "active", anchorDay: now.getUTCDate(), currentPeriodStart: now, currentPeriodEnd: end, pastDueSince: null }).where(eq(schema.subscriptions.id, sub.id));
      await tx.update(schema.invoices).set({ periodStart: now, periodEnd: end }).where(eq(schema.invoices.id, inv.id));
      return { inv, start: true, serverIds: await serverIdsOf(tx, sub.id) };
    }
    const lifted = await recomputeSubscription(tx, sub);
    return { inv, start: false, serverIds: lifted ? await serverIdsOf(tx, sub.id) : [] };
  });
  if (!res) return false;
  for (const id of res.serverIds) await liftBillingSuspension(id, { start: res.start });
  await logActivity({ action: "billing.invoice.paid", userId: o.byUserId ?? res.inv.userId, metadata: { invoiceId: res.inv.id, number: res.inv.number, provider: o.provider, paymentId: o.paymentId, byAdmin: !!o.byUserId }, ip: o.ctx?.ip ?? null, ctx: o.ctx });
  return true;
}

/**
 * Zet status/pastDueSince van een (niet-pending) abonnement opnieuw uit de openstaande facturen.
 * Geeft true als er geen achterstand meer is en de server weer mag (opschorting opheffen).
 */
export async function recomputeSubscription(tx: Tx, sub: SubRow): Promise<boolean> {
  if (sub.status === "pending" || sub.status === "canceled") return false;
  const overdue = await tx
    .select({ dueAt: schema.invoices.dueAt })
    .from(schema.invoices)
    .where(and(eq(schema.invoices.subscriptionId, sub.id), eq(schema.invoices.status, "overdue")))
    .orderBy(asc(schema.invoices.dueAt));
  if (!overdue.length) {
    await tx.update(schema.subscriptions).set({ status: "active", pastDueSince: null, suspendedAt: null }).where(eq(schema.subscriptions.id, sub.id));
    return sub.status === "suspended" || sub.status === "past_due";
  }
  await tx.update(schema.subscriptions).set({ pastDueSince: overdue[0]!.dueAt }).where(eq(schema.subscriptions.id, sub.id));
  return false;
}

// ---------- opschorten en opheffen ----------

/** Stopt de server en schort hem op (een bestaande opschorting, bv. door een admin, blijft staan). */
export async function suspendForBilling(serverId: number, reason: (typeof BILLING_REASONS)[number]): Promise<void> {
  const db = getDb();
  const [srv] = await db.select({ uuid: schema.servers.uuid, suspendedAt: schema.servers.suspendedAt }).from(schema.servers).where(eq(schema.servers.id, serverId));
  if (!srv || srv.suspendedAt) return;
  const b = await fetchServerByUuid(srv.uuid);
  if (b) {
    try {
      await daemonFor(b.node).power(b.server.uuid, "stop");
    } catch (e) {
      // Draait niet (404/409) is prima; een onbereikbare node: toch opschorten, starten kan dan niet meer via het panel.
      if (!(e instanceof DaemonHttpError && (e.status === 404 || e.status === 409))) console.error(`[billing] stop ${srv.uuid} failed:`, (e as Error).message);
    }
  }
  const [done] = await db
    .update(schema.servers)
    .set({ suspendedAt: billingNow(), suspendedReason: reason })
    .where(and(eq(schema.servers.id, serverId), isNull(schema.servers.suspendedAt)))
    .returning({ id: schema.servers.id });
  if (done) await logActivity({ action: "billing.server.suspend", serverId, metadata: { serverUuid: srv.uuid, reason } });
}

/** Heft alleen een opschorting door de facturatie op; `start` start de server daarna (best effort). */
export async function liftBillingSuspension(serverId: number, o: { start?: boolean } = {}): Promise<void> {
  const db = getDb();
  const [srv] = await db
    .update(schema.servers)
    .set({ suspendedAt: null, suspendedReason: null })
    .where(and(eq(schema.servers.id, serverId), inArray(schema.servers.suspendedReason, [...BILLING_REASONS])))
    .returning({ uuid: schema.servers.uuid });
  if (!srv) return;
  await logActivity({ action: "billing.server.unsuspend", serverId, metadata: { serverUuid: srv.uuid } });
  if (!o.start) return;
  const b = await fetchServerByUuid(srv.uuid);
  if (!b || b.server.status === "installing") return; // installatie loopt nog: de gebruiker start zelf
  try {
    await daemonFor(b.node).power(b.server.uuid, "start");
  } catch (e) {
    console.error(`[billing] start ${srv.uuid} failed:`, (e as Error).message);
  }
}

/** Server helemaal verwijderen (daemon, routes, databases, rij). Gooit bij een onbereikbare node. */
export async function deletePlanServer(serverId: number, why: string): Promise<void> {
  const [srv] = await getDb().select({ uuid: schema.servers.uuid }).from(schema.servers).where(eq(schema.servers.id, serverId));
  if (!srv) return;
  const b = await fetchServerByUuid(srv.uuid);
  if (!b) return;
  await deleteServerFully(b, (dbFailed) =>
    logActivity({ action: "billing.server.delete", serverId, metadata: { serverUuid: b.server.uuid, serverName: b.server.name, reason: why, ...(dbFailed.length ? { databasesNotDropped: dbFailed } : {}) } }),
  );
}

/** Alle servers van een abonnement verwijderen; een server die niet lukt (node onbereikbaar) wordt opgeschort. Geeft het aantal verwijderde terug. */
export async function deleteSubscriptionServers(subId: number, why: string, o: { suspendOnFailure: boolean }): Promise<{ deleted: number; failed: number }> {
  let deleted = 0;
  let failed = 0;
  for (const id of await serverIdsOf(getDb(), subId)) {
    try {
      await deletePlanServer(id, why);
      deleted++;
    } catch (e) {
      // Node onbereikbaar: opschorten; de cyclus probeert het verwijderen later opnieuw (deleteAfterDays) of de admin doet het.
      console.error("[billing] delete failed:", (e as Error).message);
      failed++;
      if (o.suspendOnFailure) await suspendForBilling(id, "SUBSCRIPTION_ENDED");
    }
  }
  return { deleted, failed };
}

/**
 * Abonnement meteen beëindigen. `deleteServer`: alle servers weg, anders opgeschort (`SUBSCRIPTION_ENDED`).
 * Openstaande facturen van een nooit betaald abonnement vervallen.
 */
export async function endSubscription(subId: number, o: { deleteServer: boolean; reason: string }): Promise<void> {
  const db = getDb();
  const now = billingNow();
  const [sub] = await db
    .update(schema.subscriptions)
    .set({ status: "canceled", canceledAt: now, cancelAtPeriodEnd: false })
    .where(and(eq(schema.subscriptions.id, subId), ne(schema.subscriptions.status, "canceled")))
    .returning();
  if (!sub) return;
  // Status vóór de update is niet terug te lezen; nooit betaald = nog geen periode.
  if (!sub.free && !sub.currentPeriodEnd) {
    await db.update(schema.invoices).set({ status: "void" }).where(and(eq(schema.invoices.subscriptionId, sub.id), inArray(schema.invoices.status, [...UNPAID])));
  }
  const ids = await serverIdsOf(db, sub.id);
  await logActivity({ action: "billing.subscription.end", userId: sub.userId, serverId: ids[0] ?? null, metadata: { subscriptionId: sub.id, reason: o.reason, deleteServer: o.deleteServer, servers: ids.length } });
  if (o.deleteServer) await deleteSubscriptionServers(sub.id, o.reason, { suspendOnFailure: true });
  else for (const id of ids) await suspendForBilling(id, "SUBSCRIPTION_ENDED");
}

// ---------- de cyclus ----------

export interface TickResult {
  invoiced: number;
  overdue: number;
  suspended: number;
  deleted: number;
  ended: number;
}

/** Maximaal zoveel achterstallige periodes per abonnement per tik inhalen (panel was lang uit). */
const MAX_CATCHUP = 12;

export async function billingTick(now: Date = billingNow()): Promise<TickResult> {
  const db = getDb();
  const cfg = await getBillingConfig();
  const out: TickResult = { invoiced: 0, overdue: 0, suspended: 0, deleted: 0, ended: 0 };
  const S = schema.subscriptions;

  // 1. Alle servers verdwenen (eigenaar/admin verwijderde ze): abonnement beëindigd, geen nieuwe facturen.
  //    Alleen als er ooit iets geleverd is: een pakket met alleen mail/DNS heeft geen servers.
  const X = schema.subscriptionServers;
  const gone = await db
    .select({ id: S.id })
    .from(S)
    .where(
      and(
        ne(S.status, "canceled"),
        sql`exists (select 1 from ${X} where ${X.subscriptionId} = ${S.id} and ${X.provisionedAt} is not null)`,
        sql`not exists (select 1 from ${X} where ${X.subscriptionId} = ${S.id} and ${X.serverId} is not null)`,
      ),
    );
  for (const s of gone) await endSubscription(s.id, { deleteServer: false, reason: "server_deleted" });
  out.ended += gone.length;

  // 2. Nooit betaald: eerste factuur verlopen → opruimen.
  const stale = await db
    .selectDistinct({ id: S.id })
    .from(S)
    .innerJoin(schema.invoices, eq(schema.invoices.subscriptionId, S.id))
    .where(and(eq(S.status, "pending"), inArray(schema.invoices.status, [...UNPAID]), lte(schema.invoices.dueAt, now)));
  for (const s of stale) {
    await endSubscription(s.id, { deleteServer: true, reason: "never_paid" });
    out.ended++;
  }

  // 3. Opgezegd en de periode is voorbij.
  const ending = await db.select().from(S).where(and(inArray(S.status, ["active", "past_due", "suspended"]), eq(S.cancelAtPeriodEnd, true), isNotNull(S.currentPeriodEnd), lte(S.currentPeriodEnd, now)));
  for (const s of ending) {
    await endSubscription(s.id, { deleteServer: false, reason: "canceled_by_user" });
    await db.update(S).set({ canceledAt: s.currentPeriodEnd }).where(eq(S.id, s.id));
    out.ended++;
  }

  if (billingActive(cfg)) {
    // 4. Verlengen: nieuwe factuur per verstreken periode. Claimen met de oude periode-einddatum (geen dubbele facturen).
    const due = await db.select().from(S).where(and(inArray(S.status, ["active", "past_due", "suspended"]), eq(S.free, false), eq(S.cancelAtPeriodEnd, false), isNotNull(S.currentPeriodEnd), lte(S.currentPeriodEnd, now))).limit(500);
    for (const s0 of due) {
      let s = s0;
      for (let n = 0; n < MAX_CATCHUP && s.currentPeriodEnd && s.currentPeriodEnd <= now; n++) {
        const start = s.currentPeriodEnd;
        const end = addMonths(start, 1, s.anchorDay ?? start.getUTCDate());
        const next = await db.transaction(async (tx) => {
          const [claimed] = await tx.update(S).set({ currentPeriodStart: start, currentPeriodEnd: end }).where(and(eq(S.id, s.id), eq(S.currentPeriodEnd, start))).returning();
          if (!claimed) return null;
          const [plan] = await tx.select({ name: schema.plans.name }).from(schema.plans).where(eq(schema.plans.id, s.planId));
          const description = await invoiceDescription(tx, plan?.name ?? "Plan", claimed.id);
          await issueInvoice(tx, cfg, { sub: claimed, description, periodStart: start, periodEnd: end, dueAt: start, now });
          return claimed;
        });
        if (!next) break; // een ander proces was eerder
        out.invoiced++;
        s = next;
      }
    }

    // 5. Achterstallig.
    const late = await db
      .update(schema.invoices)
      .set({ status: "overdue" })
      .where(and(eq(schema.invoices.status, "open"), lte(schema.invoices.dueAt, now), isNotNull(schema.invoices.subscriptionId)))
      .returning({ subscriptionId: schema.invoices.subscriptionId });
    out.overdue += late.length;
    const lateSubs = await db
      .select({ id: S.id, since: sql<Date>`min(${schema.invoices.dueAt})`.mapWith(schema.invoices.dueAt) })
      .from(S)
      .innerJoin(schema.invoices, eq(schema.invoices.subscriptionId, S.id))
      .where(and(eq(S.status, "active"), eq(schema.invoices.status, "overdue")))
      .groupBy(S.id);
    for (const l of lateSubs) {
      await db.update(S).set({ status: "past_due", pastDueSince: l.since }).where(and(eq(S.id, l.id), eq(S.status, "active")));
      await logActivity({ action: "billing.subscription.past_due", metadata: { subscriptionId: l.id, since: l.since } });
    }

    // 6. Opschorten na X dagen.
    const cutoff = new Date(now.getTime() - cfg.suspendAfterDays * DAY_MS);
    const toSuspend = await db.select().from(S).where(and(eq(S.status, "past_due"), isNotNull(S.pastDueSince), lte(S.pastDueSince, cutoff)));
    for (const s of toSuspend) {
      const [claimed] = await db.update(S).set({ status: "suspended", suspendedAt: now }).where(and(eq(S.id, s.id), eq(S.status, "past_due"))).returning();
      if (!claimed) continue;
      for (const id of await serverIdsOf(db, claimed.id)) await suspendForBilling(id, "BILLING_OVERDUE");
      out.suspended++;
    }
  }

  // 7. Verwijderen na Y dagen (optioneel).
  if (cfg.deleteAfterDays !== null) {
    const cutoff = new Date(now.getTime() - cfg.deleteAfterDays * DAY_MS);
    const victims = await db
      .select()
      .from(S)
      .where(
        and(
          sql`exists (select 1 from ${X} where ${X.subscriptionId} = ${S.id} and ${X.serverId} is not null)`,
          or(and(eq(S.status, "suspended"), lte(S.pastDueSince, cutoff)), and(eq(S.status, "canceled"), lte(S.canceledAt, cutoff))),
        ),
      );
    for (const s of victims) {
      // Lukt een server niet (node onbereikbaar), dan blijft hij opgeschort en probeert de volgende tik het opnieuw.
      const r = await deleteSubscriptionServers(s.id, s.status === "suspended" ? "overdue" : "ended", { suspendOnFailure: false });
      out.deleted += r.deleted;
      if (!r.failed && s.status === "suspended") await db.update(S).set({ status: "canceled", canceledAt: now }).where(eq(S.id, s.id));
    }
  }
  return out;
}
