/**
 * Domeinbeheerders per maildomein tegen een echte Postgres (harness) en een nep-daemon: uitnodigen/wijzigen/verwijderen
 * (eigenaar, volledige beheerder, admin), rechten per procedure (ook via directe aanroep met andermans ids), quota van de
 * eigenaar, myMail.access voor de navigatie, het activiteitenlog per domein en de meldingen.
 */
import { MAIL_DOMAIN_PERMISSIONS, DEFAULT_MAIL_DOMAIN_PERMISSIONS, type MailDomainPermission } from "@panel/api";
import { and, eq } from "drizzle-orm";
import { beforeAll, describe, expect, it } from "vitest";
import { getDb, schema } from "../db";
import { delivery, flushNotify } from "../notify";
import type { RecordedRequest } from "../test/fake-daemon";
import { OWNER, useHarness, type TestUser } from "../test/harness";
import { hashMailPassword } from "./core";

const h = useHarness({ env: { MAIL_HOSTNAME: "mail.panel.test", MAIL_PUBLIC_IPV4: "203.0.113.10" } });
let admin: TestUser, eigenaar: TestUser, beheerder: TestUser, tweede: TestUser, vreemde: TestUser, klant: TestUser;
let dEigen = 0, dAnder = 0, dKlant = 0, dPanel = 0;
let boxEigen = 0, boxAnder = 0, boxKlant = 0;

function override(r: RecordedRequest): { status: number; body?: unknown } | undefined {
  const path = r.path.split("?")[0]!;
  if (!path.startsWith("/api/mail/")) return undefined;
  if (r.method === "POST" && path === "/api/mail/mailboxes/quota") return { status: 200, body: { items: [] } };
  if (/^\/api\/mail\/(imports|backups|restores)\/\d+$/.test(path) && r.method === "GET") return { status: 404, body: { error: "not_found", message: "x" } };
  if (/^\/api\/mail\/(imports)\/\d+$/.test(path) && r.method === "PUT") return { status: 202 };
  if (/\/folders$/.test(path)) return { status: 200, body: { folders: [{ name: "INBOX", messages: 1 }] } };
  return { status: 204 };
}

const ALL = [...MAIL_DOMAIN_PERMISSIONS];
const msgs = async (u: TestUser) => {
  await flushNotify();
  return (await getDb().select().from(schema.notifications).where(eq(schema.notifications.userId, u.id))).filter((n) => n.event === "mail_access");
};
const PW = "correct horse battery";

beforeAll(async () => {
  h.daemon.override = override;
  delivery.inline = true;
  admin = await h.user({ discordId: OWNER, name: "eigenaar-panel", admin: true, totp: true });
  eigenaar = await h.user({ discordId: "293000000000000001", name: "eigenaar" });
  beheerder = await h.user({ discordId: "293000000000000002", name: "beheerder" });
  tweede = await h.user({ discordId: "293000000000000003", name: "tweede" });
  vreemde = await h.user({ discordId: "293000000000000004", name: "vreemde" });
  klant = await h.user({ discordId: "293000000000000005", name: "klant" });
  const db = getDb();
  await db.insert(schema.mailUserQuotas).values([
    { userId: eigenaar.id, enabled: true, maxDomains: 3, maxMailboxes: 3, maxAliases: 3, maxStorageMb: 3000 },
    { userId: klant.id, enabled: true, maxDomains: 3, maxMailboxes: 3, maxAliases: 3, maxStorageMb: 3000 },
  ]);
  const rows = await db
    .insert(schema.mailDomains)
    .values([
      { domain: "eigen.test", verifiedAt: new Date(), ownerUserId: eigenaar.id },
      { domain: "ander.test", verifiedAt: new Date(), ownerUserId: eigenaar.id },
      { domain: "klant.test", verifiedAt: new Date(), ownerUserId: klant.id },
      { domain: "panel.test", verifiedAt: new Date() },
    ])
    .returning();
  [dEigen, dAnder, dKlant, dPanel] = rows.map((r) => r.id) as [number, number, number, number];
  const hash = await hashMailPassword("geheim-wachtwoord-123");
  const boxes = await db
    .insert(schema.mailMailboxes)
    .values([
      { domainId: dEigen, localPart: "info", address: "info@eigen.test", passwordHash: hash, quotaMb: 500 },
      { domainId: dAnder, localPart: "info", address: "info@ander.test", passwordHash: hash, quotaMb: 500 },
      { domainId: dKlant, localPart: "info", address: "info@klant.test", passwordHash: hash, quotaMb: 500 },
    ])
    .returning();
  [boxEigen, boxAnder, boxKlant] = boxes.map((b) => b.id) as [number, number, number];
});

