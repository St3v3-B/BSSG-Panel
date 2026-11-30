/** Mock voor pakketten en facturatie (in-memory, alleen voor de UI). Standaard staan pakketten aan, facturatie ook (provider "stripe"). */
import { TRPCError } from "@trpc/server";
import type * as s from "../schemas";
import type { Implementation, SessionCtx } from "../trpc-builder";

type MockServer = {
  uuid: string;
  name: string;
  ownerId: number;
  type: "game" | "web";
  suspended: s.ServerSummary["suspended"];
  status: s.ServerStatus;
  plan?: s.ServerSummary["plan"];
};

export interface BillingMockDeps {
  user: (id: number) => s.UserPublic;
  templates: () => Array<{ id: number; name: string; type: "game" | "web" }>;
  /** Maakt een server in de mock-state en geeft hem terug. */
  createServer: (o: { ownerId: number; name: string; templateId: number; limits: s.Limits }) => MockServer;
  servers: () => MockServer[];
  deleteServer: (uuid: string) => void;
  id: () => number;
}

const notFound = (m: string): never => {
  throw new TRPCError({ code: "NOT_FOUND", message: m });
};
const day = 86_400_000;
const d = (iso: string) => new Date(iso);

type ItemRow = Omit<s.PlanItem, "templates">;
const item = (o: Partial<ItemRow> & Pick<ItemRow, "id" | "type" | "templateIds" | "ramMb" | "cpuPct" | "diskMb">): ItemRow => ({
  label: "",
  nodeIds: null,
  maxDatabases: 0,
  maxBackups: 0,
  allocations: o.type === "game" ? 1 : 0,
  quantity: 1,
  ...o,
});

