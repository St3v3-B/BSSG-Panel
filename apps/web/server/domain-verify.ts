/**
 * Domeinverificatie voor webdomeinen (security-review punt 1/12): een niet-admin bewijst eigendom met een TXT-record
 * voordat het panel een Caddy-route (dus een certificaat), een relay-host of DNS-records via een provider zet.
 *
 * - Zelfde patroon als de maildomeinen (`mail/quota.ts`): TXT `_bssg-verify.<naam>` = `bssg-verify=<token>`,
 *   beoordeeld met `judgeVerification`. Een maildomein en een webdomein kunnen dus hetzelfde soort record gebruiken.
 * - Het token hoort bij de **eigenaar van de server** (HMAC van het user-id met de panelsleutel), niet bij één rij:
 *   één record op de apex dekt al zijn hostnamen, en het blijft hetzelfde als iemand anders de rij tussendoor
 *   claimt en de echte eigenaar hem overneemt (zie `claimFromOther`).
 * - Elk niveau van de hostnaam tot en met de apex telt (`_bssg-verify.www.klant.test` of `_bssg-verify.klant.test`):
 *   wie de zone van een bovenliggende naam beheert, beheert ook de subdomeinen.
 * - Al bewezen: een hostnaam gelijk aan of onder een geverifieerd webdomein of maildomein van dezelfde eigenaar.
 */
import { createHmac } from "node:crypto";
import type { DomainVerification } from "@panel/api";
import { and, eq, isNotNull, isNull, sql } from "drizzle-orm";
import { getDb, schema } from "./db";
import { getEnv } from "./env";
import { apexOf, dns, type DnsLookup } from "./lib/dns";
import { judgeVerification, verifyName, verifyValue } from "./mail/quota";

type DomainRow = typeof schema.domains.$inferSelect;

/** Opgeslagen in domains.verify_check. */
export interface StoredVerifyCheck {
  status: "ok" | "missing" | "wrong";
  actual: string[];
  checkedAt: string;
}

/** Verificatietoken van een gebruiker (stabiel, niet te raden zonder de panelsleutel). */
export function domainVerifyToken(userId: number): string {
  return createHmac("sha256", getEnv().encryptionKey).update(`domain-verify:${userId}`).digest("base64url").slice(0, 24);
}

/** De TXT-waarde voor een gebruiker: `bssg-verify=<token>`. */
export const domainVerifyValue = (userId: number) => verifyValue(domainVerifyToken(userId));

/** Namen waarop het record mag staan: de hostnaam en elk bovenliggend niveau tot en met de apex. */
export function verifyNames(hostname: string): string[] {
  const host = hostname.replace(/^\*\./, "").toLowerCase();
  const apex = apexOf(host);
  const out: string[] = [];
  let cur = host;
  for (;;) {
    out.push(verifyName(cur));
    if (cur === apex || !cur.includes(".")) break;
    cur = cur.slice(cur.indexOf(".") + 1);
  }
  return out;
}

/** Zoekt de TXT-records op alle toegestane namen (nep-resolver in tests) en beoordeelt ze. */
export async function checkOwnership(hostname: string, userId: number, l: DnsLookup = dns()): Promise<StoredVerifyCheck> {
  const names = verifyNames(hostname);
  const found = l.txt ? (await Promise.all(names.map((n) => l.txt!(n)))).flat() : [];
  const actual = [...new Set(found.map((x) => x.trim()))].filter((x) => x.startsWith("bssg-verify=")).sort();
  const status = judgeVerification(domainVerifyToken(userId), actual);
  return { status: status === "ok" ? "ok" : status === "wrong" ? "wrong" : "missing", actual, checkedAt: new Date().toISOString() };
}

const under = (host: string, base: string) => host === base || host.endsWith(`.${base}`);

/**
 * Heeft deze eigenaar al een geverifieerde naam die `hostname` dekt (gelijk of bovenliggend)? Telt webdomeinen op
 * al zijn servers, zijn geverifieerde maildomeinen en zijn geverifieerde zones op eigen DNS.
 */
export async function coveredForOwner(ownerId: number, hostname: string): Promise<boolean> {
  const db = getDb();
  const web = await db
    .select({ h: schema.domains.hostname })
    .from(schema.domains)
    .innerJoin(schema.servers, eq(schema.servers.id, schema.domains.serverId))
    .where(and(eq(schema.servers.ownerId, ownerId), isNotNull(schema.domains.verifiedAt)));
  if (web.some((r) => under(hostname, r.h))) return true;
  const mail = await db
    .select({ h: schema.mailDomains.domain })
    .from(schema.mailDomains)
    .where(and(eq(schema.mailDomains.ownerUserId, ownerId), isNotNull(schema.mailDomains.verifiedAt)));
  if (mail.some((r) => under(hostname, r.h.toLowerCase()))) return true;
  const zones = await db
    .select({ h: schema.dnsZones.name })
    .from(schema.dnsZones)
    .where(and(eq(schema.dnsZones.ownerUserId, ownerId), isNotNull(schema.dnsZones.verifiedAt)));
  return zones.some((r) => under(hostname, r.h.toLowerCase()));
}

/** Ongeverifieerde rijen van deze eigenaar die onder `hostname` vallen (worden mee geverifieerd). */
export async function pendingUnder(ownerId: number, hostname: string): Promise<Array<{ d: DomainRow; uuid: string }>> {
  const rows = await getDb()
    .select({ d: schema.domains, uuid: schema.servers.uuid })
    .from(schema.domains)
    .innerJoin(schema.servers, eq(schema.servers.id, schema.domains.serverId))
    .where(and(eq(schema.servers.ownerId, ownerId), isNull(schema.domains.verifiedAt), sql`(${schema.domains.hostname} = ${hostname} or ${schema.domains.hostname} like ${`%.${hostname}`})`));
  return rows.filter((r) => under(r.d.hostname, hostname));
}

/** Verificatieblok voor de API: null als het domein geverifieerd is. */
export function verificationOf(d: Pick<DomainRow, "hostname" | "verifiedAt" | "verifyCheck">, ownerId: number): DomainVerification | null {
  if (d.verifiedAt) return null;
  const c = d.verifyCheck as StoredVerifyCheck | null;
  return {
    name: verifyName(apexOf(d.hostname.replace(/^\*\./, ""))),
    value: domainVerifyValue(ownerId),
    status: c?.status ?? "unchecked",
    actual: c?.actual ?? [],
    checkedAt: c ? new Date(c.checkedAt) : null,
  };
}