describe("toegang en uitnodigen", () => {
  it("zonder quota en zonder beheerd domein: access uit, de rest FORBIDDEN MAIL_NOT_ENABLED", async () => {
    expect(await beheerder.api.myMail.access()).toEqual({ enabled: false, ownMail: false, ownedDomains: 0, managedDomains: 0 });
    expect(await beheerder.api.myMail.quota()).toBeNull();
    await expect(beheerder.api.myMail.domains.list()).rejects.toMatchObject({ code: "FORBIDDEN", message: "MAIL_NOT_ENABLED" });
    expect(await eigenaar.api.myMail.access()).toEqual({ enabled: true, ownMail: true, ownedDomains: 2, managedDomains: 0 });
  });

  it("alleen eigenaar (of admin) nodigt uit; een vreemde krijgt FORBIDDEN of NOT_FOUND", async () => {
    await expect(vreemde.api.myMail.domainAdmins.invite({ domainId: dEigen, who: "vreemde" })).rejects.toMatchObject({ code: "FORBIDDEN", message: "MAIL_NOT_ENABLED" });
    await expect(klant.api.myMail.domainAdmins.invite({ domainId: dEigen, who: "klant" })).rejects.toMatchObject({ code: "NOT_FOUND", message: "MAIL_DOMAIN_NOT_FOUND" });
    await expect(klant.api.myMail.domainAdmins.list({ domainId: dEigen })).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(eigenaar.api.myMail.domainAdmins.invite({ domainId: dKlant, who: "beheerder" })).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(eigenaar.api.myMail.domainAdmins.invite({ domainId: dPanel, who: "beheerder" })).rejects.toMatchObject({ code: "NOT_FOUND" });
    // Niet-admins kunnen de admin-procedures niet gebruiken.
    await expect(eigenaar.api.mail.domainAdmins.list({ domainId: dEigen })).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(eigenaar.api.mail.domains.activity({ id: dEigen })).rejects.toMatchObject({ code: "FORBIDDEN" });
  });

  it("eigenaar nodigt uit op naam (standaardrechten) en op Discord-ID; dubbel, zichzelf en onbekend worden geweigerd", async () => {
    const a = await eigenaar.api.myMail.domainAdmins.invite({ domainId: dEigen, who: "Beheerder" });
    expect(a).toMatchObject({ domainId: dEigen, user: { id: beheerder.id, name: "beheerder" }, permissions: [...DEFAULT_MAIL_DOMAIN_PERMISSIONS], addedBy: { id: eigenaar.id } });
    expect(a.permissions).not.toContain("admins");
    await expect(eigenaar.api.myMail.domainAdmins.invite({ domainId: dEigen, who: "beheerder" })).rejects.toMatchObject({ code: "CONFLICT", message: "MAIL_DOMAIN_ADMIN_EXISTS" });
    await expect(eigenaar.api.myMail.domainAdmins.invite({ domainId: dEigen, who: "eigenaar" })).rejects.toMatchObject({ code: "BAD_REQUEST", message: "MAIL_DOMAIN_ADMIN_IS_OWNER" });
    await expect(eigenaar.api.myMail.domainAdmins.invite({ domainId: dEigen, who: "bestaat-niet" })).rejects.toMatchObject({ code: "NOT_FOUND", message: "USER_NOT_FOUND" });
    const b = await eigenaar.api.myMail.domainAdmins.invite({ domainId: dEigen, who: tweede.discordId, permissions: ["aliases"] });
    expect(b.permissions).toEqual(["aliases"]);
    expect((await eigenaar.api.myMail.domainAdmins.list({ domainId: dEigen })).map((x) => x.user.id)).toEqual([beheerder.id, tweede.id]);
    // Melding en activiteitenlog.
    const m = await msgs(beheerder);
    expect(m).toHaveLength(1);
    expect(m[0]).toMatchObject({ link: `/mail/domains/${dEigen}` });
    expect(m[0]!.body).toContain("eigen.test");
    const [log] = await getDb().select().from(schema.activityLog).where(and(eq(schema.activityLog.action, "mail.domain_admin.invite"), eq(schema.activityLog.mailDomainId, dEigen)));
    expect(log).toMatchObject({ userId: eigenaar.id, metadata: expect.objectContaining({ role: "owner", targetUserId: beheerder.id }) });
  });
});

