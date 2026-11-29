/**
 * ACME DNS-01 via de eigen DNS-server (wildcards zonder Cloudflare). Caddy (caddy-dns/powerdns) praat niet met PowerDNS
 * zelf maar met een beperkte nabootsing van de PowerDNS-API in het panel (`/api/remote/acme-dns/...`), met een token
 * per domein. Dat token kan alleen TXT-records `_acme-challenge.<hostnaam>` van dat ene domein zetten en weghalen; de
 * echte PowerDNS-sleutel verlaat het panel nooit. Zie docs/dns.md ("Wildcard certificates").
 *
 * Wat caddy-dns/powerdns (libdns/powerdns → mittwald/go-powerdns) aanroept, relatief aan server_url:
 *   GET   /servers/localhost/zones?zone=<zone.>     → [{ id, name }]
 *   GET   /servers/localhost/zones/<id>             → { id, name, rrsets }
 *   PATCH /servers/localhost/zones/<id>             { rrsets: [{ name, type, ttl, changetype, records }] }
 */
import { createHmac, timingSafeEqual } from "node:crypto";
import type { DaemonRoute } from "@panel/api";
import { normZone } from "@panel/api";
import { and, eq, isNotNull } from "drizzle-orm";
import { getDb, schema } from "../db";
import { getEnv } from "../env";
import { pdns, type RrsetChange } from "./pdns";
import { zoneForHostname } from "./zones";

const PREFIX = "acme-";

function mac(hostname: string): string {
  return createHmac("sha256", getEnv().encryptionKey).update(`acme-dns:${hostname.toLowerCase().replace(/^\*\./, "")}`).digest("base64url").slice(0, 40);
}

/**
 * Token voor één (wildcard-)hostnaam, afgeleid met de panelsleutel (past in de token-regex van de daemon:
 * [A-Za-z0-9_-]{30,64}). Zelfde hostnaam = zelfde token; het panel controleert bij elk gebruik opnieuw dat het domein
 * geverifieerd is en in een zone van dezelfde eigenaar staat.
 */
export const acmeToken = (hostname: string) => `${PREFIX}${mac(hostname)}`;

type DomainRow = typeof schema.domains.$inferSelect;

/**
 * DNS-challenge voor een wildcard-domein op eigen DNS, of null als het domein niet in een zone van dezelfde eigenaar
 * staat. `node.isLocal`: Caddy op de panelmachine bereikt het panel via het compose-netwerk.
 */
export async function ownDnsChallenge(hostname: string, serverOwnerId: number, node: { isLocal: boolean }): Promise<NonNullable<DaemonRoute["dns_challenge"]> | null> {
  const z = await zoneForHostname(hostname);
  if (!z || z.ownerUserId !== serverOwnerId) return null;
  const e = getEnv();
  return { provider: "powerdns", api_token: acmeToken(hostname), server_url: node.isLocal ? e.ACME_DNS_URL_LOCAL : e.ACME_DNS_URL_REMOTE };
}

/** Het domein bij een token, als het token klopt en het domein (nog) een geverifieerde wildcard op eigen DNS is. */
async function domainForToken(token: string | null): Promise<{ d: DomainRow; zone: string } | null> {
  const m = token ? /^acme-([A-Za-z0-9_-]{40})$/.exec(token) : null;
  if (!m) return null;
  const got = Buffer.from(m[1]!);
  const rows = await getDb()
    .select({ d: schema.domains, ownerId: schema.servers.ownerId })
    .from(schema.domains)
    .innerJoin(schema.servers, eq(schema.servers.id, schema.domains.serverId))
    .where(and(eq(schema.domains.wildcard, true), isNotNull(schema.domains.verifiedAt)));
  const r = rows.find((x) => {
    const want = Buffer.from(mac(x.d.hostname));
    return want.length === got.length && timingSafeEqual(want, got);
  });
  if (!r) return null;
  const z = await zoneForHostname(r.d.hostname);
  if (!z || z.ownerUserId !== r.ownerId) return null;
  return { d: r.d, zone: `${normZone(z.name)}.` };
}

export interface ShimResponse {
  status: number;
  body?: unknown;
}

const err = (status: number, error: string): ShimResponse => ({ status, body: { error } });

/**
 * Eén verzoek aan de nagebootste API. `path` relatief aan /api/remote/acme-dns (bv. `/servers/localhost/zones/x.`),
 * `search` de query string, `apiKey` de X-API-Key.
 */
export async function handleAcmeDns(method: string, path: string, search: URLSearchParams, apiKey: string | null, body: unknown): Promise<ShimResponse> {
  const t = await domainForToken(apiKey);
  if (!t) return err(401, "Unauthorized");
  const challenge = `_acme-challenge.${t.d.hostname.toLowerCase()}.`;
  const parts = path.split("/").filter(Boolean).map((p) => decodeURIComponent(p));
  if (parts[0] !== "servers" || parts[2] !== "zones" || parts.length > 4) return err(404, "Not found");
  const zoneParam = (parts[3] ?? search.get("zone") ?? "").toLowerCase();
  const zoneName = zoneParam.endsWith(".") ? zoneParam : `${zoneParam}.`;
  const view = { id: t.zone, name: t.zone, kind: "Native", url: `/api/v1/servers/localhost/zones/${t.zone}` };

  if (method === "GET" && parts.length === 3) {
    // ListZone(zone=...): alleen de zone van dit domein.
    return { status: 200, body: !search.get("zone") || zoneName === t.zone ? [view] : [] };
  }
  if (parts.length !== 4 || zoneName !== t.zone) return err(404, "Could not find domain");
  if (method === "GET") {
    const z = await pdns().getZone(t.zone);
    const rrsets = (z?.rrsets ?? []).filter((r) => r.name === challenge && r.type === "TXT");
    return { status: 200, body: { ...view, serial: z?.serial ?? 0, rrsets } };
  }
  if (method === "PATCH") {
    const rrsets = (body as { rrsets?: unknown })?.rrsets;
    if (!Array.isArray(rrsets) || rrsets.length === 0 || rrsets.length > 4) return err(422, "rrsets missing");
    const changes: RrsetChange[] = [];
    for (const raw of rrsets as Array<Record<string, unknown>>) {
      const name = String(raw.name ?? "").toLowerCase();
      const type = String(raw.type ?? "");
      const ct = String(raw.changetype ?? "").toUpperCase();
      if (name !== challenge || type !== "TXT") return err(403, `only TXT ${challenge} may be changed`);
      if (ct === "DELETE") {
        changes.push({ name, type, changetype: "DELETE" });
        continue;
      }
      if (ct !== "REPLACE") return err(422, "changetype must be REPLACE or DELETE");
      const recs = Array.isArray(raw.records) ? (raw.records as Array<{ content?: unknown }>) : [];
      if (recs.length === 0 || recs.length > 10) return err(422, "1 to 10 records");
      const contents = recs.map((r) => String(r.content ?? ""));
      // Een ACME-challenge is een korte base64url-waarde tussen aanhalingstekens.
      if (!contents.every((c) => /^"[A-Za-z0-9_-]{16,128}"$/.test(c))) return err(422, "invalid challenge value");
      changes.push({ name, type, ttl: 60, changetype: "REPLACE", records: contents.map((content) => ({ content, disabled: false })) });
    }
    await pdns().patchRrsets(t.zone, changes);
    await pdns().notify(t.zone).catch(() => {});
    return { status: 204 };
  }
  return err(405, "Method not allowed");
}
