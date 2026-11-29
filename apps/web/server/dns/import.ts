/**
 * Zone importeren: een geplakt zonebestand of een AXFR bij de oude provider. Panelrecords en de NS van de apex worden
 * nooit overschreven; bestaande eigen RRsets alleen met `overwrite`.
 */
import type { DnsImportResult, DnsZoneRole } from "@panel/api";
import { isIp, normZone, parseZoneFile, rrsetLines } from "@panel/api";
import { TRPCError } from "@trpc/server";
import { getEnv } from "../env";
import { dns } from "../lib/dns";
import { axfr, DnsWireError } from "../lib/dnswire";
import { canEditRecord, type ZoneRow } from "./access";
import { pdns, type RrsetChange } from "./pdns";
import { userWriteConflict } from "./plan";
import { managedAtName, syncZone, withPdns } from "./zones";

/** Privé-, loopback- en link-local-adressen: geen AXFR daarheen (SSRF), behalve op een testinstallatie. */
export function isPrivateIp(ip: string): boolean {
  if (isIp.v4(ip)) {
    const [a, b] = ip.split(".").map(Number) as [number, number];
    return a === 10 || a === 127 || a === 0 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 169 && b === 254) || (a === 100 && b >= 64 && b <= 127) || a >= 224;
  }
  const l = ip.toLowerCase();
  return l === "::1" || l === "::" || l.startsWith("fc") || l.startsWith("fd") || l.startsWith("fe80") || l.startsWith("::ffff:");
}

/** AXFR-bron → host + poort. Op een .test-installatie mag `host:poort` (tests); anders altijd poort 53. */
async function axfrTarget(server: string): Promise<{ host: string; port: number }> {
  const env = getEnv();
  let host = server.trim().toLowerCase();
  let port = 53;
  const m = /^\[?([^\]]+?)\]?:(\d{1,5})$/.exec(host);
  if (m && !isIp.v6(host)) {
    if (!env.isTestDomain) throw new TRPCError({ code: "BAD_REQUEST", message: "DNS_AXFR_PORT_NOT_ALLOWED" });
    host = m[1]!;
    port = Number(m[2]);
  }
  if (!isIp.v4(host) && !isIp.v6(host)) {
    const ips = await dns().a(host.replace(/\.$/, ""));
    if (!ips.length) throw new TRPCError({ code: "BAD_REQUEST", message: "DNS_AXFR_SERVER_UNKNOWN" });
    host = ips[0]!;
  }
  if (isPrivateIp(host) && !env.isTestDomain) throw new TRPCError({ code: "BAD_REQUEST", message: "DNS_AXFR_PRIVATE_ADDRESS" });
  return { host, port };
}

export async function importZone(
  z: ZoneRow,
  role: DnsZoneRole,
  input: { source: { kind: "zonefile"; text: string } | { kind: "axfr"; server: string }; overwrite: boolean; dryRun: boolean },
): Promise<DnsImportResult> {
  const zone = normZone(z.name);
  let text: string;
  if (input.source.kind === "zonefile") text = input.source.text;
  else {
    const t = await axfrTarget(input.source.server);
    try {
      const recs = await axfr(t.host, zone, { port: t.port, timeoutMs: 20_000, maxRecords: 20_000 });
      text = recs.filter((r) => r.content !== null).map((r) => rrsetLines({ name: r.name, type: r.type, ttl: r.ttl, contents: [r.content!] })[0]).join("\n");
    } catch (e) {
      if (e instanceof DnsWireError) throw new TRPCError({ code: "BAD_REQUEST", message: e.code === "refused" ? "DNS_AXFR_REFUSED" : `DNS_AXFR_FAILED: ${e.message}` });
      throw e;
    }
  }
  const parsed = parseZoneFile(text, zone, z.defaultTtl);
  const skipped: DnsImportResult["skipped"] = parsed.skipped.map((s) => ({ name: s.name.replace(/\.$/, ""), type: s.type, reason: s.reason, line: s.line }));
  if (parsed.rrsets.length > 5000) throw new TRPCError({ code: "BAD_REQUEST", message: "DNS_IMPORT_TOO_LARGE" });

  const pz = await withPdns(() => pdns().getZone(`${zone}.`));
  const current = new Map((pz?.rrsets ?? []).map((r) => [`${r.name}|${r.type}`, r]));
  const typesAt = new Map<string, Set<string>>();
  for (const r of pz?.rrsets ?? []) if (r.records.length) typesAt.set(r.name, new Set([...(typesAt.get(r.name) ?? []), r.type]));
  const changes: RrsetChange[] = [];
  let added = 0;
  let replaced = 0;
  for (const r of parsed.rrsets) {
    const skip = (reason: string) => skipped.push({ name: r.name.replace(/\.$/, ""), type: r.type, reason, line: null });
    if (!canEditRecord(role, zone, r.name, r.type)) {
      skip("not_allowed");
      continue;
    }
    const managed = await managedAtName(z.id, r.name);
    if (userWriteConflict(r.type, r.name, r.contents, managed)) {
      skip("managed");
      continue;
    }
    const at = typesAt.get(r.name) ?? new Set<string>();
    if ((r.type === "CNAME" && [...at].some((t) => t !== "CNAME")) || (r.type !== "CNAME" && at.has("CNAME"))) {
      skip("cname_conflict");
      continue;
    }
    const cur = current.get(`${r.name}|${r.type}`);
    const mine = new Set(managed.filter((m) => m.type === r.type).map((m) => m.content));
    const userNow = (cur?.records ?? []).map((x) => x.content).filter((c) => !mine.has(c));
    if (userNow.length && !input.overwrite) {
      skip("exists");
      continue;
    }
    const next = [...new Set([...mine, ...r.contents])];
    changes.push({ name: r.name, type: r.type, ttl: r.ttl, changetype: "REPLACE", records: next.map((c) => ({ content: c, disabled: false })) });
    if (userNow.length) replaced++;
    else added++;
    at.add(r.type);
    typesAt.set(r.name, at);
  }
  if (!input.dryRun && changes.length) {
    await withPdns(() => pdns().patchRrsets(`${zone}.`, changes));
    await syncZone(z).catch(() => {});
    await pdns().notify(`${zone}.`).catch(() => {});
  }
  return { added, replaced, skipped, dryRun: input.dryRun };
}
