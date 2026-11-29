import { eq } from "drizzle-orm";
import { beforeAll, describe, expect, it } from "vitest";
import { getDb, schema } from "./db";
import { MINUTE, QUARTER } from "./stats-history";
import { resetUsageTick, usageTick } from "./usage";
import { OWNER, useHarness, type TestUser } from "./test/harness";

const h = useHarness();
let admin: TestUser, alice: TestUser, bob: TestUser, sub: TestUser;
let game = "", site = "", other = "";
const ids: Record<string, number> = {};
const MB = 1024 * 1024;

beforeAll(async () => {
  admin = await h.user({ discordId: OWNER, name: "eigenaar", admin: true, totp: true });
  alice = await h.user({ discordId: "250000000000000001", name: "alice" });
  bob = await h.user({ discordId: "250000000000000002", name: "bob" });
  sub = await h.user({ discordId: "250000000000000003", name: "sub" });
  const mk = async (name: string, ownerId: number, tpl: string, port?: number) =>
    (
      await admin.api.admin.servers.create({
        name, ownerId, nodeId: h.localNodeId, templateId: await h.templateId(tpl),
        limits: { cpuPct: 100, ramMb: 1024, swapMb: 0, diskMb: 2048 }, allocationIds: port ? [await h.allocation(port)] : [], variables: {}, startOnInstall: false,
      })
    ).uuid;
  game = await mk("Zoek Survival", alice.id, "testgame", 25801);
  site = await mk("Zoek Webshop", alice.id, "testweb");
  other = await mk("Zoek Bob", bob.id, "testgame", 25802);
  for (const r of await getDb().select({ id: schema.servers.id, uuid: schema.servers.uuid }).from(schema.servers)) ids[r.uuid] = r.id;
  await getDb().insert(schema.subusers).values({ serverId: ids[other]!, userId: sub.id, permissions: ["console.read"] });
  await getDb().insert(schema.domains).values({ serverId: ids[site]!, hostname: "zoekshop.test", protocol: "http" });
});

describe("search.global", () => {
  it("alleen eigen/gedeelde servers, met rechten; websites apart; domeinen", async () => {
    const r = await alice.api.search.global({ q: "zoek" });
    const mine = r.hits.filter((x) => x.kind === "server" || x.kind === "website");
    expect(mine.map((x) => [x.kind, x.title]).sort()).toEqual([["server", "Zoek Survival"], ["website", "Zoek Webshop"]]);
    expect(mine.find((x) => x.kind === "server")!.permissions).toContain("power");
    expect(r.hits.filter((x) => x.kind === "domain").map((x) => x.title)).toEqual(["zoekshop.test"]);
    expect(r.hits.some((x) => x.kind === "user")).toBe(false);
    // Op domein vinden we de site ook.
    expect((await alice.api.search.global({ q: "zoekshop" })).hits.map((x) => x.kind).sort()).toEqual(["domain", "website"]);
  });

  it("subuser ziet de gedeelde server met alleen zijn rechten; vreemden niets", async () => {
    const r = await sub.api.search.global({ q: "bob" });
    expect(r.hits.map((x) => x.title)).toEqual(["Zoek Bob"]);
    expect(r.hits[0]!.permissions).toEqual(["console.read"]);
    expect((await bob.api.search.global({ q: "survival" })).hits).toEqual([]);
    expect((await bob.api.search.global({ q: "zoekshop" })).hits).toEqual([]);
  });

  it("admin vindt alle servers en gebruikers; jokers worden letterlijk genomen", async () => {
    const r = await admin.api.search.global({ q: "zoek", limit: 10 });
    expect(r.hits.filter((x) => x.kind === "server").map((x) => x.title).sort()).toEqual(["Zoek Bob", "Zoek Survival"]);
    expect((await admin.api.search.global({ q: "alic" })).hits.find((x) => x.kind === "user")).toMatchObject({ title: "alice", href: `/admin/users/${alice.id}` });
    expect((await admin.api.search.global({ q: "%" })).hits).toEqual([]);
    // Op uuid-prefix.
    expect((await alice.api.search.global({ q: game.slice(0, 8) })).hits.map((x) => x.id)).toEqual([game]);
  });
});