describe("beheerder met standaardrechten", () => {
  it("access en de domeinlijst: alleen het beheerde domein, met rol en rechten; geen eigen quota", async () => {
    expect(await beheerder.api.myMail.access()).toEqual({ enabled: true, ownMail: false, ownedDomains: 0, managedDomains: 1 });
    expect(await beheerder.api.myMail.quota()).toBeNull();
    const list = await beheerder.api.myMail.domains.list();
    expect(list.map((d) => d.domain)).toEqual(["eigen.test"]);
    expect(list[0]!.access).toEqual({ role: "manager", permissions: [...DEFAULT_MAIL_DOMAIN_PERMISSIONS], canDelete: false });
    expect(list[0]!.owner).toMatchObject({ id: eigenaar.id });
    expect((await eigenaar.api.myMail.domains.list()).map((d) => [d.domain, d.access.role])).toEqual([["ander.test", "owner"], ["eigen.test", "owner"]]);
    expect((await admin.api.mail.domains.list()).find((d) => d.id === dEigen)!.access.role).toBe("admin");
  });

  it("andere domeinen (ook van dezelfde eigenaar) blijven onzichtbaar, ook via directe aanroep", async () => {
    await expect(beheerder.api.myMail.domains.get({ id: dAnder })).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(beheerder.api.myMail.mailboxes.list({ domainId: dAnder })).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(beheerder.api.myMail.mailboxes.setPassword({ id: boxAnder, password: PW })).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(beheerder.api.myMail.mailboxes.delete({ id: boxKlant })).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(beheerder.api.myMail.mailboxSecurity.get({ id: boxAnder })).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(beheerder.api.myMail.dmarc.overview({ domainId: dKlant, days: 30 })).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(beheerder.api.myMail.backups.folders({ mailboxId: boxAnder })).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(beheerder.api.myMail.aliases.create({ domainId: dPanel, localPart: "x", goto: ["info@eigen.test"], active: true })).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(beheerder.api.myMail.domains.create({ domain: "nieuw.test" })).rejects.toMatchObject({ code: "FORBIDDEN", message: "MAIL_NOT_ENABLED" });
  });

  it("mailboxen aanmaken telt voor de quota van de eigenaar, nooit voor de beheerder", async () => {
    const before = (await eigenaar.api.myMail.quota())!.usage.mailboxes;
    const m = await beheerder.api.myMail.mailboxes.create({ domainId: dEigen, localPart: "sales", name: "Sales", password: PW, quotaMb: 500, active: true });
    expect((await eigenaar.api.myMail.quota())!.usage.mailboxes).toBe(before + 1);
    expect(await beheerder.api.myMail.quota()).toBeNull();
    // Eigenaar mag 3 mailboxen: info@eigen, info@ander en sales@eigen → vol.
    await expect(beheerder.api.myMail.mailboxes.create({ domainId: dEigen, localPart: "extra", name: "", password: PW, quotaMb: 100, active: true })).rejects.toMatchObject({ code: "PRECONDITION_FAILED", message: "MAIL_QUOTA_MAILBOXES" });
    // Opslag: 1500 van 3000 toegewezen; groeien boven de quota van de eigenaar kan niet.
    await expect(beheerder.api.myMail.mailboxes.update({ id: m.id, quotaMb: 2600 })).rejects.toMatchObject({ code: "PRECONDITION_FAILED", message: "MAIL_QUOTA_STORAGE" });
    await beheerder.api.myMail.mailboxes.update({ id: m.id, quotaMb: 1000 });
    await beheerder.api.myMail.mailboxes.setPassword({ id: m.id, password: PW });
    const [log] = await getDb().select().from(schema.activityLog).where(and(eq(schema.activityLog.action, "mail.mailbox.create"), eq(schema.activityLog.userId, beheerder.id)));
    expect(log).toMatchObject({ mailDomainId: dEigen, metadata: expect.objectContaining({ role: "manager", address: "sales@eigen.test" }) });
    await beheerder.api.myMail.mailboxes.delete({ id: m.id });
  });

  it("standaardrechten werken: aliassen, lijsten, DNS, beveiliging, rapporten, quarantaine, import, backups", async () => {
    const a = await beheerder.api.myMail.aliases.create({ domainId: dEigen, localPart: "hallo", goto: ["info@eigen.test"], active: true });
    await beheerder.api.myMail.aliases.delete({ id: a.id });
    expect((await beheerder.api.myMail.domains.dnsRecords({ id: dEigen })).domain).toBe("eigen.test");
    expect((await beheerder.api.myMail.mailboxSecurity.get({ id: boxEigen })).address).toBe("info@eigen.test");
    expect((await beheerder.api.myMail.dmarc.overview({ domainId: dEigen, days: 30 })).domain?.domain).toBe("eigen.test");
    expect((await beheerder.api.myMail.tlsrpt.overview({ domainId: dEigen, days: 30 })).domain?.domain).toBe("eigen.test");
    expect(await beheerder.api.myMail.imports.list({ domainId: dEigen })).toEqual([]);
    expect(await beheerder.api.myMail.backups.list({ domainId: dEigen })).toEqual([]);
    expect((await beheerder.api.myMail.backups.folders({ mailboxId: boxEigen })).folders).toHaveLength(1);
    const e = await beheerder.api.myMail.allowlist.add({ domainId: dEigen, sender: "nieuwsbrief@voorbeeld.test" });
    expect((await beheerder.api.myMail.allowlist.list({})).map((x) => x.domain)).toEqual(["eigen.test"]);
    await beheerder.api.myMail.allowlist.remove({ id: e.id });
    expect((await beheerder.api.myMail.stats({ range: "24h", domainId: dEigen })).range).toBe("24h");
  });

  it("nooit: domein verwijderen, beheerders beheren, activiteitenlog (zonder recht admins)", async () => {
    await expect(beheerder.api.myMail.domains.delete({ id: dEigen })).rejects.toMatchObject({ code: "FORBIDDEN", message: "MAIL_OWNER_ONLY" });
    await expect(beheerder.api.myMail.domainAdmins.list({ domainId: dEigen })).rejects.toMatchObject({ code: "FORBIDDEN", message: "MAIL_DOMAIN_PERMISSION" });
    await expect(beheerder.api.myMail.domainAdmins.invite({ domainId: dEigen, who: "vreemde" })).rejects.toMatchObject({ code: "FORBIDDEN", message: "MAIL_DOMAIN_PERMISSION" });
    await expect(beheerder.api.myMail.domainAdmins.update({ domainId: dEigen, userId: tweede.id, permissions: ALL })).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(beheerder.api.myMail.domainAdmins.remove({ domainId: dEigen, userId: tweede.id })).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(beheerder.api.myMail.domains.activity({ id: dEigen })).rejects.toMatchObject({ code: "FORBIDDEN", message: "MAIL_DOMAIN_PERMISSION" });
    expect(await getDb().select().from(schema.mailDomains).where(eq(schema.mailDomains.id, dEigen))).toHaveLength(1);
  });
});

