/**
 * Mailhosting voor klanten (myMail.*, mail.quotas.*): quota per soort (ook gelijktijdig), eigendom (A vs B, ook met
 * andermans id), domeinverificatie met een nep-resolver, views zonder ongeverifieerde domeinen (als mail_reader),
 * verboden domeinen, de admin-kant (eigenaar wijzigen, handmatig verifiëren), pakketten en de migratie 0038.
 */
import { cpSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createDb } from "@panel/db";
import { and, eq, like, sql } from "drizzle-orm";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { getDb, schema } from "../db";
import { resetEnv } from "../env";
import { setDnsLookup, type DnsLookup } from "../lib/dns";
import type { RecordedRequest } from "../test/fake-daemon";
import { OWNER, useHarness, type TestUser } from "../test/harness";
import { purgeUnverifiedDomains } from "./router";
import { UNVERIFIED_TTL_MS } from "./quota";

const READER_PW = "mail-reader-test-pw-reseller-42";
const h = useHarness({ env: { MAIL_HOSTNAME: "mail.panel.test", MAIL_DB_PASSWORD: READER_PW, MAIL_PUBLIC_IPV4: "203.0.113.10" } });
let admin: TestUser, alice: TestUser, bob: TestUser, carol: TestUser, dave: TestUser;

// ---------- nep-daemon (alleen wat de mailmodule hier nodig heeft) ----------

const fake = { dkim: new Map<string, string>(), deletedData: [] as string[], quota: new Map<string, number>() };
function mailOverride(r: RecordedRequest): { status: number; body?: unknown } | undefined {
  const path = r.path.split("?")[0]!;
  if (!path.startsWith("/api/mail/")) return undefined;
  const b = (r.body ?? {}) as Record<string, unknown>;
  const dk = /^\/api\/mail\/dkim\/([^/]+)$/.exec(path);
  if (dk && r.method === "PUT") return fake.dkim.set(decodeURIComponent(dk[1]!), String(b.selector)), { status: 204 };
  if (dk && r.method === "DELETE") return fake.dkim.delete(decodeURIComponent(dk[1]!)) ? { status: 204 } : { status: 404, body: { error: "not_found", message: "no key" } };
  if (r.method === "POST" && path === "/api/mail/mailboxes/quota") {
    const addrs = (b.addresses as string[]) ?? [];
    return { status: 200, body: { items: addrs.filter((a) => fake.quota.has(a)).map((a) => ({ address: a, used_bytes: fake.quota.get(a)!, limit_bytes: 1 })) } };
  }
  const md = /^\/api\/mail\/mailboxes\/([^/]+)\/data$/.exec(path);
  if (md && r.method === "DELETE") return fake.deletedData.push(decodeURIComponent(md[1]!)), { status: 204 };
  return { status: 404, body: { error: "not_found", message: `unknown ${r.method} ${path}` } };
}

// ---------- nep-DNS ----------

const txt: Record<string, string[]> = {};
const fakeDns: DnsLookup = {
  a: async () => [],
  aaaa: async () => [],
  cname: async () => [],
  ns: async () => [],
  srv: async () => [],
  mx: async () => [],
  txt: async (n) => txt[n] ?? [],
  ptr: async () => [],
};

const PW = "correct horse battery";

beforeAll(async () => {
  h.daemon.override = mailOverride;
  setDnsLookup(fakeDns);
  admin = await h.user({ discordId: OWNER, name: "eigenaar", admin: true, totp: true });
  alice = await h.user({ discordId: "290000000000000001", name: "alice" });
  bob = await h.user({ discordId: "290000000000000002", name: "bob" });
  carol = await h.user({ discordId: "290000000000000003", name: "carol" });
  dave = await h.user({ discordId: "290000000000000004", name: "dave" });
});

afterAll(() => setDnsLookup(null));

beforeEach(() => {
  for (const k of Object.keys(txt)) delete txt[k];
});

const activity = (action: string) => getDb().select().from(schema.activityLog).where(eq(schema.activityLog.action, action));
const quota = (u: TestUser, q: Partial<{ enabled: boolean; maxDomains: number; maxMailboxes: number; maxAliases: number; maxStorageMb: number }> = {}) =>
  admin.api.mail.quotas.set({ userId: u.id, enabled: true, maxDomains: 2, maxMailboxes: 3, maxAliases: 2, maxStorageMb: 3072, ...q });

/** Klantdomein maken en meteen verifiëren via het TXT-record. */
async function verifiedDomain(u: TestUser, domain: string) {
  const d = await u.api.myMail.domains.create({ domain });
  const v = (await u.api.myMail.domains.dnsRecords({ id: d.id })).verification!;
  txt[v.name] = [v.value];
  const r = await u.api.myMail.domains.verify({ id: d.id });
  expect(r.verification).toBeNull();
  return d;
}

