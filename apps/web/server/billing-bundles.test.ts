/**
 * Pakketten met meerdere servers (onderdelen): bestellen, toekennen, deels geleverd + opnieuw proberen,
 * de facturatiecyclus voor alle servers, pakketten met alleen mail/DNS en migratie 0061.
 */
import { cpSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createDb } from "@panel/db";
import { and, eq, inArray, sql } from "drizzle-orm";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { billingTick, setBillingClock } from "./billing/core";
import { assertPlanBackupRoom } from "./billing/plans";
import { setBillingFetch, stripeSignatureHeader } from "./billing/providers";
import { handleWebhook } from "./billing/webhooks";
import { getDb, schema } from "./db";
import { dnsAccessFor } from "./dns/quota";
import { flushNotify } from "./notify";
import { FakeBilling } from "./test/fake-billing";
import { OWNER, useHarness, WEB_TEMPLATE, type TestUser } from "./test/harness";

const h = useHarness({ templates: { "web/testweb2.yaml": WEB_TEMPLATE.replace("slug: testweb", "slug: testweb2").replace("name: Testsite", "name: Testsite 2") } });
const fake = new FakeBilling();
const WHSEC = "whsec_bundle_0123456789abcdef";
let now = new Date("2027-01-01T10:00:00Z");
let admin: TestUser, alice: TestUser, bob: TestUser;
let gameId = 0, webId = 0, web2Id = 0;

const gameItem = (o: Record<string, unknown> = {}) => ({ type: "game" as const, label: "Minecraft", templateIds: [gameId], ramMb: 1024, cpuPct: 200, diskMb: 4096, maxDatabases: 1, maxBackups: 3, allocations: 1, ...o });
const webItem = (o: Record<string, unknown> = {}) => ({ type: "web" as const, templateIds: [webId, web2Id], ramMb: 256, cpuPct: 50, diskMb: 512, maxDatabases: 2, maxBackups: 1, allocations: 0, quantity: 2, ...o });
const bundle = (o: Record<string, unknown> = {}) => ({
  name: "Combi",
  description: "1 game + 2 websites + mail",
  items: [gameItem(), webItem()],
  mailDomains: 2,
  mailMailboxes: 4,
  maxDnsZones: 1,
  priceCents: 0,
  ...o,
});

const serverRows = (uuids: string[]) => (uuids.length ? getDb().select().from(schema.servers).where(inArray(schema.servers.uuid, uuids)) : Promise.resolve([]));
const subRow = async (id: number) => (await getDb().select().from(schema.subscriptions).where(eq(schema.subscriptions.id, id)))[0]!;
const usedRam = async () => Number((await getDb().execute(sql`select coalesce(sum(ram_mb), 0)::int as n from servers where node_id = ${h.localNodeId}`))[0]!.n);
const stripeHook = (invoiceId: number) => {
  const body = JSON.stringify({ id: `evt_${invoiceId}_${Math.random().toString(36).slice(2)}`, type: "checkout.session.completed", data: { object: { id: "cs_x", payment_status: "paid", client_reference_id: String(invoiceId), metadata: { invoice_id: String(invoiceId) } } } });
  return handleWebhook("stripe", new Request("http://panel.test/api/billing/stripe", { method: "POST", headers: { "stripe-signature": stripeSignatureHeader(WHSEC, body), "content-type": "application/json" }, body }));
};

beforeAll(async () => {
  setBillingFetch(fake.fetch);
  setBillingClock(() => now);
  admin = await h.user({ discordId: OWNER, name: "eigenaar", admin: true, totp: true });
  alice = await h.user({ discordId: "320000000000000001", name: "alice" });
  bob = await h.user({ discordId: "320000000000000002", name: "bob" });
  gameId = await h.templateId("testgame");
  webId = await h.templateId("testweb");
  web2Id = await h.templateId("testweb2");
  for (let p = 33000; p < 33010; p++) await h.allocation(p);
  await admin.api.admin.billing.update({ plansEnabled: true, freeSelfService: true });
});

