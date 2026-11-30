import { describe, expect, it } from "vitest";
import { DEFAULT_LIMITS_BY_TYPE, defaultLimitsFor, withRecommended } from "./default-limits";
import { DefaultLimitsByType, SettingsUpdate } from "./schemas";

const by = { game: { cpuPct: 200, ramMb: 2048, swapMb: 0, diskMb: 10_240 }, web: { cpuPct: 50, ramMb: 512, swapMb: 0, diskMb: 5_120 } };

describe("standaardlimieten per type", () => {
  it("kiest de set van het type", () => {
    expect(defaultLimitsFor(by, "web")).toEqual(by.web);
    expect(defaultLimitsFor(by, "game")).toEqual(by.game);
    expect(defaultLimitsFor(null, "web")).toEqual(DEFAULT_LIMITS_BY_TYPE.web);
  });

  it("recommended wint alleen als hij hoger is en binnen de grens valt", () => {
    expect(withRecommended(by.web, { ramMb: 1024, diskMb: 2048 })).toEqual({ ...by.web, ramMb: 1024 }); // schijf lager: standaard blijft
    expect(withRecommended(by.game, { ramMb: 4096, diskMb: null })).toEqual({ ...by.game, ramMb: 4096 });
    expect(withRecommended(by.game, { ramMb: 4096, diskMb: 20_000 }, { ramMb: 3000, diskMb: 50_000 })).toEqual({ ...by.game, diskMb: 20_000 }); // RAM past niet
    expect(withRecommended(by.game, { ramMb: 4096, diskMb: null }, { ramMb: 0 })).toEqual({ ...by.game, ramMb: 4096 }); // 0 = geen grens
    expect(withRecommended(by.game, null)).toEqual(by.game);
  });

  it("de websitestandaard van een nieuwe installatie is geldig en lager dan die van games", () => {
    const w = DEFAULT_LIMITS_BY_TYPE.web;
    const g = DEFAULT_LIMITS_BY_TYPE.game;
    expect(DefaultLimitsByType.parse(DEFAULT_LIMITS_BY_TYPE)).toEqual(DEFAULT_LIMITS_BY_TYPE);
    expect(w.ramMb < g.ramMb && w.cpuPct < g.cpuPct && w.diskMb < g.diskMb).toBe(true);
  });

  it("update-invoer: het oude veld en één set per type mogen los", () => {
    expect(SettingsUpdate.parse({ defaultLimits: by.game })).toEqual({ defaultLimits: by.game });
    expect(SettingsUpdate.parse({ defaultLimitsByType: { web: by.web } })).toEqual({ defaultLimitsByType: { web: by.web } });
    expect(SettingsUpdate.safeParse({ defaultLimitsByType: { web: { ...by.web, ramMb: 10 } } }).success).toBe(false);
  });
});
