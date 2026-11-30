/**
 * Versie en label van het draaiende panel. install.sh (en release.yml) bakken ze in de image: PANEL_VERSION uit VERSION.md
 * en PANEL_STAGE uit het bestand STAGE in de root van de repo (bv. "beta"). Het label zet je uit door STAGE leeg te maken
 * of weg te halen; de versievergelijking en de updatelogica kijken er nooit naar.
 */
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";

const VERSION_RE = /^\d+\.\d+\.\d+$/;
const STAGE_RE = /^[a-z][a-z0-9.-]{0,15}$/;

/** Versie uit VERSION.md die install.sh in de image bakt (PANEL_VERSION); null = onbekend. */
export function runningRelease(): string | null {
  const v = process.env.PANEL_VERSION?.trim();
  return v && VERSION_RE.test(v) ? v : null;
}

/** Het label uit de inhoud van STAGE: de eerste regel met alleen een woord in kleine letters (zelfde regel als install.sh). */
export function parseStage(text: string): string | null {
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (STAGE_RE.test(line)) return line;
  }
  return null;
}

/** STAGE in de repo boven de werkmap (ontwikkelcheckout, tests); null als er geen is. */
function stageFromCheckout(): string | null {
  let dir = process.cwd();
  for (let i = 0; i < 5; i++) {
    const f = join(dir, "STAGE");
    if (existsSync(join(dir, "VERSION.md")) && existsSync(f)) {
      try {
        return parseStage(readFileSync(f, "utf8"));
      } catch {
        return null;
      }
    }
    const up = dirname(dir);
    if (up === dir) break;
    dir = up;
  }
  return null;
}

let checkoutStage: string | null | undefined;
/** Label naast de versie: PANEL_STAGE (ingebakken; leeg = geen label), anders STAGE uit de checkout. */
export function runningStage(): string | null {
  const env = process.env.PANEL_STAGE;
  if (env !== undefined) return parseStage(env);
  if (checkoutStage === undefined) checkoutStage = stageFromCheckout();
  return checkoutStage;
}

/** Alleen tests. */
export const resetStageCache = () => void (checkoutStage = undefined);

/** User-Agent voor uitgaande verzoeken: `harbor-panel/<versie>[-<label>]`, of `harbor-panel/dev` zonder versie. */
export function userAgent(): string {
  const v = runningRelease();
  const s = runningStage();
  return `harbor-panel/${v ?? "dev"}${s ? `-${s}` : ""} (+https://github.com/harbor-panel/Harbor-Panel)`;
}
