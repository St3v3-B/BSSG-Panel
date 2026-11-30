/**
 * Eigen DNS: namen, waarden en zonebestanden. Gedeeld door de server (validatie vóór PowerDNS) en het scherm
 * (meteen een foutmelding in de editor). Zie docs/dns.md.
 *
 * Twee notaties:
 * - **waarde** (API en scherm): wat een mens typt. Doelen zonder punt aan het eind (`mail.example.test`), TXT als
 *   platte tekst zonder aanhalingstekens, CAA als `0 issue "letsencrypt.org"`.
 * - **content** (PowerDNS-API, zonebestanden): presentatievorm met volledige namen (`mail.example.test.`), TXT als
 *   een of meer strings tussen aanhalingstekens (elk hooguit 255 bytes).
 */

/** Typen die de editor kent. ALIAS alleen op de apex (PowerDNS lost hem zelf op: `expand-alias`). */
export const DNS_RECORD_TYPES = ["A", "AAAA", "CNAME", "MX", "TXT", "SRV", "CAA", "NS", "ALIAS"] as const;
export type DnsEditableType = (typeof DNS_RECORD_TYPES)[number];
/** Typen die een import overneemt maar de editor niet bewerkt (ze blijven staan, zichtbaar en verwijderbaar). */
export const DNS_IMPORT_ONLY_TYPES = ["PTR", "TLSA", "SSHFP", "HTTPS", "SVCB", "DS", "NAPTR", "LOC"] as const;
/** Typen die PowerDNS zelf beheert (SOA, DNSSEC); nooit importeren of bewerken. */
export const DNS_SYSTEM_TYPES = ["SOA", "DNSKEY", "RRSIG", "NSEC", "NSEC3", "NSEC3PARAM", "CDS", "CDNSKEY"] as const;

/** Keuzes voor de TTL in het scherm (seconden). Standaard 60: een nieuwe of gewijzigde naam werkt vrijwel meteen. */
export const DNS_TTL_CHOICES = [1, 30, 60, 300, 900, 3600, 14400, 86400] as const;
export const DNS_DEFAULT_TTL = 60;
/** SOA-minimum (negative TTL): zo lang onthoudt een resolver "bestaat niet". */
export const DNS_NEGATIVE_TTL = 60;
export const DNS_MIN_TTL = 1;
export const DNS_MAX_TTL = 86400;

const LABEL = /^(?:[a-z0-9_](?:[a-z0-9_-]{0,61}[a-z0-9_])?|\*)$/;
const HOST_LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

/** Kleine letters, zonder punt aan het eind. */
export const normZone = (z: string) => z.trim().toLowerCase().replace(/\.$/, "");

/** Geldige zonenaam: minstens twee labels, geen wildcard of underscore. */
export function isZoneName(z: string): boolean {
  const n = normZone(z);
  if (n.length < 3 || n.length > 253) return false;
  const labels = n.split(".");
  return labels.length >= 2 && labels.every((l) => HOST_LABEL.test(l)) && /^[a-z][a-z0-9-]*$/.test(labels.at(-1)!);
}

// ---------- nameserver-hostnamen (Beheer › Instellingen › DNS-server › Nameservers) ----------

/** Waarom een NS-hostnaam niet mag: geen geldige FQDN, dubbel in de set, of gelijk aan de apex van een zone. */
export type NsHostnameError = "invalid" | "duplicate" | "zone_apex";

/** De zone (uit `zones`, zonder punt) waarin deze hostnaam ligt (de langste), of null. De apex zelf telt mee. */
export function zoneOfHost(host: string, zones: readonly string[]): string | null {
  const h = normZone(host);
  let best: string | null = null;
  for (const z of zones) {
    const n = normZone(z);
    if ((h === n || h.endsWith(`.${n}`)) && (!best || n.length > best.length)) best = n;
  }
  return best;
}

/**
 * Fout per hostnaam in een NS-set (zelfde volgorde als `hosts`), null = in orde. `zones`: alle zones op het panel
 * (een NS-hostnaam gelijk aan een zone-apex botst met de records van die zone).
 */
export function nsHostnameErrors(hosts: readonly string[], zones: readonly string[]): (NsHostnameError | null)[] {
  const norm = hosts.map(normZone);
  const apex = new Set(zones.map(normZone));
  return norm.map((h, i) => {
    if (!isZoneName(h)) return "invalid";
    if (norm.indexOf(h) !== i || norm.lastIndexOf(h) !== i) return "duplicate";
    if (apex.has(h)) return "zone_apex";
    return null;
  });
}

