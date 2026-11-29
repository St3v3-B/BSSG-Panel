/**
 * Automatische instellingen voor mailprogramma's (docs/mail.md, "Mailprogramma's automatisch instellen").
 *
 * - Thunderbird: `GET /mail/config-v1.1.xml?emailaddress=…` op `autoconfig.<domein>` en
 *   `GET /.well-known/autoconfig/mail/config-v1.1.xml` op MAIL_HOSTNAME (en `autoconfig.<domein>`).
 * - Outlook: POX-autodiscover `POST /autodiscover/autodiscover.xml` (ook `/Autodiscover/Autodiscover.xml`) op
 *   `autodiscover.<domein>` en MAIL_HOSTNAME (SRV `_autodiscover._tcp.<domein>` wijst naar MAIL_HOSTNAME).
 * - Apple: `.mobileconfig` zonder wachtwoord (`/apple/mail.mobileconfig?email=…` op MAIL_HOSTNAME, of
 *   `/api/mail-autoconfig/mobileconfig?email=…` op het panel).
 *
 * Alleen bestaande, actieve én geverifieerde maildomeinen krijgen een antwoord; een onbekend domein krijgt hetzelfde
 * antwoord als een ongeldige vraag (404, of bij autodiscover een Error-antwoord), zonder iets over het domein.
 * De routes `autoconfig.<domein>`/`autodiscover.<domein>` zet de daemon (PUT /api/mail/autoconfig) voor precies die
 * domeinen; syncAutoconfig houdt de set bij vanuit de scheduler.
 */
import { createHash } from "node:crypto";
import { and, eq, isNotNull } from "drizzle-orm";
import { getDb, schema } from "../db";
import { DaemonHttpError } from "../daemon";
import { getEnv } from "../env";
import { autoconfigHostDomain, normDomain } from "./autoconfig-paths";
import { type MailDaemonClient, mailDaemon } from "./daemon";

export { autoconfigHostDomain, autoconfigTarget, hostOnly, normDomain } from "./autoconfig-paths";

// ---------- vaste instellingen (deploy/mail: Postfix 465/587, Dovecot 993) ----------

export const IMAP_PORT = 993;
export const SUBMISSIONS_PORT = 465;
export const SUBMISSION_PORT = 587;

/** Grootste autodiscover-body die we lezen (een echte vraag is < 1 KB). */
export const MAX_AUTODISCOVER_BODY = 16 * 1024;