describe("verbruik", () => {
  beforeAll(async () => {
    const now = Date.now();
    const rows: (typeof schema.serverStats.$inferInsert)[] = [];
    // Twee uur metingen (1 min) voor beide servers van alice; bob één server.
    for (let i = 1; i <= 120; i++) {
      const bucket = new Date(Math.floor((now - i * 60_000) / 60_000) * 60_000);
      for (const [u, cpu, mem] of [[game, 50, 400], [site, 10, 100], [other, 5, 50]] as const)
        rows.push({ serverId: ids[u]!, resolution: MINUTE, bucket, samples: 1, cpuPct: cpu, cpuMaxPct: cpu * 2, memoryBytes: mem * MB, memoryMaxBytes: mem * MB, diskBytes: 300 * MB, rxBytesPerSec: null, txBytesPerSec: null });
    }
    await getDb().insert(schema.serverStats).values(rows);
    await getDb().insert(schema.serverStats).values({ serverId: ids[game]!, resolution: QUARTER, bucket: new Date(Math.floor(now / 900_000) * 900_000 - 900_000), samples: 15, cpuPct: 50, cpuMaxPct: 100, memoryBytes: 400 * MB, memoryMaxBytes: 400 * MB, diskBytes: 300 * MB, rxBytesPerSec: null, txBytesPerSec: null });
    await getDb().insert(schema.backups).values([
      { serverId: ids[game]!, name: "vol", s3Key: "a", status: "completed", sizeBytes: 100 * MB },
      { serverId: ids[game]!, name: "incr", s3Key: "b", status: "completed", sizeBytes: 900 * MB, addedBytes: 10 * MB, kind: "incremental" },
      { serverId: ids[game]!, name: "kapot", s3Key: "c", status: "failed", sizeBytes: 999 * MB },
      { serverId: ids[other]!, name: "bob", s3Key: "d", status: "completed", sizeBytes: 5 * MB },
    ]);
  });

  it("usage.mine: alleen eigen servers, opgeteld per stap, backupopslag (incrementeel = toegevoegd)", async () => {
    const r = await alice.api.usage.mine({ range: "24h" });
    expect(r.user.id).toBe(alice.id);
    expect(r.servers.map((x) => x.name).sort()).toEqual(["Zoek Survival", "Zoek Webshop"]);
    const g = r.servers.find((x) => x.uuid === game)!;
    expect(g.cpuAvgPct).toBeCloseTo(50);
    expect(g.cpuMaxPct).toBe(100);
    expect(g.backupBytes).toBe(110 * MB);
    expect(g.backupCount).toBe(2);
    expect(r.totals.cpuAvgPct).toBeCloseTo(60);
    expect(r.totals.memoryAvgBytes).toBe(500 * MB);
    expect(r.totals.backupBytes).toBe(110 * MB);
    expect(r.totals.memoryLimitBytes).toBe(2048 * MB);
    const filled = r.points.filter((p) => p.cpuPct !== null);
    expect(filled.length).toBeGreaterThan(2);
    expect(filled.at(-2)!.cpuPct).toBeCloseTo(60);
    expect(r.points).toHaveLength(48);
    expect(r.backupPoints.at(-1)!.bytes).toBe(110 * MB);
    // Subuser-servers tellen niet mee.
    expect((await sub.api.usage.mine({ range: "24h" })).servers).toEqual([]);
  });

  it("dagelijkse momentopname voor de backuptrend", async () => {
    resetUsageTick();
    await usageTick(new Date());
    const rows = await getDb().select().from(schema.usageDaily).where(eq(schema.usageDaily.userId, alice.id));
    expect(rows.map((x) => x.backupBytes)).toEqual([110 * MB]);
    const r = await alice.api.usage.mine({ range: "7d" });
    expect(r.backupPoints).toHaveLength(1); // vandaag (live) vervangt de opgeslagen rij van vandaag
  });

  it("admin.usage: lijst gesorteerd, zoeken, detail; niet-admins geweigerd", async () => {
    const list = await admin.api.admin.usage.users({ range: "24h", sort: "cpu" });
    expect(list.items.map((x) => x.user.name)).toEqual(["alice", "bob"]);
    expect(list.items[0]!.servers).toBe(2);
    expect(list.items[0]!.cpuAvgPct).toBeCloseTo(60);
    const byBackup = await admin.api.admin.usage.users({ range: "24h", sort: "backup", limit: 1 });
    expect(byBackup.items.map((x) => x.user.name)).toEqual(["alice"]);
    expect(byBackup.nextCursor).toBe("1");
    expect((await admin.api.admin.usage.users({ range: "24h", sort: "backup", limit: 1, cursor: "1" })).items.map((x) => x.user.name)).toEqual(["bob"]);
    expect((await admin.api.admin.usage.users({ range: "24h", sort: "disk", search: "bo" })).items.map((x) => x.user.name)).toEqual(["bob"]);
    expect((await admin.api.admin.usage.user({ userId: bob.id, range: "24h" })).totals.backupBytes).toBe(5 * MB);
    await expect(admin.api.admin.usage.user({ userId: 999_999, range: "24h" })).rejects.toThrow(/USER_NOT_FOUND/);
    await expect(alice.api.admin.usage.users({ range: "24h", sort: "cpu" })).rejects.toThrow(/NOT_ADMIN/);
  });
});
