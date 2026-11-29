/**
 * Quarantaine, toegestane afzenders, message trace en statistieken (mail.* en myMail.*) tegen een echte Postgres en een
 * nep-daemon voor /api/mail/quarantine* en /api/mail/events: spiegel van de hold-queue, eigendom (klant A vs B, ook met
 * andermans id), gedeelde berichten, verwerking van Postfix/Rspamd-gebeurtenissen, cursor, tellers en opruimen.
 */
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { getDb, schema } from "../db";
import type { RecordedRequest } from "../test/fake-daemon";
import { OWNER, useHarness, type TestUser } from "../test/harness";
import { amsterdamMidnight, bucketStarts, CURSOR_KEY, ingestEvents, pruneAll, syncQuarantine, syncTrace } from "./trace";

const h = useHarness({ env: { MAIL_HOSTNAME: "mail.panel.test", MAIL_PUBLIC_IPV4: "203.0.113.10" } });
let admin: TestUser, alice: TestUser, bob: TestUser, nomail: TestUser;
let aliceDom = 0;
let bobDom = 0;

type QItem = { queue_id: string; arrival_time: string; size: number; sender: string; recipients: string[]; subject?: string; reason: string; score?: number; symbols: string[]; virus?: string; from?: string; message_id?: string };
const fake = {
  held: [] as QItem[],
  released: [] as string[],
  deleted: [] as string[],
  pruned: [] as Array<{ max_age_seconds: number; max_bytes: number }>,
  allow: null as Array<{ domain: string; sender: string }> | null,
  events: [] as Array<Record<string, unknown>>,
  sinces: [] as Array<string | null>,
  pageSize: 1000,
};

function override(r: RecordedRequest): { status: number; body?: unknown } | undefined {
  const url = new URL(r.path, "http://x");
  const path = url.pathname;
  if (!path.startsWith("/api/mail/")) return undefined;
  const b = (r.body ?? {}) as Record<string, unknown>;
  if (r.method === "GET" && path === "/api/mail/quarantine") return { status: 200, body: { items: fake.held, total_bytes: fake.held.reduce((n, i) => n + i.size, 0) } };
  const m = /^\/api\/mail\/quarantine\/([^/]+)(\/release|\/preview)?$/.exec(path);
  if (m && m[1] !== "prune" && m[1] !== "allowlist") {
    const i = fake.held.findIndex((x) => x.queue_id === m[1]);
    if (i < 0) return { status: 404, body: { error: "not_found", message: "not in hold" } };
    if (r.method === "GET" && m[2] === "/preview") return { status: 200, body: { headers: [{ name: "Subject", value: fake.held[i]!.subject ?? "" }], text: "Hallo <script>x</script>", truncated: false, from_html: true, attachments: [{ filename: "a.zip", content_type: "application/zip", size: 12 }] } };
    if (r.method === "POST" && m[2] === "/release") return fake.released.push(m[1]!), fake.held.splice(i, 1), { status: 204 };
    if (r.method === "DELETE" && !m[2]) return fake.deleted.push(m[1]!), fake.held.splice(i, 1), { status: 204 };
  }
  if (r.method === "POST" && path === "/api/mail/quarantine/prune") {
    fake.pruned.push(b as never);
    const cutoff = Date.now() - Number(b.max_age_seconds) * 1000;
    const gone = fake.held.filter((x) => new Date(x.arrival_time).getTime() < cutoff).map((x) => x.queue_id);
    fake.held = fake.held.filter((x) => !gone.includes(x.queue_id));
    return { status: 200, body: { deleted: gone } };
  }
  if (r.method === "PUT" && path === "/api/mail/quarantine/allowlist") return (fake.allow = b.entries as never), { status: 204 };
  if (r.method === "GET" && path === "/api/mail/events") {
    const since = url.searchParams.get("since");
    fake.sinces.push(since);
    const after = fake.events.filter((e) => !since || String(e.time) > since);
    const page = after.slice(0, fake.pageSize);
    const more = after.length > page.length;
    return { status: 200, body: { events: page, cursor: page.length ? String(page[page.length - 1]!.time) : since, more } };
  }
  return { status: 404, body: { error: "not_found", message: `unknown ${r.method} ${path}` } };
}

