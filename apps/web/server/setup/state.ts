/**
 * Setup-modus van het panel (installatiewizard op /setup).
 *
 * - needs_admin: er is nog geen admin (geen admin_discord_ids, geen users.is_admin) en de setup is niet voltooid.
 *   Alleen setup.* en auth.* werken; de wizard vraagt eerst de setup-code.
 * - in_progress: de wizard heeft de admin gemaakt (setting `setup_started`), maar is nog niet voltooid. Pagina's gaan
 *   nog naar /setup; een volledige admin kan alles.
 * - complete: setting `setup_completed` = true. /setup is 404.
 *
 * Bestaande installaties (er is al een admin, bv. via OWNER_DISCORD_ID, en de wizard is nooit begonnen) worden bij
 * de start meteen als voltooid gemarkeerd: daar verandert niets.
 *
 * De setup-code (3×4 tekens) wordt bij elke start in setup-modus nieuw gemaakt en gelogd; alleen de SHA-256 staat
 * in `settings`. `install.sh` (of `--reset-setup-code`) maakt via de CLI (server/cli/setup-code.ts) een nieuwe.
 */
import type { SetupState } from "@panel/api";
import { randomInt, timingSafeEqual } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { getDb, schema } from "../db";
import { getEnv } from "../env";
import { sha256 } from "../lib/crypto";
import { deleteSettings, readSetting, readSettings, writeSetting } from "./store";

export const SETUP_COMPLETED_KEY = "setup_completed";
export const SETUP_STARTED_KEY = "setup_started";
export const SETUP_CODE_KEY = "setup_code";
export const SETUP_TOKENS_KEY = "setup_tokens";
export const SETUP_COOKIE = "panel_setup";
/** Zo lang blijft een browser na de juiste code in de wizard (zonder nieuwe code). */
export const SETUP_TOKEN_TTL_MS = 2 * 3600_000;

/** Zonder 0/O, 1/I/L: makkelijk over te typen. */
export const SETUP_CODE_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
export const SETUP_CODE_LENGTH = 12;

export interface SetupToken {
  hash: string;
  expiresAt: number;
  /** TOTP-secret (versleuteld) van de nog aan te maken admin. */
  totpSecretEnc?: string;
}

// ---------- cache ----------
// Gedeeld via globalThis, zodat de proxy (Next "proxy.ts") en de route handlers in hetzelfde proces dezelfde
// waarde zien. Voltooid blijft voltooid; andere staten worden na een paar seconden opnieuw gelezen.
const g = globalThis as unknown as { __panelSetupState?: { at: number; v: SetupState } };
const CACHE_MS = 3_000;

export function setCachedState(v: SetupState): void {
  g.__panelSetupState = { at: Date.now(), v };
}

export function resetSetupCache(): void {
  g.__panelSetupState = undefined;
}

export async function adminExists(): Promise<boolean> {
  const [r] = (await getDb().execute(
    sql`select (exists(select 1 from ${schema.adminDiscordIds}) or exists(select 1 from ${schema.users} where ${schema.users.isAdmin} and not ${schema.users.blocked})) as x`,
  )) as unknown as Array<{ x: boolean }>;
  return !!r?.x;
}

export async function computeSetupState(): Promise<SetupState> {
  const m = await readSettings([SETUP_COMPLETED_KEY, SETUP_STARTED_KEY]);
  if (m.get(SETUP_COMPLETED_KEY) === true) return "complete";
  if (!(await adminExists())) return "needs_admin";
  return m.get(SETUP_STARTED_KEY) === true ? "in_progress" : "complete";
}

export async function getSetupState(): Promise<SetupState> {
  const c = g.__panelSetupState;
  if (c && (c.v === "complete" || Date.now() - c.at < CACHE_MS)) return c.v;
  const v = await computeSetupState();
  setCachedState(v);
  return v;
}

// ---------- code ----------