describe("beperkte rechten", () => {
  it("alleen aliassen: mailboxen zien wel, wijzigen niet; alles zonder recht → FORBIDDEN MAIL_DOMAIN_PERMISSION", async () => {
    const f = { code: "FORBIDDEN", message: "MAIL_DOMAIN_PERMISSION" };
    const t = tweede.api.myMail;
    expect((await t.mailboxes.list({ domainId: dEigen })).map((m) => m.address)).toContain("info@eigen.test");
    expect((await t.domains.get({ id: dEigen })).access.permissions).toEqual(["aliases"]);
    await expect(t.mailboxes.create({ domainId: dEigen, localPart: "nee", name: "", password: PW, quotaMb: 10, active: true })).rejects.toMatchObject(f);
    await expect(t.mailboxes.update({ id: boxEigen, name: "x" })).rejects.toMatchObject(f);
    await expect(t.mailboxes.setPassword({ id: boxEigen, password: PW })).rejects.toMatchObject(f);
    await expect(t.mailboxes.delete({ id: boxEigen })).rejects.toMatchObject(f);
    await expect(t.mailboxes.createShared({ domainId: dEigen, localPart: "team", name: "Team", quotaMb: 10 })).rejects.toMatchObject(f);
    await expect(t.mailboxes.setMembers({ mailboxId: boxEigen, members: [] })).rejects.toMatchObject(f);
    await expect(t.domains.dnsRecords({ id: dEigen })).rejects.toMatchObject(f);
    await expect(t.domains.checkDns({ id: dEigen })).rejects.toMatchObject(f);
    await expect(t.domains.verify({ id: dEigen })).rejects.toMatchObject(f);
    await expect(t.domains.setMtaSts({ id: dEigen, mode: "enforce" })).rejects.toMatchObject(f);
    await expect(t.mailboxSecurity.get({ id: boxEigen })).rejects.toMatchObject(f);
    await expect(t.mailboxSecurity.resetTotp({ id: boxEigen })).rejects.toMatchObject(f);
    await expect(t.mailboxSecurity.createAppPassword({ mailboxId: boxEigen, name: "telefoon" })).rejects.toMatchObject(f);
    await expect(t.dmarc.overview({ domainId: dEigen, days: 30 })).rejects.toMatchObject(f);
    await expect(t.tlsrpt.reports({ domainId: dEigen })).rejects.toMatchObject(f);
    await expect(t.imports.list({ domainId: dEigen })).rejects.toMatchObject(f);
    await expect(t.imports.create({ mailboxId: boxEigen, host: "imap.voorbeeld.test", port: 993, security: "ssl", username: "x", password: "y" })).rejects.toMatchObject(f);
    await expect(t.backups.list({ domainId: dEigen })).rejects.toMatchObject(f);
    await expect(t.backups.folders({ mailboxId: boxEigen })).rejects.toMatchObject(f);
    await expect(t.quarantine.list({ status: "held", domainId: dEigen })).rejects.toMatchObject(f);
    await expect(t.allowlist.add({ domainId: dEigen, sender: "a@voorbeeld.test" })).rejects.toMatchObject(f);
    await expect(t.trace.search({ domainId: dEigen })).rejects.toMatchObject(f);
    // Zonder domeinfilter: alleen domeinen met het recht quarantaine (hier geen).
    expect((await t.quarantine.list({ status: "held" })).items).toEqual([]);
    expect(await t.allowlist.list({})).toEqual([]);
    // Wel: aliassen en lijsten.
    const a = await t.aliases.create({ domainId: dEigen, localPart: "contact", goto: ["info@eigen.test"], active: true });
    await t.aliases.update({ id: a.id, active: false });
    const l = await t.lists.create({ domainId: dEigen, localPart: "team", name: "Team", members: ["info@eigen.test"], membersOnly: false, active: true });
    await t.lists.delete({ id: l.id });
    await t.aliases.delete({ id: a.id });
  });

  it("de eigenaar past rechten aan (melding); een lege set = alleen kijken", async () => {
    const u = await eigenaar.api.myMail.domainAdmins.update({ domainId: dEigen, userId: tweede.id, permissions: [] });
    expect(u.permissions).toEqual([]);
    expect((await msgs(tweede)).length).toBe(2);
    expect((await tweede.api.myMail.domains.list()).map((d) => d.domain)).toEqual(["eigen.test"]);
    await expect(tweede.api.myMail.aliases.create({ domainId: dEigen, localPart: "nee", goto: ["info@eigen.test"], active: true })).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(eigenaar.api.myMail.domainAdmins.update({ domainId: dEigen, userId: vreemde.id, permissions: [] })).rejects.toMatchObject({ code: "NOT_FOUND", message: "MAIL_DOMAIN_ADMIN_NOT_FOUND" });
  });
});

