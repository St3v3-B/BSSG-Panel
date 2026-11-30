/** Instellingen in de tabel `settings` (panelnaam, logo, kleur, standaardlimieten). */
import type { DefaultLimitsByType, ImagePolicy, ImageUpdateSettings, Limits, ServerType, Settings } from "@panel/api";
import { GAME_DEFAULT_LIMITS, WEB_DEFAULT_LIMITS } from "@panel/api/default-limits";
import { eq, inArray } from "drizzle-orm";
import { getDb, schema } from "./db";
import { DEFAULT_PROMO, setSleepMotdConfig, type SleepMotdConfig } from "./sleep-motd";

export const SETTING_DEFAULTS = {
  panel_name: "Harbor Panel",
  logo_url: "", // leeg = geen logo (JSON-null wordt SQL-NULL)
  accent_color: "#22c55e",
  /** Gameservers (de sleutel van vóór de splitsing in game/web). */
  default_limits: GAME_DEFAULT_LIMITS,
  /** Websites; bestaande installaties krijgen bij de eerste start een kopie van default_limits (ensureSettingDefaults). */
  default_limits_web: WEB_DEFAULT_LIMITS,
  image_update_default_policy: "notify" as ImagePolicy,
  image_update_window: { start: "04:00", end: "05:00" },
  sleep_motd_promo: DEFAULT_PROMO,
  sleep_motd_show_logo: true,
  sleep_motd_seed_logo: true,
  activity_retention_days: 90,
  terminal_enabled: true,
};

/** Webterminal/SSH-shell globaal aan (setting terminal_enabled, standaard aan). */
export async function getTerminalEnabled(): Promise<boolean> {
  const [r] = await getDb().select().from(schema.settings).where(eq(schema.settings.key, "terminal_enabled"));
  return typeof r?.value === "boolean" ? r.value : SETTING_DEFAULTS.terminal_enabled;
}

export const DEFAULT_ACTIVITY_RETENTION_DAYS = SETTING_DEFAULTS.activity_retention_days;

/** Bewaartermijn van het activiteitenlog in dagen (0 = altijd). */
export async function getActivityRetentionDays(): Promise<number> {
  const [r] = await getDb().select().from(schema.settings).where(eq(schema.settings.key, "activity_retention_days"));
  const n = r?.value;
  return typeof n === "number" && Number.isInteger(n) && n >= 0 ? n : DEFAULT_ACTIVITY_RETENTION_DAYS;
}

/** MOTD-instellingen uit de DB; ververst ook de cache die buildServerSpec gebruikt. */
export async function getSleepMotdSettings(): Promise<SleepMotdConfig> {
  const rows = await getDb()
    .select()
    .from(schema.settings)
    .where(inArray(schema.settings.key, ["sleep_motd_promo", "sleep_motd_show_logo", "sleep_motd_seed_logo"]));
  const m = new Map(rows.map((r) => [r.key, r.value]));
  const promo = m.get("sleep_motd_promo");
  const c: SleepMotdConfig = {
    promo: typeof promo === "string" ? promo : SETTING_DEFAULTS.sleep_motd_promo,
    showLogoIcon: typeof m.get("sleep_motd_show_logo") === "boolean" ? (m.get("sleep_motd_show_logo") as boolean) : true,
    seedLogoIcon: typeof m.get("sleep_motd_seed_logo") === "boolean" ? (m.get("sleep_motd_seed_logo") as boolean) : true,
  };
  setSleepMotdConfig(c);
  return c;
}

const POLICIES: readonly string[] = ["auto", "notify", "off"];

/** Globale instellingen voor image-updates (standaardbeleid en onderhoudsvenster, Europe/Amsterdam). */
export async function getImageUpdateSettings(): Promise<ImageUpdateSettings> {
  const rows = await getDb()
    .select()
    .from(schema.settings)
    .where(inArray(schema.settings.key, ["image_update_default_policy", "image_update_window"]));
  const m = new Map(rows.map((r) => [r.key, r.value]));
  const pol = m.get("image_update_default_policy");
  const win = (m.get("image_update_window") ?? {}) as { start?: unknown; end?: unknown };
  const clock = (v: unknown, d: string) => (typeof v === "string" && /^([01]\d|2[0-3]):[0-5]\d$/.test(v) ? v : d);
  return {
    defaultPolicy: typeof pol === "string" && POLICIES.includes(pol) ? (pol as ImagePolicy) : SETTING_DEFAULTS.image_update_default_policy,
    windowStart: clock(win.start, SETTING_DEFAULTS.image_update_window.start),
    windowEnd: clock(win.end, SETTING_DEFAULTS.image_update_window.end),
  };
}

