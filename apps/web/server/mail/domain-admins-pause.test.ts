/**
 * Beheer vervalt met de eigenaar: zonder mail (quota/pakket) van de eigenaar zijn zijn domeinbeheerders gepauzeerd, met
 * dezelfde fouten als een vreemde; de rijen blijven staan en werken weer zodra de eigenaar zijn mail terugkrijgt (eigen
 * instelling en pakket). Domeinen van het panel (zonder eigenaar) pauzeren nooit en houden alleen de eigen limieten.
 */
import { eq } from "drizzle-orm";
import { beforeAll, describe, expect, it } from "vitest";
import { getDb, schema } from "../db";
import type { RecordedRequest } from "../test/fake-daemon";
import { OWNER, useHarness, type TestUser } from "../test/harness";
import { hashMailPassword } from "./core";

const h = useHarness({ env: { MAIL_HOSTNAME: "mail.panel.test", MAIL_PUBLIC_IPV4: "203.0.113.10" } });
let admin: TestUser, eigenaar: TestUser, beheerder: TestUser, pakket: TestUser, staf: TestUser;
let dEigen = 0, dPakket = 0, dPanel = 0, box = 0, subId = 0;
const PW = "correct horse battery";

function override(r: RecordedRequest): { status: number; body?: unknown } | undefined {
  const path = r.path.split("?")[0]!;
  if (!path.startsWith("/api/mail/")) return undefined;
  if (r.method === "POST" && path === "/api/mail/mailboxes/quota") return { status: 200, body: { items: [] } };
  return { status: 204 };
}

const setQuota = (userId: number, enabled: boolean) => getDb().update(schema.mailUserQuotas).set({ enabled }).where(eq(schema.mailUserQuotas.userId, userId));

/** Alles wat een beheerder met toegang mag, en wat een vreemde met NOT_FOUND krijgt. */
async function expectAccess(u: TestUser, domainId: number, mailboxId: number) {
  expect((await u.api.myMail.domains.list()).map((d) => d.id)).toContain(domainId);
  expect((await u.api.myMail.domains.get({ id: domainId })).access.role).toBe("manager");
  expect((await u.api.myMail.mailboxes.list({ domainId })).map((m) => m.id)).toContain(mailboxId);
  await u.api.myMail.mailboxes.update({ id: mailboxId, name: "Info" });
}
async function expectNoAccess(u: TestUser, domainId: number, mailboxId: number) {
  await expect(u.api.myMail.domains.get({ id: domainId })).rejects.toMatchObject({ code: "NOT_FOUND", message: "MAIL_DOMAIN_NOT_FOUND" });
  await expect(u.api.myMail.mailboxes.list({ domainId })).rejects.toMatchObject({ code: "NOT_FOUND" });
  await expect(u.api.myMail.mailboxes.update({ id: mailboxId, name: "X" })).rejects.toMatchObject({ code: "NOT_FOUND" });
  await expect(u.api.myMail.mailboxes.create({ domainId, localPart: "nieuw", name: "N", password: PW, quotaMb: 10, active: true })).rejects.toMatchObject({ code: "NOT_FOUND" });
  await expect(u.api.myMail.domainAdmins.remove({ domainId, userId: u.id })).rejects.toMatchObject({ code: "NOT_FOUND" });
}