export function generateSetupCode(): string {
  let s = "";
  for (let i = 0; i < SETUP_CODE_LENGTH; i++) s += SETUP_CODE_ALPHABET[randomInt(SETUP_CODE_ALPHABET.length)];
  return s;
}

/** XXXX-XXXX-XXXX */
export const formatSetupCode = (c: string) => c.match(/.{1,4}/g)!.join("-");

/** Normaliseert invoer (hoofdletters, zonder streepjes/spaties). */
export const normalizeSetupCode = (c: string) => c.toUpperCase().replace(/[^A-Z0-9]/g, "");

/** Nieuwe code (de vorige vervalt). Alleen in setup-modus zinvol; geeft de code in leesbare vorm. */
export async function newSetupCode(): Promise<string> {
  const code = generateSetupCode();
  await writeSetting(SETUP_CODE_KEY, { hash: sha256(code), createdAt: new Date().toISOString() });
  return formatSetupCode(code);
}

export async function setupCodeMatches(input: string): Promise<boolean> {
  const stored = await readSetting<{ hash?: string }>(SETUP_CODE_KEY);
  const n = normalizeSetupCode(input);
  if (!stored?.hash || n.length !== SETUP_CODE_LENGTH) return false;
  const a = Buffer.from(stored.hash, "hex");
  const b = Buffer.from(sha256(n), "hex");
  return a.length === b.length && timingSafeEqual(a, b);
}

// ---------- browser-tokens na de code ----------

export async function readSetupTokens(): Promise<SetupToken[]> {
  const v = await readSetting<SetupToken[]>(SETUP_TOKENS_KEY);
  return Array.isArray(v) ? v.filter((t) => t && typeof t.hash === "string" && t.expiresAt > Date.now()) : [];
}

export async function writeSetupTokens(list: SetupToken[]): Promise<void> {
  // Hooguit een paar tegelijk (meerdere browsers/tabbladen).
  await writeSetting(SETUP_TOKENS_KEY, list.slice(-5));
}

export async function findSetupToken(token: string | null | undefined): Promise<SetupToken | null> {
  if (!token) return null;
  const h = sha256(token);
  return (await readSetupTokens()).find((t) => t.hash === h) ?? null;
}

/** Na voltooien of na het aanmaken van de admin: code en tokens weg. */
export async function clearSetupSecrets(): Promise<void> {
  await deleteSettings([SETUP_CODE_KEY, SETUP_TOKENS_KEY]);
}

export async function markSetupStarted(): Promise<void> {
  await writeSetting(SETUP_STARTED_KEY, true);
}

export async function markSetupCompleted(): Promise<void> {
  await writeSetting(SETUP_COMPLETED_KEY, true);
  await clearSetupSecrets();
  setCachedState("complete");
}

/**
 * Bij de start: bestaande installatie → voltooid; in setup-modus een nieuwe code maken en duidelijk loggen.
 * Geeft de staat en (alleen in needs_admin) de code.
 */
export async function initSetup(log: (msg: string) => void = (m) => console.info(m)): Promise<{ state: SetupState; code: string | null }> {
  const db = getDb();
  return db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(4242003)`);
    let state = await computeSetupState();
    const [done] = await tx.select().from(schema.settings).where(eq(schema.settings.key, SETUP_COMPLETED_KEY));
    if (state === "complete" && done?.value !== true) {
      await writeSetting(SETUP_COMPLETED_KEY, true, tx);
      state = "complete";
    }
    setCachedState(state);
    if (state !== "needs_admin") return { state, code: null };
    const code = await newSetupCode();
    log(setupBanner(code, `https://${getEnv().PANEL_DOMAIN}`));
    return { state, code };
  });
}

export function setupBanner(code: string, panelUrl?: string): string {
  const line = "=".repeat(64);
  return [line, `[setup] The panel is not set up yet. Open ${panelUrl ?? "https://<PANEL_DOMAIN>"}/setup`, `[setup] Setup code: ${code}`, line].join("\n");
}