afterAll(() => {
  setBillingFetch(null);
  setBillingClock(null);
});

describe("pakketeditor (admin)", () => {
  it("onderdelen toevoegen, bijwerken en verwijderen; in gebruik → PLAN_ITEM_IN_USE", async () => {
    const p = await admin.api.admin.plans.create(bundle({ name: "Editor" }));
    expect(p.items.map((i) => [i.type, i.quantity, i.label])).toEqual([["game", 1, "Minecraft"], ["web", 2, ""]]);
    expect(p.items[1]!.templates.map((t) => t.name)).toEqual(["Testsite", "Testsite 2"]);
    const { id: _i, activeSubscriptions: _a, ...input } = p;
    // Volgorde omdraaien en een onderdeel bijwerken: ids blijven.
    const u = await admin.api.admin.plans.update({ ...input, id: p.id, items: [{ ...p.items[1]!, quantity: 3 }, p.items[0]!] });
    expect(u.items.map((i) => [i.id, i.quantity])).toEqual([[p.items[1]!.id, 3], [p.items[0]!.id, 1]]);
    // Een id van een ander pakket mag niet.
    const other = await admin.api.admin.plans.create(bundle({ name: "Ander", items: [webItem({ quantity: 1 })] }));
    await expect(admin.api.admin.plans.update({ ...input, id: p.id, items: [{ ...other.items[0]!, id: other.items[0]!.id }] })).rejects.toThrow(/PLAN_INVALID: items.0.id/);
    // In gebruik: verwijderen of van type veranderen kan niet; limieten aanpassen wel.
    const r = await admin.api.admin.subscriptions.grant({ userId: bob.id, planId: other.id, servers: [{ itemId: other.items[0]!.id, name: "Bobsite" }] });
    const { id: _o, activeSubscriptions: _oa, ...oin } = await admin.api.admin.plans.list().then((l) => l.find((x) => x.id === other.id)!);
    await expect(admin.api.admin.plans.update({ ...oin, id: other.id, items: [] })).rejects.toThrow(/PLAN_ITEM_IN_USE/);
    await expect(admin.api.admin.plans.update({ ...oin, id: other.id, items: [{ ...oin.items[0]!, type: "game", templateIds: [gameId], allocations: 1 }] })).rejects.toThrow(/PLAN_ITEM_IN_USE/);
    const more = await admin.api.admin.plans.update({ ...oin, id: other.id, items: [{ ...oin.items[0]!, maxDatabases: 5 }, gameItem()] });
    expect(more.items).toHaveLength(2);
    // De databaselimiet van het onderdeel geldt meteen; de server houdt zijn RAM.
    const [srv] = await serverRows(r.serverUuids);
    expect(srv!.ramMb).toBe(256);
    await admin.api.admin.subscriptions.cancel({ id: r.subscription.id, deleteServer: true });
    await expect(admin.api.admin.plans.update({ ...oin, id: other.id, items: [] })).resolves.toMatchObject({ items: [] });
  });
});