async function asReader<T>(fn: (db: ReturnType<typeof createDb>) => Promise<T>): Promise<T> {
  const db = createDb(h.env.DATABASE_URL!.replace("postgres:test@", `mail_reader:${encodeURIComponent(READER_PW)}@`));
  try {
    return await fn(db);
  } finally {
    await (db as unknown as { $client: { end: () => Promise<void> } }).$client.end();
  }
}

describe("toegang", () => {
  it("zonder quota: myMail.quota null, de rest FORBIDDEN MAIL_NOT_ENABLED; anoniem UNAUTHORIZED; mail.quotas alleen admin", async () => {
    expect(await alice.api.myMail.quota()).toBeNull();
    await expect(alice.api.myMail.domains.list()).rejects.toMatchObject({ code: "FORBIDDEN", message: "MAIL_NOT_ENABLED" });
    await expect(alice.api.myMail.domains.create({ domain: "alice.test" })).rejects.toMatchObject({ code: "FORBIDDEN", message: "MAIL_NOT_ENABLED" });
    await expect(alice.api.myMail.mailboxes.list({ domainId: 1 })).rejects.toMatchObject({ code: "FORBIDDEN", message: "MAIL_NOT_ENABLED" });
    await expect(alice.api.myMail.aliases.delete({ id: 1 })).rejects.toMatchObject({ code: "FORBIDDEN", message: "MAIL_NOT_ENABLED" });
    await expect((await h.anon()).myMail.quota()).rejects.toMatchObject({ code: "UNAUTHORIZED" });
    await expect(alice.api.mail.quotas.get({ userId: alice.id })).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(alice.api.mail.quotas.set({ userId: alice.id, enabled: true, maxDomains: 99, maxMailboxes: 99, maxAliases: 99, maxStorageMb: 99 })).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(alice.api.mail.domains.markVerified({ id: 1 })).rejects.toMatchObject({ code: "FORBIDDEN" });
  });

  it("admin zet, leest en wist de quota (activiteitenlog); enabled=false = geen mail", async () => {
    const o = await quota(alice);
    expect(o).toMatchObject({ enabled: true, source: "override", limits: { maxDomains: 2, maxMailboxes: 3, maxAliases: 2, maxStorageMb: 3072 }, plan: null, usage: { domains: 0, mailboxes: 0, aliases: 0, storageAllocatedMb: 0, storageUsedBytes: 0 }, mailHostname: "mail.panel.test" });
    expect(await admin.api.mail.quotas.get({ userId: alice.id })).toMatchObject({ source: "override", enabled: true });
    expect((await alice.api.myMail.quota())?.limits?.maxDomains).toBe(2);
    await quota(alice, { enabled: false });
    expect(await alice.api.myMail.quota()).toBeNull();
    await expect(alice.api.myMail.domains.list()).rejects.toMatchObject({ message: "MAIL_NOT_ENABLED" });
    expect(await admin.api.mail.quotas.clear({ userId: alice.id })).toMatchObject({ source: "none", limits: null, override: null });
    await quota(alice);
    await quota(bob);
    expect((await activity("admin.mail.quota.set")).length).toBe(4);
    expect(await activity("admin.mail.quota.clear")).toHaveLength(1);
    await expect(admin.api.mail.quotas.get({ userId: 999_999 })).rejects.toMatchObject({ code: "NOT_FOUND" });
  });

  it("zonder MAIL_HOSTNAME: ook met quota MAIL_NOT_ENABLED", async () => {
    process.env.MAIL_HOSTNAME = "";
    resetEnv();
    try {
      expect(await alice.api.myMail.quota()).toBeNull();
      await expect(alice.api.myMail.domains.list()).rejects.toMatchObject({ code: "FORBIDDEN", message: "MAIL_NOT_ENABLED" });
    } finally {
      process.env.MAIL_HOSTNAME = "mail.panel.test";
      resetEnv();
    }
  });
});

let aliceDomain = 0;
let aliceBox = 0;
let aliceAlias = 0;