const iso = (msAgo: number) => new Date(Date.now() - msAgo).toISOString();
const q = (id: string, rcpts: string[], o: Partial<QItem> = {}): QItem => ({ queue_id: id, arrival_time: iso(3_600_000), size: 1000, sender: "spam@deals.invalid", recipients: rcpts, subject: `Subject ${id}`, reason: "spam", score: 16.2, symbols: ["BAYES_SPAM(5.10)"], ...o });

beforeAll(async () => {
  h.daemon.override = override;
  admin = await h.user({ discordId: OWNER, name: "eigenaar", admin: true, totp: true });
  alice = await h.user({ discordId: "291000000000000001", name: "alice" });
  bob = await h.user({ discordId: "291000000000000002", name: "bob" });
  nomail = await h.user({ discordId: "291000000000000003", name: "zonder-mail" });
  for (const u of [alice, bob]) await admin.api.mail.quotas.set({ userId: u.id, enabled: true, maxDomains: 2, maxMailboxes: 3, maxAliases: 2, maxStorageMb: 3072 });
  const db = getDb();
  const [a] = await db.insert(schema.mailDomains).values({ domain: "klant.test", ownerUserId: alice.id, verifiedAt: new Date() }).returning();
  const [b] = await db.insert(schema.mailDomains).values({ domain: "ander.test", ownerUserId: bob.id, verifiedAt: new Date() }).returning();
  await db.insert(schema.mailDomains).values({ domain: "panel.test", verifiedAt: new Date() });
  aliceDom = a!.id;
  bobDom = b!.id;
});

afterAll(() => {
  h.daemon.override = null;
});

beforeEach(() => {
  fake.released = [];
  fake.deleted = [];
});

const activity = (action: string) => getDb().select().from(schema.activityLog).where(eq(schema.activityLog.action, action));

describe("rechten", () => {
  it("admin-procedures alleen voor admins; myMail alleen met mailhosting", async () => {
    await expect(alice.api.mail.quarantine.list()).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(alice.api.mail.trace.search()).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(alice.api.mail.stats({ range: "24h" })).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(nomail.api.myMail.quarantine.list()).rejects.toMatchObject({ code: "FORBIDDEN", message: "MAIL_NOT_ENABLED" });
    await expect((await h.anon()).myMail.trace.search()).rejects.toMatchObject({ code: "UNAUTHORIZED" });
  });
});

