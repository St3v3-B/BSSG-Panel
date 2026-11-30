/**
 * Omrekening voor opslaggroottes die in MB in de API staan (RAM, swap, schijf, mailopslag) maar in de UI
 * in GB of MB ingevoerd kunnen worden. 1 GB = 1024 MB, zoals `formatMb` en de rest van het panel.
 */

export type SizeUnit = "GB" | "MB";

export const MB_PER_GB = 1024;
export const SIZE_UNIT_KEY = "panel.sizeUnit";

/** Uitslag van het lezen van een getypte waarde. */
export type ParsedSize = { kind: "empty" } | { kind: "ok"; mb: number } | { kind: "invalid" };

// Optioneel minteken, cijfers met hoogstens één decimaalteken (komma of punt); "1," en ",5" mogen tijdens het typen.
const NUMBER_RE = /^-?(\d+([.,]\d*)?|[.,]\d+)$/;

/**
 * Leest `text` in de eenheid `unit` en geeft het aantal hele MB.
 * - GB: decimalen met komma of punt; afgerond naar hele MB (1,5 → 1536).
 * - MB: alleen hele getallen.
 * - Een speciale waarde (bv. 0 = onbeperkt, -1 = onbeperkte swap) wordt niet omgerekend.
 */
export function parseSize(text: string, unit: SizeUnit, specials: readonly number[] = []): ParsedSize {
  const s = text.trim().replace(/\s+/g, "");
  if (s === "") return { kind: "empty" };
  if (!NUMBER_RE.test(s)) return { kind: "invalid" };
  const n = Number(s.replace(",", "."));
  if (!Number.isFinite(n)) return { kind: "invalid" };
  if (specials.includes(n)) return { kind: "ok", mb: n };
  if (unit === "MB") return Number.isInteger(n) ? { kind: "ok", mb: n } : { kind: "invalid" };
  // Object.is: -0 netjes als 0
  const mb = Math.round(n * MB_PER_GB);
  return { kind: "ok", mb: Object.is(mb, -0) ? 0 : mb };
}

/** Getal zonder duizendtallen, met het decimaalteken van de taal (nl: komma). */
function plain(n: number, locale: string, digits: number): string {
  return new Intl.NumberFormat(locale, { maximumFractionDigits: digits, useGrouping: false }).format(n);
}

/** De tekst die het invoerveld voor `mb` toont in `unit` (zonder eenheid). Speciale waarden blijven zoals ze zijn. */
export function sizeText(mb: number, unit: SizeUnit, locale: string, specials: readonly number[] = []): string {
  if (!Number.isFinite(mb)) return "";
  if (unit === "MB" || specials.includes(mb)) return String(mb);
  return plain(mb / MB_PER_GB, locale, 3);
}

/** Een grens of hoeveelheid met eenheid, bv. "8 GB" of "500 MB". */
export function sizeLabel(mb: number, unit: SizeUnit, locale: string): string {
  return unit === "MB" ? `${plain(mb, locale, 0)} MB` : `${plain(mb / MB_PER_GB, locale, 2)} GB`;
}

/** Standaardeenheid als de gebruiker nog niets koos: GB voor ronde waarden vanaf 1 GB, anders MB. */
export function defaultUnit(mb: number | null | undefined): SizeUnit {
  return mb != null && Number.isFinite(mb) && mb >= MB_PER_GB && mb % 512 === 0 ? "GB" : "MB";
}

/** Waarde van een invoer (getal of tekst in MB) als getal, of null als hij leeg of geen getal is. */
export function mbOf(value: number | string | null | undefined): number | null {
  if (value == null || value === "") return null;
  const n = typeof value === "number" ? value : Number(value);
  return Number.isFinite(n) ? n : null;
}

/** Wat `SizeInput` aan `onChange` doorgeeft: "" (leeg), hele MB als tekst, of "NaN" (geen geldig getal). */
export function emitValue(p: ParsedSize): string {
  return p.kind === "empty" ? "" : p.kind === "ok" ? String(p.mb) : "NaN";
}

/** Eén stap omhoog of omlaag (pijltjestoetsen), binnen min/max. In GB per halve GB tenzij de stap groter is. */
export function stepSize(mb: number, dir: 1 | -1, unit: SizeUnit, opts: { step?: number; min?: number; max?: number } = {}): number {
  const step = unit === "GB" ? Math.max(opts.step ?? 1, 512) : (opts.step ?? 1);
  // naar het volgende veelvoud van de stap, zodat 1000 + ½ GB op 1024 uitkomt
  let next = dir > 0 ? Math.floor(mb / step) * step + step : Math.ceil(mb / step) * step - step;
  if (opts.min != null) next = Math.max(opts.min, next);
  if (opts.max != null) next = Math.min(opts.max, next);
  return next;
}

// ---------- gekozen eenheid, voor alle velden samen ----------

const listeners = new Set<(u: SizeUnit) => void>();

export function readStoredUnit(): SizeUnit | null {
  try {
    const v = window.localStorage.getItem(SIZE_UNIT_KEY);
    return v === "GB" || v === "MB" ? v : null;
  } catch {
    return null;
  }
}

export function storeUnit(u: SizeUnit): void {
  try {
    window.localStorage.setItem(SIZE_UNIT_KEY, u);
  } catch {
    // privévenster of geblokkeerde opslag: de keuze geldt dan alleen voor deze pagina
  }
  for (const l of listeners) l(u);
}

export function onUnitChange(l: (u: SizeUnit) => void): () => void {
  listeners.add(l);
  return () => listeners.delete(l);
}
