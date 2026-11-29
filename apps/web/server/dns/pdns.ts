/**
 * Client voor de HTTP-API van PowerDNS Authoritative (alleen intern: PDNS_API_URL, sleutel PDNS_API_KEY).
 * Zie https://doc.powerdns.com/authoritative/http-api/. Zone-id's zijn de namen met punt (example.test.).
 */
import { getEnv } from "../env";

export class PdnsError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}
/** PowerDNS niet bereikbaar (container uit, netwerk). */
export class PdnsUnreachableError extends Error {}

export interface PdnsRecord {
  content: string;
  disabled: boolean;
}
export interface PdnsRrset {
  name: string;
  type: string;
  ttl: number;
  records: PdnsRecord[];
  comments?: unknown[];
}
export interface PdnsZone {
  id: string;
  name: string;
  kind: string;
  serial: number;
  notified_serial?: number;
  dnssec: boolean;
  catalog?: string;
  rrsets?: PdnsRrset[];
}
export interface PdnsCryptokey {
  id: number;
  keytype: string;
  active: boolean;
  published: boolean;
  dnskey: string;
  ds?: string[];
  algorithm?: string;
}
export interface RrsetChange {
  name: string;
  type: string;
  ttl?: number;
  changetype: "REPLACE" | "DELETE";
  records?: PdnsRecord[];
}

const dotted = (z: string) => (z.endsWith(".") ? z : `${z}.`);
const zid = (z: string) => encodeURIComponent(dotted(z));

export class PdnsClient {
  constructor(
    readonly baseUrl: string,
    private readonly apiKey: string,
    private readonly timeoutMs = 10_000,
  ) {}

  async request<T>(method: string, path: string, body?: unknown, accept = "application/json"): Promise<T> {
    let res: Response;
    try {
      res = await fetch(`${this.baseUrl}/api/v1/servers/localhost${path}`, {
        method,
        headers: { "X-API-Key": this.apiKey, accept, ...(body !== undefined ? { "content-type": "application/json" } : {}) },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (e) {
      throw new PdnsUnreachableError(`PowerDNS unreachable: ${(e as Error).message}`);
    }
    const text = await res.text();
    if (!res.ok) {
      let msg = text;
      try {
        msg = (JSON.parse(text) as { error?: string }).error ?? text;
      } catch {
        /* platte tekst */
      }
      throw new PdnsError(res.status, msg.slice(0, 500));
    }
    if (!text) return undefined as T;
    return (accept === "application/json" ? JSON.parse(text) : text) as T;
  }

  async server(): Promise<{ version: string }> {
    // /servers/localhost zelf (path leeg)
    return this.request("GET", "");
  }

  listZones(): Promise<PdnsZone[]> {
    return this.request("GET", "/zones");
  }

  /** null als de zone niet bestaat. */
  async getZone(name: string, rrsets = true): Promise<PdnsZone | null> {
    try {
      return await this.request<PdnsZone>("GET", `/zones/${zid(name)}${rrsets ? "" : "?rrsets=false"}`);
    } catch (e) {
      if (e instanceof PdnsError && (e.status === 404 || e.status === 422)) return null;
      throw e;
    }
  }

  createZone(z: { name: string; kind: "Native" | "Master" | "Primary" | "Producer"; nameservers?: string[]; rrsets?: PdnsRrset[]; catalog?: string; soa_edit_api?: string; dnssec?: boolean }): Promise<PdnsZone> {
    return this.request("POST", "/zones?rrsets=false", { ...z, name: dotted(z.name), nameservers: z.nameservers ?? [] });
  }

  /** Zone-eigenschappen (kind, catalog, soa_edit_api, dnssec, ...). */
  updateZone(name: string, props: Record<string, unknown>): Promise<void> {
    return this.request("PUT", `/zones/${zid(name)}`, props);
  }

  deleteZone(name: string): Promise<void> {
    return this.request("DELETE", `/zones/${zid(name)}`);
  }

  patchRrsets(name: string, rrsets: RrsetChange[]): Promise<void> {
    if (!rrsets.length) return Promise.resolve();
    return this.request("PATCH", `/zones/${zid(name)}`, { rrsets });
  }

  notify(name: string): Promise<void> {
    return this.request("PUT", `/zones/${zid(name)}/notify`);
  }

  async exportZone(name: string): Promise<string> {
    return this.request<string>("GET", `/zones/${zid(name)}/export`, undefined, "text/plain");
  }

  cryptokeys(name: string): Promise<PdnsCryptokey[]> {
    return this.request("GET", `/zones/${zid(name)}/cryptokeys`);
  }

  async getMetadata(name: string, kind: string): Promise<string[]> {
    try {
      const r = await this.request<{ metadata: string[] }>("GET", `/zones/${zid(name)}/metadata/${encodeURIComponent(kind)}`);
      return r?.metadata ?? [];
    } catch (e) {
      if (e instanceof PdnsError && e.status === 404) return [];
      throw e;
    }
  }

  /** Lege lijst = metadata weg. */
  async setMetadata(name: string, kind: string, values: string[]): Promise<void> {
    if (!values.length) {
      await this.request("DELETE", `/zones/${zid(name)}/metadata/${encodeURIComponent(kind)}`).catch((e) => {
        if (!(e instanceof PdnsError && e.status === 404)) throw e;
      });
      return;
    }
    await this.request("PUT", `/zones/${zid(name)}/metadata/${encodeURIComponent(kind)}`, { kind, metadata: values });
  }

  async getTsigKey(name: string): Promise<{ name: string; algorithm: string; key: string } | null> {
    try {
      return await this.request("GET", `/tsigkeys/${encodeURIComponent(`${name}.`)}`);
    } catch (e) {
      if (e instanceof PdnsError && (e.status === 404 || e.status === 422)) return null;
      throw e;
    }
  }

  listTsigKeys(): Promise<Array<{ name: string; algorithm: string }>> {
    return this.request("GET", "/tsigkeys");
  }

  createTsigKey(name: string, algorithm: string, key?: string): Promise<{ name: string; algorithm: string; key: string }> {
    return this.request("POST", "/tsigkeys", { name, algorithm, ...(key ? { key } : {}) });
  }

  deleteTsigKey(name: string): Promise<void> {
    return this.request("DELETE", `/tsigkeys/${encodeURIComponent(`${name}.`)}`);
  }
}

let override: PdnsClient | null = null;
/** De client uit de omgeving (tests kunnen er een zetten). */
export function pdns(): PdnsClient {
  if (override) return override;
  const e = getEnv();
  return new PdnsClient(e.PDNS_API_URL, e.PDNS_API_KEY ?? "");
}
/** Alleen voor tests. */
export function setPdnsClient(c: PdnsClient | null): void {
  override = c;
}
