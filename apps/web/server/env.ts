/**
 * Omgeving van het panel (zie deploy/panel.env.example). Wordt bij het eerste gebruik
 * gelezen en gevalideerd; `resetEnv()` is voor tests.
 */
import { z } from "zod";

const optional = z
  .string()
  .optional()
  .transform((v) => (v === undefined || v.trim() === "" ? undefined : v.trim()));
const port = (def: number) =>
  optional.transform((v, ctx) => {
    if (v === undefined) return def;
    const n = Number(v);
    if (!Number.isInteger(n) || n < 1 || n > 65535) {
      ctx.addIssue({ code: "custom", message: `invalid port: ${v}` });
      return z.NEVER;
    }
    return n;
  });
const days = (def: number) =>
  optional.transform((v, ctx) => {
    if (v === undefined) return def;
    const n = Number(v);
    if (!Number.isInteger(n) || n < 1 || n > 3650) {
      ctx.addIssue({ code: "custom", message: `invalid number of days: ${v}` });
      return z.NEVER;
    }
    return n;
  });
const required = z.string({ error: "missing" }).trim().min(1, "missing");
const domain = required.regex(/^[a-z0-9.-]+$/i, "invalid domain").transform((d) => d.toLowerCase());

const EnvSchema = z
  .object({
    PANEL_DOMAIN: domain,
    NODE_DOMAIN: domain,
    /** Optioneel: zonder eigenaar maakt de installatiewizard (/setup) de eerste admin. */
    OWNER_DISCORD_ID: optional.pipe(z.string().regex(/^\d{15,21}$/, "not a Discord ID").optional()),
    /** Optioneel: fallback voor de Discord-koppeling; de instellingen (wizard / Admin > Instellingen) gaan voor. */
    DISCORD_CLIENT_ID: optional,
    DISCORD_CLIENT_SECRET: optional,
    PANEL_ENCRYPTION_KEY: required.refine((k) => Buffer.from(k, "base64").length === 32, "must be 32 bytes of base64"),
    NODE_TOKEN: required.min(32, "te kort (minimaal 32 tekens)"),
    NODE_PUBLIC_IP: optional,
    ACME_EMAIL: optional,
    /** Panel-machine achter Nginx Proxy Manager: eerste login, bij de start één keer naar de lokale node (server/npm.ts). */
    NPM_URL: optional,
    NPM_EMAIL: optional,
    NPM_PASSWORD: optional,
    MARIADB_ROOT_PASSWORD: optional,
    MARIADB_CONTAINER: optional.transform((v) => v ?? "panel-mariadb"),
    MARIADB_ADMIN_ADDR: optional,
    /** Bearer tussen de phpMyAdmin-container en /api/pma/exchange; leeg = phpMyAdmin-koppeling uit. */
    PMA_SHARED_SECRET: optional.refine((v) => v === undefined || v.length >= 32, "te kort (minimaal 32 tekens)"),
    /**
     * Databasetunnels voor phpMyAdmin naar remote nodes: het panel luistert per node op PMA_TUNNEL_BIND:(base + node-id)
     * en stuurt elke verbinding via de daemon van die node (GET /api/db/tunnel) naar zijn MariaDB. 0 = willekeurige poort (tests).
     */
    PMA_TUNNEL_PORT_BASE: optional.transform((v, ctx) => {
      if (v === undefined) return 40000;
      const n = Number(v);
      if (!Number.isInteger(n) || n < 0 || n > 64000) {
        ctx.addIssue({ code: "custom", message: `invalid port base: ${v}` });
        return z.NEVER;
      }
      return n;
    }),
    PMA_TUNNEL_BIND: optional.transform((v) => v ?? "0.0.0.0"),
    /** Wie de tunnelpoorten mag gebruiken (hostnamen of IP's, komma-gescheiden), naast loopback. */
    PMA_TUNNEL_ALLOW: optional.transform((v) => (v ?? "phpmyadmin").split(",").map((x) => x.trim()).filter(Boolean)),
    DATABASE_URL: optional.transform((v) => v ?? "postgres://panel:panel@postgres:5432/panel"),
    REDIS_URL: optional.transform((v) => v ?? "redis://redis:6379"),
    SFTP_PORT: port(2022),
    DAEMON_PORT: port(8080),
    PANEL_URL: optional,
    /** Publiek adres van het panel voor links (e-mails, uitnodigingen, webhooks); standaard https://PANEL_DOMAIN. */
    PANEL_PUBLIC_URL: optional,
    DAEMON_URL: optional,
    TEMPLATES_DIR: optional.transform((v) => v ?? "/app/templates"),
    DISCORD_BOT_TOKEN: optional,
    SESSION_IDLE_DAYS: days(30),
    SESSION_MAX_DAYS: days(90),
    /** Mailmodule: hostnaam van de mailserver (leeg = mailmodule uit), wachtwoord van de leesrol mail_reader, publieke IP's (anders detecteert de daemon ze). */
    MAIL_HOSTNAME: optional.transform((v, ctx) => {
      if (v === undefined) return undefined;
      const h = v.toLowerCase();
      if (!/^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(h)) {
        ctx.addIssue({ code: "custom", message: `invalid host name: ${v}` });
        return z.NEVER;
      }
      return h;
    }),
    MAIL_DB_PASSWORD: optional,
    MAIL_PUBLIC_IPV4: optional.pipe(z.ipv4().optional()),
    MAIL_PUBLIC_IPV6: optional.pipe(z.ipv6().optional()),
    /** Radicale (agenda/contacten) zoals het panel het bereikt; leeg = http://radicale:5232 (netwerk frontend). */
    MAIL_DAV_URL: optional.pipe(z.url().optional()).transform((v) => (v ?? "http://radicale:5232").replace(/\/+$/, "")),
    PANEL_INSECURE_TEST_LOGIN: optional.transform((v) => v === "1" || v === "true"),
    /** Eigen DNS (docs/dns.md): hostnaam en IP's van de primaire, SOA-contact, catalog zone, PowerDNS-API en -database. */
    DNS_PRIMARY_HOSTNAME: optional.transform((v, ctx) => {
      if (v === undefined) return undefined;
      const h = v.toLowerCase().replace(/\.$/, "");
      if (!/^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(h)) {
        ctx.addIssue({ code: "custom", message: `invalid host name: ${v}` });
        return z.NEVER;
      }
      return h;
    }),
    DNS_PRIMARY_IPV4: optional.pipe(z.ipv4().optional()),
    DNS_PRIMARY_IPV6: optional.pipe(z.ipv6().optional()),
    /**
     * DNS_PRIMARY_HOSTNAME/_IPV4/_IPV6 zijn een startwaarde (alleen als er nog geen primaire rij is). Met 1 zetten ze de
     * primaire bij elke start (expliciete override; alleen-lezen in Beheer › Instellingen › DNS-server).
     */
    DNS_PRIMARY_OVERRIDE: optional.transform((v) => v === "1" || v === "true"),
    DNS_HOSTMASTER: optional,
    PDNS_API_KEY: optional,
    PDNS_DB_PASSWORD: optional,
    PDNS_API_URL: optional.transform((v) => (v ?? "http://panel-pdns:8081").replace(/\/+$/, "")),
    /**
     * Hoe Caddy de beperkte ACME-DNS-API van het panel bereikt (wildcards op eigen DNS). Lokale node: via het
     * compose-netwerk (panel-web); remote nodes: https://PANEL_DOMAIN. Alleen tests zetten ze.
     */
    ACME_DNS_URL_LOCAL: optional,
    ACME_DNS_URL_REMOTE: optional,
  })
  .transform((e) => ({
    ...e,
    PANEL_URL: (e.PANEL_URL ?? `https://${e.PANEL_DOMAIN}`).replace(/\/+$/, ""),
    // PANEL_URL is hoe de daemon het panel bereikt (bij een lokale installatie http://127.0.0.1:3000); links naar
    // buiten gebruiken altijd het publieke adres.
    PANEL_PUBLIC_URL: (e.PANEL_PUBLIC_URL ?? publicFrom(e.PANEL_URL, e.PANEL_DOMAIN)).replace(/\/+$/, ""),
    DAEMON_URL: (e.DAEMON_URL ?? `https://${e.NODE_DOMAIN}`).replace(/\/+$/, ""),
    MARIADB_ADMIN_ADDR: e.MARIADB_ADMIN_ADDR ?? `${e.MARIADB_CONTAINER}:3306`,
    encryptionKey: Buffer.from(e.PANEL_ENCRYPTION_KEY, "base64"),
    isTestDomain: e.PANEL_DOMAIN.endsWith(".test"),
    DNS_HOSTMASTER: e.DNS_HOSTMASTER ?? `hostmaster@${e.PANEL_DOMAIN}`,
    ACME_DNS_URL_LOCAL: (e.ACME_DNS_URL_LOCAL ?? "http://panel-web:3000/api/remote/acme-dns").replace(/\/+$/, ""),
    ACME_DNS_URL_REMOTE: (e.ACME_DNS_URL_REMOTE ?? `https://${e.PANEL_DOMAIN}/api/remote/acme-dns`).replace(/\/+$/, ""),
  }));

