/** Kleine hulpfuncties voor de webmail: kleuren per afzender, tijden, auth-results, afmeldlinks, gesprekken. */
import { getLocale, intlLocale } from "@/app/_lib/i18n";

/** Stabiele tint per adres (zelfde afzender = zelfde kleur). */
export function hueFor(address: string): number {
  let h = 2166136261;
  for (const c of address.toLowerCase()) h = Math.imul(h ^ c.charCodeAt(0), 16777619);
  return Math.abs(h) % 360;
}

/** Initialen uit naam of adres ("Anna de Vries" → "AV", "info@x.nl" → "I"). */
export function initials(name: string | null | undefined, address: string): string {
  const src = (name ?? "").replace(/["'()<>]/g, "").trim();
  if (src) {
    const parts = src.split(/\s+/).filter((p) => /^[\p{L}\p{N}]/u.test(p));
    const first = parts[0]?.[0] ?? "";
    const last = parts.length > 1 ? parts[parts.length - 1]![0]! : "";
    const r = (first + last).toUpperCase();
    if (r) return r;
  }
  return (address[0] ?? "?").toUpperCase();
}

export function displayName(p: { name?: string | null; address: string }): string {
  return p.name?.trim() || p.address.split("@")[0] || p.address;
}

const TZ = "Europe/Amsterdam";
const fmtCache = new Map<string, Intl.DateTimeFormat>();
function fmt(key: string, o: Intl.DateTimeFormatOptions) {
  const k = `${key}:${intlLocale()}`;
  let f = fmtCache.get(k);
  if (!f) fmtCache.set(k, (f = new Intl.DateTimeFormat(intlLocale(), { timeZone: TZ, ...o })));
  return f;
}
function dayKey(d: Date) {
  return fmt("day", { year: "numeric", month: "2-digit", day: "2-digit" }).format(d);
}

/** Korte tijd voor de lijst: "14:05" vandaag, "gisteren", "ma", "12 mrt", "12-03-2023". */
export function listTime(d: Date, now = new Date()): string {
  if (dayKey(d) === dayKey(now)) return fmt("hm", { hour: "2-digit", minute: "2-digit" }).format(d);
  const y = new Date(now.getTime() - 86_400_000);
  if (dayKey(d) === dayKey(y)) return getLocale() === "nl" ? "gisteren" : "Yesterday";
  const diff = now.getTime() - d.getTime();
  if (diff > 0 && diff < 6 * 86_400_000) return fmt("wd", { weekday: "short" }).format(d);
  if (d.getFullYear() === now.getFullYear()) return fmt("dm", { day: "numeric", month: "short" }).format(d);
  return fmt("dmy", { day: "numeric", month: "short", year: "numeric" }).format(d);
}

/** Volledige datum voor de leesweergave. */
export function fullTime(d: Date): string {
  return fmt("full", { weekday: "short", day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit" }).format(d);
}

/** "do 26 nov, 14:05" voor de kop van een bericht. */
export function shortTime(d: Date): string {
  return fmt("short", { weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" }).format(d);
}

/** "3 minuten geleden" / "in 2 uur". */
export function relative(d: Date, now = new Date()): string {
  const rtf = new Intl.RelativeTimeFormat(intlLocale(), { numeric: "auto" });
  const s = Math.round((d.getTime() - now.getTime()) / 1000);
  const a = Math.abs(s);
  if (a < 45) return rtf.format(0, "second");
  if (a < 3600) return rtf.format(Math.round(s / 60), "minute");
  if (a < 86_400) return rtf.format(Math.round(s / 3600), "hour");
  if (a < 30 * 86_400) return rtf.format(Math.round(s / 86_400), "day");
  return fullTime(d);
}

/** Onderwerp zonder Re:/Fwd:/Antw:/Doorst:-voorvoegsels, voor groeperen en het antwoordonderwerp. */
export function baseSubject(s: string): string {
  let t = s.trim();
  for (;;) {
    const n = t.replace(/^(re|fw|fwd|aw|antw|doorst|wg|sv|vs)(\[\d+\])?\s*:\s*/i, "").trim();
    if (n === t) return t;
    t = n;
  }
}

/** "Re: " ervoor tenzij er al een voorvoegsel staat. */
export function replySubject(s: string): string {
  return /^re\s*:/i.test(s.trim()) ? s.trim() : `Re: ${baseSubject(s)}`;
}
export function forwardSubject(s: string): string {
  return `Fwd: ${baseSubject(s)}`;
}

/** Adressen uit "Naam <a@b>, c@d; e@f". */
export function parseAddressList(input: string): Array<{ name?: string; address: string }> {
  const out: Array<{ name?: string; address: string }> = [];
  for (const part of input.split(/[,;\n]+/)) {
    const p = part.trim();
    if (!p) continue;
    const m = /^(.*?)<([^>]+)>$/.exec(p);
    const address = (m ? m[2]! : p).trim();
    const name = m ? m[1]!.trim().replace(/^"|"$/g, "") : undefined;
    out.push(name ? { name, address } : { address });
  }
  return out;
}

export const isEmail = (s: string) => /^[^\s@<>(),;:"]+@[^\s@<>(),;:"]+\.[a-z]{2,}$/i.test(s.trim());

export function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const nf = new Intl.NumberFormat(intlLocale(), { maximumFractionDigits: 1 });
  if (bytes < 1024 * 1024) return `${nf.format(bytes / 1024)} KB`;
  return `${nf.format(bytes / 1024 / 1024)} MB`;
}