/** "NS-domein instellen": ns1.<domein>, ns2.<domein>, … voor `count` nameservers in de huidige volgorde. */
export function nsHostnamesFor(domain: string, count: number): string[] {
  const d = normZone(domain);
  return Array.from({ length: count }, (_, i) => `ns${i + 1}.${d}`);
}

/** Geldige hostnaam als doel (CNAME/MX/NS/SRV/ALIAS): letters, cijfers, koppeltekens, underscores toegestaan. */
export function isTargetHost(h: string): boolean {
  const n = h.toLowerCase().replace(/\.$/, "");
  if (!n || n.length > 253) return false;
  return n.split(".").every((l) => /^[a-z0-9_](?:[a-z0-9_-]{0,61}[a-z0-9])?$/.test(l));
}

/**
 * Relatieve naam ("@", "www", "_dmarc") of volledige naam (met punt aan het eind) → volledige naam met punt.
 * null als de naam ongeldig is of buiten de zone valt.
 */
export function absName(name: string, zone: string): string | null {
  const z = normZone(zone);
  let n = name.trim().toLowerCase();
  if (n === "" || n === "@") return `${z}.`;
  if (n.endsWith(".")) {
    n = n.slice(0, -1);
    if (n !== z && !n.endsWith(`.${z}`)) return null;
  } else if (n === z || n.endsWith(`.${z}`)) {
    // "www.example.test" zonder punt: ook goed (wat mensen plakken)
  } else {
    n = `${n}.${z}`;
  }
  if (n.length > 253) return null;
  const rel = n === z ? [] : n.slice(0, -(z.length + 1)).split(".");
  if (rel.some((l) => !LABEL.test(l))) return null;
  // Een wildcard alleen als meest linkse label.
  if (rel.slice(1).includes("*")) return null;
  return `${n}.`;
}

/** Volledige naam (met of zonder punt) → relatief ("@" voor de apex). */
export function relName(fqdn: string, zone: string): string {
  const z = normZone(zone);
  const n = fqdn.toLowerCase().replace(/\.$/, "");
  if (n === z) return "@";
  return n.endsWith(`.${z}`) ? n.slice(0, -(z.length + 1)) : n;
}

const isIpv4 = (v: string) => /^(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(\.(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$/.test(v);
function isIpv6(v: string): boolean {
  if (!/^[0-9a-f:.]+$/i.test(v) || !v.includes(":")) return false;
  const dbl = v.split("::");
  if (dbl.length > 2) return false;
  const parts = (s: string) => (s === "" ? [] : s.split(":"));
  let groups = [...parts(dbl[0]!), ...(dbl.length === 2 ? parts(dbl[1]!) : [])];
  const last = groups.at(-1);
  let extra = 0;
  if (last && last.includes(".")) {
    if (!isIpv4(last)) return false;
    groups = groups.slice(0, -1);
    extra = 2;
  }
  if (!groups.every((g) => /^[0-9a-f]{1,4}$/i.test(g))) return false;
  const n = groups.length + extra;
  return dbl.length === 2 ? n < 8 : n === 8;
}
export const isIp = { v4: isIpv4, v6: isIpv6 };

const dot = (h: string) => (h === "." ? "." : `${h.toLowerCase().replace(/\.$/, "")}.`);
const undot = (h: string) => (h === "." ? "." : h.replace(/\.$/, ""));
const uint = (s: string | undefined, max: number) => !!s && /^\d+$/.test(s) && Number(s) <= max;

/** Platte tekst → TXT-content: strings van hooguit 255 bytes tussen aanhalingstekens, met `"` en `\` ge-escaped. */
export function txtToContent(text: string): string {
  const bytes = new TextEncoder().encode(text);
  const chunks: string[] = [];
  // Op bytegrenzen knippen zonder een UTF-8-teken te breken.
  let i = 0;
  do {
    let end = Math.min(i + 255, bytes.length);
    while (end < bytes.length && end > i && (bytes[end]! & 0xc0) === 0x80) end--;
    chunks.push(new TextDecoder().decode(bytes.slice(i, end)));
    i = end;
  } while (i < bytes.length);
  return chunks.map((c) => `"${c.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`).join(" ");
}

/** TXT-content (een of meer strings) → platte tekst (strings aan elkaar). Ongequote woorden tellen ook mee. */
export function contentToTxt(content: string): string {
  const out: string[] = [];
  const re = /"((?:[^"\\]|\\.)*)"|(\S+)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(content))) {
    const raw = m[1] ?? m[2] ?? "";
    out.push(raw.replace(/\\(\d{3}|.)/g, (_, e: string) => (/^\d{3}$/.test(e) ? String.fromCharCode(Number(e)) : e)));
  }
  return out.join("");
}