const LOCAL_RE = /^[a-z0-9!#$%&'*+/=?^_`{|}~.-]{1,64}$/;

/** `local@domein` (kleine letters) of null. */
export function normEmail(raw: string | null | undefined): { email: string; domain: string } | null {
  const v = (raw ?? "").trim().toLowerCase();
  if (v.length > 254) return null;
  const at = v.lastIndexOf("@");
  if (at <= 0) return null;
  const local = v.slice(0, at);
  const domain = normDomain(v.slice(at + 1));
  if (!domain || !LOCAL_RE.test(local) || local.startsWith(".") || local.endsWith(".") || local.includes("..")) return null;
  return { email: `${local}@${domain}`, domain };
}

// ---------- welke domeinen ----------

const CACHE_MS = 60_000;
const cache = new Map<string, { ok: boolean; until: number }>();

/** True als het domein bestaat, actief is en geverifieerd. Kort gecachet (ook "nee"), fouten = nee. */
export async function domainServed(domain: string): Promise<boolean> {
  const now = Date.now();
  const c = cache.get(domain);
  if (c && c.until > now) return c.ok;
  let ok = false;
  try {
    const [r] = await getDb()
      .select({ id: schema.mailDomains.id })
      .from(schema.mailDomains)
      .where(and(eq(schema.mailDomains.domain, domain), eq(schema.mailDomains.active, true), isNotNull(schema.mailDomains.verifiedAt)))
      .limit(1);
    ok = !!r;
  } catch {
    return false;
  }
  if (cache.size > 5000) cache.clear();
  cache.set(domain, { ok, until: now + CACHE_MS });
  return ok;
}

/** Alleen voor tests. */
export function clearAutoconfigCache(): void {
  cache.clear();
}

/**
 * De set voor de daemon: actieve, geverifieerde domeinen waarvan bij de laatste DNS-controle `autoconfig.` of
 * `autodiscover.` naar deze server wees (gesorteerd). Zonder dat record zou Caddy steeds vergeefs een certificaat
 * aanvragen (ACME-fouten, rate limits); de DNS wordt elk uur opnieuw gecontroleerd (recheckStaleDomains) en direct
 * bij "Opnieuw controleren".
 */
export async function autoconfigDomains(): Promise<string[]> {
  const rows = await getDb()
    .select({ domain: schema.mailDomains.domain, check: schema.mailDomains.dnsLastCheck })
    .from(schema.mailDomains)
    .where(and(eq(schema.mailDomains.active, true), isNotNull(schema.mailDomains.verifiedAt)));
  const pointsHere = (c: (typeof rows)[number]["check"]) => c?.autoconfig?.status === "ok" || c?.autodiscover?.status === "ok";
  return [...new Set(rows.filter((r) => pointsHere(r.check)).map((r) => normDomain(r.domain)).filter((d): d is string => !!d))].sort();
}

/**
 * Domeinen met een MTA-STS-route (mta-sts.<domein>): actief, geverifieerd, een modus (niet none) en bij de laatste
 * DNS-controle wees `mta-sts.<domein>` hierheen (anders zou Caddy vergeefs een certificaat aanvragen).
 */
export async function mtaStsDomains(): Promise<string[]> {
  const rows = await getDb()
    .select({ domain: schema.mailDomains.domain, check: schema.mailDomains.dnsLastCheck, mode: schema.mailDomains.mtaStsMode })
    .from(schema.mailDomains)
    .where(and(eq(schema.mailDomains.active, true), isNotNull(schema.mailDomains.verifiedAt)));
  return [...new Set(rows.filter((r) => r.mode !== "none" && r.check?.mta_sts_host?.status === "ok").map((r) => normDomain(r.domain)).filter((d): d is string => !!d))].sort();
}

// ---------- sync naar de daemon ----------

const RESYNC_MS = 3_600_000;
let last: { key: string; at: number } | null = null;
let syncing = false;
let notLocalLogged = false;

/**
 * Zet de set bij de lokale daemon als hij veranderd is (en elk uur opnieuw). Zonder MAIL_HOSTNAME: lege set (de
 * routes verdwijnen). Aangeroepen vanuit mailTick (elke scheduler-tik); `force` na een wijziging.
 */
export async function syncAutoconfig(now = Date.now(), force = false, client?: MailDaemonClient): Promise<boolean> {
  if (syncing) return false;
  syncing = true;
  try {
    const domains = getEnv().MAIL_HOSTNAME ? await autoconfigDomains() : [];
    const mtaSts = getEnv().MAIL_HOSTNAME ? await mtaStsDomains() : [];
    const key = `${domains.join(",")}|${mtaSts.join(",")}`;
    if (!force && last && last.key === key && now - last.at < RESYNC_MS) return false;
    const d = client ?? (await mailDaemon());
    try {
      await d.putMailAutoconfig({ domains, mta_sts: mtaSts });
    } catch (e) {
      // Daemon zonder mail (remote/oud): niets te doen, één keer melden.
      if (e instanceof DaemonHttpError && (e.status === 404 || e.status === 405)) {
        if (!notLocalLogged) console.warn(`[mail] autoconfig: daemon ${e.status} ${e.code}`);
        notLocalLogged = true;
        last = { key, at: now };
        return false;
      }
      throw e;
    }
    last = { key, at: now };
    return true;
  } finally {
    syncing = false;
  }
}

/** Alleen voor tests. */
export function resetAutoconfigSync(): void {
  last = null;
  syncing = false;
  notLocalLogged = false;
}

// ---------- XML ----------

export function xmlEscape(s: string): string {
  return s.replace(/[<>&"']/g, (c) => ({ "<": "&lt;", ">": "&gt;", "&": "&amp;", '"': "&quot;", "'": "&apos;" })[c]!);
}

/** Thunderbird-formaat (https://wiki.mozilla.org/Thunderbird:Autoconfiguration:ConfigFileFormat). */
export function thunderbirdXml(domain: string, mailHost: string): string {
  const d = xmlEscape(domain);
  const h = xmlEscape(mailHost);
  const smtp = (port: number, socket: string) => `    <outgoingServer type="smtp">
      <hostname>${h}</hostname>
      <port>${port}</port>
      <socketType>${socket}</socketType>
      <authentication>password-cleartext</authentication>
      <username>%EMAILADDRESS%</username>
    </outgoingServer>
`;
  return `<?xml version="1.0" encoding="UTF-8"?>
<clientConfig version="1.1">
  <emailProvider id="${d}">
    <domain>${d}</domain>
    <displayName>${d}</displayName>
    <displayShortName>${d}</displayShortName>
    <incomingServer type="imap">
      <hostname>${h}</hostname>
      <port>${IMAP_PORT}</port>
      <socketType>SSL</socketType>
      <authentication>password-cleartext</authentication>
      <username>%EMAILADDRESS%</username>
    </incomingServer>
${smtp(SUBMISSIONS_PORT, "SSL")}${smtp(SUBMISSION_PORT, "STARTTLS")}  </emailProvider>
</clientConfig>
`;
}

const OUTLOOK_RESPONSE_SCHEMA = "http://schemas.microsoft.com/exchange/autodiscover/outlook/responseschema/2006a";

/**
 * Leest het e-mailadres uit een POX-autodiscovervraag. Geen XML-parser met entiteiten: DOCTYPE/ENTITY/processing
 * instructions behalve de XML-declaratie worden geweigerd, en we zoeken alleen het ene element. null = ongeldig of
 * een ander antwoordschema dan Outlook (bv. ActiveSync, dat we niet bieden).
 */
export function parseAutodiscoverRequest(body: string): string | null {
  if (body.length > MAX_AUTODISCOVER_BODY) return null;
  if (/<!DOCTYPE|<!ENTITY|<!\[CDATA\[/i.test(body)) return null;
  if (/<\?(?!xml[\s?])/i.test(body)) return null;
  if (!/<(?:[A-Za-z_][\w.-]*:)?Autodiscover[\s>]/.test(body)) return null;
  const schemaM = /<(?:[A-Za-z_][\w.-]*:)?AcceptableResponseSchema>\s*([^<]*?)\s*<\/(?:[A-Za-z_][\w.-]*:)?AcceptableResponseSchema>/.exec(body);
  if (schemaM && schemaM[1] !== OUTLOOK_RESPONSE_SCHEMA) return null;
  const m = /<(?:[A-Za-z_][\w.-]*:)?EMailAddress>\s*([^<&]{1,254}?)\s*<\/(?:[A-Za-z_][\w.-]*:)?EMailAddress>/.exec(body);
  return m ? m[1]! : null;
}

export function autodiscoverXml(email: string, mailHost: string): string {
  const e = xmlEscape(email);
  const h = xmlEscape(mailHost);
  const proto = (type: string, port: number, encryption?: string) => `      <Protocol>
        <Type>${type}</Type>
        <Server>${h}</Server>
        <Port>${port}</Port>
        <LoginName>${e}</LoginName>
        <DomainRequired>off</DomainRequired>
        <SPA>off</SPA>
        <SSL>on</SSL>
${encryption ? `        <Encryption>${encryption}</Encryption>\n` : ""}        <AuthRequired>on</AuthRequired>
      </Protocol>
`;
  return `<?xml version="1.0" encoding="utf-8"?>
<Autodiscover xmlns="http://schemas.microsoft.com/exchange/autodiscover/responseschema/2006">
  <Response xmlns="${OUTLOOK_RESPONSE_SCHEMA}">
    <Account>
      <AccountType>email</AccountType>
      <Action>settings</Action>
${proto("IMAP", IMAP_PORT)}${proto("SMTP", SUBMISSIONS_PORT)}${proto("SMTP", SUBMISSION_PORT, "TLS")}    </Account>
  </Response>
</Autodiscover>
`;
}

/** Hetzelfde antwoord voor elke vraag die we niet beantwoorden (onbekend domein, ongeldige XML, ander schema). */
export function autodiscoverErrorXml(now = new Date()): string {
  const t = now.toISOString().slice(11, 19);
  return `<?xml version="1.0" encoding="utf-8"?>
<Autodiscover xmlns="http://schemas.microsoft.com/exchange/autodiscover/responseschema/2006">
  <Response>
    <Error Time="${t}" Id="0">
      <ErrorCode>600</ErrorCode>
      <Message>Invalid Request</Message>
      <DebugData />
    </Error>
  </Response>
</Autodiscover>
`;
}

/** Vaste UUID uit een tekst (zelfde profiel = zelfde UUID, zodat iOS het vervangt in plaats van dubbel installeert). */
export function stableUuid(s: string): string {
  const h = createHash("sha256").update(s).digest("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-${((parseInt(h[16]!, 16) & 3) | 8).toString(16)}${h.slice(17, 20)}-${h.slice(20, 32)}`.toUpperCase();
}

/** Apple-configuratieprofiel (com.apple.mail.managed) zonder wachtwoord; niet ondertekend. */
export function mobileconfigXml(email: string, domain: string, mailHost: string): string {
  const e = xmlEscape(email);
  const d = xmlEscape(domain);
  const h = xmlEscape(mailHost);
  const reverse = mailHost.split(".").reverse().join(".");
  const id = xmlEscape(`${reverse}.mail.${email}`);
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>PayloadContent</key>
  <array>
    <dict>
      <key>EmailAccountDescription</key><string>${e}</string>
      <key>EmailAccountName</key><string>${e}</string>
      <key>EmailAccountType</key><string>EmailTypeIMAP</string>
      <key>EmailAddress</key><string>${e}</string>
      <key>IncomingMailServerAuthentication</key><string>EmailAuthPassword</string>
      <key>IncomingMailServerHostName</key><string>${h}</string>
      <key>IncomingMailServerPortNumber</key><integer>${IMAP_PORT}</integer>
      <key>IncomingMailServerUseSSL</key><true/>
      <key>IncomingMailServerUsername</key><string>${e}</string>
      <key>OutgoingMailServerAuthentication</key><string>EmailAuthPassword</string>
      <key>OutgoingMailServerHostName</key><string>${h}</string>
      <key>OutgoingMailServerPortNumber</key><integer>${SUBMISSIONS_PORT}</integer>
      <key>OutgoingMailServerUseSSL</key><true/>
      <key>OutgoingMailServerUsername</key><string>${e}</string>
      <key>OutgoingPasswordSameAsIncomingPassword</key><true/>
      <key>PayloadDescription</key><string>${e}</string>
      <key>PayloadDisplayName</key><string>${e}</string>
      <key>PayloadIdentifier</key><string>${id}.account</string>
      <key>PayloadType</key><string>com.apple.mail.managed</string>
      <key>PayloadUUID</key><string>${stableUuid(`account:${email}`)}</string>
      <key>PayloadVersion</key><integer>1</integer>
      <key>PreventAppSheet</key><false/>
      <key>PreventMove</key><false/>
      <key>SMIMEEnabled</key><false/>
      <key>allowMailDrop</key><true/>
    </dict>
  </array>
  <key>PayloadDescription</key><string>Mail ${d}</string>
  <key>PayloadDisplayName</key><string>${e}</string>
  <key>PayloadIdentifier</key><string>${id}</string>
  <key>PayloadOrganization</key><string>${d}</string>
  <key>PayloadRemovalDisallowed</key><false/>
  <key>PayloadType</key><string>Configuration</string>
  <key>PayloadUUID</key><string>${stableUuid(`profile:${email}`)}</string>
  <key>PayloadVersion</key><integer>1</integer>
</dict>
</plist>
`;
}

// ---------- route handlers ----------

const notFound = () => new Response("Not Found", { status: 404, headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" } });

function mailHost(): string | null {
  try {
    return getEnv().MAIL_HOSTNAME ?? null;
  } catch {
    return null;
  }
}

/** GET config-v1.1.xml: domein uit `emailaddress`, anders uit de hostnaam `autoconfig.<domein>`. */
export async function handleThunderbird(req: Request): Promise<Response> {
  const host = mailHost();
  if (!host) return notFound();
  const url = new URL(req.url);
  const q = url.searchParams.get("emailaddress");
  const domain = q !== null ? (normEmail(q)?.domain ?? null) : autoconfigHostDomain(req.headers.get("host") ?? "");
  if (!domain || !(await domainServed(domain))) return notFound();
  return new Response(thunderbirdXml(domain, host), {
    status: 200,
    headers: { "content-type": "application/xml; charset=utf-8", "cache-control": "public, max-age=300", "x-content-type-options": "nosniff" },
  });
}

/** Leest hoogstens `max` bytes; null als de body groter is. */
export async function readLimited(req: Request, max: number): Promise<string | null> {
  const len = Number(req.headers.get("content-length") ?? "0");
  if (Number.isFinite(len) && len > max) return null;
  if (!req.body) return "";
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let n = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    n += value.byteLength;
    if (n > max) {
      await reader.cancel().catch(() => {});
      return null;
    }
    chunks.push(value);
  }
  return new TextDecoder("utf-8", { fatal: false }).decode(Buffer.concat(chunks));
}

/** POST autodiscover.xml (POX, Outlook). */
export async function handleAutodiscover(req: Request): Promise<Response> {
  const headers = { "content-type": "application/xml; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff" };
  const host = mailHost();
  if (!host) return notFound();
  const body = await readLimited(req, MAX_AUTODISCOVER_BODY);
  if (body === null) return new Response(autodiscoverErrorXml(), { status: 413, headers });
  const e = normEmail(parseAutodiscoverRequest(body));
  if (!e || !(await domainServed(e.domain))) return new Response(autodiscoverErrorXml(), { status: 200, headers });
  return new Response(autodiscoverXml(e.email, host), { status: 200, headers });
}

/** GET .mobileconfig?email=… (Apple Mail op iOS/macOS). */
export async function handleMobileconfig(req: Request): Promise<Response> {
  const host = mailHost();
  if (!host) return notFound();
  const e = normEmail(new URL(req.url).searchParams.get("email"));
  if (!e || !(await domainServed(e.domain))) return notFound();
  const file = e.email.replace(/[^a-z0-9._-]/g, "_");
  return new Response(mobileconfigXml(e.email, e.domain, host), {
    status: 200,
    headers: {
      "content-type": "application/x-apple-aspen-config",
      "content-disposition": `attachment; filename="${file}.mobileconfig"`,
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
    },
  });
}