/**
 * Naamswijziging BSSG Panel -> Harbor Panel (0.9.0): standaardwaarden van vóór de wijziging krijgen de nieuwe standaard,
 * maar alleen als ze nog precies de oude standaard zijn; een door de admin gekozen naam of tekst blijft. Eén keer per
 * installatie (sleutel `rebrand_harbor`), zodat een admin later ook bewust "Panel" kan kiezen.
 */
export const LEGACY_PANEL_NAMES = ["Panel", "BSSG Panel"] as const;
export const LEGACY_DEFAULT_PROMO = "&e⚡ &fJoin to wake it up &8• &7Hosted on &b&lBSSG Panel";
async function migrateRebrand(): Promise<void> {
  const db = getDb();
  const done = await db.insert(schema.settings).values({ key: "rebrand_harbor", value: true }).onConflictDoNothing().returning({ key: schema.settings.key });
  if (done.length === 0) return; // al eerder gedaan
  const [name] = await db.select().from(schema.settings).where(eq(schema.settings.key, "panel_name"));
  if (typeof name?.value === "string" && (LEGACY_PANEL_NAMES as readonly string[]).includes(name.value)) {
    await db.update(schema.settings).set({ value: SETTING_DEFAULTS.panel_name }).where(eq(schema.settings.key, "panel_name"));
  }
  const [promo] = await db.select().from(schema.settings).where(eq(schema.settings.key, "sleep_motd_promo"));
  if (promo?.value === LEGACY_DEFAULT_PROMO) {
    await db.update(schema.settings).set({ value: SETTING_DEFAULTS.sleep_motd_promo }).where(eq(schema.settings.key, "sleep_motd_promo"));
  }
}

export async function ensureSettingDefaults(): Promise<void> {
  await migrateRebrand();
  // Bestaande installatie zonder websitestandaard: die begint gelijk aan de huidige (game)standaard,
  // zodat er niets verandert. Een nieuwe installatie heeft nog geen default_limits en krijgt de lagere standaard.
  const [game] = await getDb().select().from(schema.settings).where(eq(schema.settings.key, "default_limits"));
  if (game) await getDb().insert(schema.settings).values({ key: "default_limits_web", value: game.value }).onConflictDoNothing();
  await getDb()
    .insert(schema.settings)
    .values(Object.entries(SETTING_DEFAULTS).map(([key, value]) => ({ key, value: value as unknown })))
    .onConflictDoNothing();
  await getSleepMotdSettings();
}

export async function getSettings(): Promise<Settings> {
  const rows = await getDb()
    .select()
    .from(schema.settings)
    .where(inArray(schema.settings.key, Object.keys(SETTING_DEFAULTS)));
  const m = new Map(rows.map((r) => [r.key, r.value]));
  const str = (k: string, d: string) => (typeof m.get(k) === "string" ? (m.get(k) as string) : d);
  const logo = m.get("logo_url");
  const accent = str("accent_color", SETTING_DEFAULTS.accent_color);
  const byType = limitsByType(m);
  return {
    panelName: str("panel_name", SETTING_DEFAULTS.panel_name),
    logoUrl: typeof logo === "string" && logo ? logo : null,
    accentColor: /^#[0-9a-fA-F]{6}$/.test(accent) ? accent : SETTING_DEFAULTS.accent_color,
    defaultLimits: byType.game,
    defaultLimitsByType: byType,
    imageUpdates: await getImageUpdateSettings(),
    sleepMotd: await getSleepMotdSettings(),
    activityRetentionDays: await getActivityRetentionDays(),
    terminalEnabled: typeof m.get("terminal_enabled") === "boolean" ? (m.get("terminal_enabled") as boolean) : SETTING_DEFAULTS.terminal_enabled,
  };
}

const limitsOf = (v: unknown, d: Limits): Limits => (v && typeof v === "object" ? { ...d, ...(v as Partial<Limits>) } : d);

/** Standaardlimieten per type; zonder websiterij (nog niet gestart na de update) geldt de gamestandaard. */
function limitsByType(m: Map<string, unknown>): DefaultLimitsByType {
  const game = limitsOf(m.get("default_limits"), SETTING_DEFAULTS.default_limits);
  const web = m.has("default_limits_web") ? limitsOf(m.get("default_limits_web"), SETTING_DEFAULTS.default_limits_web) : m.has("default_limits") ? game : SETTING_DEFAULTS.default_limits_web;
  return { game, web };
}

/** Standaardlimieten van beide servertypen (zonder de rest van de instellingen). */
export async function getDefaultLimitsByType(): Promise<DefaultLimitsByType> {
  const rows = await getDb()
    .select()
    .from(schema.settings)
    .where(inArray(schema.settings.key, ["default_limits", "default_limits_web"]));
  return limitsByType(new Map(rows.map((r) => [r.key, r.value])));
}

/** Standaardlimieten van één servertype (admin.servers.create zonder limieten). */
export const getDefaultLimits = async (type: ServerType): Promise<Limits> => (await getDefaultLimitsByType())[type];