export type ValueResult = { ok: true; content: string } | { ok: false; error: DnsValueError };
/** Foutcodes voor het scherm (vertaald in de UI). */
export type DnsValueError =
  | "invalid_ipv4"
  | "invalid_ipv6"
  | "invalid_target"
  | "invalid_mx"
  | "invalid_srv"
  | "invalid_caa"
  | "txt_too_long"
  | "empty"
  | "unsupported_type";

/** Waarde (zoals getypt) → PowerDNS-content, met validatie. */
export function valueToContent(type: string, value: string): ValueResult {
  const v = type === "TXT" ? value : value.trim().replace(/\s+/g, " ");
  if (type !== "TXT" && !v) return { ok: false, error: "empty" };
  switch (type) {
    case "A":
      return isIpv4(v) ? { ok: true, content: v } : { ok: false, error: "invalid_ipv4" };
    case "AAAA":
      return isIpv6(v) ? { ok: true, content: v.toLowerCase() } : { ok: false, error: "invalid_ipv6" };
    case "CNAME":
    case "NS":
    case "ALIAS":
    case "PTR":
      return isTargetHost(v) ? { ok: true, content: dot(v) } : { ok: false, error: "invalid_target" };
    case "MX": {
      const [prio, host, ...rest] = v.split(" ");
      if (rest.length || !uint(prio, 65535) || !host || (host !== "." && !isTargetHost(host))) return { ok: false, error: "invalid_mx" };
      return { ok: true, content: `${Number(prio)} ${dot(host)}` };
    }
    case "SRV": {
      const [prio, weight, port, host, ...rest] = v.split(" ");
      if (rest.length || !uint(prio, 65535) || !uint(weight, 65535) || !uint(port, 65535) || !host || (host !== "." && !isTargetHost(host))) return { ok: false, error: "invalid_srv" };
      return { ok: true, content: `${Number(prio)} ${Number(weight)} ${Number(port)} ${dot(host)}` };
    }
    case "CAA": {
      const m = /^(\d{1,3}) ([a-z0-9]{1,15}) (?:"((?:[^"\\]|\\.)*)"|(\S+))$/i.exec(v);
      if (!m || Number(m[1]) > 255) return { ok: false, error: "invalid_caa" };
      const tag = m[2]!.toLowerCase();
      const val = m[3] ?? m[4] ?? "";
      if (["issue", "issuewild"].includes(tag) && !/^[a-z0-9.;=\- ]*$/i.test(val)) return { ok: false, error: "invalid_caa" };
      return { ok: true, content: `${Number(m[1])} ${tag} "${val.replace(/"/g, '\\"')}"` };
    }
    case "TXT": {
      if (!value.length) return { ok: false, error: "empty" };
      if (new TextEncoder().encode(value).length > 4000) return { ok: false, error: "txt_too_long" };
      return { ok: true, content: txtToContent(value) };
    }
    default:
      return { ok: false, error: "unsupported_type" };
  }
}

/** PowerDNS-content → waarde voor het scherm. */
export function contentToValue(type: string, content: string): string {
  switch (type) {
    case "TXT":
      return contentToTxt(content);
    case "CNAME":
    case "NS":
    case "ALIAS":
    case "PTR":
      return undot(content);
    case "MX": {
      const [p, h] = content.split(/\s+/);
      return `${p} ${undot(h ?? "")}`;
    }
    case "SRV": {
      const [p, w, port, h] = content.split(/\s+/);
      return `${p} ${w} ${port} ${undot(h ?? "")}`;
    }
    default:
      return content;
  }
}

export type RrsetError =
  | "invalid_name"
  | "cname_at_apex"
  | "cname_single"
  | "alias_not_apex"
  | "alias_single"
  | "ns_at_apex"
  | "wildcard_ns"
  | "too_many_values"
  | "invalid_ttl"
  | "duplicate_value"
  | "type_not_editable";

/**
 * Een RRset uit de editor controleren en omzetten. `values` in de waarde-notatie. Geeft de volledige naam en de
 * contents (in PowerDNS-notatie), of de eerste fout (per waarde met de index).
 */
