/** Naamswijziging BSSG Panel -> Harbor Panel: standaardnaam en MOTD-tekst van bestaande installaties (ensureSettingDefaults). */
import { inArray } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { getDb, schema } from "./db";
import { DEFAULT_PROMO } from "./sleep-motd";
import { ensureSettingDefaults, getSettings, LEGACY_DEFAULT_PROMO } from "./settings";
import { useHarness } from "./test/harness";

useHarness();

const KEYS = ["panel_name", "sleep_motd_promo", "rebrand_harbor"];
const setRaw = async (key: string, value: unknown) => getDb().insert(schema.settings).values({ key, value }).onConflictDoUpdate({ target: schema.settings.key, set: { value } });
const reset = async (name: string | null, promo: string | null) => {
  await getDb().delete(schema.settings).where(inArray(schema.settings.key, KEYS));
  if (name !== null) await setRaw("panel_name", name);
  if (promo !== null) await setRaw("sleep_motd_promo", promo);
};

describe("rebrand naar Harbor Panel", () => {
  it("nieuwe installatie: Harbor Panel en de nieuwe MOTD-tekst", async () => {
    await reset(null, null);
    await ensureSettingDefaults();
    const s = await getSettings();
    expect(s.panelName).toBe("Harbor Panel");
    expect(s.sleepMotd.promo).toBe(DEFAULT_PROMO);
    expect(DEFAULT_PROMO).toContain("Harbor Panel");
  });

  it.each(["Panel", "BSSG Panel"])("oude standaardnaam %s wordt Harbor Panel, de oude MOTD-tekst de nieuwe", async (old) => {
    await reset(old, LEGACY_DEFAULT_PROMO);
    await ensureSettingDefaults();
    const s = await getSettings();
    expect(s.panelName).toBe("Harbor Panel");
    expect(s.sleepMotd.promo).toBe(DEFAULT_PROMO);
  });

  it("een zelfgekozen naam en tekst blijven", async () => {
    await reset("Blokgenoten Panel", "&aWelkom bij &lBlokgenoten");
    await ensureSettingDefaults();
    const s = await getSettings();
    expect(s.panelName).toBe("Blokgenoten Panel");
    expect(s.sleepMotd.promo).toBe("&aWelkom bij &lBlokgenoten");
  });

  it("één keer: kiest de admin daarna bewust 'Panel', dan blijft dat na een herstart", async () => {
    await reset("BSSG Panel", null);
    await ensureSettingDefaults();
    expect((await getSettings()).panelName).toBe("Harbor Panel");
    await setRaw("panel_name", "Panel");
    await ensureSettingDefaults();
    expect((await getSettings()).panelName).toBe("Panel");
  });
});
