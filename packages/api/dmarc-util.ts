/**
 * Gedeelde DMARC-logica (panel-api en mock): rapportadres, aanbevolen `_dmarc`-record, de autorisatie voor een
 * extern rapportadres (RFC 7489 §7.1) en het advies op basis van de cijfers.
 */
import type { DmarcAdvice, DmarcPolicy, DmarcSource, DmarcTotals } from "./dmarc-schemas";

export const DMARC_LOCAL_PART = "dmarc-reports";
/** Bewaartermijn van rapporten (op het einde van de rapportperiode). */
export const DMARC_RETENTION_DAYS = 180;

export const dmarcReportAddress = (mailHostname: string | null | undefined): string | null => (mailHostname ? `${DMARC_LOCAL_PART}@${mailHostname}` : null);

/** `_dmarc`-waarde met ons rapportadres; zonder MAIL_HOSTNAME het oude advies (`dmarc@<domein>`). */
export function dmarcRecordValue(domain: string, mailHostname: string | null | undefined, p: DmarcPolicy = "none", pct: number | null = null): string {
  const rua = dmarcReportAddress(mailHostname) ?? `dmarc@${domain}`;
  return `v=DMARC1; p=${p}${pct !== null && pct < 100 ? `; pct=${pct}` : ""}; rua=mailto:${rua}`;
}

/** Bevat een `_dmarc`-record (een van de gevonden TXT-waarden) ons rapportadres in `rua`? */
export function dmarcHasRua(txt: string[], mailHostname: string | null | undefined): boolean {
  const addr = dmarcReportAddress(mailHostname);
  if (!addr) return false;
  return txt.some((t) => {
    const rua = /(?:^|;)\s*rua\s*=\s*([^;]*)/i.exec(t)?.[1] ?? "";
    // mailto:adres[!grootte], komma-gescheiden
    return rua.split(",").some((u) => u.trim().toLowerCase().replace(/^mailto:/, "").replace(/!.*$/, "") === addr);
  });
}

/** Naam van het autorisatierecord in de zone van MAIL_HOSTNAME. */
export const dmarcAuthorizationName = (domain: string, mailHostname: string) => `${domain}._report._dmarc.${mailHostname}`;

/**
 * Niet nodig als MAIL_HOSTNAME in het beleidsdomein ligt (bv. mail.voorbeeld.nl voor voorbeeld.nl). Een vergelijking
 * van organisatiedomeinen zonder Public Suffix List: in twijfelgevallen "nodig" (een overbodig record kan geen kwaad).
 */
export const dmarcAuthorizationNeeded = (domain: string, mailHostname: string) => !(mailHostname === domain || mailHostname.endsWith(`.${domain}`));

export interface DmarcAdviceInput {
  mailHostname: string | null;
  domain: string;
  policy: { p: DmarcPolicy; pct: number | null } | null;
  totals: DmarcTotals;
  /** Bronnen voor de IP's in het advies (top op volume, en bij voorkeur ook de top van falende/doorgestuurde). */
  sources: DmarcSource[];
  /** Hoeveel dagen gegevens er zijn (oudste rapport in de periode tot nu). */
  coverageDays: number;
  /** Uit de laatste DNS-controle: bevat `_dmarc` ons rapportadres? null = onbekend. */
  ruaConfigured: boolean | null;
}

const pctOf = (a: number, b: number) => (b > 0 ? Math.round((a / b) * 1000) / 10 : 0);

/** Advies in volgorde van belang (zie DmarcAdviceId). */
export function dmarcAdvice(x: DmarcAdviceInput): DmarcAdvice[] {
  const out: DmarcAdvice[] = [];
  if (x.ruaConfigured === false && x.mailHostname) out.push({ id: "rua_missing", level: "warning", params: { record: dmarcRecordValue(x.domain, x.mailHostname, x.policy?.p ?? "none", x.policy?.pct ?? null) } });
  const total = x.totals.messages;
  if (total === 0) {
    out.push({ id: "no_reports", level: "info", params: {} });
    return out;
  }
  const failing = x.sources.filter((s) => s.failed > 0).sort((a, b) => b.failed - a.failed);
  // Aantallen uit de totalen (alle bronnen), de IP's uit de meegegeven bronnen.
  if (x.totals.failed > 0) out.push({ id: "fix_sources", level: "warning", params: { ips: failing.slice(0, 5).map((s) => s.ip), messages: x.totals.failed } });
  const fwd = x.sources.filter((s) => s.passed - s.spfAligned > 0).sort((a, b) => b.passed - b.spfAligned - (a.passed - a.spfAligned));
  const forwarded = x.totals.passed - x.totals.spfAligned;
  if (forwarded > 0) out.push({ id: "forwarding", level: "info", params: { ips: fwd.slice(0, 5).map((s) => s.ip), messages: forwarded } });

  const passPct = pctOf(x.totals.passed, total);
  const p = x.policy?.p ?? "none";
  const enough = (days: number) => x.coverageDays >= days && total >= 100;
  if (p === "none") {
    if (passPct >= 98 && enough(14)) out.push({ id: "to_quarantine", level: "info", params: { passPct, record: dmarcRecordValue(x.domain, x.mailHostname, "quarantine") } });
    else out.push({ id: "keep_policy", level: "info", params: { passPct } });
  } else if (p === "quarantine") {
    if (passPct >= 99 && enough(30)) out.push({ id: "to_reject", level: "info", params: { passPct, record: dmarcRecordValue(x.domain, x.mailHostname, "reject") } });
    else out.push({ id: "keep_policy", level: "info", params: { passPct } });
  } else if (passPct >= 99) out.push({ id: "all_good", level: "ok", params: { passPct } });
  if (x.policy && x.policy.pct !== null && x.policy.pct < 100 && p !== "none") out.push({ id: "pct_partial", level: "info", params: { pct: x.policy.pct, record: dmarcRecordValue(x.domain, x.mailHostname, p) } });
  return out;
}

/** Lege dagenreeks (UTC) van `days` dagen tot en met vandaag. */
export function dmarcDayKeys(days: number, now = new Date()): string[] {
  const out: string[] = [];
  const end = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  for (let i = days - 1; i >= 0; i--) out.push(new Date(end - i * 86_400_000).toISOString().slice(0, 10));
  return out;
}

/** Normaliseert een beleidswaarde uit een rapport (onbekend → none). */
export const dmarcPolicyOf = (v: string | null | undefined): DmarcPolicy => (v === "quarantine" || v === "reject" ? v : "none");