describe("volledige beheerder", () => {
  it("met recht admins: beheerders beheren en het log zien, maar niet zichzelf wijzigen en het domein niet verwijderen", async () => {
    await eigenaar.api.myMail.domainAdmins.update({ domainId: dEigen, userId: beheerder.id, permissions: ALL as MailDomainPermission[] });
    const b = beheerder.api.myMail;
    expect((await b.domainAdmins.list({ domainId: dEigen })).length).toBe(2);
    const v = await b.domainAdmins.invite({ domainId: dEigen, who: "vreemde", permissions: ["dns"] });
    expect(v.addedBy?.id).toBe(beheerder.id);
    await expect(b.domainAdmins.update({ domainId: dEigen, userId: beheerder.id, permissions: [] })).rejects.toMatchObject({ code: "BAD_REQUEST", message: "MAIL_DOMAIN_ADMIN_SELF" });
    await b.domainAdmins.update({ domainId: dEigen, userId: vreemde.id, permissions: ["dns", "reports"] });
    await expect(b.domains.delete({ id: dEigen })).rejects.toMatchObject({ code: "FORBIDDEN", message: "MAIL_OWNER_ONLY" });
    // Het log: eigenaar en beheerders, met rol, nieuwste eerst; paginering met cursor.
    const page = await b.domains.activity({ id: dEigen, limit: 100 });
    const actions = page.items.map((i) => `${i.action}:${i.role}:${i.user?.id}`);
    expect(actions).toContain(`mail.domain_admin.invite:owner:${eigenaar.id}`);
    expect(actions).toContain(`mail.domain_admin.invite:manager:${beheerder.id}`);
    expect(actions).toContain(`mail.mailbox.create:manager:${beheerder.id}`);
    expect(actions).toContain(`mail.alias.create:manager:${tweede.id}`);
    expect(page.items.map((i) => i.id)).toEqual([...page.items.map((i) => i.id)].sort((x, y) => y - x));
    const first = await b.domains.activity({ id: dEigen, limit: 2 });
    expect(first.items).toHaveLength(2);
    const next = await b.domains.activity({ id: dEigen, limit: 2, cursor: first.nextCursor! });
    expect(next.items[0]!.id).toBeLessThan(first.items[1]!.id);
    // Geen regels van een ander domein.
    expect(page.items.some((i) => JSON.stringify(i.metadata).includes("ander.test"))).toBe(false);
    // Een beheerder met alleen dns ziet het log niet.
    await expect(vreemde.api.myMail.domains.activity({ id: dEigen })).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect((await vreemde.api.myMail.domains.dnsRecords({ id: dEigen })).domain).toBe("eigen.test");
  });

  it("verwijderen: een ander (melding) of zichzelf (domein verlaten)", async () => {
    await beheerder.api.myMail.domainAdmins.remove({ domainId: dEigen, userId: vreemde.id });
    expect((await msgs(vreemde)).map((m) => m.title)).toContain("Mail domain access removed");
    expect(await vreemde.api.myMail.access()).toMatchObject({ enabled: false });
    await expect(vreemde.api.myMail.domains.get({ id: dEigen })).rejects.toMatchObject({ code: "FORBIDDEN", message: "MAIL_NOT_ENABLED" });
    // Tweede (alleen kijken) verlaat het domein zelf.
    await tweede.api.myMail.domainAdmins.remove({ domainId: dEigen, userId: tweede.id });
    expect(await tweede.api.myMail.access()).toMatchObject({ enabled: false, managedDomains: 0 });
    await expect(eigenaar.api.myMail.domainAdmins.remove({ domainId: dEigen, userId: tweede.id })).rejects.toMatchObject({ code: "NOT_FOUND", message: "MAIL_DOMAIN_ADMIN_NOT_FOUND" });
  });
});