beforeAll(async () => {
  h.daemon.override = override;
  admin = await h.user({ discordId: OWNER, name: "admin", admin: true, totp: true });
  eigenaar = await h.user({ discordId: "294000000000000001", name: "eigenaar" });
  beheerder = await h.user({ discordId: "294000000000000002", name: "beheerder" });
  pakket = await h.user({ discordId: "294000000000000003", name: "pakket" });
  staf = await h.user({ discordId: "294000000000000004", name: "staf" });
  const db = getDb();
  await db.insert(schema.mailUserQuotas).values({ userId: eigenaar.id, enabled: true, maxDomains: 3, maxMailboxes: 5, maxAliases: 5, maxStorageMb: 5000 });
  // `pakket` heeft mail via een abonnement (geen eigen instelling).
  const [tpl] = await db.select().from(schema.templates).where(eq(schema.templates.type, "web"));
  const [plan] = await db
    .insert(schema.plans)
    .values({ name: "Web + mail", description: "", type: "web", templateIds: [tpl!.id], ramMb: 256, cpuPct: 50, diskMb: 1024, allocations: 0, mailDomains: 1, mailMailboxes: 5, mailAliases: 5, mailStorageMb: 2048 })
    .returning();
  const [sub] = await db.insert(schema.subscriptions).values({ userId: pakket.id, planId: plan!.id, status: "active", free: true }).returning();
  subId = sub!.id;
  const rows = await db
    .insert(schema.mailDomains)
    .values([
      { domain: "eigen.test", verifiedAt: new Date(), ownerUserId: eigenaar.id },
      { domain: "pakket.test", verifiedAt: new Date(), ownerUserId: pakket.id },
      { domain: "panel.test", verifiedAt: new Date(), maxMailboxes: 1 },
    ])
    .returning();
  [dEigen, dPakket, dPanel] = rows.map((r) => r.id) as [number, number, number];
  const hash = await hashMailPassword("geheim-wachtwoord-123");
  const [b] = await db.insert(schema.mailMailboxes).values({ domainId: dEigen, localPart: "info", address: "info@eigen.test", passwordHash: hash, quotaMb: 100 }).returning();
  box = b!.id;
  await eigenaar.api.myMail.domainAdmins.invite({ domainId: dEigen, who: "beheerder" });
  await pakket.api.myMail.domainAdmins.invite({ domainId: dPakket, who: "beheerder" });
});

describe("beheer vervalt met de eigenaar", () => {
  it("met quota van de eigenaar: toegang", async () => {
    expect(await beheerder.api.myMail.access()).toEqual({ enabled: true, ownMail: false, ownedDomains: 0, managedDomains: 2 });
    await expectAccess(beheerder, dEigen, box);
    const d = (await admin.api.mail.domains.list()).find((x) => x.id === dEigen)!;
    expect(d.adminsPaused).toBe(false);
    expect((await beheerder.api.search.global({ q: "info@eigen" })).hits.some((x) => x.kind === "mailbox")).toBe(true);
  });

  it("eigenaar zonder mail (eigen instelling uit): geen toegang, zoals een vreemde; de rij blijft", async () => {
    await setQuota(eigenaar.id, false);
    expect(await beheerder.api.myMail.access()).toEqual({ enabled: true, ownMail: false, ownedDomains: 0, managedDomains: 1 });
    expect((await beheerder.api.myMail.domains.list()).map((d) => d.id)).toEqual([dPakket]);
    await expectNoAccess(beheerder, dEigen, box);
    expect((await beheerder.api.search.global({ q: "info@eigen" })).hits.some((x) => x.kind === "mailbox")).toBe(false);
    expect(await getDb().select().from(schema.mailDomainAdmins).where(eq(schema.mailDomainAdmins.domainId, dEigen))).toHaveLength(1);
    // De admin ziet het domein met gepauzeerde beheerders en kan ze nog beheren.
    const d = (await admin.api.mail.domains.list()).find((x) => x.id === dEigen)!;
    expect(d.adminsPaused).toBe(true);
    expect((await admin.api.mail.domains.get({ id: dEigen })).adminsPaused).toBe(true);
    expect((await admin.api.mail.domainAdmins.list({ domainId: dEigen })).map((a) => a.user.id)).toEqual([beheerder.id]);
  });

  it("weer met quota: toegang terug met dezelfde rechten", async () => {
    await setQuota(eigenaar.id, true);
    await expectAccess(beheerder, dEigen, box);
    expect((await admin.api.mail.domains.get({ id: dEigen })).adminsPaused).toBe(false);
    expect(await beheerder.api.myMail.access()).toMatchObject({ managedDomains: 2 });
  });

  it("mail via een pakket: opgezegd abonnement pauzeert, actief (of past_due) herstelt", async () => {
    expect((await beheerder.api.myMail.domains.get({ id: dPakket })).access.role).toBe("manager");
    await getDb().update(schema.subscriptions).set({ status: "canceled" }).where(eq(schema.subscriptions.id, subId));
    await expect(beheerder.api.myMail.domains.get({ id: dPakket })).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect((await admin.api.mail.domains.get({ id: dPakket })).adminsPaused).toBe(true);
    await getDb().update(schema.subscriptions).set({ status: "past_due" }).where(eq(schema.subscriptions.id, subId));
    expect((await beheerder.api.myMail.domains.get({ id: dPakket })).access.role).toBe("manager");
    expect((await admin.api.mail.domains.get({ id: dPakket })).adminsPaused).toBe(false);
  });

  it("alle beheerde domeinen gepauzeerd en geen eigen mail: FORBIDDEN MAIL_NOT_ENABLED, access uit", async () => {
    await setQuota(eigenaar.id, false);
    await getDb().update(schema.subscriptions).set({ status: "suspended" }).where(eq(schema.subscriptions.id, subId));
    expect(await beheerder.api.myMail.access()).toEqual({ enabled: false, ownMail: false, ownedDomains: 0, managedDomains: 0 });
    await expect(beheerder.api.myMail.domains.list()).rejects.toMatchObject({ code: "FORBIDDEN", message: "MAIL_NOT_ENABLED" });
    await setQuota(eigenaar.id, true);
    await getDb().update(schema.subscriptions).set({ status: "active" }).where(eq(schema.subscriptions.id, subId));
    expect(await beheerder.api.myMail.access()).toMatchObject({ enabled: true, managedDomains: 2 });
  });

  it("zonder beheerders is er niets gepauzeerd", async () => {
    await admin.api.mail.domainAdmins.remove({ domainId: dPakket, userId: beheerder.id });
    await getDb().update(schema.subscriptions).set({ status: "canceled" }).where(eq(schema.subscriptions.id, subId));
    expect((await admin.api.mail.domains.get({ id: dPakket })).adminsPaused).toBe(false);
  });
});

