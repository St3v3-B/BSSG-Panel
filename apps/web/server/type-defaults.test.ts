/** Standaardlimieten per servertype (game / web): instellingen, overgang van één set, aanmaken, rangorde met recommended. */
import { GAME_DEFAULT_LIMITS, parseTemplate, WEB_DEFAULT_LIMITS } from "@panel/api";
import { eq, inArray } from "drizzle-orm";
import { beforeAll, describe, expect, it } from "vitest";
import { getDb, schema } from "./db";
import { ensureSettingDefaults, getSettings } from "./settings";
import { GAME_TEMPLATE, OWNER, useHarness, type TestUser } from "./test/harness";
import { upsertTemplate } from "./templates";

const h = useHarness();
let admin: TestUser, player: TestUser;
let gameId = 0, webId = 0, recId = 0;

/** Gametemplate met recommended: RAM hoger dan de standaard, schijf lager. */
const REC = GAME_TEMPLATE.replace("slug: testgame", "slug: testrec").replace("name: Testspel", "name: Aanbevolen").replace("install:\n", "recommended:\n  memory_mb: 6144\n  disk_mb: 1024\ninstall:\n");

const keys = ["default_limits", "default_limits_web"];
const rows = async () => Object.fromEntries((await getDb().select().from(schema.settings).where(inArray(schema.settings.key, keys))).map((r) => [r.key, r.value]));
const setRaw = async (key: string, value: unknown) => getDb().insert(schema.settings).values({ key, value }).onConflictDoUpdate({ target: schema.settings.key, set: { value } });
const limitsOf = async (uuid: string) => {
  const [s] = await getDb().select().from(schema.servers).where(eq(schema.servers.uuid, uuid));
  return { cpuPct: s!.cpuPct, ramMb: s!.ramMb, swapMb: s!.swapMb, diskMb: s!.diskMb };
};

beforeAll(async () => {
  admin = await h.user({ discordId: OWNER, name: "eigenaar", admin: true, totp: true });
  player = await h.user({ discordId: "240000000000000001", name: "speler" });
  const r = parseTemplate(REC);
  if (!r.ok) throw new Error(r.errors.join(";"));
  await upsertTemplate(r.spec, REC);
  gameId = await h.templateId("testgame");
  webId = await h.templateId("testweb");
  recId = await h.templateId("testrec");
});

describe("instellingen: van één set naar game + web", () => {
  it("nieuwe installatie: games de oude standaard, websites de lagere", async () => {
    await getDb().delete(schema.settings).where(inArray(schema.settings.key, keys));
    await ensureSettingDefaults();
    expect(await rows()).toEqual({ default_limits: GAME_DEFAULT_LIMITS, default_limits_web: WEB_DEFAULT_LIMITS });
    expect((await getSettings()).defaultLimitsByType).toEqual({ game: GAME_DEFAULT_LIMITS, web: WEB_DEFAULT_LIMITS });
  });

  it("bestaande installatie: websites beginnen met de huidige standaard (lezen en bij de start)", async () => {
    const old = { cpuPct: 300, ramMb: 3072, swapMb: 256, diskMb: 15_000 };
    await getDb().delete(schema.settings).where(inArray(schema.settings.key, keys));
    await setRaw("default_limits", old);
    // vóór de start (alleen lezen): de websitestandaard valt terug op de huidige
    expect((await getSettings()).defaultLimitsByType).toEqual({ game: old, web: old });
    // bij de start: een kopie, ook later als de gamestandaard verandert
    await ensureSettingDefaults();
    expect(await rows()).toEqual({ default_limits: old, default_limits_web: old });
    await ensureSettingDefaults(); // idempotent
    expect(await rows()).toEqual({ default_limits: old, default_limits_web: old });
    const s = await getSettings();
    expect(s.defaultLimits).toEqual(old);
    expect(s.defaultLimitsByType).toEqual({ game: old, web: old });
  });

  it("update: per type, het oude veld als alias voor game, dezelfde validatie", async () => {
    const game = { cpuPct: 200, ramMb: 4096, swapMb: 0, diskMb: 20_000 };
    const web = { cpuPct: 50, ramMb: 512, swapMb: -1, diskMb: 5120 };
    let s = await admin.api.admin.settings.update({ defaultLimitsByType: { game, web } });
    expect(s.defaultLimitsByType).toEqual({ game, web });
    expect(s.defaultLimits).toEqual(game);
    // oud veld (API-clients van vóór de splitsing): zet alleen games
    const legacy = { cpuPct: 150, ramMb: 3000, swapMb: 0, diskMb: 9000 };
    s = await admin.api.admin.settings.update({ defaultLimits: legacy });
    expect(s.defaultLimitsByType).toEqual({ game: legacy, web });
    expect(s.defaultLimits).toEqual(legacy);
    // alleen websites
    const web2 = { ...web, ramMb: 768 };
    s = await admin.api.admin.settings.update({ defaultLimitsByType: { web: web2 } });
    expect(s.defaultLimitsByType).toEqual({ game: legacy, web: web2 });
    // beide meegestuurd: de nieuwe naam wint
    s = await admin.api.admin.settings.update({ defaultLimits: legacy, defaultLimitsByType: { game } });
    expect(s.defaultLimitsByType.game).toEqual(game);
    await expect(admin.api.admin.settings.update({ defaultLimitsByType: { web: { ...web, ramMb: 32 } } })).rejects.toThrow();
    await expect(admin.api.admin.settings.update({ defaultLimitsByType: { game: { ...game, cpuPct: -1 } } })).rejects.toThrow();
    await expect(player.api.admin.settings.update({ defaultLimitsByType: { web } })).rejects.toThrow(/NOT_ADMIN/);
    const log = await admin.api.admin.activity.search({ action: "admin.settings.update" });
    expect(log.items[0]!.metadata).toMatchObject({ fields: ["default_limits"] });
  });
});