describe("quarantaine", () => {
  it("spiegel van de hold-queue; admin ziet alles, klant alleen eigen ontvangers", async () => {
    fake.held = [
      q("4XAAAz1A", ["info@klant.test"]),
      q("4XAAAz1B", ["info@klant.test", "post@ander.test"], { subject: "Gedeeld" }),
      q("4XAAAz1C", ["post@ander.test"], { reason: "virus", virus: "Eicar-Signature", score: undefined }),
      q("4XAAAz1D", ["info@panel.test"], { arrival_time: iso(60_000) }),
    ];
    await syncQuarantine();
    const all = await admin.api.mail.quarantine.list();
    expect(all.total).toBe(4);
    expect(all.items[0]!.queueId).toBe("4XAAAz1D"); // nieuwste eerst
    expect(all.heldBytes).toBe(4000);
    const a = await alice.api.myMail.quarantine.list();
    expect(a.items.map((i) => i.queueId).sort()).toEqual(["4XAAAz1A", "4XAAAz1B"]);
    const shared = a.items.find((i) => i.queueId === "4XAAAz1B")!;
    expect(shared).toMatchObject({ shared: true, recipients: ["info@klant.test"] });
    expect(a.heldBytes).toBe(2000);
    const b = await bob.api.myMail.quarantine.list({ status: "held", reason: "virus", page: 1, pageSize: 25 });
    expect(b.items.map((i) => i.virus)).toEqual(["Eicar-Signature"]);
    expect((await admin.api.mail.quarantine.list({ status: "held", search: "gedeeld", page: 1, pageSize: 25 })).total).toBe(1);
    expect((await admin.api.mail.quarantine.list({ status: "held", domainId: bobDom, page: 1, pageSize: 25 })).total).toBe(2);
    await expect(alice.api.myMail.quarantine.list({ status: "held", domainId: bobDom, page: 1, pageSize: 25 })).rejects.toMatchObject({ code: "NOT_FOUND", message: "MAIL_DOMAIN_NOT_FOUND" });
    // Paginering.
    const p2 = await admin.api.mail.quarantine.list({ status: "held", page: 2, pageSize: 5 });
    expect(p2.items).toHaveLength(0);
  });

  it("andermans id → NOT_FOUND; gedeeld bericht niet vrij te geven door een klant", async () => {
    const all = (await admin.api.mail.quarantine.list()).items;
    const bobs = all.find((i) => i.queueId === "4XAAAz1C")!;
    const shared = all.find((i) => i.queueId === "4XAAAz1B")!;
    await expect(alice.api.myMail.quarantine.get({ id: bobs.id })).rejects.toMatchObject({ code: "NOT_FOUND", message: "MAIL_QUARANTINE_NOT_FOUND" });
    await expect(alice.api.myMail.quarantine.preview({ id: bobs.id })).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(alice.api.myMail.quarantine.release({ id: bobs.id, allowSender: false })).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(alice.api.myMail.quarantine.delete({ id: bobs.id })).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(alice.api.myMail.quarantine.release({ id: shared.id, allowSender: false })).rejects.toMatchObject({ code: "PRECONDITION_FAILED", message: "MAIL_QUARANTINE_SHARED" });
    await expect(alice.api.myMail.quarantine.delete({ id: shared.id })).rejects.toMatchObject({ code: "PRECONDITION_FAILED", message: "MAIL_QUARANTINE_SHARED" });
    expect(fake.released).toEqual([]);
    expect(fake.deleted).toEqual([]);
    // Wel bekijken (het is ook aan haar gericht).
    const p = await alice.api.myMail.quarantine.preview({ id: shared.id });
    expect(p).toMatchObject({ fromHtml: true, text: "Hallo <script>x</script>", attachments: [{ filename: "a.zip", contentType: "application/zip", size: 12 }] });
  });

  it("vrijgeven met afzender toestaan (alleen eigen domeinen), verwijderen, activiteitenlog", async () => {
    const mine = (await alice.api.myMail.quarantine.list()).items.find((i) => i.queueId === "4XAAAz1A")!;
    const r = await alice.api.myMail.quarantine.release({ id: mine.id, allowSender: true });
    expect(r).toMatchObject({ status: "released" });
    expect(fake.released).toEqual(["4XAAAz1A"]);
    expect(fake.allow).toEqual([{ domain: "klant.test", sender: "spam@deals.invalid" }]);
    expect(await alice.api.myMail.allowlist.list()).toMatchObject([{ domain: "klant.test", sender: "spam@deals.invalid" }]);
    expect(await bob.api.myMail.allowlist.list()).toEqual([]);
    await expect(alice.api.myMail.quarantine.release({ id: mine.id, allowSender: false })).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect((await alice.api.myMail.quarantine.list({ status: "released", page: 1, pageSize: 25 })).items.map((i) => i.id)).toEqual([mine.id]);
    expect(await activity("mail.quarantine.release")).toHaveLength(1);

    const virus = (await bob.api.myMail.quarantine.list()).items.find((i) => i.queueId === "4XAAAz1C")!;
    expect(await bob.api.myMail.quarantine.delete({ id: virus.id })).toEqual({ ok: true });
    expect(fake.deleted).toEqual(["4XAAAz1C"]);
    expect(await activity("mail.quarantine.delete")).toHaveLength(1);

    // Admin geeft het gedeelde bericht vrij en staat de afzender toe voor beide domeinen.
    const shared = (await admin.api.mail.quarantine.list()).items.find((i) => i.queueId === "4XAAAz1B")!;
    await admin.api.mail.quarantine.release({ id: shared.id, allowSender: true });
    expect(fake.allow!.map((e) => e.domain).sort()).toEqual(["ander.test", "klant.test"]);
    expect(await activity("admin.mail.quarantine.release")).toHaveLength(1);
  });

  it("al weg in de daemon → MAIL_QUARANTINE_GONE en de rij wordt bijgewerkt", async () => {
    const row = (await admin.api.mail.quarantine.list()).items.find((i) => i.queueId === "4XAAAz1D")!;
    fake.held = fake.held.filter((x) => x.queue_id !== "4XAAAz1D");
    await expect(admin.api.mail.quarantine.preview({ id: row.id })).rejects.toMatchObject({ code: "PRECONDITION_FAILED", message: "MAIL_QUARANTINE_GONE" });
    expect((await admin.api.mail.quarantine.get({ id: row.id })).status).toBe("deleted");
  });

  it("toegestane afzenders: toevoegen, dubbel, andermans domein en id", async () => {
    const e = await alice.api.myMail.allowlist.add({ domainId: aliceDom, sender: "@Leverancier.invalid" });
    expect(e).toMatchObject({ domain: "klant.test", sender: "@leverancier.invalid" });
    await expect(alice.api.myMail.allowlist.add({ domainId: aliceDom, sender: "@leverancier.invalid" })).rejects.toMatchObject({ code: "CONFLICT", message: "MAIL_ALLOW_EXISTS" });
    await expect(alice.api.myMail.allowlist.add({ domainId: bobDom, sender: "x@y.invalid" })).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(alice.api.myMail.allowlist.add({ domainId: aliceDom, sender: "geen adres" })).rejects.toMatchObject({ code: "BAD_REQUEST" });
    const bobs = (await bob.api.myMail.allowlist.list())[0]!;
    await expect(alice.api.myMail.allowlist.remove({ id: bobs.id })).rejects.toMatchObject({ code: "NOT_FOUND", message: "MAIL_ALLOW_NOT_FOUND" });
    expect(fake.allow!.some((x) => x.sender === "@leverancier.invalid")).toBe(true);
    await alice.api.myMail.allowlist.remove({ id: e.id });
    expect(fake.allow!.some((x) => x.sender === "@leverancier.invalid")).toBe(false);
    expect(await activity("mail.allowlist.add")).toHaveLength(1);
  });

  it("instellingen en opruimen (daemon + tabellen)", async () => {
    expect(await admin.api.mail.quarantine.settings()).toEqual({ retentionDays: 14, maxSizeMb: 1024 });
    await expect(admin.api.mail.quarantine.updateSettings({ retentionDays: 0, maxSizeMb: 1024 })).rejects.toMatchObject({ code: "BAD_REQUEST" });
    await admin.api.mail.quarantine.updateSettings({ retentionDays: 7, maxSizeMb: 512 });
    fake.held.push(q("4XOLDz1E", ["info@klant.test"], { arrival_time: iso(10 * 86_400_000) }));
    await syncQuarantine();
    await pruneAll();
    expect(fake.pruned.at(-1)).toEqual({ max_age_seconds: 7 * 86_400, max_bytes: 512 * 1024 * 1024 });
    const old = await getDb().select().from(schema.mailQuarantine).where(eq(schema.mailQuarantine.queueId, "4XOLDz1E"));
    expect(old[0]!.status).toBe("expired");
    expect(await activity("admin.mail.quarantine.settings")).toHaveLength(1);
    await admin.api.mail.quarantine.updateSettings({ retentionDays: 14, maxSizeMb: 1024 });
  });
});

