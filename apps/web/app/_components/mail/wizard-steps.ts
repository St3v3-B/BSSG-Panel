/**
 * Stappen van de mail-wizard (Beheer > Mail, bij het aanzetten), afgeleid van wat er al is: het rapport van de systeemcheck
 * (mail.checks, server/mail/checks.ts; PTR/FCrDNS/HELO via de publieke resolvers, check-resolvers.ts) en de records van de
 * mailserver (mail.dns). Geen eigen checks: alleen een oordeel per stap. Puur, zodat het los te testen is.
 */
import type { MailCheck, MailCheckReport, MailDomain, MailHostDns } from "@panel/api";

export const WIZARD_STEPS = ["hostname", "ptr", "dns", "certificate", "blacklists"] as const;
export type WizardStepId = (typeof WIZARD_STEPS)[number];
export type StepState = "ok" | "fail" | "warn" | "unknown";

export interface HostsEntry {
  ip: string;
  names: string[];
}
export type HostnameIssue = { kind: "not_fqdn"; hostname: string } | { kind: "mismatch"; hostname: string } | { kind: "loopback"; entry: HostsEntry };

const norm = (h: string) => h.trim().toLowerCase().replace(/\.$/, "");
const isLoopback = (ip: string) => /^127\./.test(ip) || ip === "::1";

/**
 * Hostnaam van de machine (uit de HELO-check: `data.system` van de daemon). De hostnaam moet de mail-hostnaam zijn (FQDN),
 * en /etc/hosts mag de mail-hostnaam niet op 127.x.x.x of ::1 zetten: dan vindt de server zijn eigen naam op loopback.
 */
export function hostnameStep(report: MailCheckReport | null, mailHostname: string | null): { state: StepState; hostname: string | null; issues: HostnameIssue[] } {
  const sys = report?.checks.find((c) => c.id === "helo")?.data?.system as { hostname?: unknown; hosts?: unknown } | undefined;
  if (!sys || typeof sys.hostname !== "string" || !mailHostname) return { state: "unknown", hostname: null, issues: [] };
  const host = norm(mailHostname);
  const hn = norm(sys.hostname);
  const hosts = (Array.isArray(sys.hosts) ? sys.hosts : []) as HostsEntry[];
  const issues: HostnameIssue[] = [];
  if (!hn.includes(".")) issues.push({ kind: "not_fqdn", hostname: hn });
  else if (hn !== host) issues.push({ kind: "mismatch", hostname: hn });
  for (const e of hosts) if (isLoopback(e.ip) && e.names.map(norm).includes(host)) issues.push({ kind: "loopback", entry: e });
  return { state: issues.length ? "fail" : "ok", hostname: hn, issues };
}

const tone = (c: MailCheck): StepState => (c.ok ? "ok" : c.required ? "fail" : "warn");
const worst = (xs: StepState[]): StepState => (xs.includes("fail") ? "fail" : xs.includes("warn") ? "warn" : xs.includes("unknown") || xs.length === 0 ? "unknown" : "ok");

/** Checks uit het rapport die bij een stap horen. */
export const STEP_CHECKS: Record<Exclude<WizardStepId, "hostname" | "dns">, MailCheck["id"][]> = {
  ptr: ["ptr", "fcrdns", "helo"],
  certificate: ["certificate"],
  blacklists: ["blacklists"],
};

export function checkStep(report: MailCheckReport | null, step: keyof typeof STEP_CHECKS): { state: StepState; checks: MailCheck[] } {
  const checks = (report?.checks ?? []).filter((c) => STEP_CHECKS[step].includes(c.id));
  return { state: checks.length ? worst(checks.map(tone)) : "unknown", checks };
}

/** DNS: de records van de mailserver (A/AAAA/SPF/DMARC-autorisatie; PTR hoort bij de PTR-stap) en de DNS van de maildomeinen. */
export function dnsStep(host: MailHostDns | null | undefined, domains: MailDomain[] | null | undefined): { state: StepState; failing: MailHostDns["records"]; domainsWithErrors: MailDomain[] } {
  const recs = (host?.records ?? []).filter((r) => r.where === "dns");
  // Ook "niet verplichte" records tellen hier: zonder A-record van MAIL_HOSTNAME komt er geen certificaat.
  const failing = recs.filter((r) => r.status === "missing" || r.status === "wrong");
  const domainsWithErrors = (domains ?? []).filter((d) => d.verifiedAt && d.dnsStatus === "error");
  if (!host || recs.some((r) => r.status === "unchecked")) return { state: failing.length ? "fail" : "unknown", failing, domainsWithErrors };
  return { state: failing.length ? "fail" : domainsWithErrors.length ? "warn" : "ok", failing, domainsWithErrors };
}
