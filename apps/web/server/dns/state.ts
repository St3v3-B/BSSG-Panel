/** Staat van de eigen DNS-server: aan/uit (setting `dns_server`), configuratie uit panel.env. */
import { TRPCError } from "@trpc/server";
import { getEnv } from "../env";
import { readSetting, writeSetting } from "../setup/store";

export const DNS_SETTING = "dns_server";
const CACHE_MS = 5_000;
let cache: { at: number; v: boolean } | null = null;

export async function isDnsEnabled(): Promise<boolean> {
  if (cache && Date.now() - cache.at < CACHE_MS) return cache.v;
  const v = (await readSetting<{ enabled?: boolean }>(DNS_SETTING))?.enabled === true;
  cache = { at: Date.now(), v };
  return v;
}

export async function setDnsEnabled(enabled: boolean): Promise<void> {
  await writeSetting(DNS_SETTING, { enabled });
  cache = { at: Date.now(), v: enabled };
}

export function resetDnsCache(): void {
  cache = null;
}

/** Alles wat nodig is staat in panel.env. */
export function dnsConfigured(): boolean {
  const e = getEnv();
  return !!(e.PDNS_API_KEY && e.PDNS_DB_PASSWORD && e.DNS_PRIMARY_HOSTNAME);
}

export async function assertDnsEnabled(): Promise<void> {
  if (!(await isDnsEnabled())) throw new TRPCError({ code: "PRECONDITION_FAILED", message: "DNS_DISABLED" });
}

/** De catalog zone met punt. */
export const catalogZone = () => `${getEnv().DNS_CATALOG_ZONE}.`;

/** SOA-rname uit DNS_HOSTMASTER (hostmaster@x → hostmaster.x.). */
export function soaRname(): string {
  const h = getEnv().DNS_HOSTMASTER;
  const [local, domain] = h.includes("@") ? [h.slice(0, h.indexOf("@")), h.slice(h.indexOf("@") + 1)] : ["hostmaster", h];
  return `${local.replace(/\./g, "\\.")}.${domain.replace(/\.$/, "")}.`;
}
