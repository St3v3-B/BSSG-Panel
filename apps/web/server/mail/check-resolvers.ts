/**
 * PTR, FCrDNS en HELO zoals de rest van het internet ze ziet.
 *
 * De daemon draait de systeemcheck op de host en gebruikt daarbij de resolver van de host (systemd-resolved, daarachter
 * de DNS-servers van de hoster) en /etc/hosts. Dat geeft schijnfouten: een hoster-resolver die een oude PTR nog een dag
 * cachet, of een PTR-naam die via `127.0.1.1 <naam>` in /etc/hosts naar 127.0.1.1 wijst. Het panel beoordeelt deze drie
 * checks daarom opnieuw met vragen rechtstreeks aan de publieke resolvers (1.1.1.1 en 8.8.8.8, ../lib/dns-wire.ts:
 * nooit /etc/hosts of de systeemresolver). Wijkt de host af van de publieke resolvers, dan staan beide antwoorden in
 * `data.resolvers` met een hint (de hoster cachet de oude waarde nog, TTL).
 */
import type { MailCheckReport } from "@panel/api";
import { QTYPE, queryRecords, reverseName } from "../lib/dns-wire";

export const PUBLIC_RESOLVERS = ["1.1.1.1", "8.8.8.8"];

/** Eén resolver: antwoord (namen of adressen) met de hoogste TTL, of een fout. */
export interface ResolverAnswer {
  server: string;
  values: string[];
  ttl: number | null;
  error?: string;
}

/** Vraagt elke publieke resolver apart (tests vervangen dit met setResolverLookup). */
export interface ResolverLookup {
  ptr(ip: string): Promise<ResolverAnswer[]>;
  addr(name: string, v6: boolean): Promise<ResolverAnswer[]>;
}

async function each(name: string, type: number): Promise<ResolverAnswer[]> {
  return Promise.all(
    PUBLIC_RESOLVERS.map(async (server): Promise<ResolverAnswer> => {
      try {
        const r = await queryRecords(server, name, type, { timeoutMs: 3000 });
        return { server, values: [...new Set(r.records.map((x) => x.value))].sort(), ttl: r.records.length ? Math.max(...r.records.map((x) => x.ttl)) : null };
      } catch (e) {
        return { server, values: [], ttl: null, error: (e as Error).message };
      }
    }),
  );
}

export const publicResolvers: ResolverLookup = {
  ptr: (ip) => each(reverseName(ip), QTYPE.PTR),
  addr: (name, v6) => each(name, v6 ? QTYPE.AAAA : QTYPE.A),
};

let current: ResolverLookup = publicResolvers;
/** Alleen voor tests. */
export function setResolverLookup(l: ResolverLookup | null): void {
  current = l ?? publicResolvers;
}

type Check = MailCheckReport["checks"][number];
const norm = (x: string) => x.trim().toLowerCase().replace(/\.$/, "");
const ipOf = (v: unknown): string | null => (typeof v === "string" ? v : v && typeof v === "object" && typeof (v as { ip?: unknown }).ip === "string" ? (v as { ip: string }).ip : null);
const namesOf = (v: unknown): string[] => (v && typeof v === "object" && Array.isArray((v as { names?: unknown }).names) ? ((v as { names: unknown[] }).names.map(String).map(norm)) : []);
const hours = (ttl: number) => (ttl >= 3600 ? `${Math.round(ttl / 360) / 10} h` : `${Math.max(1, Math.round(ttl / 60))} min`);
const same = (a: string[], b: string[]) => a.length === b.length && a.every((x) => b.includes(x));

interface IpResult {
  family: "ipv4" | "ipv6";
  ip: string;
  /** Wat de host (daemon) zag. */
  host: string[];
  resolvers: ResolverAnswer[];
  /** Unie van de publieke antwoorden. */
  names: string[];
}

/**
 * ptr, fcrdns en helo in het rapport vervangen door een oordeel op basis van de publieke resolvers. Ontbreekt de
 * IP-informatie (oude daemon) of antwoordt geen enkele publieke resolver, dan blijft de check van de daemon staan.
 */
