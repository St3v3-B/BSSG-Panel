/**
 * Functies aan/uit (setting `features`). Eén centrale tabel bepaalt welke procedures bij welke functie horen;
 * server/setup/guard.ts dwingt dat af voor elke procedure. Wat niet aan een pad te zien is (soort server bij het
 * aanmaken), controleert `assertServerTypeEnabled`.
 */
import { FEATURE_KEYS, type FeatureFlags, type FeatureKey } from "@panel/api";
import { TRPCError } from "@trpc/server";
import { readSetting, writeSetting } from "./store";

export const FEATURES_KEY = "features";

/** Zonder opgeslagen waarde staat alles aan (bestaande installaties houden alles); de wizard stelt mail standaard uit. */
export const ALL_ON: FeatureFlags = Object.fromEntries(FEATURE_KEYS.map((k) => [k, true])) as FeatureFlags;
/** Voorstel van de wizard voor een nieuwe installatie. */
export const WIZARD_DEFAULTS: FeatureFlags = { ...ALL_ON, mail: false };

/**
 * Procedurepaden per functie (prefix-match). Statische pagina's/routes buiten tRPC (zoals /status/<slug>) gebruiken
 * `isFeatureEnabled` zelf.
 */
export const FEATURE_PATHS: Record<FeatureKey, readonly string[]> = {
  games: ["content.", "players.", "playerActivity."],
  websites: ["siteSettings.", "apps.", "publish."],
  databases: ["databases.", "admin.databaseHosts."],
  backups: ["backups.", "admin.s3Targets."],
  gitDeploy: ["deploy."],
  statusPages: ["statusPages."],
  mail: ["mail."],
};

export function featureOfPath(path: string): FeatureKey | null {
  for (const k of FEATURE_KEYS) if (FEATURE_PATHS[k].some((p) => path.startsWith(p))) return k;
  return null;
}

const CACHE_MS = 5_000;
let cache: { at: number; v: FeatureFlags } | null = null;

export function normalizeFeatures(v: unknown): FeatureFlags {
  const o = v && typeof v === "object" ? (v as Record<string, unknown>) : {};
  return Object.fromEntries(FEATURE_KEYS.map((k) => [k, typeof o[k] === "boolean" ? o[k] : true])) as FeatureFlags;
}

export async function getFeatures(): Promise<FeatureFlags> {
  if (cache && Date.now() - cache.at < CACHE_MS) return cache.v;
  const v = normalizeFeatures(await readSetting(FEATURES_KEY));
  cache = { at: Date.now(), v };
  return v;
}

export async function setFeatures(patch: Partial<FeatureFlags>): Promise<FeatureFlags> {
  const next = { ...(await getFeatures()), ...patch };
  await writeSetting(FEATURES_KEY, next);
  cache = { at: Date.now(), v: next };
  return next;
}

export async function isFeatureEnabled(k: FeatureKey): Promise<boolean> {
  return (await getFeatures())[k];
}

export const featureDisabled = (k: FeatureKey) => new TRPCError({ code: "FORBIDDEN", message: `FEATURE_DISABLED: ${k}` });

export async function assertFeature(k: FeatureKey): Promise<void> {
  if (!(await isFeatureEnabled(k))) throw featureDisabled(k);
}

/** Game-servers vallen onder `games`, websites onder `websites`. */
export async function assertServerTypeEnabled(type: "game" | "web" | string): Promise<void> {
  if (type === "game") await assertFeature("games");
  else if (type === "web") await assertFeature("websites");
}

/** Alleen voor tests. */
export function resetFeatureCache(): void {
  cache = null;
}