// ---------- trace ----------

const T0 = Date.now() - 2 * 3_600_000;
const at = (s: number) => new Date(T0 + s * 1000).toISOString();
const traceEvents = [
  // 1: binnenkomend voor alice, afgeleverd (spam-kenmerk)
  { time: at(1), source: "postfix", kind: "connect", queue_id: "4XTR1z1A", service: "smtpd", client: "mx.voorbeeld.test[198.51.100.7]" },
  { time: at(2), source: "postfix", kind: "message_id", queue_id: "4XTR1z1A", service: "cleanup", message_id: "m1@voorbeeld.test" },
  { time: at(3), source: "rspamd", kind: "scanned", queue_id: "4XTR1z1A", action: "add header", score: 7.4, symbols: ["BAYES_SPAM(5.10)"], subject: "Aanbieding", sender: "nieuws@voorbeeld.test", recipients: ["info@klant.test"] },
  { time: at(4), source: "postfix", kind: "queued", queue_id: "4XTR1z1A", service: "qmgr", sender: "nieuws@voorbeeld.test", size: 3000, nrcpt: 1 },
  { time: at(5), source: "postfix", kind: "delivered", queue_id: "4XTR1z1A", service: "lmtp", recipient: "info@klant.test", relay: "dovecot[172.20.0.5]:24", dsn: "2.0.0", detail: "250 2.0.0 Saved" },
  { time: at(6), source: "postfix", kind: "removed", queue_id: "4XTR1z1A", service: "qmgr" },
  // 2: uitgaand van alice, teruggestuurd
  { time: at(10), source: "postfix", kind: "connect", queue_id: "4XTR1z2B", service: "submission", client: "unknown[192.0.2.44]", authenticated: true },
  { time: at(11), source: "rspamd", kind: "scanned", queue_id: "4XTR1z2B", action: "no action", score: -0.5, authenticated: true, sender: "sanne@klant.test", recipients: ["weg@voorbeeld.test"] },
  { time: at(12), source: "postfix", kind: "queued", queue_id: "4XTR1z2B", sender: "sanne@klant.test", size: 900, nrcpt: 1 },
  { time: at(13), source: "postfix", kind: "bounced", queue_id: "4XTR1z2B", recipient: "weg@voorbeeld.test", relay: "mx.voorbeeld.test[203.0.113.9]:25", dsn: "5.1.1", detail: "550 unknown user" },
  { time: at(14), source: "postfix", kind: "bounce_notice", queue_id: "4XTR1z2B", new_queue_id: "4XTR1z9N" },
  { time: at(15), source: "postfix", kind: "removed", queue_id: "4XTR1z2B" },
  // 3: geweigerd zonder queue-id, voor bob
  { time: at(20), source: "postfix", kind: "rejected", service: "smtpd", client: "unknown[203.0.113.66]", sender: "x@spam.invalid", recipient: "niemand@ander.test", dsn: "5.1.1", detail: "550 5.1.1 User unknown" },
  // 4: quarantaine voor alice én bob, later vrijgegeven en afgeleverd
  { time: at(30), source: "postfix", kind: "connect", queue_id: "4XTR1z4Q", service: "smtpd", client: "mx.deals.invalid[198.51.100.9]" },
  { time: at(31), source: "rspamd", kind: "scanned", queue_id: "4XTR1z4Q", action: "quarantine", score: 16.2, sender: "spam@deals.invalid", recipients: ["info@klant.test", "post@ander.test"] },
  { time: at(32), source: "postfix", kind: "held", queue_id: "4XTR1z4Q", sender: "spam@deals.invalid", recipient: "info@klant.test" },
  { time: at(40), source: "postfix", kind: "released", queue_id: "4XTR1z4Q", service: "postsuper" },
  { time: at(41), source: "postfix", kind: "delivered", queue_id: "4XTR1z4Q", recipient: "info@klant.test", relay: "dovecot[172.20.0.5]:24", dsn: "2.0.0" },
  { time: at(42), source: "postfix", kind: "delivered", queue_id: "4XTR1z4Q", recipient: "post@ander.test", relay: "dovecot[172.20.0.5]:24", dsn: "2.0.0" },
  { time: at(43), source: "postfix", kind: "removed", queue_id: "4XTR1z4Q" },
];