export type Env = z.output<typeof EnvSchema>;

export class EnvError extends Error {}

let cached: Env | null = null;

export function parseEnv(source: Record<string, string | undefined> = process.env): Env {
  const r = EnvSchema.safeParse(source);
  if (!r.success) {
    throw new EnvError(`invalid environment: ${r.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}`);
  }
  const env = r.data;
  if (env.PANEL_INSECURE_TEST_LOGIN && !env.isTestDomain) {
    throw new EnvError("PANEL_INSECURE_TEST_LOGIN=1 is only allowed with a PANEL_DOMAIN ending in .test; the panel will not start");
  }
  return env;
}

export function getEnv(): Env {
  cached ??= parseEnv();
  return cached;
}

/** Alleen voor tests. */
export function resetEnv(): void {
  cached = null;
}

/** Test-login staat aan (vlag én .test-domein). */
export function testLoginEnabled(): boolean {
  try {
    const e = getEnv();
    return e.PANEL_INSECURE_TEST_LOGIN && e.isTestDomain;
  } catch {
    return false;
  }
}

/** PANEL_URL als die publiek is; wijst hij naar loopback (lokale installatie), dan https://PANEL_DOMAIN. */
function publicFrom(panelUrl: string | undefined, domain: string): string {
  if (!panelUrl) return `https://${domain}`;
  if (domain.endsWith(".test")) return panelUrl;
  try {
    const h = new URL(panelUrl).hostname;
    return ["127.0.0.1", "localhost", "[::1]", "::1"].includes(h) ? `https://${domain}` : panelUrl;
  } catch {
    return `https://${domain}`;
  }
}