describe("bundel activeren", () => {
  let bundleId = 0;
  let items: Array<{ id: number }> = [];

  it("1 game + 2 websites: drie servers met de limieten en templates van hun onderdeel", async () => {
    const p = await admin.api.admin.plans.create(bundle());
    bundleId = p.id;
    items = p.items;
    const [g, w] = p.items;
    await expect(alice.api.billing.subscribe({ planId: p.id, servers: [{ itemId: 99999 }] })).rejects.toThrow(/SERVER_CHOICES_INVALID/);
    await expect(alice.api.billing.subscribe({ planId: p.id, servers: [{ itemId: w!.id }, { itemId: w!.id }, { itemId: w!.id }] })).rejects.toThrow(/SERVER_CHOICES_INVALID/);
    await expect(alice.api.billing.subscribe({ planId: p.id, servers: [{ itemId: g!.id, templateId: webId }] })).rejects.toThrow(/TEMPLATE_NOT_ALLOWED/);
    const r = await alice.api.billing.subscribe({
      planId: p.id,
      servers: [
        { itemId: g!.id, name: "Survival" },
        { itemId: w!.id, name: "Site", templateId: webId },
        { itemId: w!.id, name: "Shop", templateId: web2Id },
      ],
    });
    expect(r.serverUuids).toHaveLength(3);
    expect(r.serverUuid).toBe(r.serverUuids[0]);
    expect(r.subscription).toMatchObject({ status: "active", free: true, delivery: "complete", plan: { id: p.id, name: "Combi" } });
    expect(r.subscription.servers.map((x) => [x.type, x.name, x.templateName, x.state])).toEqual([
      ["game", "Survival", "Testspel", "delivered"],
      ["web", "Site", "Testsite", "delivered"],
      ["web", "Shop", "Testsite 2", "delivered"],
    ]);
    const rows = await serverRows(r.serverUuids);
    const by = new Map(rows.map((x) => [x.name, x]));
    expect(by.get("Survival")).toMatchObject({ type: "game", ramMb: 1024, cpuPct: 200, diskMb: 4096, templateId: gameId, ownerId: alice.id, suspendedAt: null });
    expect(by.get("Site")).toMatchObject({ type: "web", ramMb: 256, cpuPct: 50, diskMb: 512, templateId: webId });
    expect(by.get("Shop")).toMatchObject({ type: "web", templateId: web2Id });
    const specs = r.serverUuids.map((u) => h.daemon.servers.get(u)!.spec);
    expect(specs.map((s) => s.allocations.length)).toEqual([1, 0, 0]);
    expect(specs.every((s) => s.start_on_install)).toBe(true);
    // Limieten van het onderdeel: backups (3 voor de game, 1 voor een website).
    const site = by.get("Site")!;
    await assertPlanBackupRoom(site.id);
    await getDb().insert(schema.backups).values({ serverId: site.id, name: "a", s3Key: "a", status: "completed" });
    await expect(assertPlanBackupRoom(site.id)).rejects.toThrow(/PLAN_LIMIT: backups/);
    await assertPlanBackupRoom(by.get("Survival")!.id);
    await getDb().delete(schema.backups).where(eq(schema.backups.serverId, site.id));
    // Mijn servers markeert het pakket; pakketservers tellen niet voor een quotum.
    const mine = await alice.api.servers.list();
    expect(mine.filter((x) => x.plan?.subscriptionId === r.subscription.id).map((x) => x.name).sort()).toEqual(["Shop", "Site", "Survival"]);
    expect(mine.every((x) => x.plan?.name === "Combi")).toBe(true);
    // Mail en DNS van het pakket tellen.
    expect((await dnsAccessFor([alice.id])).get(alice.id)!.access).toMatchObject({ allowed: true, limit: 1, source: "plan" });
  });

  it("zonder keuzes: eerste template en namen uit de pakketnaam", async () => {
    const r = await bob.api.billing.subscribe({ planId: bundleId });
    expect(r.subscription.servers.map((x) => [x.name, x.templateName])).toEqual([["Combi 1", "Testspel"], ["Combi 2", "Testsite"], ["Combi 3", "Testsite"]]);
    // Opzeggen + verwijderen: bevestigen met de pakketnaam (meerdere servers).
    await expect(bob.api.billing.cancel({ id: r.subscription.id, deleteServer: true, confirmName: "Combi 1" })).rejects.toThrow(/NAME_MISMATCH/);
    const c = await bob.api.billing.cancel({ id: r.subscription.id, deleteServer: true, confirmName: "Combi" });
    expect(c.status).toBe("canceled");
    expect(c.servers.map((x) => x.state)).toEqual(["removed", "removed", "removed"]);
    expect(await serverRows(r.serverUuids)).toEqual([]);
    expect(r.serverUuids.some((u) => h.daemon.servers.has(u))).toBe(false);
  });

  it("admin kent de bundel toe (alle variabelen, ook verborgen pakket)", async () => {
    await admin.api.admin.plans.update({ ...(await planInput(bundleId)), id: bundleId, visible: false });
    await expect(bob.api.billing.subscribe({ planId: bundleId })).rejects.toThrow(/PLAN_NOT_FOUND/);
    await expect(bob.api.admin.subscriptions.grant({ userId: bob.id, planId: bundleId })).rejects.toThrow(/NOT_ADMIN/);
    const r = await admin.api.admin.subscriptions.grant({ userId: bob.id, planId: bundleId, servers: [{ itemId: items[0]!.id, name: "Cadeau", variables: { SECRET_FLAG: "on" } }] });
    expect(r.subscription).toMatchObject({ free: true, status: "active", user: { id: bob.id }, delivery: "complete" });
    expect(r.serverUuids).toHaveLength(3);
    expect((await serverRows(r.serverUuids)).every((x) => x.ownerId === bob.id)).toBe(true);
    const acts = await getDb().select().from(schema.activityLog).where(eq(schema.activityLog.action, "admin.subscription.grant"));
    expect(acts.at(-1)!.metadata).toMatchObject({ subscriptionId: r.subscription.id, serverUuids: r.serverUuids, targetUserId: bob.id });
    await admin.api.admin.subscriptions.cancel({ id: r.subscription.id, deleteServer: true });
    await admin.api.admin.plans.update({ ...(await planInput(bundleId)), id: bundleId, visible: true });
  });

  it("te weinig capaciteit: deels geleverd, melding aan de admin, opnieuw proberen", async () => {
    // Ruimte voor de game (1024) en één website (256), niet voor de tweede.
    await getDb().update(schema.nodes).set({ maxRamMb: (await usedRam()) + 1024 + 256 + 100 }).where(eq(schema.nodes.id, h.localNodeId));
    const r = await alice.api.billing.subscribe({ planId: bundleId, servers: [{ itemId: items[0]!.id, name: "G" }, { itemId: items[1]!.id, name: "W1" }, { itemId: items[1]!.id, name: "W2" }] });
    expect(r.serverUuids).toHaveLength(2);
    expect(r.subscription.delivery).toBe("partial");
    expect(r.subscription.servers.map((x) => [x.name, x.state, x.error])).toEqual([["G", "delivered", null], ["W1", "delivered", null], ["W2", "failed", "NO_CAPACITY"]]);
    // De gebruiker ziet het ook.
    const own = (await alice.api.billing.subscriptions()).find((x) => x.id === r.subscription.id)!;
    expect(own.delivery).toBe("partial");
    // Melding in de inbox van de admin, niet van de gebruiker.
    await flushNotify();
    const inbox = await getDb().select().from(schema.notifications).where(eq(schema.notifications.title, "Plan only partly delivered"));
    expect(inbox.map((n) => n.userId)).toEqual([admin.id]);
    expect(inbox[0]!.body).toContain("1 of 3 servers");
    expect(inbox[0]!.link).toBe("/admin/billing");
    // Admin-lijst toont het ook; filteren op status blijft werken.
    const list = await admin.api.admin.subscriptions.list({ userId: alice.id, status: "active" });
    expect(list.items.find((x) => x.id === r.subscription.id)!.delivery).toBe("partial");
    // Nog steeds geen ruimte: opnieuw proberen lukt niet, de rest blijft staan.
    await expect(alice.api.admin.subscriptions.retry({ id: r.subscription.id })).rejects.toThrow(/NOT_ADMIN/);
    const again = await admin.api.admin.subscriptions.retry({ id: r.subscription.id });
    expect(again.delivery).toBe("partial");
    expect((await serverRows(r.serverUuids)).length).toBe(2);
    // Ruimte erbij: opnieuw proberen levert de derde server.
    await getDb().update(schema.nodes).set({ maxRamMb: 0 }).where(eq(schema.nodes.id, h.localNodeId));
    const done = await admin.api.admin.subscriptions.retry({ id: r.subscription.id });
    expect(done.delivery).toBe("complete");
    expect(done.servers.map((x) => [x.name, x.state])).toEqual([["G", "delivered"], ["W1", "delivered"], ["W2", "delivered"]]);
    const w2 = done.servers[2]!.server!;
    expect((await serverRows([w2.uuid]))[0]).toMatchObject({ ramMb: 256, templateId: webId, ownerId: alice.id, suspendedAt: null });
    expect(h.daemon.servers.get(w2.uuid)!.spec.start_on_install).toBe(true);
    // Klaar: opnieuw proberen doet niets meer.
    expect((await admin.api.admin.subscriptions.retry({ id: r.subscription.id })).servers.map((x) => x.server?.uuid)).toEqual(done.servers.map((x) => x.server?.uuid));
    await admin.api.admin.subscriptions.cancel({ id: r.subscription.id, deleteServer: true });
    await expect(admin.api.admin.subscriptions.retry({ id: r.subscription.id })).rejects.toThrow(/SUBSCRIPTION_ENDED/);
  });

  it("daemonfout bij één server: die plek blijft leeg, de rest blijft staan", async () => {
    let n = 0;
    h.daemon.override = (req) => (req.method === "POST" && req.path === "/api/servers" && ++n === 2 ? { status: 500, body: { error: "boom", message: "kapot" } } : undefined);
    try {
      const r = await alice.api.billing.subscribe({ planId: bundleId });
      expect(r.subscription.servers.map((x) => x.state)).toEqual(["delivered", "failed", "delivered"]);
      expect(r.subscription.servers[1]!.error).toBeTruthy();
      const slots = await getDb().select().from(schema.subscriptionServers).where(eq(schema.subscriptionServers.subscriptionId, r.subscription.id));
      expect(slots.map((s) => s.attempts).sort()).toEqual([1, 1, 1]);
      await admin.api.admin.subscriptions.cancel({ id: r.subscription.id, deleteServer: true });
    } finally {
      h.daemon.override = null;
    }
  });

  it("niets te leveren: niets aangemaakt en NO_CAPACITY", async () => {
    await getDb().update(schema.nodes).set({ maxRamMb: 1 }).where(eq(schema.nodes.id, h.localNodeId));
    const before = (await getDb().select({ id: schema.subscriptions.id }).from(schema.subscriptions)).length;
    const servers = (await getDb().select({ id: schema.servers.id }).from(schema.servers)).length;
    await expect(alice.api.billing.subscribe({ planId: bundleId })).rejects.toThrow(/NO_CAPACITY/);
    expect((await getDb().select({ id: schema.subscriptions.id }).from(schema.subscriptions)).length).toBe(before);
    expect((await getDb().select({ id: schema.servers.id }).from(schema.servers)).length).toBe(servers);
    await getDb().update(schema.nodes).set({ maxRamMb: 0 }).where(eq(schema.nodes.id, h.localNodeId));
  });
});

