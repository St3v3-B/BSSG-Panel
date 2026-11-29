/**
 * Eigenaar van het panel: het Discord-ID dat niet geblokkeerd of als admin verwijderd kan worden.
 * `OWNER_DISCORD_ID` uit panel.env gaat voor; anders de setting `owner_discord_id` die de installatiewizard zet.
 * De setting is `{ discordId }` (een object: een kale cijferreeks zou jsonb als getal opslaan). Gecachet (gedeeld via globalThis); `setOwnerCache` na het schrijven.
 */
import { getEnv } from "./env";
import { readSetting } from "./setup/store";

export const OWNER_SETTING = "owner_discord_id";

const g = globalThis as unknown as { __panelOwner?: { v: string | null } };

export function setOwnerCache(v: string | null | undefined): void {
  g.__panelOwner = v === undefined ? undefined : { v };
}

export async function getOwnerDiscordId(): Promise<string | null> {
  const env = getEnv().OWNER_DISCORD_ID;
  if (env) return env;
  if (!g.__panelOwner) {
    const v = await readSetting<{ discordId?: unknown }>(OWNER_SETTING);
    const id = v && typeof v === "object" ? v.discordId : undefined;
    g.__panelOwner = { v: typeof id === "string" && id ? id : null };
  }
  return g.__panelOwner.v;
}
