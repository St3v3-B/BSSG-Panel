/**
 * Melding aan domeinbeheerders als hun toegang gepauzeerd of hersteld wordt doordat de eigenaar zijn mail verliest of
 * terugkrijgt (eigen instelling via de admin, of een abonnement met mail), met de scheduler-taak die per eigenaar de
 * vorige stand bijhoudt (mail.owner_access): eerste keer alleen het uitgangspunt, daarna één melding per overgang,
 * per domein, alleen naar de beheerders van dat domein.
 */
import { eq } from "drizzle-orm";
import { beforeAll, describe, expect, it } from "vitest";
import { getDb, schema } from "../db";
import { delivery, flushNotify, resetNotify } from "../notify";
import type { RecordedRequest } from "../test/fake-daemon";
import { OWNER, useHarness, type TestUser } from "../test/harness";
import { domainAdminAccessTick } from "./access-notify";
import { mailTick } from "./checks";

const h = useHarness({ env: { MAIL_HOSTNAME: "mail.panel.test", MAIL_PUBLIC_IPV4: "203.0.113.10" } });
let admin: TestUser, eigenaar: TestUser, pakket: TestUser, beheerder: TestUser, tweede: TestUser, alleen: TestUser;
let dEigen = 0, dPakket = 0, subId = 0;

function override(r: RecordedRequest): { status: number; body?: unknown } | undefined {
  const path = r.path.split("?")[0]!;
  if (!path.startsWith("/api/mail/")) return undefined;
  if (r.method === "POST" && path === "/api/mail/mailboxes/quota") return { status: 200, body: { items: [] } };
  if (path === "/api/mail/status") return { status: 200, body: { enabled: false } };
  return { status: 204 };
}

const access = async (u: TestUser) => {
  await flushNotify();
  return (await getDb().select().from(schema.notifications).where(eq(schema.notifications.userId, u.id)))
    .filter((n) => n.event === "mail_access" && /paused|restored/.test(n.title))
    .map((n) => ({ title: n.title, level: n.level, link: n.link, body: n.body }));
};
const quota = (u: TestUser, enabled: boolean) => admin.api.mail.quotas.set({ userId: u.id, enabled, maxDomains: 3, maxMailboxes: 5, maxAliases: 5, maxStorageMb: 5000 });

beforeAll(async () => {
  h.daemon.override = override;
  delivery.inline = true;
  admin = await h.user({ discordId: OWNER, name: "admin", admin: true, totp: true });
  eigenaar = await h.user({ discordId: "295000000000000001", name: "eigenaar" });
  pakket = await h.user({ discordId: "295000000000000002", name: "pakket" });
  beheerder = await h.user({ discordId: "295000000000000003", name: "beheerder" });
  tweede = await h.user({ discordId: "295000000000000004", name: "tweede" });
  alleen = await h.user({ discordId: "295000000000000005", name: "alleen" });
  const db = getDb();
  await quota(eigenaar, true);
  await quota(alleen, true);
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
      { domain: "alleen.test", verifiedAt: new Date(), ownerUserId: alleen.id },
    ])
    .returning();
  [dEigen, dPakket] = rows.map((r) => r.id) as [number, number];
  await eigenaar.api.myMail.domainAdmins.invite({ domainId: dEigen, who: "beheerder", permissions: ["mailboxes"] });
  await eigenaar.api.myMail.domainAdmins.invite({ domainId: dEigen, who: "tweede" });
  await pakket.api.myMail.domainAdmins.invite({ domainId: dPakket, who: "beheerder" });
});

describe("mail_access: gepauzeerd en hersteld", () => {
  it("eerste keer: alleen het uitgangspunt, geen melding; eigenaren zonder beheerders worden niet gevolgd", async () => {
    expect(await domainAdminAccessTick()).toEqual({ paused: [], resumed: [] });
    const rows = await getDb().select().from(schema.mailOwnerAccess);
    expect(rows.map((r) => [r.userId, r.hasMail]).sort()).toEqual([[eigenaar.id, true], [pakket.id, true]].sort());
    expect(await access(beheerder)).toEqual([]);
    expect(await domainAdminAccessTick()).toEqual({ paused: [], resumed: [] });
  });

  it("admin zet de mail van de eigenaar uit: meteen een melding aan elke beheerder van zijn domeinen", async () => {
    await quota(eigenaar, false);
    const b = await access(beheerder);
    expect(b).toEqual([{ title: "Mail domain access paused", level: "warning", link: "/mail", body: expect.stringContaining("eigen.test") }]);
    expect(b[0]!.body).toContain("comes back automatically");
    expect(await access(tweede)).toHaveLength(1);
    // Niet naar de eigenaar of de admin.
    expect(await access(eigenaar)).toEqual([]);
    expect(await access(admin)).toEqual([]);
    // Geen tweede melding zolang er niets verandert (ook niet via de scheduler).
    await quota(eigenaar, false);
    expect(await domainAdminAccessTick()).toEqual({ paused: [], resumed: [] });
    expect(await access(beheerder)).toHaveLength(1);
  });

  it("mail weer aan: melding hersteld, met de rechten en een link naar het domein", async () => {
    await quota(eigenaar, true);
    const b = await access(beheerder);
    expect(b.at(-1)).toEqual({ title: "Mail domain access restored", level: "success", link: `/mail/domains/${dEigen}`, body: expect.stringContaining("eigen.test") });
    expect(await access(tweede)).toHaveLength(2);
    const [row] = await getDb().select().from(schema.mailOwnerAccess).where(eq(schema.mailOwnerAccess.userId, eigenaar.id));
    expect(row!.hasMail).toBe(true);
  });

  it("abonnement opgezegd / weer actief: de scheduler-tik (mailTick) ziet de overgang", async () => {
    await getDb().update(schema.subscriptions).set({ status: "canceled" }).where(eq(schema.subscriptions.id, subId));
    await mailTick(new Date());
    let b = (await access(beheerder)).filter((x) => x.body.includes("pakket.test"));
    expect(b.map((x) => x.title)).toEqual(["Mail domain access paused"]);
    // Alleen de beheerder van pakket.test; tweede beheert dat domein niet.
    expect((await access(tweede)).filter((x) => x.body.includes("pakket.test"))).toEqual([]);
    expect(await domainAdminAccessTick()).toEqual({ paused: [], resumed: [] });
    await getDb().update(schema.subscriptions).set({ status: "past_due" }).where(eq(schema.subscriptions.id, subId));
    expect(await domainAdminAccessTick()).toEqual({ paused: [], resumed: [pakket.id] });
    b = (await access(beheerder)).filter((x) => x.body.includes("pakket.test"));
    expect(b.map((x) => x.title)).toEqual(["Mail domain access paused", "Mail domain access restored"]);
  });

  it("een overgang wordt maar één keer gemeld, ook als twee processen tegelijk kijken", async () => {
    resetNotify(); // de vorige pauze-melding van dit domein is net verstuurd (samenvoegvenster van 1 s)
    await getDb().update(schema.subscriptions).set({ status: "suspended" }).where(eq(schema.subscriptions.id, subId));
    const [a, c] = await Promise.all([domainAdminAccessTick([pakket.id]), domainAdminAccessTick([pakket.id])]);
    expect([...a.paused, ...c.paused]).toEqual([pakket.id]);
    expect((await access(beheerder)).filter((x) => x.body.includes("pakket.test") && x.title.includes("paused"))).toHaveLength(2);
  });
});