async function planInput(id: number) {
  const p = (await admin.api.admin.plans.list()).find((x) => x.id === id)!;
  const { id: _i, activeSubscriptions: _a, ...rest } = p;
  return rest;
}

describe("alleen mail en DNS", () => {
  it("abonnement zonder servers: actief, telt voor mail/DNS, wordt niet als 'servers weg' beëindigd", async () => {
    const p = await admin.api.admin.plans.create({ name: "Mail", items: [], mailDomains: 3, mailMailboxes: 10, maxDnsZones: 2, priceCents: 0 });
    expect(p.items).toEqual([]);
    const r = await bob.api.billing.subscribe({ planId: p.id });
    expect(r).toMatchObject({ serverUuid: null, serverUuids: [], checkoutUrl: null });
    expect(r.subscription).toMatchObject({ status: "active", servers: [], server: null, delivery: "complete" });
    expect((await dnsAccessFor([bob.id])).get(bob.id)!.access).toMatchObject({ allowed: true, limit: 2, source: "plan" });
    await billingTick();
    expect((await subRow(r.subscription.id)).status).toBe("active");
    const c = await bob.api.billing.cancel({ id: r.subscription.id });
    expect(c.status).toBe("canceled");
  });
});

describe("betaalde bundel: webhook, achterstand, opzeggen, verwijderen (alle servers)", () => {
  let subId = 0;
  let uuids: string[] = [];
  let planId = 0;

  it("bestellen: alle servers opgeschort tot betaald; de webhook geeft ze allemaal vrij", async () => {
    await admin.api.admin.billing.update({ billingEnabled: true, provider: "stripe", stripeSecretKey: "sk_test_bundle_abcdef", stripeWebhookSecret: WHSEC });
    planId = (await admin.api.admin.plans.create(bundle({ name: "Betaald", priceCents: 1500 }))).id;
    now = new Date("2027-01-01T10:00:00Z");
    const r = await alice.api.billing.subscribe({ planId });
    subId = r.subscription.id;
    uuids = r.serverUuids;
    expect(r.subscription.status).toBe("pending");
    expect(r.checkoutUrl).toContain("checkout.stripe.test");
    expect(fake.last()).toMatchObject({ amount: "1500" });
    expect((await serverRows(uuids)).map((x) => x.suspendedReason)).toEqual(["BILLING_UNPAID", "BILLING_UNPAID", "BILLING_UNPAID"]);
    expect(uuids.every((u) => h.daemon.servers.get(u)!.spec.start_on_install === false)).toBe(true);
    const [inv] = await getDb().select().from(schema.invoices).where(eq(schema.invoices.subscriptionId, subId));
    expect(inv).toMatchObject({ description: "Betaald", amountCents: 1500 });
    for (const u of uuids) h.daemon.servers.get(u)!.state = "offline";
    await getDb().update(schema.servers).set({ status: "offline" }).where(inArray(schema.servers.uuid, uuids));
    now = new Date("2027-01-01T10:05:00Z");
    expect((await stripeHook(inv!.id)).status).toBe(200);
    expect((await subRow(subId)).status).toBe("active");
    expect((await serverRows(uuids)).every((x) => x.suspendedAt === null)).toBe(true);
    for (const u of uuids) expect(h.daemon.requests.some((q) => q.path === `/api/servers/${u}/power` && (q.body as { action?: string })?.action === "start")).toBe(true);
  });

  it("achterstallig: na X dagen worden alle servers opgeschort; betalen heft het voor alle op", async () => {
    now = new Date("2027-02-01T10:05:00Z");
    expect((await billingTick()).invoiced).toBe(1);
    const [, inv2] = await getDb().select().from(schema.invoices).where(eq(schema.invoices.subscriptionId, subId)).orderBy(schema.invoices.id);
    expect(inv2!.description).toBe("Betaald");
    now = new Date("2027-02-09T10:06:00Z");
    expect((await billingTick()).suspended).toBe(1);
    expect((await serverRows(uuids)).map((x) => x.suspendedReason)).toEqual(["BILLING_OVERDUE", "BILLING_OVERDUE", "BILLING_OVERDUE"]);
    expect((await stripeHook(inv2!.id)).status).toBe(200);
    expect((await subRow(subId)).status).toBe("active");
    expect((await serverRows(uuids)).every((x) => x.suspendedAt === null)).toBe(true);
  });

  it("één server zelf verwijderd: het abonnement loopt door met de rest", async () => {
    const [first] = await serverRows([uuids[0]!]);
    await alice.api.servers.deleteOwn({ uuid: uuids[0]!, confirmName: first!.name });
    await billingTick();
    const s = (await alice.api.billing.subscriptions()).find((x) => x.id === subId)!;
    expect(s.status).toBe("active");
    expect(s.servers.map((x) => x.state)).toEqual(["removed", "delivered", "delivered"]);
    expect(s.delivery).toBe("complete");
    uuids = uuids.slice(1);
  });

  it("opzeggen: na de periode alle servers opgeschort, na Y dagen allemaal verwijderd", async () => {
    await alice.api.billing.cancel({ id: subId });
    await admin.api.admin.billing.update({ deleteAfterDays: 10 });
    now = new Date("2027-03-01T10:06:00Z");
    expect((await billingTick()).ended).toBe(1);
    expect((await serverRows(uuids)).map((x) => x.suspendedReason)).toEqual(["SUBSCRIPTION_ENDED", "SUBSCRIPTION_ENDED"]);
    // Gemarkeerd als pakketserver alleen zolang het abonnement loopt.
    expect((await alice.api.servers.list()).filter((x) => uuids.includes(x.uuid)).every((x) => x.plan === null)).toBe(true);
    now = new Date("2027-03-11T10:07:00Z");
    expect((await billingTick()).deleted).toBe(2);
    expect(await serverRows(uuids)).toEqual([]);
    expect(uuids.some((u) => h.daemon.servers.has(u))).toBe(false);
    await admin.api.admin.billing.update({ deleteAfterDays: null });
  });

  it("nooit betaald: alle servers opgeruimd", async () => {
    now = new Date("2027-04-01T08:00:00Z");
    const r = await bob.api.billing.subscribe({ planId });
    expect(r.serverUuids).toHaveLength(3);
    now = new Date("2027-04-03T08:00:01Z");
    expect((await billingTick()).ended).toBe(1);
    expect((await subRow(r.subscription.id)).status).toBe("canceled");
    expect(await serverRows(r.serverUuids)).toEqual([]);
  });

  it("admin beëindigt zonder verwijderen: alle servers opgeschort; daarna alsnog verwijderen", async () => {
    now = new Date("2027-05-01T08:00:00Z");
    const r = await bob.api.billing.subscribe({ planId });
    await admin.api.admin.invoices.markPaid({ id: (await getDb().select().from(schema.invoices).where(eq(schema.invoices.subscriptionId, r.subscription.id)))[0]!.id });
    await admin.api.admin.subscriptions.cancel({ id: r.subscription.id, deleteServer: false });
    expect((await serverRows(r.serverUuids)).map((x) => x.suspendedReason)).toEqual(["SUBSCRIPTION_ENDED", "SUBSCRIPTION_ENDED", "SUBSCRIPTION_ENDED"]);
    await admin.api.admin.subscriptions.cancel({ id: r.subscription.id, deleteServer: true });
    expect(await serverRows(r.serverUuids)).toEqual([]);
    await expect(admin.api.admin.subscriptions.cancel({ id: r.subscription.id, deleteServer: true })).rejects.toThrow(/SUBSCRIPTION_ENDED/);
  });
});