export async function withPublicResolvers(report: MailCheckReport, mailHostname: string): Promise<MailCheckReport> {
  const host = norm(mailHostname);
  const ptr = report.checks.find((c) => c.id === "ptr");
  if (!ptr?.data) return report;
  const l = current;
  const ips: IpResult[] = [];
  for (const family of ["ipv4", "ipv6"] as const) {
    const ip = ipOf(ptr.data[family]);
    if (!ip) continue;
    const resolvers = await l.ptr(ip);
    ips.push({ family, ip, host: namesOf(ptr.data[family]), resolvers, names: [...new Set(resolvers.flatMap((r) => r.values.map(norm)))].sort() });
  }
  if (!ips.length || ips.every((x) => x.resolvers.every((r) => r.error))) return report;

  // Wijkt de host af van de publieke resolvers? Dan cachet de resolver van de hoster nog een oude waarde.
  const stale = ips.filter((x) => x.resolvers.some((r) => !r.error) && !same(x.host, x.names));
  const resolverData = ips.map((x) => ({
    family: x.family,
    ip: x.ip,
    answers: [...x.resolvers.map((r) => ({ server: r.server, names: r.values.map(norm), ttl: r.ttl, error: r.error ?? null })), { server: "host", names: x.host, ttl: null, error: null }],
  }));
  const staleHint = stale.length
    ? stale
        .map((x) => {
          const ttl = Math.max(0, ...x.resolvers.map((r) => r.ttl ?? 0));
          return `The server's own resolver (your hosting provider's DNS or /etc/hosts) still returns ${x.host.join(", ") || "nothing"} for ${x.ip}; public resolvers return ${x.names.join(", ") || "nothing"}. Your provider is caching the old value${ttl ? ` (TTL ${hours(ttl)})` : ""}; other mail servers see the public value, so this needs no action.`;
        })
        .join(" ")
    : null;
  const disagree = ips.filter((x) => {
    const ok = x.resolvers.filter((r) => !r.error);
    return ok.length > 1 && !ok.every((r) => same(r.values.map(norm), ok[0]!.values.map(norm)));
  });
  const disagreeHint = disagree.length
    ? `Public resolvers disagree (${disagree.map((x) => `${x.ip}: ${x.resolvers.map((r) => `${r.server} ${r.values.join(", ") || "none"}`).join(" / ")}`).join("; ")}): a change is still propagating; wait for the TTL to expire.`
    : null;
  const extraHint = [staleHint, disagreeHint].filter(Boolean).join(" ") || null;
  // Per IP: alle publieke resolvers die antwoordden moeten MAIL_HOSTNAME geven.
  const hasName = (x: IpResult, name: string) => x.resolvers.filter((r) => !r.error).every((r) => r.values.map(norm).includes(name));

  const out = new Map<string, Check>();
  {
    const bad = ips.filter((x) => !hasName(x, host));
    out.set("ptr", {
      ...ptr,
      ok: bad.length === 0,
      detail: bad.length === 0 ? ips.map((x) => `${x.ip} → ${host}`).join("; ") : `PTR must be exactly ${host}: ${bad.map((x) => (x.names.length ? `${x.ip} → ${x.names.join(", ")}` : `${x.ip} has no PTR record`)).join("; ")} (public DNS: ${PUBLIC_RESOLVERS.join(", ")})`,
      hint: [bad.length ? `Set the reverse DNS (PTR) of the IP address to ${host} at your hosting provider.` : null, extraHint].filter(Boolean).join(" ") || null,
      data: { ...ptr.data, resolvers: resolverData },
    });
  }
  const fc = report.checks.find((c) => c.id === "fcrdns");
  if (fc) {
    const results: Array<{ ip: string; name: string; resolved: string[]; ok: boolean }> = [];
    const bad: string[] = [];
    for (const x of ips) {
      if (!x.names.length) {
        bad.push(`${x.ip}: no PTR record`);
        results.push({ ip: x.ip, name: "", resolved: [], ok: false });
        continue;
      }
      let r = { ip: x.ip, name: x.names[0]!, resolved: [] as string[], ok: false };
      for (const n of x.names) {
        const a = await l.addr(n, x.family === "ipv6");
        const resolved = [...new Set(a.flatMap((y) => y.values))].sort();
        r = { ip: x.ip, name: n, resolved, ok: resolved.includes(x.ip.toLowerCase()) };
        if (r.ok) break;
      }
      if (!r.ok) bad.push(`${x.family === "ipv6" ? "AAAA" : "A"} record of ${r.name} is [${r.resolved.join(", ")}], expected ${x.ip}`);
      results.push(r);
    }
    out.set("fcrdns", {
      ...fc,
      ok: bad.length === 0,
      detail: bad.length === 0 ? "forward-confirmed reverse DNS is correct (public DNS)" : bad.join("; "),
      hint: [bad.length ? `Point the A (and AAAA) record of ${host} to this server's address.` : null, extraHint].filter(Boolean).join(" ") || null,
      data: { results, resolvers: resolverData },
    });
  }
  const helo = report.checks.find((c) => c.id === "helo");
  if (helo) {
    const name = norm(typeof helo.data?.myhostname === "string" ? helo.data.myhostname : host);
    const source = typeof helo.data?.source === "string" ? helo.data.source : "MAIL_HOSTNAME";
    const bad = ips.filter((x) => !hasName(x, name));
    out.set("helo", {
      ...helo,
      ok: bad.length === 0,
      detail: bad.length === 0 ? `HELO name ${name} matches the PTR record` : `HELO name ${name} (${source}) does not match: ${bad.map((x) => `${x.ip} PTR ${x.names.join(", ") || "none"}`).join("; ")}`,
      hint: [bad.length ? "The panel sets Postfix myhostname to MAIL_HOSTNAME; make the PTR record equal to it." : null, extraHint].filter(Boolean).join(" ") || null,
      data: { ...(helo.data ?? {}), resolvers: resolverData },
    });
  }
  const checks = report.checks.map((c) => out.get(c.id) ?? c);
  return { ...report, checks, ok: checks.every((c) => c.ok || !c.required) };
}
