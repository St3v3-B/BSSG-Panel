/**
 * MTA-STS (RFC 8461) en TLS-RPT (RFC 8460) per maildomein (docs/mail.md, "MTA-STS en TLS-RPT").
 *
 * - Policy: `https://mta-sts.<domein>/.well-known/mta-sts.txt` met `mx: <MAIL_HOSTNAME>` en de modus van het domein
 *   (testing: max_age 1 dag, enforce: 1 week). De daemon zet de route `mta-sts.<domein>` naar het panel (zoals
 *   autoconfig) voor actieve, geverifieerde domeinen met een modus en een CNAME/A die hierheen wijst; het panel geeft
 *   voor elk ander domein 404.
 * - `_mta-sts.<domein>` TXT: `v=STSv1; id=<id>`; id = de eerste 20 hextekens van de SHA-256 van de policy-tekst, dus
 *   een nieuw id bij elke wijziging (modus, MAIL_HOSTNAME), zonder iets te bewaren.
 * - `_smtp._tls.<domein>` TXT: `v=TLSRPTv1; rua=mailto:tls-reports@<MAIL_HOSTNAME>`; die rapporten verwerkt tlsrpt.ts.
 */
import { createHash } from "node:crypto";
import type { MailMtaStsMode } from "@panel/api";
import { and, eq, isNotNull } from "drizzle-orm";
import { getDb, schema } from "../db";
import { getEnv } from "../env";
import { mtaStsHostDomain } from "./autoconfig-paths";

export const MTA_STS_PATH = "/.well-known/mta-sts.txt";
export const TLSRPT_LOCAL_PART = "tls-reports";

export const MTA_STS_MAX_AGE: Record<Exclude<MailMtaStsMode, "none">, number> = { testing: 86_400, enforce: 604_800 };

export function normMtaStsMode(v: string | null | undefined): MailMtaStsMode {
  return v === "none" || v === "enforce" ? v : "testing";
}

/** De policy-tekst (RFC 8461 §3.2), regels met CRLF. */
export function mtaStsPolicy(mode: Exclude<MailMtaStsMode, "none">, mailHostname: string): string {
  return ["version: STSv1", `mode: ${mode}`, `mx: ${mailHostname}`, `max_age: ${MTA_STS_MAX_AGE[mode]}`, ""].join("\r\n");
}

/** Id voor `_mta-sts` (1–32 alfanumerieke tekens): verandert met de policy. */
export function mtaStsId(policy: string): string {
  return createHash("sha256").update(policy).digest("hex").slice(0, 20);
}

export const mtaStsRecordValue = (mode: Exclude<MailMtaStsMode, "none">, mailHostname: string) => `v=STSv1; id=${mtaStsId(mtaStsPolicy(mode, mailHostname))}`;
export const tlsRptAddress = (mailHostname: string | null | undefined) => (mailHostname ? `${TLSRPT_LOCAL_PART}@${mailHostname}` : null);
export const tlsRptRecordValue = (mailHostname: string) => `v=TLSRPTv1; rua=mailto:${tlsRptAddress(mailHostname)}`;

/** `v=STSv1; id=…` uit een TXT-waarde (null = geen STS-record). */
export function parseStsTxt(txt: string): { id: string | null } | null {
  const t = txt.trim();
  if (!/^v=STSv1\s*(;|$)/i.test(t)) return null;
  const m = /(?:^|;)\s*id=([A-Za-z0-9]{1,32})\s*(?:;|$)/.exec(t);
  return { id: m?.[1] ?? null };
}

/** Wijst de rua van een TLSRPT-record naar ons adres? */
export function tlsRptPointsHere(txt: string, mailHostname: string): boolean {
  const t = txt.trim();
  if (!/^v=TLSRPTv1\s*(;|$)/i.test(t)) return false;
  const rua = /(?:^|;)\s*rua=([^;]*)/i.exec(t)?.[1] ?? "";
  return rua.split(",").some((u) => u.trim().toLowerCase() === `mailto:${tlsRptAddress(mailHostname)}`.toLowerCase());
}

// ---------- policy serveren ----------

const policyCache = new Map<string, { mode: MailMtaStsMode | null; until: number }>();

/** Alleen voor tests (en na setMtaSts, zodat een nieuwe modus meteen geldt). */
export function clearMtaStsCache(domain?: string): void {
  if (domain) policyCache.delete(domain);
  else policyCache.clear();
}

/** Modus van een actief, geverifieerd domein (null = niet bediend); een minuut gecachet. */
async function servedMode(domain: string): Promise<MailMtaStsMode | null> {
  const now = Date.now();
  const c = policyCache.get(domain);
  if (c && c.until > now) return c.mode;
  let mode: MailMtaStsMode | null = null;
  try {
    const [r] = await getDb()
      .select({ mode: schema.mailDomains.mtaStsMode })
      .from(schema.mailDomains)
      .where(and(eq(schema.mailDomains.domain, domain), eq(schema.mailDomains.active, true), isNotNull(schema.mailDomains.verifiedAt)))
      .limit(1);
    mode = r ? normMtaStsMode(r.mode) : null;
  } catch {
    return null;
  }
  if (policyCache.size > 5000) policyCache.clear();
  policyCache.set(domain, { mode, until: now + 60_000 });
  return mode;
}

const notFound = () => new Response("not found\n", { status: 404, headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" } });

/**
 * GET /.well-known/mta-sts.txt op mta-sts.<domein> (herschreven door server/proxy.ts): de policy als text/plain, of 404
 * voor een onbekend, ongeverifieerd of inactief domein en voor modus none (zelfde antwoord, geen informatie).
 */
export async function handleMtaSts(req: Request): Promise<Response> {
  const host = getEnv().MAIL_HOSTNAME;
  const domain = mtaStsHostDomain(req.headers.get("host"));
  if (!host || !domain) return notFound();
  const mode = await servedMode(domain);
  if (!mode || mode === "none") return notFound();
  return new Response(mtaStsPolicy(mode, host), { status: 200, headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "max-age=300" } });
}
