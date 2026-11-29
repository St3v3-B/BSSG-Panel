/**
 * Panelrecords samenvoegen met de eigen records van de gebruiker (pure functies, getest in plan.test.ts).
 *
 * Een RRset (naam + type) in PowerDNS bevat eigen waarden en panelwaarden door elkaar. Welke waarden van het panel zijn
 * staat in dns_managed_records. Regels:
 * - Eigen waarden blijven altijd staan.
 * - Staat een gewenste panelwaarde er al als eigen waarde, dan neemt het panel hem over (`adopted`): verdwijnt de
 *   reden, dan blijft hij staan als eigen waarde.
 * - Conflict (gemeld, niet overschreven): een eigen CNAME op een naam waar het panel iets wil (of andersom); bij A, AAAA,
 *   ALIAS en MX eigen waarden die het panel niet wil; een eigen SPF/DMARC/MTA-STS/TLS-RPT/DKIM-record dat anders is dan
 *   dat van het panel. Bij een conflict laat het panel die RRset zoals hij is.
 * - Andere typen (TXT, SRV, CAA, NS): samenvoegen.
 */
import type { DnsConflict, DnsManagedSource } from "@panel/api";
import { contentToTxt } from "@panel/api";

export interface Desired {
  name: string; // fqdn met punt
  type: string;
  content: string;
  source: DnsManagedSource;
  ref: string | null;
  ttl: number;
}
export interface ManagedRow {
  name: string;
  type: string;
  content: string;
  source: string;
  ref: string | null;
  ttl: number;
  adopted: boolean;
}
export interface CurrentRrset {
  name: string;
  type: string;
  ttl: number;
  contents: string[];
}
export interface RrsetWrite {
  name: string;
  type: string;
  ttl: number;
  /** Leeg = RRset weg. */
  contents: string[];
}
export interface Plan {
  writes: RrsetWrite[];
  /** De nieuwe set beheerde rijen (vervangt alles van de zone). */
  rows: ManagedRow[];
  conflicts: DnsConflict[];
}

const key = (n: string, t: string) => `${n}|${t}`;
const SINGLE = new Set(["A", "AAAA", "ALIAS", "MX"]);

/** TXT-soorten waarvan er per naam maar één mag zijn. */
function txtKind(content: string): string | null {
  const t = contentToTxt(content).trim().toLowerCase();
  for (const [k, p] of [["spf", "v=spf1"], ["dmarc", "v=dmarc1"], ["sts", "v=stsv1"], ["tlsrpt", "v=tlsrptv1"], ["dkim", "v=dkim1"]] as const) {
    if (t === p || t.startsWith(`${p} `) || t.startsWith(`${p};`)) return k;
  }
  return null;
}

export function planManaged(desired: Desired[], current: CurrentRrset[], managed: ManagedRow[]): Plan {
  const cur = new Map(current.map((r) => [key(r.name, r.type), r]));
  const rowsBy = new Map<string, ManagedRow[]>();
  for (const r of managed) rowsBy.set(key(r.name, r.type), [...(rowsBy.get(key(r.name, r.type)) ?? []), r]);
  const want = new Map<string, Desired[]>();
  for (const d of desired) {
    const k = key(d.name, d.type);
    const list = want.get(k) ?? [];
    if (!list.some((x) => x.content === d.content)) list.push(d);
    want.set(k, list);
  }
  // Eigen waarden per naam (voor de CNAME-regel).
  const userAt = new Map<string, Set<string>>(); // naam → typen met eigen waarden
  for (const r of current) {
    const mine = new Set((rowsBy.get(key(r.name, r.type)) ?? []).map((m) => m.content));
    if (r.contents.some((c) => !mine.has(c))) userAt.set(r.name, new Set([...(userAt.get(r.name) ?? []), r.type]));
  }

  const writes: RrsetWrite[] = [];
  const rows: ManagedRow[] = [];
  const conflicts: DnsConflict[] = [];
  const keys = new Set([...want.keys(), ...rowsBy.keys()]);
  for (const k of [...keys].sort()) {
    const [name, type] = k.split("|") as [string, string];
    const c = cur.get(k);
    const prev = rowsBy.get(k) ?? [];
    const prevContents = new Set(prev.map((p) => p.content));
    const contents = c?.contents ?? [];
    const user = contents.filter((x) => !prevContents.has(x));
    const w = want.get(k) ?? [];

    // ---- conflict?
    let conflict = false;
    if (w.length) {
      const userTypes = userAt.get(name) ?? new Set<string>();
      if (type === "CNAME") conflict = [...userTypes].some((t) => t !== "CNAME") || user.some((x) => !w.some((d) => d.content === x));
      else if (userTypes.has("CNAME")) conflict = true;
      else if (SINGLE.has(type)) conflict = user.some((x) => !w.some((d) => d.content === x));
      else if (type === "TXT") {
        const kinds = new Set(w.map((d) => txtKind(d.content)).filter(Boolean));
        conflict = user.some((x) => {
          const kk = txtKind(x);
          return !!kk && kinds.has(kk) && !w.some((d) => d.content === x);
        });
      }
    }
    if (conflict) {
      conflicts.push({ name: name.replace(/\.$/, ""), type, wanted: w.map((d) => d.content), found: user, source: w[0]!.source });
      rows.push(...prev); // niets veranderen
      continue;
    }

    // ---- nieuwe inhoud
    const keepUser = [...user];
    // Panelwaarden die niet meer nodig zijn: weg, behalve overgenomen (die worden weer eigen waarden).
    for (const p of prev) if (!w.some((d) => d.content === p.content) && p.adopted && contents.includes(p.content)) keepUser.push(p.content);
    const next: string[] = [...keepUser];
    for (const d of w) {
      const wasPrev = prev.find((p) => p.content === d.content);
      const adopted = wasPrev ? wasPrev.adopted : user.includes(d.content);
      rows.push({ name, type, content: d.content, source: d.source, ref: d.ref, ttl: d.ttl, adopted });
      if (!next.includes(d.content)) next.push(d.content);
    }
    const ttl = keepUser.length && c ? c.ttl : (w[0]?.ttl ?? c?.ttl ?? 60);
    const same = !!c && c.ttl === ttl && c.contents.length === next.length && next.every((x) => c.contents.includes(x));
    if (!c && next.length === 0) continue;
    if (!same) writes.push({ name, type, ttl, contents: next });
  }
  return { writes, rows, conflicts };
}

/**
 * Mag een gebruiker deze eigen waarden in een RRset zetten naast de panelwaarden (`managed`: alle beheerde rijen op die
 * naam)? null = ja, anders de reden.
 */
export function userWriteConflict(type: string, name: string, contents: string[], managedAtName: Array<{ type: string; content: string }>): "managed_cname" | "managed_single" | "managed_txt" | null {
  if (!managedAtName.length) return null;
  if (type === "CNAME") return "managed_cname";
  if (managedAtName.some((m) => m.type === "CNAME")) return "managed_cname";
  const same = managedAtName.filter((m) => m.type === type);
  if (!same.length) return null;
  if (SINGLE.has(type) && contents.some((c) => !same.some((m) => m.content === c))) return "managed_single";
  if (type === "TXT") {
    const kinds = new Set(same.map((m) => txtKind(m.content)).filter(Boolean));
    if (contents.some((c) => !same.some((m) => m.content === c) && kinds.has(txtKind(c) ?? "-"))) return "managed_txt";
  }
  void name;
  return null;
}