describe("message trace", () => {
  it("gebeurtenissen in pagina's met cursor; opnieuw draaien telt niets dubbel", async () => {
    fake.events = traceEvents;
    fake.pageSize = 7;
    expect(await syncTrace()).toBe(traceEvents.length);
    expect(fake.sinces[0]).not.toBeNull(); // eerste keer: vanaf de bewaartermijn
    const [c] = await getDb().select().from(schema.settings).where(eq(schema.settings.key, CURSOR_KEY));
    expect(c!.value).toBe(at(43));
    expect(await syncTrace()).toBe(0);
    expect(fake.sinces.at(-1)).toBe(at(43));
    expect(await getDb().$count(schema.mailTraceMessages)).toBe(4);
  });

  it("status, route en zoeken (admin)", async () => {
    const all = await admin.api.mail.trace.search();
    expect(all.total).toBe(4);
    const by = (qid: string | null) => all.items.find((m) => m.queueId === qid)!;
    expect(by("4XTR1z1A")).toMatchObject({ status: "spam", direction: "in", sender: "nieuws@voorbeeld.test", subject: "Aanbieding", messageId: "m1@voorbeeld.test", size: 3000, spamScore: 7.4 });
    expect(by("4XTR1z2B")).toMatchObject({ status: "bounced", direction: "out" });
    expect(by(null)).toMatchObject({ status: "rejected", recipients: ["niemand@ander.test"] });
    expect(by("4XTR1z4Q")).toMatchObject({ status: "released" });
    const d = await admin.api.mail.trace.get({ id: by("4XTR1z2B").id });
    expect(d.events.map((e) => e.kind)).toEqual(["received", "scanned", "queued", "bounced", "notice", "removed"]);
    expect(d.events[3]).toMatchObject({ queueId: "4XTR1z2B", recipient: "weg@voorbeeld.test", dsn: "5.1.1", relay: "mx.voorbeeld.test[203.0.113.9]:25" });
    expect(d.events[4]!.detail).toContain("4XTR1z9N");
    expect((await admin.api.mail.trace.search({ messageId: "<m1@voorbeeld.test>", page: 1, pageSize: 25 })).items).toHaveLength(1);
    expect((await admin.api.mail.trace.search({ messageId: "4XTR1z2B", page: 1, pageSize: 25 })).items).toHaveLength(1);
    expect((await admin.api.mail.trace.search({ sender: "SANNE@", page: 1, pageSize: 25 })).total).toBe(1);
    expect((await admin.api.mail.trace.search({ recipient: "ander.test", page: 1, pageSize: 25 })).total).toBe(2);
    expect((await admin.api.mail.trace.search({ status: "rejected", page: 1, pageSize: 25 })).total).toBe(1);
    expect((await admin.api.mail.trace.search({ from: new Date(T0 + 25_000), page: 1, pageSize: 25 })).total).toBe(1);
    expect((await admin.api.mail.trace.search({ to: new Date(T0 + 25_000), page: 1, pageSize: 25 })).total).toBe(3);
    const p1 = await admin.api.mail.trace.search({ page: 1, pageSize: 5 });
    expect(p1.items).toHaveLength(4);
    expect((await admin.api.mail.trace.search({ page: 2, pageSize: 5 })).items).toHaveLength(0);
  });

  it("klant ziet alleen eigen berichten en ontvangers", async () => {
    const a = await alice.api.myMail.trace.search();
    expect(a.items.map((m) => m.queueId).sort()).toEqual(["4XTR1z1A", "4XTR1z2B", "4XTR1z4Q"]);
    const shared = a.items.find((m) => m.queueId === "4XTR1z4Q")!;
    expect(shared.recipients).toEqual(["info@klant.test"]);
    const d = await alice.api.myMail.trace.get({ id: shared.id });
    expect(d.events.some((e) => e.recipient === "post@ander.test")).toBe(false);
    const b = await bob.api.myMail.trace.search();
    expect(b.items.map((m) => m.queueId)).toEqual(["4XTR1z4Q", null]);
    const outgoing = a.items.find((m) => m.queueId === "4XTR1z2B")!;
    await expect(bob.api.myMail.trace.get({ id: outgoing.id })).rejects.toMatchObject({ code: "NOT_FOUND", message: "MAIL_TRACE_NOT_FOUND" });
    await expect(alice.api.myMail.trace.search({ domainId: bobDom, page: 1, pageSize: 25 })).rejects.toMatchObject({ code: "NOT_FOUND" });
  });

  it("statistieken: elke categorie één keer, per domein", async () => {
    const st = await admin.api.mail.stats({ range: "24h" });
    expect(st.buckets).toHaveLength(24);
    expect(st.totals).toEqual({ delivered: 0, spam: 1, quarantined: 1, rejected: 1, bounced: 1 });
    expect((await alice.api.myMail.stats({ range: "7d" })).totals).toEqual({ delivered: 0, spam: 1, quarantined: 1, rejected: 0, bounced: 1 });
    expect((await bob.api.myMail.stats({ range: "30d", domainId: bobDom })).totals).toEqual({ delivered: 0, spam: 0, quarantined: 1, rejected: 1, bounced: 0 });
    expect((await admin.api.mail.stats({ range: "30d", domainId: aliceDom })).buckets).toHaveLength(30);
    await expect(bob.api.myMail.stats({ range: "24h", domainId: aliceDom })).rejects.toMatchObject({ code: "NOT_FOUND" });
  });

  it("korte queue-id die terugkomt na removed = nieuw bericht", async () => {
    const t = (s: number) => new Date(Date.now() - 3_600_000 + s * 1000).toISOString();
    await ingestEvents(
      [
        { time: t(1), source: "postfix", kind: "connect", queue_id: "ABCDE1", client: "a[192.0.2.1]" },
        { time: t(2), source: "postfix", kind: "removed", queue_id: "ABCDE1" },
        { time: t(3), source: "postfix", kind: "connect", queue_id: "ABCDE1", client: "b[192.0.2.2]" },
      ] as never,
      null,
    );
    const rows = await getDb().select().from(schema.mailTraceMessages).where(eq(schema.mailTraceMessages.queueId, "ABCDE1"));
    expect(rows.map((r) => r.client).sort()).toEqual(["a[192.0.2.1]", "b[192.0.2.2]"]);
  });

  it("opruimen volgens de bewaartermijn", async () => {
    await getDb().update(schema.mailTraceMessages).set({ lastSeen: new Date(Date.now() - 20 * 86_400_000) }).where(eq(schema.mailTraceMessages.queueId, "ABCDE1"));
    await pruneAll();
    expect(await getDb().$count(schema.mailTraceMessages, eq(schema.mailTraceMessages.queueId, "ABCDE1"))).toBe(0);
    expect(await getDb().$count(schema.mailTraceMessages)).toBe(4);
  });
});

describe("tijdvakken", () => {
  it("24 uur, 28 × 6 uur, 30 dagen in Europe/Amsterdam (ook over de wintertijd)", () => {
    const now = Date.UTC(2026, 9, 26, 12, 30); // 26 okt 2026, na de overgang naar wintertijd (25 okt)
    expect(bucketStarts("24h", now).starts).toHaveLength(24);
    expect(bucketStarts("7d", now).starts).toHaveLength(28);
    const days = bucketStarts("30d", now).starts;
    expect(days).toHaveLength(30);
    expect(new Date(days[29]!).toISOString()).toBe("2026-10-25T23:00:00.000Z"); // 26 okt 00:00 CET
    expect(new Date(days[28]!).toISOString()).toBe("2026-10-24T22:00:00.000Z"); // 25 okt 00:00 CEST
    expect(amsterdamMidnight(Date.UTC(2026, 6, 1, 21, 59))).toBe(Date.UTC(2026, 5, 30, 22, 0));
  });
});