export function validateRrset(
  zone: string,
  input: { name: string; type: string; ttl: number; values: string[] },
): { ok: true; fqdn: string; contents: string[] } | { ok: false; error: RrsetError | DnsValueError; index?: number } {
  if (!(DNS_RECORD_TYPES as readonly string[]).includes(input.type)) return { ok: false, error: "type_not_editable" };
  const fqdn = absName(input.name, zone);
  if (!fqdn) return { ok: false, error: "invalid_name" };
  const apex = fqdn === `${normZone(zone)}.`;
  if (!Number.isInteger(input.ttl) || input.ttl < DNS_MIN_TTL || input.ttl > DNS_MAX_TTL) return { ok: false, error: "invalid_ttl" };
  if (input.values.length === 0 || input.values.length > 100) return { ok: false, error: "too_many_values" };
  if (input.type === "CNAME" && apex) return { ok: false, error: "cname_at_apex" };
  if (input.type === "CNAME" && input.values.length > 1) return { ok: false, error: "cname_single" };
  if (input.type === "ALIAS" && !apex) return { ok: false, error: "alias_not_apex" };
  if (input.type === "ALIAS" && input.values.length > 1) return { ok: false, error: "alias_single" };
  if (input.type === "NS" && apex) return { ok: false, error: "ns_at_apex" };
  if (input.type === "NS" && fqdn.startsWith("*.")) return { ok: false, error: "wildcard_ns" };
  const contents: string[] = [];
  for (const [i, v] of input.values.entries()) {
    const r = valueToContent(input.type, v);
    if (!r.ok) return { ok: false, error: r.error, index: i };
    if (contents.includes(r.content)) return { ok: false, error: "duplicate_value", index: i };
    contents.push(r.content);
  }
  return { ok: true, fqdn, contents };
}

// ---------- zonebestanden ----------

export interface ParsedRrset {
  /** Volledige naam met punt. */
  name: string;
  type: string;
  ttl: number;
  contents: string[];
}

export interface ZoneParseResult {
  rrsets: ParsedRrset[];
  skipped: Array<{ line: number; name: string; type: string; reason: "system_type" | "apex_ns" | "unsupported_type" | "out_of_zone" | "syntax" | "invalid_value" }>;
}

/** Splitst een regel in tokens; strings tussen aanhalingstekens blijven één token (met aanhalingstekens). */
function tokenize(line: string): string[] {
  const out: string[] = [];
  const re = /"(?:[^"\\]|\\.)*"|[^\s"]+/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(line))) out.push(m[0]);
  return out;
}

/** Commentaar (`;` buiten aanhalingstekens) weghalen. */
function stripComment(line: string): string {
  let q = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (c === "\\") {
      i++;
      continue;
    }
    if (c === '"') q = !q;
    else if (c === ";" && !q) return line.slice(0, i);
  }
  return line;
}

const TTL_RE = /^\d+[smhdw]?$/i;
function parseTtl(t: string): number {
  const m = /^(\d+)([smhdw]?)$/i.exec(t)!;
  const mult = { "": 1, s: 1, m: 60, h: 3600, d: 86400, w: 604800 }[m[2]!.toLowerCase() as "" | "s"] ?? 1;
  return Number(m[1]) * mult;
}

const KNOWN = new Set<string>([...DNS_RECORD_TYPES, ...DNS_IMPORT_ONLY_TYPES, ...DNS_SYSTEM_TYPES]);
const isType = (t: string) => KNOWN.has(t.toUpperCase()) || /^TYPE\d+$/i.test(t);

/**
 * Leest een zonebestand (RFC 1035-presentatievorm, zoals een export van een provider of `dig AXFR`): `$ORIGIN`,
 * `$TTL`, `@`, relatieve namen, haakjes over meerdere regels, commentaar, een weggelaten naam (= vorige), TTL en
 * klasse in beide volgordes. SOA, DNSSEC-records en de NS van de apex worden overgeslagen (die beheert het panel).
 * Doelen in CNAME/MX/NS/SRV/ALIAS/PTR worden volledige namen.
 */