export function createBillingMock(deps: BillingMockDeps): { user: Implementation["billing"]; admin: Pick<Implementation["admin"], "plans" | "subscriptions" | "invoices" | "billing"> } {
  const settings: s.BillingSettings = {
    plansEnabled: true,
    freeSelfService: false,
    billingEnabled: true,
    provider: "stripe",
    suspendAfterDays: 7,
    deleteAfterDays: null,
    invoicePrefix: "INV-",
    issuer: { name: "Harbor Panel", address: "Voorbeeldstraat 1\n1234 AB Utrecht", email: "billing@panel.test", vatId: "", footer: "Bedankt!" },
    stripe: { secretKey: { set: true, hint: "…4242" }, webhookSecret: { set: true, hint: "…whsec" } },
    mollie: { apiKey: { set: false, hint: null } },
    webhookUrls: { stripe: "https://panel.test/api/billing/stripe", mollie: "https://panel.test/api/billing/mollie" },
  };
  const tplName = (id: number) => deps.templates().find((t) => t.id === id)?.name ?? `#${id}`;
  type PlanRow = Omit<s.Plan, "items" | "activeSubscriptions"> & { items: ItemRow[] };
  const mail0 = { mailDomains: 0, mailMailboxes: 0, mailAliases: 0, mailStorageMb: 0, maxDnsZones: 0, mailSendLimitHour: null, mailSendLimitDay: null };
  const plans: PlanRow[] = [
    { id: 1, name: "Starter", description: "Kleine Minecraft-server voor een paar vrienden.", items: [item({ id: 101, type: "game", templateIds: [1], ramMb: 2048, cpuPct: 100, diskMb: 10_000, maxDatabases: 1, maxBackups: 3 })], ...mail0, priceCents: 500, currency: "EUR", visible: true, sortOrder: 0 },
    { id: 2, name: "Pro", description: "Meer geheugen, extra poort voor Bedrock.", items: [item({ id: 102, type: "game", templateIds: [1], ramMb: 6144, cpuPct: 300, diskMb: 30_000, maxDatabases: 3, maxBackups: 10, allocations: 2 })], ...mail0, priceCents: 1500, currency: "EUR", visible: true, sortOrder: 1 },
    { id: 3, name: "Website", description: "Statische website met eigen domein.", items: [item({ id: 103, type: "web", templateIds: [2], ramMb: 256, cpuPct: 50, diskMb: 2000, maxBackups: 2 })], mailDomains: 1, mailMailboxes: 5, mailAliases: 10, mailStorageMb: 5120, maxDnsZones: 1, mailSendLimitHour: 50, mailSendLimitDay: 300, priceCents: 0, currency: "EUR", visible: true, sortOrder: 2 },
    {
      id: 5,
      name: "Combi",
      description: "Minecraft-server, twee websites, mail en een DNS-zone.",
      items: [
        item({ id: 105, type: "game", templateIds: [1, 3], ramMb: 4096, cpuPct: 200, diskMb: 20_000, maxDatabases: 1, maxBackups: 5 }),
        item({ id: 106, type: "web", templateIds: [2], ramMb: 512, cpuPct: 50, diskMb: 5000, maxDatabases: 1, maxBackups: 2, quantity: 2 }),
      ],
      mailDomains: 2, mailMailboxes: 10, mailAliases: 20, mailStorageMb: 10_240, maxDnsZones: 1, mailSendLimitHour: null, mailSendLimitDay: null,
      priceCents: 2000, currency: "EUR", visible: true, sortOrder: 3,
    },
    { id: 4, name: "Intern", description: "Niet zichtbaar voor gebruikers.", items: [item({ id: 104, type: "game", templateIds: [1], nodeIds: [1], ramMb: 8192, cpuPct: 400, diskMb: 50_000, maxDatabases: 5, maxBackups: 10, allocations: 3 })], ...mail0, priceCents: 0, currency: "EUR", visible: false, sortOrder: 9 },
  ];
  type SlotRow = { id: number; itemId: number | null; type: "game" | "web"; name: string; templateId: number; serverUuid: string | null; removed: boolean; error: string | null };
  type SubRow = Omit<s.Subscription, "user" | "plan" | "server" | "servers" | "delivery"> & { userId: number; planId: number; slots: SlotRow[] };
  const subs: SubRow[] = [
    {
      id: 1, userId: 2, planId: 1, slots: [{ id: 1, itemId: 101, type: "game", name: "Creative", templateId: 1, serverUuid: "3a1d9b7c-5e6f-4a8b-9c0d-112233445566", removed: false, error: null }],
      status: "active", free: false, priceCents: 500, currency: "EUR", cancelAtPeriodEnd: false, currentPeriodStart: d("2026-11-10T10:00:00Z"), currentPeriodEnd: d("2026-12-10T10:00:00Z"), pastDueSince: null, canceledAt: null, createdAt: d("2026-10-10T10:00:00Z"),
    },
    {
      // Deels geleverd: de tweede website kon niet gemaakt worden.
      id: 2, userId: 1, planId: 5,
      slots: [
        { id: 2, itemId: 105, type: "game", name: "Survival", templateId: 1, serverUuid: "8f6c1a2e-1b2c-4d3e-9f40-a1b2c3d4e5f6", removed: false, error: null },
        { id: 3, itemId: 106, type: "web", name: "harbor-panel.test", templateId: 2, serverUuid: "c0ffee00-1234-4abc-8def-0123456789ab", removed: false, error: null },
        { id: 4, itemId: 106, type: "web", name: "Webshop", templateId: 2, serverUuid: null, removed: false, error: "NO_CAPACITY" },
      ],
      status: "active", free: true, priceCents: 0, currency: "EUR", cancelAtPeriodEnd: false, currentPeriodStart: d("2026-11-20T10:00:00Z"), currentPeriodEnd: null, pastDueSince: null, canceledAt: null, createdAt: d("2026-11-20T10:00:00Z"),
    },
  ];
  type InvRow = Omit<s.Invoice, "user"> & { userId: number };
  const invoices: InvRow[] = [
    { id: 1, number: "INV-2026-0001", userId: 2, subscriptionId: 1, description: "Starter (Creative)", amountCents: 500, currency: "EUR", status: "paid", periodStart: d("2026-10-10T10:00:00Z"), periodEnd: d("2026-11-10T10:00:00Z"), issuedAt: d("2026-10-10T10:00:00Z"), dueAt: d("2026-10-10T10:00:00Z"), paidAt: d("2026-10-10T10:05:00Z"), provider: "stripe" },
    { id: 2, number: "INV-2026-0002", userId: 2, subscriptionId: 1, description: "Starter (Creative)", amountCents: 500, currency: "EUR", status: "open", periodStart: d("2026-11-10T10:00:00Z"), periodEnd: d("2026-12-10T10:00:00Z"), issuedAt: d("2026-11-10T10:00:00Z"), dueAt: d("2026-11-30T10:00:00Z"), paidAt: null, provider: null },
  ];

  const planOf = (id: number) => plans.find((p) => p.id === id);
  const markServers = () => {
    for (const x of subs) {
      const p = planOf(x.planId);
      for (const sl of x.slots) {
        const srv = sl.serverUuid ? deps.servers().find((y) => y.uuid === sl.serverUuid) : undefined;
        if (srv) srv.plan = x.status === "canceled" || !p ? null : { subscriptionId: x.id, name: p.name };
      }
    }
  };
  markServers();

  const plan = (p: PlanRow): s.Plan => ({
    ...p,
    items: p.items.map((i) => ({ ...i, templates: i.templateIds.map((id) => ({ id, name: tplName(id) })) })),
    activeSubscriptions: subs.filter((x) => x.planId === p.id && x.status !== "canceled").length,
  });
  const sub = (x: SubRow): s.Subscription => {
    const { userId, planId, slots, ...rest } = x;
    const p = planOf(planId)!;
    const servers: s.SubscriptionServer[] = slots.map((sl) => {
      const srv = sl.serverUuid ? deps.servers().find((y) => y.uuid === sl.serverUuid) : undefined;
      const state = srv ? ("delivered" as const) : sl.serverUuid || sl.removed ? ("removed" as const) : ("failed" as const);
      return {
        id: sl.id,
        itemId: sl.itemId,
        type: sl.type,
        label: p.items.find((i) => i.id === sl.itemId)?.label ?? "",
        name: srv?.name ?? sl.name,
        templateName: tplName(sl.templateId),
        state,
        server: srv ? { uuid: srv.uuid, name: srv.name, status: srv.status, suspended: !!srv.suspended } : null,
        error: state === "failed" ? (sl.error ?? "PENDING") : null,
      };
    });
    const first = servers.find((y) => y.server)?.server;
    return {
      ...rest,
      user: deps.user(userId),
      plan: { id: p.id, name: p.name },
      server: first ? { uuid: first.uuid, name: first.name } : null,
      servers,
      delivery: x.status !== "canceled" && servers.some((y) => y.state === "failed") ? "partial" : "complete",
    };
  };
  const inv = (x: InvRow): s.Invoice => {
    const { userId, ...rest } = x;
    return { ...rest, user: deps.user(userId) };
  };
  const pageOf = <T extends { id: number }>(items: T[], input: { cursor?: string | null; limit: number }) => {
    const start = input.cursor ? items.findIndex((x) => String(x.id) === input.cursor) + 1 : 0;
    const slice = items.slice(start, start + input.limit);
    return { items: slice, nextCursor: start + input.limit < items.length ? String(slice[slice.length - 1]!.id) : null };
  };
  const uid = (ctx: { session: SessionCtx | null }) => ctx.session!.userId;
  const isAdmin = (ctx: { session: SessionCtx | null }) => !!ctx.session?.isAdmin && !!ctx.session.totpVerified;
  const canSubscribe = () => settings.plansEnabled && (settings.billingEnabled || settings.freeSelfService);
  const deleteAll = (x: SubRow) => {
    for (const sl of x.slots) {
      if (!sl.serverUuid) continue;
      deps.deleteServer(sl.serverUuid);
      sl.serverUuid = null;
      sl.removed = true;
    }
  };

  const provision = (userId: number, input: s.OrderInput, free: boolean): s.SubscribeResult => {
    const p = planOf(input.planId) ?? notFound("PLAN_NOT_FOUND");
    const paid = !free && settings.billingEnabled && p.priceCents > 0;
    const total = p.items.reduce((n, i) => n + i.quantity, 0);
    const slots: SlotRow[] = [];
    let legacy = true;
    for (const it of p.items) {
      const mine = input.servers.filter((c) => c.itemId === it.id);
      if (mine.length > it.quantity) throw new TRPCError({ code: "BAD_REQUEST", message: "SERVER_CHOICES_INVALID" });
      for (let n = 0; n < it.quantity; n++) {
        const c = mine[n];
        const l = !c && legacy ? input : null;
        if (l) legacy = false;
        const templateId = c?.templateId ?? l?.templateId ?? it.templateIds[0]!;
        if (!it.templateIds.includes(templateId)) throw new TRPCError({ code: "FORBIDDEN", message: "TEMPLATE_NOT_ALLOWED" });
        const name = c?.name ?? l?.name ?? (total === 1 ? p.name : `${p.name} ${slots.length + 1}`);
        const srv = deps.createServer({ ownerId: userId, name, templateId, limits: { cpuPct: it.cpuPct, ramMb: it.ramMb, swapMb: 0, diskMb: it.diskMb } });
        if (paid) srv.suspended = { reason: "BILLING_UNPAID", at: new Date() };
        slots.push({ id: deps.id(), itemId: it.id, type: it.type, name, templateId, serverUuid: srv.uuid, removed: false, error: null });
      }
    }
    const now = new Date();
    const row: SubRow = {
      id: deps.id(), userId, planId: p.id, slots, status: paid ? "pending" : "active", free: !paid, priceCents: paid ? p.priceCents : 0, currency: p.currency,
      cancelAtPeriodEnd: false, currentPeriodStart: paid ? null : now, currentPeriodEnd: null, pastDueSince: null, canceledAt: null, createdAt: now,
    };
    subs.push(row);
    markServers();
    let checkoutUrl: string | null = null;
    if (paid) {
      const i: InvRow = { id: deps.id(), number: `INV-2026-${String(invoices.length + 1).padStart(4, "0")}`, userId, subscriptionId: row.id, description: slots.length === 1 ? `${p.name} (${slots[0]!.name})` : p.name, amountCents: p.priceCents, currency: p.currency, status: "open", periodStart: null, periodEnd: null, issuedAt: now, dueAt: new Date(now.getTime() + 2 * day), paidAt: null, provider: settings.provider };
      invoices.push(i);
      checkoutUrl = `/billing?mockCheckout=${i.id}`;
    }
    const uuids = slots.flatMap((x) => (x.serverUuid ? [x.serverUuid] : []));
    return { subscription: sub(row), serverUuid: uuids[0] ?? null, serverUuids: uuids, checkoutUrl };
  };

  const user: Implementation["billing"] = {
    status: ({ ctx }) => ({
      plansEnabled: settings.plansEnabled,
      canSubscribe: canSubscribe(),
      billingEnabled: settings.billingEnabled,
      hasSubscriptions: subs.some((x) => x.userId === uid(ctx)) || invoices.some((x) => x.userId === uid(ctx)),
    }),
    plans: () => (settings.plansEnabled ? plans.filter((p) => p.visible).sort((a, b) => a.sortOrder - b.sortOrder).map(plan) : []),
    subscriptions: ({ ctx }) => subs.filter((x) => x.userId === uid(ctx)).map(sub),
    invoices: ({ input, ctx }) => pageOf(invoices.filter((x) => x.userId === uid(ctx)).reverse().map(inv), input),
    invoice: ({ input, ctx }) => {
      const x = invoices.find((i) => i.id === input.id && (i.userId === uid(ctx) || isAdmin(ctx))) ?? notFound("INVOICE_NOT_FOUND");
      const u = deps.user(x.userId);
      return {
        ...inv(x),
        issuer: settings.issuer,
        customer: { name: u.name, discordId: u.discordId },
        lines: [{ description: x.description, quantity: 1, unitCents: x.amountCents, totalCents: x.amountCents }],
        canPay: x.userId === uid(ctx) && settings.billingEnabled && (x.status === "open" || x.status === "overdue"),
      };
    },
    subscribe: ({ input, ctx }) => {
      if (!settings.plansEnabled) throw new TRPCError({ code: "FORBIDDEN", message: "PLANS_DISABLED" });
      if (!canSubscribe()) throw new TRPCError({ code: "FORBIDDEN", message: "SELF_SERVICE_DISABLED" });
      const p = plans.find((x) => x.id === input.planId && x.visible) ?? notFound("PLAN_NOT_FOUND");
      return provision(uid(ctx), input, !settings.billingEnabled || p.priceCents === 0);
    },
    pay: ({ input, ctx }) => {
      const x = invoices.find((i) => i.id === input.invoiceId && i.userId === uid(ctx)) ?? notFound("INVOICE_NOT_FOUND");
      if (x.status !== "open" && x.status !== "overdue") throw new TRPCError({ code: "CONFLICT", message: "INVOICE_NOT_OPEN" });
      return { url: `/billing?mockCheckout=${x.id}` };
    },
    cancel: ({ input, ctx }) => {
      const x = subs.find((y) => y.id === input.id && y.userId === uid(ctx)) ?? notFound("SUBSCRIPTION_NOT_FOUND");
      if (x.free) {
        x.status = "canceled";
        x.canceledAt = new Date();
        if (input.deleteServer) deleteAll(x);
        markServers();
      } else x.cancelAtPeriodEnd = true;
      return sub(x);
    },
    resume: ({ input, ctx }) => {
      const x = subs.find((y) => y.id === input.id && y.userId === uid(ctx)) ?? notFound("SUBSCRIPTION_NOT_FOUND");
      if (x.status === "canceled") throw new TRPCError({ code: "CONFLICT", message: "SUBSCRIPTION_ENDED" });
      x.cancelAtPeriodEnd = false;
      return sub(x);
    },
  };

  let nextItemId = 1000;
  const toRow = (id: number, input: s.PlanInput): PlanRow => ({ ...input, id, items: input.items.map((i) => ({ ...i, id: i.id ?? nextItemId++ })) });

  const admin: Pick<Implementation["admin"], "plans" | "subscriptions" | "invoices" | "billing"> = {
    plans: {
      list: () => [...plans].sort((a, b) => a.sortOrder - b.sortOrder || a.id - b.id).map(plan),
      create: ({ input }) => {
        const p = toRow(deps.id(), input);
        plans.push(p);
        return plan(p);
      },
      update: ({ input }) => {
        const p = planOf(input.id) ?? notFound("PLAN_NOT_FOUND");
        const { id, ...rest } = input;
        Object.assign(p, toRow(id, rest));
        return plan(p);
      },
      delete: ({ input }) => {
        if (subs.some((x) => x.planId === input.id && x.status !== "canceled")) throw new TRPCError({ code: "CONFLICT", message: "PLAN_IN_USE" });
        const i = plans.findIndex((x) => x.id === input.id);
        if (i >= 0) plans.splice(i, 1);
        return { ok: true as const };
      },
    },
    subscriptions: {
      list: ({ input }) => pageOf(subs.filter((x) => (!input.userId || x.userId === input.userId) && (!input.status || x.status === input.status)).map(sub), input),
      grant: ({ input }) => provision(input.userId, input, true),
      cancel: ({ input }) => {
        const x = subs.find((y) => y.id === input.id) ?? notFound("SUBSCRIPTION_NOT_FOUND");
        x.status = "canceled";
        x.canceledAt = new Date();
        if (input.deleteServer) deleteAll(x);
        markServers();
        return { ok: true as const };
      },
      retry: ({ input }) => {
        const x = subs.find((y) => y.id === input.id) ?? notFound("SUBSCRIPTION_NOT_FOUND");
        if (x.status === "canceled") throw new TRPCError({ code: "CONFLICT", message: "SUBSCRIPTION_ENDED" });
        const p = planOf(x.planId)!;
        for (const sl of x.slots) {
          if (sl.serverUuid || sl.removed) continue;
          const it = p.items.find((i) => i.id === sl.itemId);
          if (!it) continue;
          const srv = deps.createServer({ ownerId: x.userId, name: sl.name, templateId: sl.templateId, limits: { cpuPct: it.cpuPct, ramMb: it.ramMb, swapMb: 0, diskMb: it.diskMb } });
          sl.serverUuid = srv.uuid;
          sl.error = null;
        }
        markServers();
        return sub(x);
      },
    },
    invoices: {
      list: ({ input }) => pageOf(invoices.filter((x) => (!input.userId || x.userId === input.userId) && (!input.status || x.status === input.status)).reverse().map(inv), input),
      markPaid: ({ input }) => {
        const x = invoices.find((i) => i.id === input.id) ?? notFound("INVOICE_NOT_FOUND");
        x.status = "paid";
        x.paidAt = new Date();
        return inv(x);
      },
      void: ({ input }) => {
        const x = invoices.find((i) => i.id === input.id) ?? notFound("INVOICE_NOT_FOUND");
        if (x.status === "paid") throw new TRPCError({ code: "CONFLICT", message: "INVOICE_PAID" });
        x.status = "void";
        return inv(x);
      },
    },
    billing: {
      get: () => structuredClone(settings),
      update: ({ input }) => {
        const { stripeSecretKey, stripeWebhookSecret, mollieApiKey, ...rest } = input;
        const hint = (v: string | null) => (v ? { set: true, hint: `…${v.slice(-4)}` } : { set: false, hint: null });
        if (stripeSecretKey !== undefined) settings.stripe.secretKey = hint(stripeSecretKey);
        if (stripeWebhookSecret !== undefined) settings.stripe.webhookSecret = hint(stripeWebhookSecret);
        if (mollieApiKey !== undefined) settings.mollie.apiKey = hint(mollieApiKey);
        const next = { ...settings, ...rest };
        if (next.billingEnabled && (!next.provider || (next.provider === "stripe" ? !next.stripe.secretKey.set || !next.stripe.webhookSecret.set : !next.mollie.apiKey.set))) {
          throw new TRPCError({ code: "PRECONDITION_FAILED", message: "BILLING_PROVIDER_NOT_CONFIGURED" });
        }
        Object.assign(settings, rest);
        return structuredClone(settings);
      },
    },
  };
  return { user, admin };
}