describe("verboden en bezette domeinen", () => {
  it("panel-, node- en maildomein (en subdomeinen) en freemail → MAIL_DOMAIN_FORBIDDEN", async () => {
    for (const domain of ["panel.test", "shop.panel.test", "node1.test", "a.b.node1.test", "mail.panel.test", "x.mail.panel.test", "gmail.com", "mx.gmail.com", "outlook.com", "hotmail.com", "live.com", "yahoo.com", "icloud.com", "proton.me", "Proton.Me"]) {
      await expect(alice.api.myMail.domains.create({ domain }), domain).rejects.toMatchObject({ code: "BAD_REQUEST", message: "MAIL_DOMAIN_FORBIDDEN" });
    }
    await expect(alice.api.myMail.domains.create({ domain: "not a domain" })).rejects.toMatchObject({ code: "BAD_REQUEST" });
  });

  it("bestaat al (van de admin of van een andere klant) → MAIL_DOMAIN_TAKEN", async () => {
    await admin.api.mail.domains.create({ domain: "beheer.test", postmasterTo: "ops@example.com" });
    await expect(alice.api.myMail.domains.create({ domain: "beheer.test" })).rejects.toMatchObject({ code: "CONFLICT", message: "MAIL_DOMAIN_TAKEN" });
    await bob.api.myMail.domains.create({ domain: "bezet.test" });
    await expect(alice.api.myMail.domains.create({ domain: "Bezet.Test" })).rejects.toMatchObject({ code: "CONFLICT", message: "MAIL_DOMAIN_TAKEN" });
  });
});

describe("verificatie", () => {
  it("nieuw domein is ongeverifieerd: geen DKIM bij de daemon, geen mailboxen/aliassen/DNS-check, niet in de views", async () => {
    const d = await alice.api.myMail.domains.create({ domain: "Alice.Test", description: "Mijn domein" });
    aliceDomain = d.id;
    expect(d).toMatchObject({ domain: "alice.test", verifiedAt: null, ownerUserId: alice.id, owner: { id: alice.id, name: "alice" }, mailboxCount: 0, aliasCount: 0, dkim: { selector: "dkim" } });
    expect(fake.dkim.has("alice.test")).toBe(false);
    const r = await alice.api.myMail.domains.dnsRecords({ id: d.id });
    expect(r.cloudflare).toBeNull();
    expect(r.verification).toMatchObject({ name: "_bssg-verify.alice.test", status: "unchecked", checkedAt: null });
    expect(r.verification!.value).toMatch(/^bssg-verify=[A-Za-z0-9_-]{20,}$/);
    await expect(alice.api.myMail.mailboxes.create({ domainId: d.id, localPart: "info", password: PW })).rejects.toMatchObject({ code: "PRECONDITION_FAILED", message: "MAIL_DOMAIN_UNVERIFIED" });
    await expect(alice.api.myMail.aliases.create({ domainId: d.id, localPart: "x", goto: ["a@example.com"] })).rejects.toMatchObject({ message: "MAIL_DOMAIN_UNVERIFIED" });
    await expect(alice.api.myMail.domains.checkDns({ id: d.id })).rejects.toMatchObject({ message: "MAIL_DOMAIN_UNVERIFIED" });
    expect(await asReader(async (db) => (await db.execute(sql`select domain from mail.v_domains`)).map((x) => x.domain))).not.toContain("alice.test");
    expect(await activity("mail.domain.create")).toEqual(expect.arrayContaining([expect.objectContaining({ userId: alice.id })]));
  });

  it("verify: geen record → missing, verkeerd → wrong, juist → geverifieerd, DKIM naar de daemon, in v_domains", async () => {
    let r = await alice.api.myMail.domains.verify({ id: aliceDomain });
    expect(r.verification).toMatchObject({ status: "missing", actual: [] });
    expect(r.verification!.checkedAt).toBeInstanceOf(Date);
    const name = r.verification!.name;
    const value = r.verification!.value;
    txt[name] = ["bssg-verify=iemand-anders", "v=spf1 -all"];
    r = await alice.api.myMail.domains.verify({ id: aliceDomain });
    expect(r.verification).toMatchObject({ status: "wrong", actual: ["bssg-verify=iemand-anders", "v=spf1 -all"] });
    // Een ander kan het record van Alice niet gebruiken: het token hoort bij dit domein.
    expect((await alice.api.myMail.domains.get({ id: aliceDomain })).verifiedAt).toBeNull();
    txt[name] = ["v=spf1 -all", `  ${value}  `];
    r = await alice.api.myMail.domains.verify({ id: aliceDomain });
    expect(r.verification).toBeNull();
    expect(r.records.map((x) => x.id)).toContain("mx");
    expect((await alice.api.myMail.domains.get({ id: aliceDomain })).verifiedAt).toBeInstanceOf(Date);
    expect(fake.dkim.get("alice.test")).toBe("dkim");
    expect(await asReader(async (db) => (await db.execute(sql`select domain from mail.v_domains`)).map((x) => x.domain))).toContain("alice.test");
    const log = await activity("mail.domain.verify");
    expect(log.map((l) => (l.metadata as { verified: boolean }).verified)).toEqual([false, false, true]);
    // Nog een keer verifiëren doet niets meer (geen nieuwe logregel).
    await alice.api.myMail.domains.verify({ id: aliceDomain });
    expect(await activity("mail.domain.verify")).toHaveLength(3);
    // checkDns mag nu.
    expect((await alice.api.myMail.domains.checkDns({ id: aliceDomain })).domain).toBe("alice.test");
  });

  it("views tonen niets van ongeverifieerde domeinen, ook als er rijen in staan", async () => {
    const [d] = await getDb().select().from(schema.mailDomains).where(eq(schema.mailDomains.domain, "bezet.test"));
    // Direct in de database (de API weigert dit): een mailbox en aliassen in een ongeverifieerd domein.
    await getDb().insert(schema.mailMailboxes).values({ domainId: d!.id, localPart: "x", address: "x@bezet.test", passwordHash: "{ARGON2ID}$argon2id$x" });
    await getDb().insert(schema.mailAliases).values([
      { domainId: d!.id, address: "y@bezet.test", goto: "x@bezet.test" },
      { domainId: d!.id, address: "z@bezet.test", goto: "alice@alice.test" },
    ]);
    const seen = await asReader(async (db) => ({
      domains: (await db.execute(sql`select domain from mail.v_domains`)).map((x) => x.domain),
      mailboxes: (await db.execute(sql`select address from mail.v_mailboxes`)).map((x) => x.address),
      aliases: (await db.execute(sql`select address from mail.v_aliases`)).map((x) => x.address),
      senders: (await db.execute(sql`select sender, login from mail.v_senders`)).map((x) => `${x.sender}>${x.login}`),
    }));
    expect(seen.domains).not.toContain("bezet.test");
    expect(seen.mailboxes.filter((a) => String(a).endsWith("@bezet.test"))).toEqual([]);
    expect(seen.aliases.filter((a) => String(a).endsWith("@bezet.test"))).toEqual([]);
    expect(seen.senders.filter((a) => a.includes("bezet.test"))).toEqual([]);
    await getDb().delete(schema.mailMailboxes).where(eq(schema.mailMailboxes.address, "x@bezet.test"));
    await getDb().delete(schema.mailAliases).where(like(schema.mailAliases.address, "%@bezet.test"));
  });
});

