/**
 * Paden en hostnamen van de mail-autoconfig (zie autoconfig.ts). Zonder imports: draait ook in de proxy.
 */

const DOMAIN_RE = /^(?=.{3,240}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;

export function normDomain(raw: string | null | undefined): string | null {
  const d = (raw ?? "").trim().toLowerCase().replace(/\.$/, "");
  return DOMAIN_RE.test(d) ? d : null;
}

export function hostOnly(h: string | null): string {
  const v = (h ?? "").trim().toLowerCase();
  if (v.startsWith("[")) return v;
  return v.replace(/:\d+$/, "").replace(/\.$/, "");
}

/**
 * Domein uit de hostnaam `autoconfig.<domein>` / `autodiscover.<domein>`, of null. Nooit voor het panel-, node- of
 * maildomein zelf (die hebben hun eigen site).
 */
export function autoconfigHostDomain(host: string | null, env: { PANEL_DOMAIN?: string; NODE_DOMAIN?: string; MAIL_HOSTNAME?: string; [k: string]: string | undefined } = process.env): string | null {
  const h = hostOnly(host);
  if (!h || [env.PANEL_DOMAIN, env.NODE_DOMAIN, env.MAIL_HOSTNAME].some((x) => x && x.trim().toLowerCase() === h)) return null;
  const m = /^(autoconfig|autodiscover)\.(.+)$/.exec(h);
  return m ? normDomain(m[2]) : null;
}

/** Domein uit de hostnaam `mta-sts.<domein>` (MTA-STS-policy), of null; nooit het panel-, node- of maildomein. */
export function mtaStsHostDomain(host: string | null, env: { PANEL_DOMAIN?: string; NODE_DOMAIN?: string; MAIL_HOSTNAME?: string; [k: string]: string | undefined } = process.env): string | null {
  const h = hostOnly(host);
  if (!h || [env.PANEL_DOMAIN, env.NODE_DOMAIN, env.MAIL_HOSTNAME].some((x) => x && x.trim().toLowerCase() === h)) return null;
  const m = /^mta-sts\.(.+)$/.exec(h);
  return m ? normDomain(m[1]) : null;
}

/** Interne route van de MTA-STS-policy (alleen het pad /.well-known/mta-sts.txt op mta-sts.<domein>). */
export const MTA_STS_API = "/api/mail-autoconfig/mta-sts";

export const AUTOCONFIG_API = {
  config: "/api/mail-autoconfig/config",
  autodiscover: "/api/mail-autoconfig/autodiscover",
  mobileconfig: "/api/mail-autoconfig/mobileconfig",
} as const;

/**
 * Interne route handler voor een autoconfig-pad, of null. Thunderbird: `/mail/config-v1.1.xml` en
 * `/.well-known/autoconfig/mail/config-v1.1.xml`; Outlook: `/autodiscover/autodiscover.xml` in elke spelling;
 * Apple: `/apple/mail.mobileconfig`.
 */
export function autoconfigTarget(pathname: string): string | null {
  const p = pathname.toLowerCase();
  if (p === "/mail/config-v1.1.xml" || p === "/.well-known/autoconfig/mail/config-v1.1.xml") return AUTOCONFIG_API.config;
  if (p === "/autodiscover/autodiscover.xml") return AUTOCONFIG_API.autodiscover;
  if (p === "/apple/mail.mobileconfig") return AUTOCONFIG_API.mobileconfig;
  return null;
}
