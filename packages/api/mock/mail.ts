/**
 * Mock voor mail.*: drie domeinen (ok / in afwachting / fout), ~15 mailboxen, aliassen met catch-all,
 * een systeemcheck met een paar rode checks, een wachtrij met vier berichten en de containerstatus.
 * In de mock slaagt `checks.run` altijd voor PTR/FCrDNS (de "provider heeft het opgelost").
 * Ook myMail.*: gebruiker 2 (MOCK_ROLE=user) heeft een mailquota met een geverifieerd en een ongeverifieerd domein;
 * `verify` slaagt in de mock bij de tweede poging.
 */
import { TRPCError } from "@trpc/server";
import type * as s from "../schemas";
import type { Implementation } from "../trpc-builder";
import { dmarcRecordValue } from "../dmarc-util";
import { createDmarcMock } from "./dmarc";
import { createMailQuarantineMock } from "./mail-quarantine";
import { createMailFeaturesMock, featureRecords } from "./mail-features";
import { createMailSecurityMock } from "./mail-security";
import { DEFAULT_MAIL_DOMAIN_PERMISSIONS, MAIL_DOMAIN_PERMISSIONS } from "../mail-admins-schemas";

type QuarantineKeys = "quarantine" | "allowlist" | "trace" | "stats";

const ok = { ok: true as const };
const H = 3600_000;
const D = 24 * H;
const ago = (ms: number) => new Date(Date.now() - ms);
const notFound = (m: string): never => {
  throw new TRPCError({ code: "NOT_FOUND", message: m });
};

const MAIL_HOSTNAME = "mail.panel.test";
const IPV4 = "203.0.113.10";
const IPV6 = "2001:db8::10";
const PUBKEY =
  "MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAu1SU1LfVLPHCozMxH2Mo4lgOEePzNm0tRgeLezV6ffAt0gunVTLw7onLRnrq0/IzW7yWR7QkrmBL7jTKEn5u+qKhbwKfBstIs+bMY2Zkp18gnTxKLxoS2tFczGkPLPgizskuemMghRniWaoLcyehkd3qqGElvW/VDL5AaWTg0nLVkjRo9z+40RQzuVaE8AkAFmxZzow3x+VJYKdjykkJ0iT9wCS0DRTXu269V264Vf/3jvredZiKRkgwlL9xNAwxXFg0x/XFw005UWVRIkdgcKWTjpBP2dPwVZ4WWC+9aGVd+Gyn1o0CLelf4rEjGoXbAAEgAqeGUxrcIlbjXfbcmwIDAQAB";

const CHECK_HINTS: Record<s.MailCheckId, string> = {
  outbound_25: "Ask your provider to open outbound port 25, or configure a smarthost.",
  inbound_ports: "Open 25, 465, 587 and 993 in the firewall (and port-forward them if behind NAT).",
  ptr: `Set the reverse DNS (PTR) of ${IPV4} to ${MAIL_HOSTNAME} at your hosting provider.`,
  fcrdns: `Point the A record of ${MAIL_HOSTNAME} to ${IPV4}.`,
  helo: "The panel sets myhostname automatically after the PTR is correct.",
  blacklists: "Request delisting at the listed blacklist; mail stays off while listed on Spamhaus.",
  certificate: `Check the Caddy log; the A record of ${MAIL_HOSTNAME} and port 80 must be reachable.`,
  ports_free: "Stop the process that listens on the mail ports.",
  clock: "Enable NTP (timedatectl set-ntp true).",
  disk: "Free up space on the vmail volume.",
};

function sampleReport(fixed: boolean): s.MailCheckReport {
  const c = (id: s.MailCheckId, good: boolean, required: boolean, detail: string, data: Record<string, unknown> | null = null): s.MailCheck => ({
    id,
    ok: good,
    required,
    detail,
    hint: good ? null : CHECK_HINTS[id],
    data,
  });
  const checks: s.MailCheck[] = [
    c("outbound_25", true, true, "Connected to gmail-smtp-in.l.google.com:25 and outlook MX; banner received.", { hosts: ["gmail-smtp-in.l.google.com", "mx1.hotmail.com"] }),
    c("inbound_ports", true, true, "25, 465, 587 and 993 reachable on " + IPV4 + ".", { open: [25, 465, 587, 993], closed: [] }),
    fixed
      ? c("ptr", true, true, `${IPV4} → ${MAIL_HOSTNAME}`, { ipv4: { ip: IPV4, names: [MAIL_HOSTNAME] } })
      : c("ptr", false, true, `${IPV4} → static.10.113.0.203.example.net (expected ${MAIL_HOSTNAME})`, { ipv4: { ip: IPV4, names: ["static.10.113.0.203.example.net"] } }),
    fixed ? c("fcrdns", true, true, `${MAIL_HOSTNAME} → ${IPV4}`) : c("fcrdns", false, true, `PTR name static.10.113.0.203.example.net does not resolve to ${IPV4}.`),
    fixed
      ? c("helo", true, true, `myhostname = ${MAIL_HOSTNAME}`, { myhostname: MAIL_HOSTNAME, source: "postfix", system: { hostname: MAIL_HOSTNAME, hosts: [], hosts_read: true } })
      : c("helo", false, true, `myhostname ${MAIL_HOSTNAME} differs from the PTR name.`, {
          myhostname: MAIL_HOSTNAME,
          source: "postfix",
          // Daemon: hostnaam van de machine en de regels uit /etc/hosts met die naam (mail-wizard, stap Hostnaam).
          system: { hostname: MAIL_HOSTNAME, hosts: [{ ip: "127.0.1.1", names: [MAIL_HOSTNAME, "mail"] }], hosts_read: true },
        }),
    c("blacklists", true, true, "Not listed on Spamhaus ZEN, Barracuda, SpamCop or UCEPROTECT L1.", { listed: [] }),
    c("certificate", true, true, `Valid certificate for ${MAIL_HOSTNAME}, expires in 61 days.`, { expiresAt: new Date(Date.now() + 61 * D).toISOString() }),
    c("ports_free", true, true, "No other process on 25, 465, 587, 993."),
    c("clock", true, false, "Clock offset 0.03 s."),
    c("disk", false, false, "7% free on the vmail volume (3.5 GB of 50 GB).", { freeBytes: 3_500_000_000, totalBytes: 50_000_000_000 }),
  ];
  return { checkedAt: new Date(), checks, ok: checks.every((x) => x.ok || !x.required) };
}

interface MockDomain {
  mtaStsMode?: s.MailMtaStsMode;
  id: number;
  domain: string;
  description: string | null;
  maxMailboxes: number;
  maxQuotaMb: number;
  dnsStatus: s.MailDnsStatus;
  dnsCheckedAt: Date | null;
  active: boolean;
  createdAt: Date;
  ownerUserId: number | null;
  verifiedAt: Date | null;
  verifyToken: string | null;
  verifyTries: number;
  dkim: s.MailDkim | null;
  /** Welke records in de mock "kloppen". */
  okRecords: Set<string>;
  /** Mock: de botsende MX in Cloudflare is vervangen. */
  cfReplaced?: boolean;
}