describe("admin", () => {
  it("mail.domainAdmins.* op elk domein (ook zonder eigenaar) en mail.domains.activity", async () => {
    const a = await admin.api.mail.domainAdmins.invite({ domainId: dPanel, who: "tweede", permissions: ["mailboxes"] });
    expect(a.user.id).toBe(tweede.id);
    expect((await admin.api.mail.domainAdmins.list({ domainId: dPanel })).map((x) => x.user.id)).toEqual([tweede.id]);
    // Een domein van het panel zelf: geen eigenaarsquota, wel de limieten van het domein.
    const m = await tweede.api.myMail.mailboxes.create({ domainId: dPanel, localPart: "staf", name: "Staf", password: PW, quotaMb: 100, active: true });
    expect(m.address).toBe("staf@panel.test");
    await expect(tweede.api.myMail.domains.delete({ id: dPanel })).rejects.toMatchObject({ code: "FORBIDDEN", message: "MAIL_OWNER_ONLY" });
    await admin.api.mail.domainAdmins.update({ domainId: dPanel, userId: tweede.id, permissions: ["aliases"] });
    await expect(tweede.api.myMail.mailboxes.delete({ id: m.id })).rejects.toMatchObject({ code: "FORBIDDEN" });
    const act = await admin.api.mail.domains.activity({ id: dPanel });
    expect(act.items.map((i) => `${i.action}:${i.role}`)).toEqual(expect.arrayContaining(["admin.mail.domain_admin.invite:admin", "mail.mailbox.create:manager", "admin.mail.domain_admin.update:admin"]));
    await admin.api.mail.domainAdmins.remove({ domainId: dPanel, userId: tweede.id });
    expect(await tweede.api.myMail.access()).toMatchObject({ enabled: false });
    await expect(admin.api.mail.domainAdmins.list({ domainId: 999_999 })).rejects.toMatchObject({ code: "NOT_FOUND" });
    // Admin-acties op een klantdomein staan ook in het log van dat domein (zichtbaar voor de eigenaar).
    await admin.api.mail.mailboxes.update({ id: boxEigen, name: "Info" });
    expect((await eigenaar.api.myMail.domains.activity({ id: dEigen })).items.some((i) => i.action === "admin.mail.mailbox.update" && i.role === "admin")).toBe(true);
  });

  it("eigenaar wijzigen: wordt een beheerder eigenaar, dan vervalt zijn beheerdersrij; domein weg = beheerders weg", async () => {
    await getDb().insert(schema.mailUserQuotas).values({ userId: beheerder.id, enabled: true, maxDomains: 3, maxMailboxes: 10, maxAliases: 10, maxStorageMb: 10_000 });
    await admin.api.mail.domains.update({ id: dEigen, ownerUserId: beheerder.id });
    expect(await getDb().select().from(schema.mailDomainAdmins).where(eq(schema.mailDomainAdmins.domainId, dEigen))).toHaveLength(0);
    const d = (await beheerder.api.myMail.domains.list()).find((x) => x.id === dEigen)!;
    expect(d.access.role).toBe("owner");
    await beheerder.api.myMail.domainAdmins.invite({ domainId: dEigen, who: "tweede" });
    await beheerder.api.myMail.domains.delete({ id: dEigen });
    expect(await getDb().select().from(schema.mailDomainAdmins).where(eq(schema.mailDomainAdmins.domainId, dEigen))).toHaveLength(0);
    // De verwijderregel houdt het domein-id (zonder foreign key).
    const [log] = await getDb().select().from(schema.activityLog).where(and(eq(schema.activityLog.action, "mail.domain.delete"), eq(schema.activityLog.mailDomainId, dEigen)));
    expect(log?.metadata).toMatchObject({ role: "owner" });
  });

  it("anoniem: UNAUTHORIZED", async () => {
    const anon = await h.anon();
    await expect(anon.myMail.access()).rejects.toMatchObject({ code: "UNAUTHORIZED" });
    await expect(anon.myMail.domainAdmins.list({ domainId: dAnder })).rejects.toMatchObject({ code: "UNAUTHORIZED" });
  });
});
