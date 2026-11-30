/** Versielabel (STAGE / PANEL_STAGE), productlabel en User-Agent. */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { productVersionLabel } from "@panel/api";
import { afterEach, describe, expect, it } from "vitest";
import { parseStage, resetStageCache, runningRelease, runningStage, userAgent } from "./release-info";
import { compareVersions } from "./updates";

const env = { ...process.env };
afterEach(() => {
  process.env = { ...env };
  resetStageCache();
});
const ROOT = fileURLToPath(new URL("../../..", import.meta.url));

describe("label naast de versie", () => {
  it("parseStage: eerste regel met één woord in kleine letters; commentaar en lege regels tellen niet", () => {
    expect(parseStage("beta\n")).toBe("beta");
    expect(parseStage("# Label naast de versie (leeg = geen)\n\nbeta\n")).toBe("beta");
    expect(parseStage("  rc.1  ")).toBe("rc.1");
    expect(parseStage("")).toBeNull();
    expect(parseStage("# alleen commentaar\n")).toBeNull();
    expect(parseStage("Beta")).toBeNull();
    expect(parseStage("beta version")).toBeNull();
    expect(parseStage("<script>")).toBeNull();
  });

  it("het bestand STAGE in de repo heeft een geldig label (en install.sh leest hetzelfde)", () => {
    const text = readFileSync(join(ROOT, "STAGE"), "utf8");
    const label = parseStage(text);
    expect(label).toBe("beta");
    // install.sh en release.yml gebruiken dezelfde regel (sed); hier de regex van die sed.
    const sed = text.split("\n").map((l) => /^\s*([a-z][a-z0-9.-]{0,15})\s*$/.exec(l)?.[1]).find(Boolean);
    expect(sed).toBe(label);
  });

  it("VERSION.md blijft alleen cijfers: het label staat er niet in", () => {
    const v = readFileSync(join(ROOT, "VERSION.md"), "utf8");
    const nums = v.split("\n").filter((l) => /^\s*v?\d+\.\d+\.\d+\s*$/.test(l));
    expect(nums).toHaveLength(1);
    expect(v).not.toMatch(/^\s*\d+\.\d+\.\d+[-+ ]?[a-z]/m);
  });

  it("PANEL_STAGE (ingebakken) wint; leeg = geen label", () => {
    process.env.PANEL_STAGE = "beta";
    expect(runningStage()).toBe("beta");
    process.env.PANEL_STAGE = "";
    expect(runningStage()).toBeNull();
    process.env.PANEL_STAGE = "Beta!";
    expect(runningStage()).toBeNull();
  });

  it("zonder PANEL_STAGE: STAGE uit de checkout", () => {
    delete process.env.PANEL_STAGE;
    expect(runningStage()).toBe("beta");
  });

  it("de versievergelijking kijkt niet naar het label", () => {
    process.env.PANEL_VERSION = "0.9.0";
    process.env.PANEL_STAGE = "beta";
    expect(runningRelease()).toBe("0.9.0");
    expect(compareVersions("0.9.0", "0.8.0")).toBe(1);
    expect(compareVersions("0.9.0", "0.9.0")).toBe(0);
  });
});

describe("weergave en User-Agent", () => {
  it("productVersionLabel", () => {
    expect(productVersionLabel("0.9.0", "beta")).toBe("Harbor Panel 0.9.0 beta");
    expect(productVersionLabel("0.9.0", null)).toBe("Harbor Panel 0.9.0");
    expect(productVersionLabel(null, "beta")).toBe("Harbor Panel beta");
    expect(productVersionLabel(null, null)).toBe("Harbor Panel");
  });

  it("User-Agent met versie en label", () => {
    process.env.PANEL_VERSION = "0.9.0";
    process.env.PANEL_STAGE = "beta";
    expect(userAgent()).toBe("harbor-panel/0.9.0-beta (+https://github.com/harbor-panel/Harbor-Panel)");
    process.env.PANEL_STAGE = "";
    expect(userAgent()).toBe("harbor-panel/0.9.0 (+https://github.com/harbor-panel/Harbor-Panel)");
    delete process.env.PANEL_VERSION;
    expect(userAgent()).toMatch(/^harbor-panel\/dev /);
  });
});