describe("quota per soort", () => {
  it("mailboxen en opslag; de eerste mailbox krijgt postmaster@ en abuse@ (tellen niet mee)", async () => {
    const m = await alice.api.myMail.mailboxes.create({ domainId: aliceDomain, localPart: "alice", password: PW, quotaMb: 1024 });
    aliceBox = m.id;
    expect(m.address).toBe("alice@alice.test");
    const al = await alice.api.myMail.aliases.list({ domainId: aliceDomain });
    expect(al.map((a) => [a.address, a.goto])).toEqual([["abuse@alice.test", ["alice@alice.test"]], ["postmaster@alice.test", ["alice@alice.test"]]]);
    // Opslag: 3072 MB in totaal, 1024 gebruikt.
    await expect(alice.api.myMail.mailboxes.create({ domainId: aliceDomain, localPart: "groot", password: PW, quotaMb: 2049 })).rejects.toMatchObject({ code: "PRECONDITION_FAILED", message: "MAIL_QUOTA_STORAGE" });
    await alice.api.myMail.mailboxes.create({ domainId: aliceDomain, localPart: "info", password: PW, quotaMb: 1024 });
    await expect(alice.api.myMail.mailboxes.update({ id: aliceBox, quotaMb: 2049 })).rejects.toMatchObject({ message: "MAIL_QUOTA_STORAGE" });
    // Verlagen mag altijd; verhogen binnen de ruimte ook.
    expect((await alice.api.myMail.mailboxes.update({ id: aliceBox, quotaMb: 2048 })).quotaMb).toBe(2048);
    await expect(alice.api.myMail.mailboxes.create({ domainId: aliceDomain, localPart: "derde", password: PW, quotaMb: 1 })).rejects.toMatchObject({ message: "MAIL_QUOTA_STORAGE" });
    await alice.api.myMail.mailboxes.update({ id: aliceBox, quotaMb: 1024 });
    await alice.api.myMail.mailboxes.create({ domainId: aliceDomain, localPart: "derde", password: PW, quotaMb: 512 });
    await expect(alice.api.myMail.mailboxes.create({ domainId: aliceDomain, localPart: "vierde", password: PW, quotaMb: 1 })).rejects.toMatchObject({ message: "MAIL_QUOTA_MAILBOXES" });
    const q = (await alice.api.myMail.quota())!;
    expect(q.usage).toMatchObject({ domains: 1, mailboxes: 3, aliases: 0, storageAllocatedMb: 2560 });
  });

  it("aliassen (postmaster/abuse gratis), catch-all telt mee", async () => {
    const a = await alice.api.myMail.aliases.create({ domainId: aliceDomain, localPart: "hallo", goto: ["alice@alice.test"] });
    aliceAlias = a.id;
    await alice.api.myMail.aliases.create({ domainId: aliceDomain, localPart: null, goto: ["alice@alice.test"] });
    await expect(alice.api.myMail.aliases.create({ domainId: aliceDomain, localPart: "nog-een", goto: ["alice@alice.test"] })).rejects.toMatchObject({ code: "PRECONDITION_FAILED", message: "MAIL_QUOTA_ALIASES" });
    // Een eigen doel moet bestaan; een extern adres mag.
    await expect(alice.api.myMail.aliases.update({ id: aliceAlias, goto: ["niemand@alice.test"] })).rejects.toMatchObject({ message: "MAIL_INVALID_TARGET" });
    expect((await alice.api.myMail.aliases.update({ id: aliceAlias, goto: ["alice@alice.test", "ergens@example.com"] })).goto).toEqual(["alice@alice.test", "ergens@example.com"]);
    expect((await alice.api.myMail.quota())!.usage.aliases).toBe(2);
  });

  it("domeinen", async () => {
    await verifiedDomain(alice, "alice2.test");
    await expect(alice.api.myMail.domains.create({ domain: "alice3.test" })).rejects.toMatchObject({ code: "PRECONDITION_FAILED", message: "MAIL_QUOTA_DOMAINS" });
    const ds = await alice.api.myMail.domains.list();
    expect(ds.map((d) => d.domain)).toEqual(["alice.test", "alice2.test"]);
    // Verwijderen maakt weer ruimte; Maildirs en DKIM gaan bij de daemon weg.
    await alice.api.myMail.domains.delete({ id: ds[1]!.id });
    expect(fake.dkim.has("alice2.test")).toBe(false);
    expect((await alice.api.myMail.quota())!.usage.domains).toBe(1);
  });

  it("gelijktijdig: nooit boven de quota (lock per eigenaar)", async () => {
    await quota(carol, { maxDomains: 1, maxMailboxes: 2, maxStorageMb: 100_000 });
    const domains = await Promise.allSettled(["c1.test", "c2.test", "c3.test", "c4.test", "c5.test"].map((domain) => carol.api.myMail.domains.create({ domain })));
    expect(domains.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(domains.filter((r) => r.status === "rejected").map((r) => (r as PromiseRejectedResult).reason.message)).toEqual(Array(4).fill("MAIL_QUOTA_DOMAINS"));
    const d = (domains.find((r) => r.status === "fulfilled") as PromiseFulfilledResult<{ id: number; domain: string }>).value;
    const v = await carol.api.myMail.domains.dnsRecords({ id: d.id });
    txt[v.verification!.name] = [v.verification!.value];
    await carol.api.myMail.domains.verify({ id: d.id });
    const boxes = await Promise.allSettled(Array.from({ length: 6 }, (_, i) => carol.api.myMail.mailboxes.create({ domainId: d.id, localPart: `box${i}`, password: PW, quotaMb: 10 })));
    expect(boxes.filter((r) => r.status === "fulfilled")).toHaveLength(2);
    expect(new Set(boxes.filter((r) => r.status === "rejected").map((r) => (r as PromiseRejectedResult).reason.message))).toEqual(new Set(["MAIL_QUOTA_MAILBOXES"]));
    const [n] = await getDb().select({ n: sql<number>`count(*)::int` }).from(schema.mailMailboxes).where(eq(schema.mailMailboxes.domainId, d.id));
    expect(n!.n).toBe(2);
  });

  it("quota verlaagd onder het gebruik: niets verdwijnt, alleen groeien wordt geweigerd", async () => {
    await quota(alice, { maxMailboxes: 1, maxStorageMb: 100 });
    expect((await alice.api.myMail.mailboxes.list({ domainId: aliceDomain })).length).toBe(3);
    await expect(alice.api.myMail.mailboxes.update({ id: aliceBox, quotaMb: 1025 })).rejects.toMatchObject({ message: "MAIL_QUOTA_STORAGE" });
    expect((await alice.api.myMail.mailboxes.update({ id: aliceBox, quotaMb: 1000, name: "Alice" })).name).toBe("Alice");
    await quota(alice);
  });
});

describe("eigendom: B ziet en wijzigt nooit iets van A", () => {
  it("lijst, get, DNS, verify, delete met A's domein-id → NOT_FOUND", async () => {
    expect((await bob.api.myMail.domains.list()).map((d) => d.domain)).toEqual(["bezet.test"]);
    for (const call of [
      () => bob.api.myMail.domains.get({ id: aliceDomain }),
      () => bob.api.myMail.domains.dnsRecords({ id: aliceDomain }),
      () => bob.api.myMail.domains.checkDns({ id: aliceDomain }),
      () => bob.api.myMail.domains.verify({ id: aliceDomain }),
      () => bob.api.myMail.domains.delete({ id: aliceDomain }),
      () => bob.api.myMail.mailboxes.list({ domainId: aliceDomain }),
      () => bob.api.myMail.mailboxes.create({ domainId: aliceDomain, localPart: "bob", password: PW }),
      () => bob.api.myMail.aliases.list({ domainId: aliceDomain }),
      () => bob.api.myMail.aliases.create({ domainId: aliceDomain, localPart: "bob", goto: ["bob@example.com"] }),
    ]) await expect(call()).rejects.toMatchObject({ code: "NOT_FOUND", message: "MAIL_DOMAIN_NOT_FOUND" });
  });

  it("mailbox- en alias-id's van A → NOT_FOUND; A's gegevens blijven ongewijzigd", async () => {
    const before = await getDb().select().from(schema.mailMailboxes).where(eq(schema.mailMailboxes.id, aliceBox));
    for (const call of [
      () => bob.api.myMail.mailboxes.update({ id: aliceBox, quotaMb: 1, name: "gehackt", active: false }),
      () => bob.api.myMail.mailboxes.setPassword({ id: aliceBox, password: "bob-zijn-wachtwoord" }),
      () => bob.api.myMail.mailboxes.delete({ id: aliceBox }),
    ]) await expect(call()).rejects.toMatchObject({ code: "NOT_FOUND", message: "MAIL_MAILBOX_NOT_FOUND" });
    for (const call of [() => bob.api.myMail.aliases.update({ id: aliceAlias, goto: ["bob@example.com"] }), () => bob.api.myMail.aliases.delete({ id: aliceAlias })]) {
      await expect(call()).rejects.toMatchObject({ code: "NOT_FOUND", message: "MAIL_ALIAS_NOT_FOUND" });
    }
    expect(await getDb().select().from(schema.mailMailboxes).where(eq(schema.mailMailboxes.id, aliceBox))).toEqual(before);
    expect((await alice.api.myMail.aliases.list({ domainId: aliceDomain })).find((a) => a.id === aliceAlias)!.goto).toEqual(["alice@alice.test", "ergens@example.com"]);
    expect(fake.deletedData).not.toContain("alice@alice.test");
  });

  it("een alias van B naar een adres bij A geldt als extern (geen aftasten van A's adressen)", async () => {
    const d = await verifiedDomain(bob, "bob.test");
    await bob.api.myMail.mailboxes.create({ domainId: d.id, localPart: "bob", password: PW, quotaMb: 100 });
    // bestaat niet bij A, toch geen MAIL_INVALID_TARGET: B mag niet kunnen zien wat er bij A bestaat.
    expect((await bob.api.myMail.aliases.create({ domainId: d.id, localPart: "door", goto: ["bestaat-niet@alice.test"] })).goto).toEqual(["bestaat-niet@alice.test"]);
    // B kan niet versturen als een adres van A: v_senders geeft alleen eigen adressen.
    const senders = await asReader(async (db) => (await db.execute(sql`select sender from mail.v_senders where login = 'bob@bob.test'`)).map((x) => x.sender));
    expect(senders.every((s) => String(s).endsWith("@bob.test"))).toBe(true);
  });

  it("admin ziet alle domeinen met eigenaar en verificatie", async () => {
    const all = await admin.api.mail.domains.list();
    expect(all.find((d) => d.domain === "alice.test")).toMatchObject({ ownerUserId: alice.id, owner: { name: "alice" } });
    expect(all.find((d) => d.domain === "bezet.test")).toMatchObject({ verifiedAt: null, owner: { name: "bob" } });
    expect(all.find((d) => d.domain === "beheer.test")).toMatchObject({ owner: null });
    expect(all.find((d) => d.domain === "beheer.test")!.verifiedAt).toBeInstanceOf(Date);
  });
});

describe("admin en de quota van de eigenaar", () => {
  it("eigenaar wijzigen: moet passen in de quota van de nieuwe eigenaar", async () => {
    const d = (await admin.api.mail.domains.list()).find((x) => x.domain === "beheer.test")!;
    await admin.api.mail.mailboxes.create({ domainId: d.id, localPart: "ops", password: PW, quotaMb: 2048 });
    // Dave heeft geen quota.
    await expect(admin.api.mail.domains.update({ id: d.id, ownerUserId: dave.id })).rejects.toMatchObject({ code: "PRECONDITION_FAILED", message: "MAIL_QUOTA_DOMAINS" });
    await quota(dave, { maxDomains: 1, maxMailboxes: 1, maxStorageMb: 1000 });
    await expect(admin.api.mail.domains.update({ id: d.id, ownerUserId: dave.id })).rejects.toMatchObject({ message: "MAIL_QUOTA_STORAGE" });
    await quota(dave, { maxDomains: 1, maxMailboxes: 1, maxStorageMb: 4096 });
    const r = await admin.api.mail.domains.update({ id: d.id, ownerUserId: dave.id });
    expect(r).toMatchObject({ ownerUserId: dave.id, owner: { name: "dave" } });
    expect((await dave.api.myMail.domains.list()).map((x) => x.domain)).toEqual(["beheer.test"]);
    // Ook de admin blijft binnen de quota van de eigenaar.
    await expect(admin.api.mail.mailboxes.create({ domainId: d.id, localPart: "nog", password: PW, quotaMb: 1 })).rejects.toMatchObject({ message: "MAIL_QUOTA_MAILBOXES" });
    const log = await activity("admin.mail.domain.update");
    expect(log.at(-1)!.metadata).toMatchObject({ fromOwner: null, toOwner: dave.id });
    // Terug naar de beheerder: dan geen quota meer.
    await admin.api.mail.domains.update({ id: d.id, ownerUserId: null });
    expect(await dave.api.myMail.domains.list()).toEqual([]);
    await admin.api.mail.mailboxes.create({ domainId: d.id, localPart: "nog", password: PW, quotaMb: 1 });
    await expect(admin.api.mail.domains.update({ id: d.id, ownerUserId: 999_999 })).rejects.toMatchObject({ code: "NOT_FOUND" });
  });

  it("markVerified: ongeverifieerd domein handmatig actief, DKIM naar de daemon", async () => {
    const d = (await admin.api.mail.domains.list()).find((x) => x.domain === "bezet.test")!;
    expect(d.verifiedAt).toBeNull();
    const r = await admin.api.mail.domains.markVerified({ id: d.id });
    expect(r.verifiedAt).toBeInstanceOf(Date);
    expect(fake.dkim.get("bezet.test")).toBe("dkim");
    expect(await asReader(async (db) => (await db.execute(sql`select domain from mail.v_domains`)).map((x) => x.domain))).toContain("bezet.test");
    expect(await activity("admin.mail.domain.mark_verified")).toHaveLength(1);
    // Bob ziet hem nu als geverifieerd.
    expect((await bob.api.myMail.domains.get({ id: d.id })).verifiedAt).toBeInstanceOf(Date);
  });

  it("admin.quotas.get toont gebruik inclusief het werkelijke gebruik van de daemon", async () => {
    fake.quota.set("alice@alice.test", 5_000_000);
    fake.quota.set("info@alice.test", 1_000);
    const o = await admin.api.mail.quotas.get({ userId: alice.id });
    expect(o.usage).toMatchObject({ domains: 1, mailboxes: 3, aliases: 2, storageUsedBytes: 5_001_000 });
  });
});

describe("pakketten", () => {
  it("mail-limieten van lopende abonnementen tellen op; een eigen instelling gaat voor", async () => {
    const [tpl] = await getDb().select().from(schema.templates).where(eq(schema.templates.type, "web"));
    const base = { description: "", type: "web" as const, templateIds: [tpl!.id], ramMb: 256, cpuPct: 50, diskMb: 1024, allocations: 0 };
    const [p1] = await getDb().insert(schema.plans).values({ ...base, name: "Web + mail", mailDomains: 1, mailMailboxes: 5, mailAliases: 10, mailStorageMb: 2048 }).returning();
    const [p2] = await getDb().insert(schema.plans).values({ ...base, name: "Extra mail", mailDomains: 2, mailMailboxes: 5, mailAliases: 0, mailStorageMb: 1024 }).returning();
    const [p3] = await getDb().insert(schema.plans).values({ ...base, name: "Opgezegd", mailDomains: 10, mailMailboxes: 10, mailAliases: 10, mailStorageMb: 10_000 }).returning();
    await getDb().insert(schema.subscriptions).values([
      { userId: dave.id, planId: p1!.id, status: "active", free: true },
      { userId: dave.id, planId: p2!.id, status: "past_due" },
      { userId: dave.id, planId: p3!.id, status: "canceled" },
      { userId: dave.id, planId: p3!.id, status: "pending" },
    ]);
    // Dave heeft nog een eigen instelling (zie hierboven): die geldt.
    expect((await dave.api.myMail.quota())!.source).toBe("override");
    const o = await admin.api.mail.quotas.clear({ userId: dave.id });
    expect(o).toMatchObject({ source: "plan", enabled: true, override: null, plan: { maxDomains: 3, maxMailboxes: 10, maxAliases: 10, maxStorageMb: 3072 }, limits: { maxDomains: 3 } });
    expect((await dave.api.myMail.quota())!.limits).toEqual({ maxDomains: 3, maxMailboxes: 10, maxAliases: 10, maxStorageMb: 3072 });
    await dave.api.myMail.domains.create({ domain: "dave.test" });
    // Eigen instelling uit = geen mail, ook al heeft het pakket mail.
    await quota(dave, { enabled: false });
    expect(await dave.api.myMail.quota()).toBeNull();
    // Het pakket in de API (admin.plans) geeft de velden terug.
    const plans = await admin.api.admin.plans.list();
    expect(plans.find((p) => p.name === "Web + mail")).toMatchObject({ mailDomains: 1, mailMailboxes: 5, mailAliases: 10, mailStorageMb: 2048 });
  });
});

describe("opruimen en log", () => {
  it("ongeverifieerde domeinen ouder dan een week verdwijnen", async () => {
    await quota(bob, { maxDomains: 3 });
    const d = await bob.api.myMail.domains.create({ domain: "vergeten.test" });
    await getDb().update(schema.mailDomains).set({ createdAt: new Date(Date.now() - UNVERIFIED_TTL_MS - 60_000) }).where(eq(schema.mailDomains.id, d.id));
    expect(await purgeUnverifiedDomains()).toBe(1);
    expect(await getDb().select().from(schema.mailDomains).where(eq(schema.mailDomains.id, d.id))).toEqual([]);
    // dave.test is ook ongeverifieerd maar nog nieuw: blijft.
    expect((await getDb().select().from(schema.mailDomains).where(eq(schema.mailDomains.domain, "dave.test"))).length).toBe(1);
    expect((await activity("mail.domain.expired")).map((r) => r.userId)).toEqual([bob.id]);
  });

  it("alle klantmutaties staan in het activiteitenlog met de klant als gebruiker", async () => {
    const rows = await getDb().select().from(schema.activityLog).where(and(like(schema.activityLog.action, "mail.%"), eq(schema.activityLog.userId, alice.id)));
    const actions = new Set(rows.map((r) => r.action));
    for (const a of ["mail.domain.create", "mail.domain.verify", "mail.domain.check_dns", "mail.domain.delete", "mail.mailbox.create", "mail.mailbox.update", "mail.alias.create", "mail.alias.update"]) expect(actions, a).toContain(a);
  });
});

// ---------- migratie 0038 ----------

describe("migratie 0038 (verificatie)", () => {
  it("bestaande domeinen gelden na de migratie als geverifieerd en blijven in de views", async () => {
    await getDb().execute(sql.raw("create database mig0038"));
    const url = h.env.DATABASE_URL!.replace(/\/panel$/, "/mig0038");
    const src = fileURLToPath(new URL("../../../../packages/db/migrations", import.meta.url));
    const dir = mkdtempSync(join(tmpdir(), "panel-mig-"));
    const db = createDb(url);
    try {
      // Alles tot en met 0037.
      cpSync(src, dir, { recursive: true });
      const journalPath = join(dir, "meta", "_journal.json");
      const journal = JSON.parse(readFileSync(journalPath, "utf8")) as { entries: Array<{ idx: number; tag: string }> };
      const later = journal.entries.filter((e) => e.idx >= 38);
      writeFileSync(journalPath, JSON.stringify({ ...journal, entries: journal.entries.filter((e) => e.idx < 38) }));
      for (const f of readdirSync(dir)) if (later.some((e) => f === `${e.tag}.sql`)) rmSync(join(dir, f));
      await migrate(db, { migrationsFolder: dir });
      await db.execute(sql`insert into mail.domains (domain) values ('oud.test')`);
      expect((await db.execute(sql`select domain from mail.v_domains`)).map((r) => r.domain)).toEqual(["oud.test"]);
      // Nu de rest (0038).
      await migrate(db, { migrationsFolder: src });
      const [row] = await db.execute(sql`select verified_at, created_at from mail.domains where domain = 'oud.test'`);
      expect(row!.verified_at).not.toBeNull();
      expect(new Date(String(row!.verified_at)).getTime()).toBe(new Date(String(row!.created_at)).getTime());
      expect((await db.execute(sql`select domain from mail.v_domains`)).map((r) => r.domain)).toEqual(["oud.test"]);
      await db.execute(sql`insert into mail.domains (domain) values ('nieuw.test')`);
      expect((await db.execute(sql`select domain from mail.v_domains`)).map((r) => r.domain)).toEqual(["oud.test"]);
      const [cols] = await db.execute(sql`select count(*)::int as n from information_schema.columns where table_name = 'plans' and column_name like 'mail_%'`);
      expect(cols!.n).toBe(6); // mail_domains, _mailboxes, _aliases, _storage_mb (0038) + mail_send_limit_hour/_day (0053)
    } finally {
      await (db as unknown as { $client: { end: () => Promise<void> } }).$client.end();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