export function parseZoneFile(text: string, zone: string, defaultTtl = DNS_DEFAULT_TTL): ZoneParseResult {
  const z = normZone(zone);
  let origin = `${z}.`;
  let ttl = defaultTtl;
  let last = origin;
  const sets = new Map<string, ParsedRrset>();
  const skipped: ZoneParseResult["skipped"] = [];

  // Logische regels: haakjes samenvoegen.
  const lines: Array<{ no: number; text: string; leadingSpace: boolean }> = [];
  const raw = text.replace(/\r\n?/g, "\n").split("\n");
  for (let i = 0; i < raw.length; i++) {
    let l = stripComment(raw[i]!);
    const start = i;
    let depth = (l.match(/\(/g)?.length ?? 0) - (l.match(/\)/g)?.length ?? 0);
    while (depth > 0 && i + 1 < raw.length) {
      const next = stripComment(raw[++i]!);
      depth += (next.match(/\(/g)?.length ?? 0) - (next.match(/\)/g)?.length ?? 0);
      l += ` ${next}`;
    }
    const leadingSpace = /^\s/.test(l);
    l = l.replace(/[()]/g, " ");
    if (l.trim()) lines.push({ no: start + 1, text: l, leadingSpace });
  }

  const abs = (n: string) => (n === "@" ? origin : n.endsWith(".") ? n.toLowerCase() : `${n.toLowerCase()}.${origin}`);

  for (const { no, text: l, leadingSpace } of lines) {
    const tok = tokenize(l);
    if (tok[0]!.toUpperCase() === "$ORIGIN") {
      if (tok[1]) origin = abs(tok[1]);
      continue;
    }
    if (tok[0]!.toUpperCase() === "$TTL") {
      if (tok[1] && TTL_RE.test(tok[1])) ttl = parseTtl(tok[1]);
      continue;
    }
    if (tok[0]!.startsWith("$")) continue; // $INCLUDE e.d.: niet ondersteund
    let i = 0;
    let name = last;
    if (!leadingSpace) {
      name = abs(tok[0]!);
      i = 1;
    }
    let rttl = ttl;
    // [ttl] [class] of [class] [ttl]
    for (let k = 0; k < 2 && i < tok.length; k++) {
      if (TTL_RE.test(tok[i]!) && !isType(tok[i]!)) rttl = parseTtl(tok[i++]!);
      else if (/^(IN|CH|HS|CS)$/i.test(tok[i]!)) i++;
    }
    const type = tok[i]?.toUpperCase();
    const rdata = tok.slice(i + 1);
    last = name;
    if (!type || rdata.length === 0 || !/^[A-Z][A-Z0-9]*$/.test(type)) {
      skipped.push({ line: no, name, type: type ?? "", reason: "syntax" });
      continue;
    }
    if (name !== `${z}.` && !name.endsWith(`.${z}.`)) {
      skipped.push({ line: no, name, type, reason: "out_of_zone" });
      continue;
    }
    if ((DNS_SYSTEM_TYPES as readonly string[]).includes(type)) {
      skipped.push({ line: no, name, type, reason: "system_type" });
      continue;
    }
    if (type === "NS" && name === `${z}.`) {
      skipped.push({ line: no, name, type, reason: "apex_ns" });
      continue;
    }
    if (!KNOWN.has(type)) {
      skipped.push({ line: no, name, type, reason: "unsupported_type" });
      continue;
    }
    let content: string;
    switch (type) {
      case "CNAME":
      case "NS":
      case "ALIAS":
      case "PTR":
        content = abs(rdata[0]!);
        break;
      case "MX":
        content = `${rdata[0]} ${abs(rdata[1] ?? ".")}`;
        break;
      case "SRV":
        content = `${rdata[0]} ${rdata[1]} ${rdata[2]} ${rdata[3] === "." ? "." : abs(rdata[3] ?? ".")}`;
        break;
      case "TXT":
        content = rdata.map((t) => (t.startsWith('"') ? t : `"${t.replace(/"/g, '\\"')}"`)).join(" ");
        break;
      default:
        content = rdata.join(" ");
    }
    // Waarden van bewerkbare typen controleren (een zonebestand kan van alles bevatten).
    if ((DNS_RECORD_TYPES as readonly string[]).includes(type)) {
      const r = valueToContent(type, contentToValue(type, content));
      if (!r.ok) {
        skipped.push({ line: no, name, type, reason: "invalid_value" });
        continue;
      }
      content = r.content;
    }
    const key = `${name}|${type}`;
    const cur = sets.get(key);
    if (cur) {
      if (!cur.contents.includes(content)) cur.contents.push(content);
      cur.ttl = Math.min(cur.ttl, rttl);
    } else sets.set(key, { name, type, ttl: rttl, contents: [content] });
  }
  return { rrsets: [...sets.values()], skipped };
}

/** Een RRset als regels voor een zonebestand. */
export function rrsetLines(r: { name: string; type: string; ttl: number; contents: string[] }): string[] {
  return r.contents.map((c) => `${r.name}\t${r.ttl}\tIN\t${r.type}\t${c}`);
}
