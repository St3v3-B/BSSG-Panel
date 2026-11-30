/**
 * Standaardlimieten per servertype (game / web) en de rangorde bij het aanmaken. Puur (geen DB):
 * gebruikt door het panel (admin.servers.create, import), de wizards, het admin-formulier en de mock.
 *
 * Rangorde: 1. wat de admin/gebruiker invult; 2. `recommended` uit de template, als die hoger is dan de
 * standaard en binnen de grenzen valt; 3. de standaard van het type (`settings.defaultLimitsByType[type]`).
 */
import type { DefaultLimitsByType, Limits, ServerType } from "./schemas";

/** Gameservers: de standaard van vóór de splitsing (bestaande installaties houden hun eigen waarde). */
export const GAME_DEFAULT_LIMITS: Limits = { cpuPct: 200, ramMb: 2048, swapMb: 0, diskMb: 10_240 };
/**
 * Websites in een nieuwe installatie: PHP/nginx met een CMS draait ruim binnen 512 MB, een halve core is
 * genoeg voor normaal verkeer (pieken worden alleen trager, niet afgebroken) en 5 GB past code, uploads en
 * logs van een gewone site. Geen swap, zoals bij games.
 */
export const WEB_DEFAULT_LIMITS: Limits = { cpuPct: 50, ramMb: 512, swapMb: 0, diskMb: 5_120 };
export const DEFAULT_LIMITS_BY_TYPE: DefaultLimitsByType = { game: GAME_DEFAULT_LIMITS, web: WEB_DEFAULT_LIMITS };

export type RecommendedLimits = { ramMb: number | null; diskMb: number | null } | null | undefined;
/** Bovengrens per veld (bv. vrije ruimte op de node of het quotum); ontbrekend of <= 0 = geen grens. */
export type LimitCaps = { ramMb?: number | null; diskMb?: number | null };

/** `recommended` wint van de standaard als hij hoger is en binnen de grens valt; anders blijft de standaard. */
export function withRecommended(base: Limits, rec: RecommendedLimits, caps: LimitCaps = {}): Limits {
  const pick = (cur: number, r: number | null | undefined, cap: number | null | undefined) =>
    r != null && r > cur && (cap == null || cap <= 0 || r <= cap) ? r : cur;
  return { ...base, ramMb: pick(base.ramMb, rec?.ramMb, caps.ramMb), diskMb: pick(base.diskMb, rec?.diskMb, caps.diskMb) };
}

/** Standaard voor een nieuw te maken server van dit type, met `recommended` uit de template. */
export function defaultLimitsFor(byType: DefaultLimitsByType | null | undefined, type: ServerType, rec?: RecommendedLimits, caps?: LimitCaps): Limits {
  return withRecommended(byType?.[type] ?? DEFAULT_LIMITS_BY_TYPE[type], rec, caps);
}