describe("migratie 0061 (onderdelen)", () => {
  it("een oud pakket wordt één onderdeel; het abonnement houdt zijn server", async () => {
    await getDb().execute(sql.raw("create database mig0061"));
    const url = h.env.DATABASE_URL!.replace(/\/panel$/, "/mig0061");
    const src = fileURLToPath(new URL("../../../packages/db/migrations", import.meta.url));
    const dir = mkdtempSync(join(tmpdir(), "panel-mig-"));
    const db = createDb(url);
    try {
      cpSync(src, dir, { recursive: true });
      const journalPath = join(dir, "meta", "_journal.json");
      const journal = JSON.parse(readFileSync(journalPath, "utf8")) as { entries: Array<{ idx: number; tag: string }> };
      const later = journal.entries.filter((e) => e.idx >= 61);
      writeFileSync(journalPath, JSON.stringify({ ...journal, entries: journal.entries.filter((e) => e.idx < 61) }));
      for (const f of readdirSync(dir)) if (later.some((e) => f === `${e.tag}.sql`)) rmSync(join(dir, f));
      await migrate(db, { migrationsFolder: dir });
      // Oud model: pakket met type en limieten, abonnement met server_id.
      const [u] = await db.execute(sql`insert into users (discord_id, name) values ('330000000000000001', 'oud') returning id`);
      const [n] = await db.execute(sql`insert into nodes (name, fqdn, token_hash) values ('n', 'node1.test', 'x') returning id`);
      const [t] = await db.execute(sql`insert into templates (slug, name, type, image, startup, stop, ready_pattern, install_image, install_script, version, source_yaml)
        values ('g', 'G', 'game', 'x', 'x', '{"type":"signal","value":"SIGTERM"}'::jsonb, 'x', 'x', 'x', 1, '') returning id`);
      const [p] = await db.execute(sql`insert into plans (name, type, template_ids, node_ids, ram_mb, cpu_pct, disk_mb, max_databases, max_backups, allocations, price_cents, mail_domains, max_dns_zones)
        values ('Oud', 'game', ${JSON.stringify([t!.id])}::jsonb, ${JSON.stringify([n!.id])}::jsonb, 2048, 150, 8192, 2, 4, 2, 700, 1, 1) returning id`);
      const [p2] = await db.execute(sql`insert into plans (name, type, template_ids, ram_mb, cpu_pct, disk_mb) values ('Site', 'web', '[]'::jsonb, 256, 50, 512) returning id`);
      const [srv] = await db.execute(sql`insert into servers (name, owner_id, node_id, template_id, type, cpu_pct, ram_mb, disk_mb, status) values ('Mijn server', ${u!.id}, ${n!.id}, ${t!.id}, 'game', 150, 2048, 8192, 'offline') returning id`);
      const [s1] = await db.execute(sql`insert into subscriptions (user_id, plan_id, server_id, status, price_cents) values (${u!.id}, ${p!.id}, ${srv!.id}, 'active', 700) returning id`);
      // Abonnement waarvan de server al weg is.
      const [s2] = await db.execute(sql`insert into subscriptions (user_id, plan_id, server_id, status) values (${u!.id}, ${p2!.id}, null, 'canceled') returning id`);
      // Nu 0061.
      await migrate(db, { migrationsFolder: src });
      const items = await db.execute(sql`select * from plan_items order by plan_id`);
      expect(items.map((i) => ({ plan: i.plan_id, type: i.type, tpl: i.template_ids, nodes: i.node_ids, ram: i.ram_mb, cpu: i.cpu_pct, disk: i.disk_mb, db: i.max_databases, bk: i.max_backups, al: i.allocations, q: i.quantity }))).toEqual([
        { plan: p!.id, type: "game", tpl: [t!.id], nodes: [n!.id], ram: 2048, cpu: 150, disk: 8192, db: 2, bk: 4, al: 2, q: 1 },
        { plan: p2!.id, type: "web", tpl: [], nodes: null, ram: 256, cpu: 50, disk: 512, db: 0, bk: 0, al: 1, q: 1 },
      ]);
      const [plan] = await db.execute(sql`select * from plans where id = ${p!.id}`);
      expect(plan).toMatchObject({ name: "Oud", price_cents: 700, mail_domains: 1, max_dns_zones: 1 });
      expect(Object.keys(plan!)).not.toContain("ram_mb");
      const slots = await db.execute(sql`select * from subscription_servers order by subscription_id`);
      expect(slots.map((x) => ({ sub: x.subscription_id, item: x.plan_item_id, server: x.server_id, name: x.name, type: x.type, tpl: x.template_id, delivered: x.provisioned_at !== null }))).toEqual([
        { sub: s1!.id, item: items[0]!.id, server: srv!.id, name: "Mijn server", type: "game", tpl: t!.id, delivered: true },
        { sub: s2!.id, item: items[1]!.id, server: null, name: "Site", type: "web", tpl: null, delivered: true },
      ]);
      const [cols] = await db.execute(sql`select count(*)::int as n from information_schema.columns where table_name = 'subscriptions' and column_name = 'server_id'`);
      expect(cols!.n).toBe(0);
    } finally {
      await (db as unknown as { $client: { end: () => Promise<void> } }).$client.end();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("rechten", () => {
  it("abonnementen van een ander niet zien of opzeggen", async () => {
    const [s] = await alice.api.billing.subscriptions();
    expect(s).toBeTruthy();
    expect((await bob.api.billing.subscriptions()).some((x) => x.id === s!.id)).toBe(false);
    await expect(bob.api.billing.cancel({ id: s!.id })).rejects.toThrow(/SUBSCRIPTION_NOT_FOUND/);
    const any = await getDb().select().from(schema.subscriptionServers).where(and(eq(schema.subscriptionServers.subscriptionId, s!.id)));
    expect(any.length).toBeGreaterThan(0);
  });
});
