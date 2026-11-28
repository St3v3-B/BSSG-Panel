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

export type AuthVerdict = "pass" | "fail" | "softfail" | "none" | "neutral" | "temperror" | "permerror" | "policy";
export interface AuthResults {
  spf?: AuthVerdict;
  dkim?: AuthVerdict;
  dmarc?: AuthVerdict;
}

/** Leest SPF/DKIM/DMARC uit een Authentication-Results-header (meerdere waarden: de slechtste telt). */
export function parseAuthResults(header: string | null | undefined): AuthResults {
  const r: AuthResults = {};
  if (!header) return r;
  const rank: Record<string, number> = { pass: 0, none: 1, neutral: 1, policy: 1, temperror: 2, softfail: 3, permerror: 4, fail: 5 };
  for (const m of header.matchAll(/\b(spf|dkim|dmarc)\s*=\s*([a-z]+)/gi)) {
    const k = m[1]!.toLowerCase() as keyof AuthResults;
    const v = m[2]!.toLowerCase() as AuthVerdict;
    if (!(v in rank)) continue;
    if (!r[k] || rank[v]! > rank[r[k]!]!) r[k] = v;
  }
  return r;
}

/** Mislukte controles (fail/softfail/permerror) in vaste volgorde. */
export function authFailures(a: AuthResults): Array<keyof AuthResults> {
  return (["spf", "dkim", "dmarc"] as const).filter((k) => a[k] === "fail" || a[k] === "softfail" || a[k] === "permerror");
}

/** Eerste https- of mailto-doel uit List-Unsubscribe (https gaat voor). */
export function unsubscribeTarget(header: string | null | undefined): { kind: "http" | "mailto"; url: string } | null {
  if (!header) return null;
  const urls = [...header.matchAll(/<([^>]+)>/g)].map((m) => m[1]!.trim());
  const http = urls.find((u) => /^https:\/\//i.test(u));
  if (http) return { kind: "http", url: http };
  const mail = urls.find((u) => /^mailto:/i.test(u));
  return mail ? { kind: "mailto", url: mail } : null;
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

export interface ThreadInput {
  uid: number;
  message_id?: string | null;
  in_reply_to?: string | null;
  references?: readonly string[] | null;
  subject: string;
  date: Date | string;
}

/**
 * Groepeert berichten tot gesprekken: via References/In-Reply-To, en anders op genormaliseerd onderwerp
 * (alleen als dat onderwerp niet leeg is). Volgorde: gesprek met het nieuwste bericht eerst; binnen een
 * gesprek oud → nieuw.
 */
export function groupThreads<T extends ThreadInput>(items: readonly T[]): T[][] {
  const parent = new Map<number, number>();
  const find = (x: number): number => {
    let r = x;
    while (parent.get(r) !== r) r = parent.get(r)!;
    let c = x;
    while (parent.get(c) !== r) {
      const n = parent.get(c)!;
      parent.set(c, r);
      c = n;
    }
    return r;
  };
  const union = (a: number, b: number) => {
    const ra = find(a);
    const rb = find(b);
    if (ra !== rb) parent.set(ra, rb);
  };
  const byId = new Map<string, number>();
  const bySubject = new Map<string, number>();
  items.forEach((m, i) => {
    parent.set(i, i);
    if (m.message_id) byId.set(m.message_id.trim(), i);
  });
  items.forEach((m, i) => {
    for (const ref of [...(m.references ?? []), m.in_reply_to ?? ""]) {
      const j = byId.get(ref.trim());
      if (j != null) union(i, j);
    }
    const subj = baseSubject(m.subject).toLowerCase();
    if (subj.length >= 3) {
      const j = bySubject.get(subj);
      if (j != null) union(i, j);
      else bySubject.set(subj, i);
    }
  });
  const groups = new Map<number, T[]>();
  items.forEach((m, i) => {
    const r = find(i);
    const g = groups.get(r);
    if (g) g.push(m);
    else groups.set(r, [m]);
  });
  const t = (m: T) => new Date(m.date).getTime();
  return [...groups.values()]
    .map((g) => g.sort((a, b) => t(a) - t(b)))
    .sort((a, b) => t(b[b.length - 1]!) - t(a[a.length - 1]!));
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