interface MockMailbox extends Omit<s.MailMailbox, "usedBytes" | "shared" | "memberCount"> {
  shared?: boolean;
  usedBytes: number | null;
}

type MockUser = { id: number; discordId: string; name: string | null; avatarUrl: string | null };
const FULL_ACCESS = (role: "admin" | "owner"): s.MailDomainAccess => ({ role, permissions: [...MAIL_DOMAIN_PERMISSIONS], canDelete: true });

export function createMailMock(d: { id: () => number; userName: (id: number) => string | null; users?: () => MockUser[] }): { mail: Implementation["mail"]; myMail: Implementation["myMail"] } {
  let enabled = true;
  let report: s.MailCheckReport | null = { ...sampleReport(false), checkedAt: ago(25 * 60_000) };
  const domains: MockDomain[] = [
    { id: 1, domain: "panel.test", description: "Main domain", maxMailboxes: 0, maxQuotaMb: 0, dnsStatus: "ok", dnsCheckedAt: ago(40 * 60_000), active: true, createdAt: ago(120 * D), ownerUserId: null, verifiedAt: ago(120 * D), verifyToken: null, verifyTries: 0, dkim: { selector: "dkim", publicKey: PUBKEY, createdAt: ago(120 * D), rotatedAt: null }, okRecords: new Set(["a", "aaaa", "mx", "spf", "dkim", "dmarc"]) },
    { id: 2, domain: "shop.panel.test", description: "Webshop", maxMailboxes: 10, maxQuotaMb: 20_480, dnsStatus: "pending", dnsCheckedAt: ago(2 * H), active: true, createdAt: ago(3 * D), ownerUserId: null, verifiedAt: ago(3 * D), verifyToken: null, verifyTries: 0, dkim: { selector: "dkim", publicKey: PUBKEY, createdAt: ago(3 * D), rotatedAt: null }, okRecords: new Set(["a", "aaaa", "mx"]) },
    { id: 3, domain: "node1.test", description: null, maxMailboxes: 5, maxQuotaMb: 5_120, dnsStatus: "error", dnsCheckedAt: ago(5 * H), active: false, createdAt: ago(30 * D), ownerUserId: null, verifiedAt: ago(30 * D), verifyToken: null, verifyTries: 0, dkim: { selector: "dkim20260901", publicKey: PUBKEY, createdAt: ago(30 * D), rotatedAt: ago(10 * D) }, okRecords: new Set(["a", "mx", "dkim"]) },
    { id: 4, domain: "blokgenoot.test", description: "Eigen domein", maxMailboxes: 0, maxQuotaMb: 0, dnsStatus: "ok", dnsCheckedAt: ago(20 * 60_000), active: true, createdAt: ago(14 * D), ownerUserId: 2, verifiedAt: ago(14 * D), verifyToken: "q2x8VtYc1wEo6mRbN0pLz3Ua", verifyTries: 0, dkim: { selector: "dkim", publicKey: PUBKEY, createdAt: ago(14 * D), rotatedAt: null }, okRecords: new Set(["a", "aaaa", "mx", "spf", "dkim", "dmarc"]) },
    { id: 5, domain: "bakkerij.test", description: "Voor de bakkerij", maxMailboxes: 0, maxQuotaMb: 0, dnsStatus: "pending", dnsCheckedAt: null, active: true, createdAt: ago(2 * H), ownerUserId: 2, verifiedAt: null, verifyToken: "Hk4sP0dWq9ZrT2mYc7LxBn5e", verifyTries: 0, dkim: { selector: "dkim", publicKey: PUBKEY, createdAt: ago(2 * H), rotatedAt: null }, okRecords: new Set() },
  ];
  // Domeinen die gebruiker 2 al heeft (zone harbor-panel.test op eigen DNS, zie mock/dns.ts, en een website).
  const known: Array<Omit<s.MailDomainSuggestion, "owner"> & { ownerId: number }> = [
    { domain: "harbor-panel.test", sources: ["zone"], ownerId: 2, verified: true, ownDns: true, zoneId: 1, conflicts: [] },
    { domain: "webwinkel.test", sources: ["web"], ownerId: 2, verified: false, ownDns: false, zoneId: null, conflicts: [{ kind: "mx", name: "webwinkel.test", found: ["10 mx.elders.test"] }] },
    { domain: "shop.blokgenoot.test", sources: ["mail"], ownerId: 2, verified: true, ownDns: false, zoneId: null, conflicts: [] },
  ];
  const suggestionsFor = (uid: number | null): s.MailDomainSuggestion[] =>
    known.filter((k) => (uid === null || k.ownerId === uid) && !domains.some((x) => x.domain === k.domain)).map(({ ownerId, ...k }) => ({ ...k, verified: uid === null || k.verified, owner: uid === null ? { id: ownerId, name: d.userName(ownerId) } : null }));
  const quotas = new Map<number, s.MailQuotaLimits & { enabled: boolean }>([[2, { enabled: true, maxDomains: 3, maxMailboxes: 10, maxAliases: 20, maxStorageMb: 10_240 }]]);
  const mb = (id: number, domainId: number, localPart: string, name: string, quotaMb: number, usedPct: number | null, lastLogin: Date | null, active = true, created = 60 * D): MockMailbox => {
    const dom = domains.find((x) => x.id === domainId)!;
    return { id, domainId, localPart, address: `${localPart}@${dom.domain}`, name, quotaMb, usedBytes: usedPct === null ? null : Math.round(quotaMb * 1024 * 1024 * usedPct), lastLogin, active, createdAt: ago(created), sendBlockedAt: id === 2 ? ago(2 * H) : null };
  };
  const mailboxes: MockMailbox[] = [
    mb(1, 1, "sanne", "Sanne", 10_240, 0.42, ago(12 * 60_000), true, 120 * D),
    mb(2, 1, "info", "Info", 2_048, 0.91, ago(3 * H)),
    mb(3, 1, "support", "Support desk", 5_120, 0.67, ago(20 * 60_000)),
    mb(4, 1, "billing", "Billing", 1_024, 0.12, ago(2 * D)),
    mb(5, 1, "kees", "Kees de Vries", 2_048, 0.33, ago(6 * D)),
    mb(6, 1, "anna", "Anna Jansen", 4_096, 0.78, ago(45 * 60_000)),
    mb(7, 1, "noreply", "No reply", 256, 0.01, null),
    mb(8, 1, "oud-personeel", "Former employee", 1_024, 0.55, ago(140 * D), false),
    mb(9, 2, "orders", "Orders", 4_096, 0.24, ago(4 * H), true, 3 * D),
    mb(10, 2, "klantenservice", "Klantenservice", 4_096, 0.05, ago(1 * D), true, 3 * D),
    mb(11, 2, "marketing", "Marketing", 2_048, null, null, true, 1 * D),
    mb(12, 2, "jan", "Jan Bakker", 1_024, 0.97, ago(15 * 60_000), true, 3 * D),
    mb(13, 3, "admin", "Node admin", 1_024, 0.02, ago(9 * D), true, 30 * D),
    mb(14, 3, "alerts", "Alerts", 2_048, 0.48, ago(30 * D), true, 30 * D),
    mb(15, 3, "test.user", "Test user", 512, 0, null, false, 20 * D),
    mb(16, 4, "jij", "Blokgenoot", 4_096, 0.36, ago(25 * 60_000), true, 14 * D),
    mb(17, 4, "familie", "Familie", 2_048, 0.08, ago(3 * D), true, 10 * D),
  ];
  const al = (id: number, domainId: number, local: string | null, goto: string[], active = true): s.MailAlias => {
    const dom = domains.find((x) => x.id === domainId)!;
    return { id, domainId, address: `${local ?? ""}@${dom.domain}`, catchAll: local === null, goto, active, createdAt: ago(30 * D) };
  };
  const aliases: s.MailAlias[] = [
    al(1, 1, "postmaster", ["sanne@panel.test"]),
    al(2, 1, "abuse", ["sanne@panel.test"]),
    al(3, 1, "sales", ["anna@panel.test", "kees@panel.test"]),
    al(4, 1, "hello", ["info@panel.test"]),
    al(5, 1, null, ["info@panel.test"]),
    al(6, 2, "postmaster", ["orders@shop.panel.test"]),
    al(7, 2, "abuse", ["orders@shop.panel.test"]),
    al(8, 2, "webshop", ["orders@shop.panel.test", "sanne@panel.test"], false),
    al(9, 3, "postmaster", ["admin@node1.test"]),
    al(10, 3, "abuse", ["admin@node1.test"]),
    al(11, 3, null, ["alerts@node1.test"], false),
    al(12, 4, "postmaster", ["jij@blokgenoot.test"]),
    al(13, 4, "abuse", ["jij@blokgenoot.test"]),
    al(14, 4, "hallo", ["jij@blokgenoot.test", "familie@blokgenoot.test"]),
  ];
  let queue: s.MailQueueItem[] = [
    { queueId: "4F2A31C0B1", sender: "orders@shop.panel.test", recipients: ["klant@example.com"], size: 18_240, arrivalTime: ago(35 * 60_000), reason: "connect to mx.example.com[192.0.2.25]:25: Connection timed out" },
    { queueId: "7B9D02E4A6", sender: "info@panel.test", recipients: ["someone@example.org", "other@example.org"], size: 4_512, arrivalTime: ago(2 * H), reason: "host mx.example.org[198.51.100.30] said: 451 4.7.1 Greylisted, please try again later" },
    { queueId: "9C1E5F7A23", sender: "alerts@node1.test", recipients: ["ops@example.net"], size: 2_048, arrivalTime: ago(6 * H), reason: "Host or domain name not found. Name service error for name=example.net type=MX" },
    { queueId: "A0B1C2D3E4", sender: "sanne@panel.test", recipients: ["friend@example.com"], size: 1_204_880, arrivalTime: ago(30_000), reason: null },
  ];

  /** `owner` = klant (alleen eigen domeinen), null = admin. */
  const domain = (id: number, owner: number | null = null) => domains.find((x) => x.id === id && (owner === null || x.ownerUserId === owner)) ?? notFound("MAIL_DOMAIN_NOT_FOUND");
  const toDomain = (x: MockDomain, access: s.MailDomainAccess = FULL_ACCESS("admin")): s.MailDomain => ({
    id: x.id,
    domain: x.domain,
    description: x.description,
    maxMailboxes: x.maxMailboxes,
    maxQuotaMb: x.maxQuotaMb,
    dnsStatus: x.dnsStatus,
    dnsCheckedAt: x.dnsCheckedAt,
    active: x.active,
    ownerUserId: x.ownerUserId,
    owner: x.ownerUserId === null ? null : { id: x.ownerUserId, name: d.userName(x.ownerUserId) ?? `#${x.ownerUserId}` },
    verifiedAt: x.verifiedAt,
    createdAt: x.createdAt,
    mailboxCount: mailboxes.filter((m) => m.domainId === x.id).length,
    aliasCount: aliases.filter((a) => a.domainId === x.id).length,
    quotaAllocatedMb: mailboxes.filter((m) => m.domainId === x.id).reduce((n, m) => n + m.quotaMb, 0),
    mtaStsMode: x.mtaStsMode ?? "testing",
    access,
    adminsPaused: false,
  });
  const detail = (x: MockDomain, access?: s.MailDomainAccess): s.MailDomainDetail => ({ ...toDomain(x, access), dkim: x.dkim ? { ...x.dkim } : null });
  const accessFor = (o: number | null) => (o === null ? FULL_ACCESS("admin") : FULL_ACCESS("owner"));

  // ---------- domeinbeheerders (in de mock alleen beheren; de rechten zelf dwingt de mock niet af) ----------
  const domainAdmins = new Map<number, Array<{ userId: number; permissions: s.MailDomainPermission[]; createdAt: Date; addedBy: number | null }>>([
    [4, [{ userId: 3, permissions: [...DEFAULT_MAIL_DOMAIN_PERMISSIONS], createdAt: ago(5 * D), addedBy: 2 }]],
  ]);
  const users = () => d.users?.() ?? [];
  const adminOut = (domainId: number, a: { userId: number; permissions: s.MailDomainPermission[]; createdAt: Date; addedBy: number | null }): s.MailDomainAdmin => {
    const u = users().find((x) => x.id === a.userId);
    return {
      domainId,
      user: { id: a.userId, discordId: u?.discordId ?? "100000000000000000", name: u?.name ?? d.userName(a.userId), avatarUrl: u?.avatarUrl ?? null },
      permissions: [...a.permissions],
      addedBy: a.addedBy === null ? null : { id: a.addedBy, name: d.userName(a.addedBy) },
      createdAt: a.createdAt,
    };
  };
  const domainAdminProcs = (owner: (ctx: { session: { userId: number } | null }) => number | null): Implementation["mail"]["domainAdmins"] => ({
    list: ({ input, ctx }) => {
      domain(input.domainId, owner(ctx));
      return (domainAdmins.get(input.domainId) ?? []).map((a) => adminOut(input.domainId, a));
    },
    invite: ({ input, ctx }) => {
      const x = domain(input.domainId, owner(ctx));
      const who = input.who.trim();
      const u = /^\d{15,21}$/.test(who) ? users().find((y) => y.discordId === who) : users().find((y) => y.name?.toLowerCase() === who.toLowerCase());
      if (!u) fail("NOT_FOUND", "USER_NOT_FOUND");
      if (u!.id === x.ownerUserId) fail("BAD_REQUEST", "MAIL_DOMAIN_ADMIN_IS_OWNER");
      const list = domainAdmins.get(x.id) ?? [];
      if (list.some((a) => a.userId === u!.id)) fail("CONFLICT", "MAIL_DOMAIN_ADMIN_EXISTS");
      const row = { userId: u!.id, permissions: MAIL_DOMAIN_PERMISSIONS.filter((p) => input.permissions.includes(p)), createdAt: new Date(), addedBy: ctx.session?.userId ?? null };
      domainAdmins.set(x.id, [...list, row]);
      return adminOut(x.id, row);
    },
    update: ({ input, ctx }) => {
      const x = domain(input.domainId, owner(ctx));
      const row = (domainAdmins.get(x.id) ?? []).find((a) => a.userId === input.userId) ?? notFound("MAIL_DOMAIN_ADMIN_NOT_FOUND");
      row.permissions = MAIL_DOMAIN_PERMISSIONS.filter((p) => input.permissions.includes(p));
      return adminOut(x.id, row);
    },
    remove: ({ input, ctx }) => {
      const x = domain(input.domainId, owner(ctx));
      const list = domainAdmins.get(x.id) ?? [];
      if (!list.some((a) => a.userId === input.userId)) notFound("MAIL_DOMAIN_ADMIN_NOT_FOUND");
      domainAdmins.set(x.id, list.filter((a) => a.userId !== input.userId));
      return ok;
    },
  });
  const activityOf = (x: MockDomain): s.MailDomainActivityPage => ({
    items: [
      { id: 3, action: "mail.mailbox.create", user: { id: 3, name: null }, role: "manager", metadata: { address: `info@${x.domain}`, quotaMb: 1024 }, at: ago(2 * H) },
      { id: 2, action: "mail.domain_admin.invite", user: { id: x.ownerUserId ?? 1, name: d.userName(x.ownerUserId ?? 1) }, role: "owner", metadata: { domain: x.domain, targetUserId: 3, permissions: [...DEFAULT_MAIL_DOMAIN_PERMISSIONS] }, at: ago(5 * D) },
      { id: 1, action: "admin.mail.domain.mark_verified", user: { id: 1, name: d.userName(1) }, role: "admin", metadata: { domain: x.domain }, at: ago(14 * D) },
    ],
    nextCursor: null,
  });

  const records = (x: MockDomain): s.MailDnsRecords => {
    const st = (id: string, required: boolean, actualOk: string[], actualBad: string[]): Pick<s.MailDnsRecord, "status" | "actual"> =>
      x.dnsCheckedAt === null ? { status: "unchecked", actual: [] } : x.okRecords.has(id) ? { status: "ok", actual: actualOk } : actualBad.length ? { status: "wrong", actual: actualBad } : { status: required ? "missing" : "missing", actual: [] };
    const dkimValue = x.dkim ? `v=DKIM1; k=rsa; p=${x.dkim.publicKey}` : "";
    const ptrOk = report?.checks.find((c) => c.id === "ptr")?.ok ?? false;
    const recs: s.MailDnsRecord[] = [
      { id: "a", type: "A", name: MAIL_HOSTNAME, value: IPV4, priority: null, required: false, where: "dns", ...st("a", false, [IPV4], []) },
      { id: "aaaa", type: "AAAA", name: MAIL_HOSTNAME, value: IPV6, priority: null, required: false, where: "dns", ...st("aaaa", false, [IPV6], []) },
      { id: "mx", type: "MX", name: x.domain, value: MAIL_HOSTNAME, priority: 10, required: true, where: "dns", ...st("mx", true, [`10 ${MAIL_HOSTNAME}`], ["10 mx.oldhost.example"]) },
      { id: "spf", type: "TXT", name: x.domain, value: "v=spf1 mx -all", priority: null, required: true, where: "dns", ...st("spf", true, ["v=spf1 mx -all"], x.id === 3 ? ["v=spf1 include:_spf.example.com ~all"] : []) },
      { id: "dkim", type: "TXT", name: `${x.dkim?.selector ?? "dkim"}._domainkey.${x.domain}`, value: dkimValue, priority: null, required: true, where: "dns", ...st("dkim", true, [dkimValue], []) },
      { id: "dmarc", type: "TXT", name: `_dmarc.${x.domain}`, value: dmarcRecordValue(x.domain, MAIL_HOSTNAME), priority: null, required: true, where: "dns", ...st("dmarc", true, [dmarcRecordValue(x.domain, MAIL_HOSTNAME)], []) },
      { id: "ptr", type: "PTR", name: IPV4, value: MAIL_HOSTNAME, priority: null, required: false, where: "hosting", status: ptrOk ? "ok" : "wrong", actual: [ptrOk ? MAIL_HOSTNAME : "static.10.113.0.203.example.net"] },
      // Aanbevolen (mailprogramma's): in de mock goed bij domeinen waarvan de DNS klopt (behalve _submissions).
      ...(
        [
          ["autoconfig", "CNAME", `autoconfig.${x.domain}`, MAIL_HOSTNAME, null],
          ["autodiscover", "CNAME", `autodiscover.${x.domain}`, MAIL_HOSTNAME, null],
          ["srv_autodiscover", "SRV", `_autodiscover._tcp.${x.domain}`, `1 443 ${MAIL_HOSTNAME}`, 0],
          ["srv_imaps", "SRV", `_imaps._tcp.${x.domain}`, `1 993 ${MAIL_HOSTNAME}`, 0],
          ["srv_submissions", "SRV", `_submissions._tcp.${x.domain}`, `1 465 ${MAIL_HOSTNAME}`, 0],
        ] as const
      ).map(([id, type, name, value, priority]): s.MailDnsRecord => {
        const good = x.dnsCheckedAt !== null && x.dnsStatus === "ok" && id !== "srv_submissions";
        const actual = good ? [type === "SRV" ? `${priority} ${value}` : value] : [];
        return { id, type, name, value, priority, required: false, where: "dns", section: "autoconfig", status: x.dnsCheckedAt === null ? "unchecked" : good ? "ok" : "missing", actual };
      }),
      ...featureRecords(x.domain, MAIL_HOSTNAME, x.mtaStsMode ?? "testing", x.dnsCheckedAt !== null && x.dnsStatus === "ok", x.dnsCheckedAt === null),
    ];
    const verification: s.MailVerification | null =
      x.verifiedAt || !x.verifyToken
        ? null
        : { name: `_bssg-verify.${x.domain}`, value: `bssg-verify=${x.verifyToken}`, status: x.verifyTries === 0 ? "unchecked" : "missing", actual: [], checkedAt: x.verifyTries === 0 ? null : new Date() };
    // Automatisch zetten: domein 1 staat in een Cloudflare-zone (met een botsende MX tot hij vervangen is), domeinen van
    // klant 2 op de eigen DNS, de rest zelf zetten.
    const via: "own_dns" | "cloudflare" | "manual" = !dnsAuto ? "manual" : x.id === 1 ? "cloudflare" : x.ownerUserId === 2 ? "own_dns" : "manual";
    const conflicts: s.MailDnsConflict[] = via === "cloudflare" && !x.cfReplaced ? [{ name: x.domain, type: "MX", wanted: [`10 ${MAIL_HOSTNAME}`], found: ["10 mx.oldhost.example"] }] : [];
    const dnsRecs = recs.filter((r) => r.where === "dns" && r.id !== "a" && r.id !== "aaaa");
    const annotated = recs.map((r) => (r.id === "a" || r.id === "aaaa" ? r : { ...r, via: r.where === "hosting" ? ("manual" as const) : via, conflict: conflicts.some((c) => c.name === r.name && c.type === r.type) || undefined }));
    const auto: s.MailDnsAuto | null = x.verifiedAt
      ? { via: dnsAuto ? via : "off", zone: via === "cloudflare" ? "panel.test" : via === "own_dns" ? x.domain : null, set: via === "manual" ? 0 : dnsRecs.length - conflicts.length, manual: via === "manual" ? dnsRecs.length : 0, conflicts, canReplace: conflicts.length > 0, syncedAt: via === "manual" ? null : new Date(Date.now() - 3 * 60_000), error: null }
      : null;
    return { domainId: x.id, domain: x.domain, mailHostname: MAIL_HOSTNAME, dnsStatus: x.dnsStatus, checkedAt: x.dnsCheckedAt, records: annotated, cloudflare: x.id === 1 ? { providerId: 1, zone: "panel.test" } : null, verification, auto };
  };

  // ---------- records van de mailserver zelf ----------
  let dnsAuto = true;
  let hostChecked: Date | null = null;
  const hostDns = (): s.MailHostDns => {
    const ptrOk = report?.checks.find((c) => c.id === "ptr")?.ok ?? false;
    const st = (ok: boolean): Pick<s.MailDnsRecord, "status" | "actual"> => (hostChecked === null ? { status: "unchecked", actual: [] } : ok ? { status: "ok", actual: [] } : { status: "missing", actual: [] });
    const via = dnsAuto ? ("own_dns" as const) : ("manual" as const);
    const ext = domains.filter((x) => x.verifiedAt && x.active && !MAIL_HOSTNAME.endsWith(`.${x.domain}`));
    const records: s.MailDnsRecord[] = [
      { id: "a", type: "A", name: MAIL_HOSTNAME, value: IPV4, priority: null, required: true, where: "dns", via, ...st(true), ...(hostChecked ? { actual: [IPV4] } : {}) },
      { id: "aaaa", type: "AAAA", name: MAIL_HOSTNAME, value: IPV6, priority: null, required: false, where: "dns", via, ...st(true) },
      { id: "host_spf", type: "TXT", name: MAIL_HOSTNAME, value: "v=spf1 a -all", priority: null, required: false, where: "dns", via, ...st(true) },
      ...ext.map((x): s.MailDnsRecord => ({ id: "dmarc_auth", type: "TXT", name: `${x.domain}._report._dmarc.${MAIL_HOSTNAME}`, value: "v=DMARC1", priority: null, required: false, where: "dns", via, ...st(x.id !== 3) })),
      { id: "ptr", type: "PTR", name: IPV4, value: MAIL_HOSTNAME, priority: null, required: false, where: "hosting", via: "manual", status: hostChecked === null ? "unchecked" : ptrOk ? "ok" : "wrong", actual: hostChecked === null ? [] : [ptrOk ? MAIL_HOSTNAME : "static.10.113.0.203.example.net"] },
    ];
    const n = records.filter((r) => r.where === "dns").length;
    return { mailHostname: MAIL_HOSTNAME, active: dnsAuto, records, auto: { via: dnsAuto ? "own_dns" : "off", zone: dnsAuto ? "panel.test" : null, set: dnsAuto ? n : 0, manual: dnsAuto ? 0 : n, conflicts: [], canReplace: false, syncedAt: dnsAuto ? new Date(Date.now() - 60_000) : null, error: null }, checkedAt: hostChecked };
  };
  const summary = (): s.MailDnsSummary => {
    const h = hostDns();
    const doms = domains.filter((x) => x.verifiedAt).map(records);
    return {
      set: (h.auto?.set ?? 0) + doms.reduce((n, r) => n + (r.auto?.set ?? 0), 0),
      manual: (h.auto?.manual ?? 0) + doms.reduce((n, r) => n + (r.auto?.manual ?? 0), 0),
      conflicts: doms.reduce((n, r) => n + (r.auto?.conflicts.length ?? 0), 0),
      domains: doms.length,
      ptr: { name: IPV4, value: MAIL_HOSTNAME },
    };
  };

  const dnsStatusOf = (x: MockDomain): s.MailDnsStatus => (["mx", "spf", "dkim", "dmarc"].every((r) => x.okRecords.has(r)) ? "ok" : x.okRecords.has("mx") ? "pending" : "error");

  const checkQuota = (dom: MockDomain, extraMb: number, exceptId?: number) => {
    if (dom.maxQuotaMb === 0) return;
    const used = mailboxes.filter((m) => m.domainId === dom.id && m.id !== exceptId).reduce((n, m) => n + m.quotaMb, 0);
    if (used + extraMb > dom.maxQuotaMb) throw new TRPCError({ code: "PRECONDITION_FAILED", message: "MAIL_DOMAIN_QUOTA" });
  };
  const addressTaken = (address: string) => mailboxes.some((m) => m.address === address) || aliases.some((a) => a.address === address) || features.listTaken(address);
  const fail = (code: TRPCError["code"], message: string): never => {
    throw new TRPCError({ code, message });
  };

  // ---------- mailquota ----------
  const ownerUsage = (uid: number) => {
    const own = domains.filter((x) => x.ownerUserId === uid).map((x) => x.id);
    const boxes = mailboxes.filter((m) => own.includes(m.domainId));
    return {
      domains: own.length,
      mailboxes: boxes.length,
      aliases: aliases.filter((a) => own.includes(a.domainId) && !/^(postmaster|abuse)@/.test(a.address)).length + features.listCount(own),
      storageAllocatedMb: boxes.reduce((n, m) => n + m.quotaMb, 0),
      storageUsedBytes: boxes.reduce((n, m) => n + (m.usedBytes ?? 0), 0),
    };
  };
  const overview = (uid: number): s.MailQuotaOverview => {
    const o = quotas.get(uid) ?? null;
    const limits = o?.enabled ? { maxDomains: o.maxDomains, maxMailboxes: o.maxMailboxes, maxAliases: o.maxAliases, maxStorageMb: o.maxStorageMb } : null;
    return { enabled: !!limits, source: o ? "override" : "none", limits, override: o ? { ...o } : null, plan: null, usage: ownerUsage(uid), mailHostname: MAIL_HOSTNAME };
  };
  const room = (uid: number | null, g: { domains?: number; mailboxes?: number; aliases?: number; storageMb?: number }) => {
    if (uid === null) return;
    const l = overview(uid).limits;
    const u = ownerUsage(uid);
    if (g.domains && u.domains + g.domains > (l?.maxDomains ?? 0)) fail("PRECONDITION_FAILED", "MAIL_QUOTA_DOMAINS");
    if (g.mailboxes && u.mailboxes + g.mailboxes > (l?.maxMailboxes ?? 0)) fail("PRECONDITION_FAILED", "MAIL_QUOTA_MAILBOXES");
    if (g.aliases && u.aliases + g.aliases > (l?.maxAliases ?? 0)) fail("PRECONDITION_FAILED", "MAIL_QUOTA_ALIASES");
    if (g.storageMb && g.storageMb > 0 && u.storageAllocatedMb + g.storageMb > (l?.maxStorageMb ?? 0)) fail("PRECONDITION_FAILED", "MAIL_QUOTA_STORAGE");
  };
  const ownerOf = (domainId: number) => domains.find((x) => x.id === domainId)?.ownerUserId ?? null;

  // MTA-STS, lijsten, gedeelde mailboxen, import, backups, TLS-RPT en DAV: ./mail-features.ts.
  const features = createMailFeaturesMock({ id: d.id, domains: () => domains, mailboxes: () => mailboxes, addressTaken, userName: d.userName, aliasCount: (uid) => ownerUsage(uid).aliases });

  // ---------- gedeeld (admin: owner = null, klant: owner = eigen id) ----------
  const shared = (owner: (ctx: { session: { userId: number } | null }) => number | null) => {
    const box = (id: number, o: number | null) => {
      const m = mailboxes.find((x) => x.id === id) ?? notFound("MAIL_MAILBOX_NOT_FOUND");
      domain(m.domainId, o);
      return m;
    };
    const alias = (id: number, o: number | null) => {
      const a = aliases.find((x) => x.id === id) ?? notFound("MAIL_ALIAS_NOT_FOUND");
      domain(a.domainId, o);
      return a;
    };
    const unverified = (x: MockDomain) => {
      if (!x.verifiedAt) fail("PRECONDITION_FAILED", "MAIL_DOMAIN_UNVERIFIED");
    };
    return {
      domains: {
        list: ({ ctx }) => domains.filter((x) => owner(ctx) === null || x.ownerUserId === owner(ctx)).map((x) => toDomain(x, accessFor(owner(ctx)))),
        get: ({ input, ctx }) => detail(domain(input.id, owner(ctx)), accessFor(owner(ctx))),
        delete: ({ input, ctx }) => {
          const x = domain(input.id, owner(ctx));
          domains.splice(domains.indexOf(x), 1);
          for (let i = mailboxes.length - 1; i >= 0; i--) if (mailboxes[i]!.domainId === x.id) mailboxes.splice(i, 1);
          for (let i = aliases.length - 1; i >= 0; i--) if (aliases[i]!.domainId === x.id) aliases.splice(i, 1);
          return ok;
        },
        dnsRecords: ({ input, ctx }) => {
          const r = records(domain(input.id, owner(ctx)));
          return owner(ctx) === null ? r : { ...r, cloudflare: null };
        },
        checkDns: async ({ input, ctx }) => {
          const x = domain(input.id, owner(ctx));
          if (owner(ctx) !== null) unverified(x);
          await new Promise((r) => setTimeout(r, 600));
          // In de mock komt er bij elke controle een record bij, tot alles klopt.
          const next = ["a", "aaaa", "mx", "spf", "dkim", "dmarc"].find((r) => !x.okRecords.has(r));
          if (next) x.okRecords.add(next);
          x.dnsCheckedAt = new Date();
          x.dnsStatus = dnsStatusOf(x);
          const r = records(x);
          return owner(ctx) === null ? r : { ...r, cloudflare: null };
        },
        activity: ({ input, ctx }) => activityOf(domain(input.id, owner(ctx))),
        syncDns: ({ input, ctx }) => {
          const x = domain(input.id, owner(ctx));
          unverified(x);
          x.dnsCheckedAt = new Date();
          const r = records(x);
          return owner(ctx) === null ? r : { ...r, cloudflare: null };
        },
        // Eigen DNS en Cloudflare: in de mock verdwijnt de botsing en klopt daarna alles.
        replaceDnsConflicts: ({ input, ctx }) => {
          const x = domain(input.id, owner(ctx));
          if (x.id === 1 && owner(ctx) !== null) fail("FORBIDDEN", "DNS_PROVIDER_ADMIN_ONLY");
          x.cfReplaced = true;
          for (const r of ["a", "aaaa", "mx", "spf", "dkim", "dmarc"]) x.okRecords.add(r);
          x.dnsStatus = dnsStatusOf(x);
          x.dnsCheckedAt = new Date();
          const r = records(x);
          return owner(ctx) === null ? r : { ...r, cloudflare: null };
        },
      } satisfies Pick<Implementation["mail"]["domains"], "list" | "get" | "delete" | "dnsRecords" | "checkDns" | "activity" | "replaceDnsConflicts" | "syncDns">,
      domainAdmins: domainAdminProcs(owner),
      mailboxes: {
        list: ({ input, ctx }) => {
          domain(input.domainId, owner(ctx));
          const q = input.search?.toLowerCase();
          return mailboxes.filter((m) => m.domainId === input.domainId && (!q || m.address.includes(q) || m.name.toLowerCase().includes(q))).map(features.mailboxOut);
        },
        create: ({ input, ctx }) => {
          const dom = domain(input.domainId, owner(ctx));
          unverified(dom);
          const address = `${input.localPart}@${dom.domain}`;
          if (addressTaken(address)) fail("CONFLICT", "MAIL_ADDRESS_EXISTS");
          room(dom.ownerUserId, { mailboxes: 1, storageMb: input.quotaMb });
          if (dom.maxMailboxes > 0 && mailboxes.filter((m) => m.domainId === dom.id).length >= dom.maxMailboxes) fail("PRECONDITION_FAILED", "MAIL_MAILBOX_LIMIT");
          checkQuota(dom, input.quotaMb);
          const m: MockMailbox = { id: d.id(), domainId: dom.id, localPart: input.localPart, address, name: input.name, quotaMb: input.quotaMb, usedBytes: null, lastLogin: null, active: input.active, createdAt: new Date(), sendBlockedAt: null };
          mailboxes.push(m);
          for (const lp of ["postmaster", "abuse"]) {
            const a = `${lp}@${dom.domain}`;
            if (lp !== input.localPart && !addressTaken(a)) aliases.push({ id: d.id(), domainId: dom.id, address: a, catchAll: false, goto: [address], active: true, createdAt: new Date() });
          }
          return features.mailboxOut(m);
        },
        update: ({ input, ctx }) => {
          const m = box(input.id, owner(ctx));
          if (input.quotaMb !== undefined) {
            if (input.quotaMb > m.quotaMb) room(ownerOf(m.domainId), { storageMb: input.quotaMb - m.quotaMb });
            checkQuota(domain(m.domainId), input.quotaMb, m.id);
          }
          if (input.name !== undefined) m.name = input.name;
          if (input.quotaMb !== undefined) m.quotaMb = input.quotaMb;
          if (input.active !== undefined) m.active = input.active;
          return features.mailboxOut(m);
        },
        setPassword: ({ input, ctx }) => {
          box(input.id, owner(ctx));
          return ok;
        },
        delete: ({ input, ctx }) => {
          const m = box(input.id, owner(ctx));
          mailboxes.splice(mailboxes.indexOf(m), 1);
          return ok;
        },
        ...features.sharedMailboxes(owner, box, (id, o) => domain(id, o), unverified, room),
      } satisfies Implementation["mail"]["mailboxes"],
      aliases: {
        list: ({ input, ctx }) => {
          domain(input.domainId, owner(ctx));
          return aliases.filter((a) => a.domainId === input.domainId).map((a) => ({ ...a, goto: [...a.goto] }));
        },
        create: ({ input, ctx }) => {
          const dom = domain(input.domainId, owner(ctx));
          unverified(dom);
          const address = `${input.localPart ?? ""}@${dom.domain}`;
          if (addressTaken(address)) fail("CONFLICT", "MAIL_ADDRESS_EXISTS");
          if (input.goto.includes(address)) fail("BAD_REQUEST", "MAIL_INVALID_TARGET");
          if (!/^(postmaster|abuse)@/.test(address)) room(dom.ownerUserId, { aliases: 1 });
          const a: s.MailAlias = { id: d.id(), domainId: dom.id, address, catchAll: input.localPart === null, goto: [...new Set(input.goto)], active: input.active, createdAt: new Date() };
          aliases.push(a);
          return { ...a };
        },
        update: ({ input, ctx }) => {
          const a = alias(input.id, owner(ctx));
          if (input.goto) {
            if (input.goto.includes(a.address)) fail("BAD_REQUEST", "MAIL_INVALID_TARGET");
            a.goto = [...new Set(input.goto)];
          }
          if (input.active !== undefined) a.active = input.active;
          return { ...a, goto: [...a.goto] };
        },
        delete: ({ input, ctx }) => {
          const a = alias(input.id, owner(ctx));
          aliases.splice(aliases.indexOf(a), 1);
          return ok;
        },
      } satisfies Implementation["mail"]["aliases"],
    };
  };
  const admin = shared(() => null);
  const customer = shared((ctx) => {
    const uid = ctx.session?.userId ?? 0;
    if (!overview(uid).enabled) fail("FORBIDDEN", "MAIL_NOT_ENABLED");
    return uid;
  });

  const myMail: Omit<Implementation["myMail"], QuarantineKeys | "dmarc" | "tlsrpt" | "mailboxSecurity"> = {
    quota: ({ ctx }) => {
      const o = overview(ctx.session!.userId);
      return o.enabled ? o : null;
    },
    access: ({ ctx }) => {
      const uid = ctx.session!.userId;
      const own = overview(uid).enabled;
      const managed = [...domainAdmins.values()].filter((l) => l.some((a) => a.userId === uid)).length;
      return { enabled: own || managed > 0, ownMail: own, ownedDomains: own ? domains.filter((x) => x.ownerUserId === uid).length : 0, managedDomains: managed };
    },
    domainAdmins: customer.domainAdmins,
    domainSuggestions: ({ ctx }) => {
      const uid = ctx.session!.userId;
      const o = overview(uid);
      const mailDomains = domains.filter((x) => x.ownerUserId === uid).map((x) => ({ id: x.id, domain: x.domain }));
      if (!o.enabled || !o.limits) return { canAdd: false, suggestions: [], mailDomains };
      return { canAdd: o.usage.domains < o.limits.maxDomains, suggestions: suggestionsFor(uid), mailDomains };
    },
    domains: {
      ...customer.domains,
      create: ({ input, ctx }) => {
        const uid = ctx.session!.userId;
        if (!overview(uid).enabled) fail("FORBIDDEN", "MAIL_NOT_ENABLED");
        if (/(^|\.)(panel\.test|node1\.test|gmail\.com|outlook\.com|hotmail\.com|yahoo\.com|icloud\.com|proton\.me)$/.test(input.domain)) fail("BAD_REQUEST", "MAIL_DOMAIN_FORBIDDEN");
        room(uid, { domains: 1 });
        if (domains.some((x) => x.domain === input.domain)) fail("CONFLICT", "MAIL_DOMAIN_TAKEN");
        // Al bewezen (zie myMail.domainSuggestions): meteen actief; op eigen DNS staan de records er dan al.
        const k = known.find((y) => y.domain === input.domain && y.ownerId === uid && y.verified);
        const x: MockDomain = { id: d.id(), domain: input.domain, description: input.description, maxMailboxes: 0, maxQuotaMb: 0, dnsStatus: k?.ownDns ? "ok" : "pending", dnsCheckedAt: k?.ownDns ? new Date() : null, active: true, createdAt: new Date(), ownerUserId: uid, verifiedAt: k ? new Date() : null, verifyToken: Math.random().toString(36).slice(2, 14) + Math.random().toString(36).slice(2, 14), verifyTries: 0, dkim: { selector: "dkim", publicKey: PUBKEY, createdAt: new Date(), rotatedAt: null }, okRecords: new Set(k?.ownDns ? ["a", "aaaa", "mx", "spf", "dkim", "dmarc"] : []) };
        domains.push(x);
        return detail(x, FULL_ACCESS("owner"));
      },
      verify: async ({ input, ctx }) => {
        const uid = ctx.session!.userId;
        if (!overview(uid).enabled) fail("FORBIDDEN", "MAIL_NOT_ENABLED");
        const x = domain(input.id, uid);
        await new Promise((r) => setTimeout(r, 500));
        x.verifyTries++;
        // In de mock lukt de verificatie bij de tweede poging.
        if (x.verifyTries >= 2) x.verifiedAt = new Date();
        return { ...records(x), cloudflare: null };
      },
      setMtaSts: ({ input, ctx }) => {
        const x = domain(input.id, ctx.session!.userId);
        x.mtaStsMode = input.mode;
        return { ...records(x), cloudflare: null };
      },
    },
    mailboxes: customer.mailboxes,
    aliases: customer.aliases,
    ...features.customer((ctx) => {
      const uid = ctx.session?.userId ?? 0;
      if (!overview(uid).enabled) fail("FORBIDDEN", "MAIL_NOT_ENABLED");
      return uid;
    }, room),
  };

  const mail: Omit<Implementation["mail"], QuarantineKeys | "dmarc" | "tlsrpt" | "security" | "mailboxSecurity" | "relay"> = {
    status: () => {
      const containers: s.MailContainer[] = enabled
        ? [
            { name: "panel-postfix", state: "running", health: "healthy" },
            { name: "panel-dovecot", state: "running", health: "healthy" },
            { name: "panel-rspamd", state: "running", health: "healthy" },
            { name: "panel-clamav", state: "running", health: "starting" },
            { name: "panel-unbound", state: "running", health: "healthy" },
            { name: "panel-mail-redis", state: "running", health: null },
          ]
        : [
            { name: "panel-postfix", state: "exited", health: null },
            { name: "panel-dovecot", state: "exited", health: null },
          ];
      return {
        configured: true,
        mailHostname: MAIL_HOSTNAME,
        reachable: true,
        enabled,
        containers,
        queue: enabled ? { active: 1, deferred: queue.filter((q) => q.reason).length, hold: 0 } : null,
        vmailBytes: mailboxes.reduce((n, m) => n + (m.usedBytes ?? 0), 0),
        lastCheck: report ? { checkedAt: report.checkedAt, ok: report.ok, failedRequired: report.checks.filter((c) => c.required && !c.ok).map((c) => c.id) } : null,
        counts: { domains: domains.length, mailboxes: mailboxes.length, aliases: aliases.length },
      };
    },
    checks: {
      run: async () => {
        await new Promise((r) => setTimeout(r, 1200));
        // Eerste run in de mock blijft rood; daarna "opgelost".
        report = sampleReport(report !== null && report.checkedAt.getTime() > Date.now() - 20 * 60_000);
        return report;
      },
      last: () => report,
    },
    enable: () => {
      if (!report || report.checks.some((c) => c.required && !c.ok)) throw new TRPCError({ code: "PRECONDITION_FAILED", message: "MAIL_CHECKS_FAILED" });
      enabled = true;
      dnsAuto = true;
      return { ok: true as const, dns: summary() };
    },
    disable: ({ input }) => {
      enabled = false;
      const removeDns = input?.removeDns ?? true;
      const before = summary().set;
      if (removeDns) dnsAuto = false;
      return { ok: true as const, dnsRemoved: removeDns ? before : 0 };
    },
    dns: {
      get: () => hostDns(),
      check: async () => {
        await new Promise((r) => setTimeout(r, 500));
        hostChecked = new Date();
        return hostDns();
      },
      sync: () => summary(),
    },
    domainSuggestions: ({ input }) => ({
      canAdd: true,
      suggestions: input.userId === null ? suggestionsFor(null) : suggestionsFor(null).filter((x) => x.owner?.id === input.userId),
      mailDomains: domains.filter((x) => input.userId === null || x.ownerUserId === input.userId).map((x) => ({ id: x.id, domain: x.domain })),
    }),
    domains: {
      ...admin.domains,
      create: ({ input }) => {
        if (domains.some((x) => x.domain === input.domain)) throw new TRPCError({ code: "CONFLICT", message: "MAIL_DOMAIN_EXISTS" });
        if (!input.firstMailbox && !input.postmasterTo) throw new TRPCError({ code: "BAD_REQUEST", message: "MAIL_POSTMASTER_TARGET_REQUIRED" });
        const x: MockDomain = { id: d.id(), domain: input.domain, description: input.description, maxMailboxes: input.maxMailboxes, maxQuotaMb: input.maxQuotaMb, dnsStatus: "pending", dnsCheckedAt: null, active: true, createdAt: new Date(), ownerUserId: null, verifiedAt: new Date(), verifyToken: null, verifyTries: 0, dkim: { selector: "dkim", publicKey: PUBKEY, createdAt: new Date(), rotatedAt: null }, okRecords: new Set() };
        domains.push(x);
        let target = input.postmasterTo!;
        if (input.firstMailbox) {
          const f = input.firstMailbox;
          target = `${f.localPart}@${x.domain}`;
          mailboxes.push({ id: d.id(), domainId: x.id, localPart: f.localPart, address: target, name: f.name, quotaMb: f.quotaMb, usedBytes: null, lastLogin: null, active: true, createdAt: new Date(), sendBlockedAt: null });
        }
        for (const lp of ["postmaster", "abuse"]) if (lp !== input.firstMailbox?.localPart) aliases.push({ id: d.id(), domainId: x.id, address: `${lp}@${x.domain}`, catchAll: false, goto: [target], active: true, createdAt: new Date() });
        return detail(x);
      },
      update: ({ input }) => {
        const x = domain(input.id);
        const mine = mailboxes.filter((m) => m.domainId === x.id);
        if (input.maxQuotaMb !== undefined && input.maxQuotaMb > 0 && mine.reduce((n, m) => n + m.quotaMb, 0) > input.maxQuotaMb) throw new TRPCError({ code: "PRECONDITION_FAILED", message: "MAIL_DOMAIN_QUOTA" });
        if (input.maxMailboxes !== undefined && input.maxMailboxes > 0 && mine.length > input.maxMailboxes) throw new TRPCError({ code: "PRECONDITION_FAILED", message: "MAIL_MAILBOX_LIMIT" });
        if (input.description !== undefined) x.description = input.description;
        if (input.maxMailboxes !== undefined) x.maxMailboxes = input.maxMailboxes;
        if (input.maxQuotaMb !== undefined) x.maxQuotaMb = input.maxQuotaMb;
        if (input.active !== undefined) x.active = input.active;
        if (input.ownerUserId !== undefined && input.ownerUserId !== x.ownerUserId) {
          if (input.ownerUserId !== null) {
            const boxes = mailboxes.filter((m) => m.domainId === x.id);
            room(input.ownerUserId, { domains: 1, mailboxes: boxes.length, aliases: aliases.filter((a) => a.domainId === x.id && !/^(postmaster|abuse)@/.test(a.address)).length, storageMb: boxes.reduce((n, m) => n + m.quotaMb, 0) });
          }
          x.ownerUserId = input.ownerUserId;
        }
        return toDomain(x);
      },
      markVerified: ({ input }) => {
        const x = domain(input.id);
        x.verifiedAt ??= new Date();
        return toDomain(x);
      },
      rotateDkim: ({ input }) => {
        const x = domain(input.id);
        const now = new Date();
        const sel = input.selector ?? `dkim${now.toISOString().slice(0, 10).replaceAll("-", "")}`;
        x.dkim = { selector: sel, publicKey: PUBKEY, createdAt: x.dkim?.createdAt ?? now, rotatedAt: now };
        x.okRecords.delete("dkim");
        x.dnsStatus = dnsStatusOf(x);
        return records(x);
      },
      applyDns: ({ input }) => {
        const x = domain(input.id);
        if (x.id !== 1) throw new TRPCError({ code: "PRECONDITION_FAILED", message: "MAIL_NO_DNS_PROVIDER" });
        for (const r of ["mx", "spf", "dkim", "dmarc"]) x.okRecords.add(r);
        x.dnsCheckedAt = new Date();
        x.dnsStatus = dnsStatusOf(x);
        return records(x);
      },
      setMtaSts: ({ input }) => {
        const x = domain(input.id);
        x.mtaStsMode = input.mode;
        return records(x);
      },
    },
    domainAdmins: admin.domainAdmins,
    mailboxes: admin.mailboxes,
    aliases: admin.aliases,
    ...features.admin(room),
    quotas: {
      get: ({ input }) => overview(input.userId),
      set: ({ input }) => {
        const { userId, ...q } = input;
        quotas.set(userId, q);
        return overview(userId);
      },
      clear: ({ input }) => {
        quotas.delete(input.userId);
        return overview(input.userId);
      },
    },
    queue: {
      list: () => queue.map((q) => ({ ...q, recipients: [...q.recipients] })),
      flush: () => {
        queue = queue.filter((q) => q.reason !== null && q.reason.includes("not found"));
        return ok;
      },
      delete: ({ input }) => {
        if (!queue.some((q) => q.queueId === input.queueId)) notFound("MAIL_QUEUE_ITEM_NOT_FOUND");
        queue = queue.filter((q) => q.queueId !== input.queueId);
        return ok;
      },
    },
  };
  const dmarc = createDmarcMock({ id: d.id, domains: () => domains });
  // Quarantaine, toegestane afzenders, trace en statistieken: ./mail-quarantine.ts.
  const qm = createMailQuarantineMock({ domains: () => domains });
  // Beveiliging (limieten, IP-blokkades, app-wachtwoorden, relay): ./mail-security.ts.
  const sm = createMailSecurityMock({ mailboxes: () => mailboxes, ownerOf: (id) => domains.find((x) => x.id === id)?.ownerUserId ?? null });
  return { mail: { ...mail, ...qm.mail, ...sm.mail, dmarc: dmarc.mail, tlsrpt: features.tlsrpt.mail }, myMail: { ...myMail, ...qm.myMail, ...sm.myMail, dmarc: dmarc.myMail, tlsrpt: features.tlsrpt.myMail } };
}