describe("domeinen van het panel (zonder eigenaar)", () => {
  it("admin wijst toe; alleen de limieten van het domein; pauzeert nooit", async () => {
    // Een klant kan geen beheerder op een paneldomein zetten.
    await expect(eigenaar.api.myMail.domainAdmins.invite({ domainId: dPanel, who: "staf" })).rejects.toMatchObject({ code: "NOT_FOUND" });
    await admin.api.mail.domainAdmins.invite({ domainId: dPanel, who: "staf", permissions: ["mailboxes"] });
    // `staf` heeft geen eigen mail en hoeft dat ook niet: de navigatie staat aan, het domein is zichtbaar.
    expect(await staf.api.myMail.access()).toEqual({ enabled: true, ownMail: false, ownedDomains: 0, managedDomains: 1 });
    const d = (await staf.api.myMail.domains.list()).find((x) => x.id === dPanel)!;
    expect(d).toMatchObject({ ownerUserId: null, owner: null, adminsPaused: false, access: { role: "manager", permissions: ["mailboxes"] } });
    // Geen eigenaarsquota, wel maxMailboxes = 1 van het domein.
    const m = await staf.api.myMail.mailboxes.create({ domainId: dPanel, localPart: "staf", name: "Staf", password: PW, quotaMb: 100, active: true });
    await expect(staf.api.myMail.mailboxes.create({ domainId: dPanel, localPart: "twee", name: "Twee", password: PW, quotaMb: 100, active: true })).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
    expect((await admin.api.mail.domains.get({ id: dPanel })).adminsPaused).toBe(false);
    // Eigen quota van de admin of van staf speelt geen rol: ook met een uitgezette eigen instelling blijft het werken.
    await getDb().insert(schema.mailUserQuotas).values({ userId: staf.id, enabled: false, maxDomains: 0, maxMailboxes: 0, maxAliases: 0, maxStorageMb: 0 });
    expect((await staf.api.myMail.domains.get({ id: dPanel })).access.role).toBe("manager");
    await staf.api.myMail.mailboxes.update({ id: m.id, name: "Staf 2" });
    await expect(staf.api.myMail.domains.delete({ id: dPanel })).rejects.toMatchObject({ code: "FORBIDDEN", message: "MAIL_OWNER_ONLY" });
  });
});