describe("admin.servers.create zonder limieten: de standaard van het template-type", () => {
  const game = { cpuPct: 200, ramMb: 4096, swapMb: 0, diskMb: 20_000 };
  const web = { cpuPct: 50, ramMb: 512, swapMb: 0, diskMb: 5120 };
  beforeAll(async () => {
    await admin.api.admin.settings.update({ defaultLimitsByType: { game, web } });
  });

  it("website krijgt de websitestandaard", async () => {
    const d = await admin.api.admin.servers.create({ name: "Site", ownerId: player.id, nodeId: h.localNodeId, templateId: webId, allocationIds: [], startOnInstall: false });
    expect(await limitsOf(d.uuid)).toEqual(web);
    expect(d.limits).toEqual(web);
  });

  it("gameserver krijgt de gamestandaard; meegegeven limieten winnen", async () => {
    const d = await admin.api.admin.servers.create({ name: "Spel", ownerId: player.id, nodeId: h.localNodeId, templateId: gameId, allocationIds: [await h.allocation(34001)], variables: {}, startOnInstall: false });
    expect(await limitsOf(d.uuid)).toEqual(game);
    const own = { cpuPct: 100, ramMb: 1024, swapMb: 0, diskMb: 2048 };
    const e = await admin.api.admin.servers.create({ name: "Eigen", ownerId: player.id, nodeId: h.localNodeId, templateId: recId, limits: own, allocationIds: [await h.allocation(34002)], startOnInstall: false });
    expect(await limitsOf(e.uuid)).toEqual(own);
  });

  it("recommended wint als hij hoger is en op de node past", async () => {
    const d = await admin.api.admin.servers.create({ name: "Aanbevolen", ownerId: player.id, nodeId: h.localNodeId, templateId: recId, allocationIds: [await h.allocation(34003)], startOnInstall: false });
    // RAM 6144 > 4096: recommended; schijf 1024 < 20000: standaard
    expect(await limitsOf(d.uuid)).toEqual({ ...game, ramMb: 6144 });
    const spec = h.daemon.last("POST", "/api/servers")?.body as { limits?: { memory_mb?: number } } | undefined;
    expect(JSON.stringify(spec)).toContain("6144");
    // past niet op de node: de standaard blijft
    const [n] = await getDb().select().from(schema.nodes).where(eq(schema.nodes.id, h.localNodeId));
    await getDb().update(schema.nodes).set({ maxRamMb: 5000 }).where(eq(schema.nodes.id, h.localNodeId));
    try {
      const e = await admin.api.admin.servers.create({ name: "Te groot", ownerId: player.id, nodeId: h.localNodeId, templateId: recId, allocationIds: [await h.allocation(34004)], startOnInstall: false });
      expect(await limitsOf(e.uuid)).toEqual(game);
    } finally {
      await getDb().update(schema.nodes).set({ maxRamMb: n!.maxRamMb }).where(eq(schema.nodes.id, h.localNodeId));
    }
  });
});
