/**
 * Schema's voor de installatiewizard (`setup.*`) en de instellingen die hij deelt met Admin > Instellingen
 * (`admin.settings.discord*`, `admin.settings.features*`, `admin.settings.panelEnv*`). Via ./schemas.ts geëxporteerd.
 *
 * Fouten (message): FORBIDDEN `SETUP_COMPLETE` (wizard al afgerond of er is al een admin), `SETUP_CODE_REQUIRED`
 * (eerst de setup-code), `SETUP_REQUIRED` (panel staat in setup-modus: alleen setup.* en auth.*),
 * `FEATURE_DISABLED: <feature>` (functie staat uit); BAD_REQUEST `INVALID_SETUP_CODE`, `INVALID_CODE` (TOTP),
 * `DISCORD_SECRET_REQUIRED`, `INVALID_PANEL_ENV: <sleutel>`; PRECONDITION_FAILED `TOTP_SETUP_FIRST`, `PANEL_ENV_NOT_LOCAL`;
 * TOO_MANY_REQUESTS `TOO_MANY_ATTEMPTS`; CONFLICT `USERNAME_TAKEN`, `DISCORD_ID_TAKEN`.
 */
import { z } from "zod";

/** needs_admin: nog geen admin (setup-code nodig); in_progress: wizard-admin bestaat, wizard nog niet voltooid; complete. */
export const SetupState = z.enum(["needs_admin", "in_progress", "complete"]);
export type SetupState = z.infer<typeof SetupState>;

/** Functies die aan/uit kunnen (Admin > Instellingen > Functies). Ontbrekend in de database = aan. */
export const FEATURE_KEYS = ["games", "websites", "databases", "backups", "gitDeploy", "statusPages", "mail"] as const;
export const FeatureKey = z.enum(FEATURE_KEYS);
export type FeatureKey = z.infer<typeof FeatureKey>;
export const FeatureFlags = z.object({
  games: z.boolean(),
  websites: z.boolean(),
  databases: z.boolean(),
  backups: z.boolean(),
  gitDeploy: z.boolean(),
  statusPages: z.boolean(),
  mail: z.boolean(),
});
export type FeatureFlags = z.infer<typeof FeatureFlags>;

export const SetupStatus = z.object({
  state: SetupState,
  /** Deze browser heeft de setup-code al ingevoerd (cookie `panel_setup`). */
  codeVerified: z.boolean(),
  /** Discord-login is bruikbaar (client-id + secret in de instellingen of panel.env). */
  discordConfigured: z.boolean(),
  /** Welke functies aan staan (voor de navigatie; de server dwingt ze zelf af). */
  features: FeatureFlags,
});
export type SetupStatus = z.infer<typeof SetupStatus>;

/** Leesbare setup-code: 3 groepen van 4 (A-Z zonder I/L/O, 2-9), streepjes en hoofdletters optioneel bij invoer. */
export const SetupCode = z
  .string()
  .trim()
  .max(40)
  .transform((v) => v.toUpperCase().replace(/[^A-Z0-9]/g, ""));

// ---------- Discord ----------

/** Discord-ID (snowflake, 15-21 cijfers) van de eigenaar, verplicht in de wizard. */
export const SetupDiscordId = z.string().trim().regex(/^\d{15,21}$/, "Discord ID is 15-21 digits");

export const DiscordSettings = z.object({
  clientId: z.string().nullable(),
  clientSecretSet: z.boolean(),
  botTokenSet: z.boolean(),
  /** Waar de waarden vandaan komen: de instellingen (wizard/admin), panel.env (fallback) of nergens. */
  source: z.enum(["settings", "env", "none"]),
  /** Redirect-URI voor de Discord-app (https://$PANEL_DOMAIN/api/auth/discord/callback). */
  redirectUri: z.string(),
});
export type DiscordSettings = z.infer<typeof DiscordSettings>;

const DiscordClientId = z.string().trim().regex(/^\d{15,21}$/, "Discord client ID is 15-21 digits");
const DiscordSecret = z.string().trim().min(8).max(200);
const DiscordBotToken = z.string().trim().min(20).max(200).regex(/^[A-Za-z0-9._-]+$/);

/**
 * `clientId: null` wist alles (Discord-login uit, terug naar panel.env als die waarden heeft). Weggelaten
 * secret/token = bewaarde waarde houden; `botToken: null` = bot uit.
 */
export const DiscordSettingsInput = z.object({
  clientId: DiscordClientId.nullable(),
  clientSecret: DiscordSecret.optional(),
  botToken: DiscordBotToken.nullable().optional(),
});
export type DiscordSettingsInput = z.infer<typeof DiscordSettingsInput>;

export const DiscordTestInput = z.object({
  clientId: DiscordClientId.optional(),
  clientSecret: DiscordSecret.optional(),
  botToken: DiscordBotToken.optional(),
});
export const DiscordCheck = z.enum(["ok", "invalid", "skipped", "error"]);
export const DiscordTestResult = z.object({
  oauth: DiscordCheck,
  bot: DiscordCheck,
  /** Naam van de bot als het token klopt. */
  botName: z.string().nullable(),
  error: z.string().nullable(),
});
export type DiscordTestResult = z.infer<typeof DiscordTestResult>;

// ---------- panel.env (allowlist, via de daemon) ----------

const Hostname = z
  .string()
  .trim()
  .toLowerCase()
  .max(253)
  .regex(/^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/, "invalid host name");

/** De sleutels van panel.env die het panel mag wijzigen (geen geheimen, geen panel-/nodedomein). */
export const PanelEnvValues = z.object({
  mailHostname: z.string().nullable(),
  mailPublicIpv4: z.string().nullable(),
  mailPublicIpv6: z.string().nullable(),
  acmeEmail: z.string().nullable(),
});
export type PanelEnvValues = z.infer<typeof PanelEnvValues>;

/** null = leegmaken; weggelaten = niet wijzigen. */
export const PanelEnvInput = z
  .object({
    mailHostname: Hostname.nullable(),
    mailPublicIpv4: z.ipv4().nullable(),
    mailPublicIpv6: z.ipv6().nullable(),
    acmeEmail: z.email().max(254).nullable(),
  })
  .partial();
export type PanelEnvInput = z.infer<typeof PanelEnvInput>;

export const PanelEnvResult = z.object({
  values: PanelEnvValues,
  /** Sleutels die echt veranderd zijn. */
  changed: z.array(z.string()),
  /** De daemon past de wijziging toe (compose up -d): het panel herstart over een paar seconden. */
  restarting: z.boolean(),
});
export type PanelEnvResult = z.infer<typeof PanelEnvResult>;
