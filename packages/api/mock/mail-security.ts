/**
 * Mock voor de beveiliging van de mailserver (`mail.security`, `mail.mailboxSecurity`, `mail.relay` en
 * `myMail.mailboxSecurity`). Mailboxen en domeinen komen uit ./mail.ts; IP's uit de documentatiereeksen.
 */
import { TRPCError } from "@trpc/server";
import type * as s from "../schemas";
import type { Implementation } from "../trpc-builder";

type Mail = Implementation["mail"];
type MyMail = Implementation["myMail"];
type SecImpl = Pick<Mail, "security" | "mailboxSecurity" | "relay">;
type MySecImpl = Pick<MyMail, "mailboxSecurity">;

const ok = { ok: true as const };
const H = 3600_000;
const fail = (code: TRPCError["code"], message: string): never => {
  throw new TRPCError({ code, message });
};

export interface MockSecMailbox {
  id: number;
  domainId: number;
  address: string;
}

type BoxSec = { sendLimitHour: number | null; sendLimitDay: number | null; blockedAt: Date | null; reason: string | null; webmailOnly: boolean; totp: boolean; apps: s.MailAppPassword[] };

export function createMailSecurityMock(d: { mailboxes: () => MockSecMailbox[]; ownerOf: (domainId: number) => number | null }): { mail: SecImpl; myMail: MySecImpl } {
  const now = Date.now();
  const ago = (ms: number) => new Date(now - ms);
  let settings: s.MailSecuritySettings = {
    sendLimitHour: 100,
    sendLimitDay: 500,
    autoBlockFactor: 3,
    bruteForce: { enabled: true, maxFailures: 10, windowMinutes: 15, blockMinutes: 15, maxBlockMinutes: 10_080 },
    neverBlock: ["198.51.100.0/28"],
    postscreenAllow: [],
    postscreenDeny: [],
  };
  const customer = new Map<number, { h: number | null; d: number | null }>([[2, { h: 50, d: null }]]);
  const boxes = new Map<number, BoxSec>();
  const sec = (id: number): BoxSec => {
    let b = boxes.get(id);
    if (!b) {
      b = { sendLimitHour: null, sendLimitDay: null, blockedAt: null, reason: null, webmailOnly: false, totp: false, apps: [] };
      boxes.set(id, b);
    }
    return b;
  };
  // Info is geblokkeerd na een veelvoud van de limiet; Sanne heeft twee app-wachtwoorden.
  Object.assign(sec(2), { blockedAt: ago(2 * H), reason: "auto: 312 recipients in one hour (limit 100)" });
  sec(1).apps.push({ id: 1, name: "Thunderbird", createdAt: ago(30 * 24 * H), lastUsedAt: ago(5 * 60_000), lastUsedIp: "203.0.113.44" }, { id: 2, name: "iPhone", createdAt: ago(3 * 24 * H), lastUsedAt: null, lastUsedIp: null });
  sec(1).totp = true;
  let nextApp = 3;
  let hits: s.MailSendLimitHit[] = [
    { id: 1, mailboxId: 2, address: "info@panel.test", at: ago(2 * H), window: "hour", sent: 100, limit: 100, refused: 212, queueId: "4XTR1z9QZ1" },
    { id: 2, mailboxId: 2, address: "info@panel.test", at: ago(2.2 * H), window: "hour", sent: 100, limit: 100, refused: 12, queueId: null },
    { id: 3, mailboxId: 12, address: "jan@shop.panel.test", at: ago(26 * H), window: "day", sent: 498, limit: 500, refused: 4, queueId: "4XTR1z7AB2" },
  ];
  let blocks: s.MailIpBlock[] = [
    { id: 1, ip: "203.0.113.66", reason: "bruteforce", level: 2, failures: 14, services: ["imap", "submission"], usernames: ["info@panel.test", "admin@panel.test"], note: null, createdAt: ago(20 * 60_000), expiresAt: new Date(now + 40 * 60_000), liftedAt: null, active: true },
    { id: 2, ip: "2001:db8:66::7", reason: "manual", level: 1, failures: 0, services: [], usernames: [], note: "Scanner", createdAt: ago(3 * 24 * H), expiresAt: new Date(now + 4 * 24 * H), liftedAt: null, active: true },
    { id: 3, ip: "192.0.2.80", reason: "bruteforce", level: 1, failures: 11, services: ["webmail"], usernames: ["sanne@panel.test"], note: null, createdAt: ago(2 * 24 * H), expiresAt: ago(2 * 24 * H - 15 * 60_000), liftedAt: null, active: false },
  ];
  let nextBlock = 4;
  let relay: s.MailRelaySettings = { enabled: false, host: "", port: 587, security: "starttls", username: "", hasPassword: false, updatedAt: null, appliedAt: null, applyError: null };

  const box = (id: number, userId: number | null): MockSecMailbox => {
    const m = d.mailboxes().find((x) => x.id === id);
    if (!m || (userId !== null && d.ownerOf(m.domainId) !== userId)) fail("NOT_FOUND", "MAIL_MAILBOX_NOT_FOUND");
    return m!;
  };
  const view = (m: MockSecMailbox): s.MailMailboxSecurity => {
    const b = sec(m.id);
    const c = customer.get(d.ownerOf(m.domainId) ?? -1);
    const pick = (own: number | null, cust: number | null | undefined, def: number): { v: number; src: s.MailMailboxSecurity["effective"]["hourSource"] } => (own !== null ? { v: own, src: "mailbox" } : cust !== null && cust !== undefined ? { v: cust, src: "customer" } : { v: def, src: "default" });
    const h = pick(b.sendLimitHour, c?.h, settings.sendLimitHour);
    const dd = pick(b.sendLimitDay, c?.d, settings.sendLimitDay);
    return {
      mailboxId: m.id,
      address: m.address,
      sendLimitHour: b.sendLimitHour,
      sendLimitDay: b.sendLimitDay,
      effective: { hour: h.v, day: dd.v, hourSource: h.src, daySource: dd.src },
      sendBlockedAt: b.blockedAt,
      sendBlockedReason: b.reason,
      webmailOnly: b.webmailOnly,
      totpEnabled: b.totp,
      appPasswords: b.apps.map((a) => ({ ...a })),
      recentHits: hits.filter((x) => x.mailboxId === m.id).slice(0, 20),
    };
  };
  const createApp = (m: MockSecMailbox, name: string): s.MailAppPasswordCreated => {
    const b = sec(m.id);
    if (b.apps.length >= 20) fail("PRECONDITION_FAILED", "MAIL_APP_PASSWORD_LIMIT");
    const appPassword = { id: nextApp++, name, createdAt: new Date(), lastUsedAt: null, lastUsedIp: null };
    b.apps.push(appPassword);
    return { appPassword, password: "wxyz-abcd-efgh-jkmn" };
  };
  const revokeApp = (id: number, userId: number | null) => {
    for (const [mid, b] of boxes) {
      const i = b.apps.findIndex((a) => a.id === id);
      if (i >= 0) {
        box(mid, userId);
        b.apps.splice(i, 1);
        return ok;
      }
    }
    return fail("NOT_FOUND", "MAIL_APP_PASSWORD_NOT_FOUND");
  };
  const isActive = (b: s.MailIpBlock) => !b.liftedAt && b.expiresAt.getTime() > Date.now();

  const mail: SecImpl = {
    security: {
      settings: () => structuredClone(settings),
      updateSettings: ({ input }) => (settings = structuredClone(input)),
      sendHits: ({ input }) => hits.slice(0, input.limit),
      blockedSenders: () =>
        d
          .mailboxes()
          .filter((m) => sec(m.id).blockedAt)
          .map((m) => ({ mailboxId: m.id, domainId: m.domainId, address: m.address, blockedAt: sec(m.id).blockedAt!, reason: sec(m.id).reason })),
      authFailures: () => [
        { ip: "203.0.113.66", failures: 14, services: ["imap", "submission"], lastAt: ago(21 * 60_000), blocked: true, protected: false },
        { ip: "198.51.100.5", failures: 3, services: ["imap"], lastAt: ago(2 * H), blocked: false, protected: true },
        { ip: "192.0.2.80", failures: 4, services: ["webmail"], lastAt: ago(5 * H), blocked: false, protected: false },
      ],
      ipBlocks: {
        list: ({ input }) => blocks.map((b) => ({ ...b, active: isActive(b) })).filter((b) => input.status === "all" || b.active).slice(0, input.limit),
        add: ({ input }) => {
          if (!/^[0-9a-f.:]+(\/\d+)?$/i.test(input.ip)) fail("BAD_REQUEST", "MAIL_INVALID_CIDR");
          if (/^(127\.|10\.|192\.168\.|::1$)/.test(input.ip)) fail("BAD_REQUEST", "MAIL_IP_PROTECTED");
          const b: s.MailIpBlock = { id: nextBlock++, ip: input.ip, reason: "manual", level: 1, failures: 0, services: [], usernames: [], note: input.note, createdAt: new Date(), expiresAt: new Date(Date.now() + input.minutes * 60_000), liftedAt: null, active: true };
          blocks = [b, ...blocks];
          return b;
        },
        lift: ({ input }) => {
          const b = blocks.find((x) => x.id === input.id) ?? fail("NOT_FOUND", "MAIL_IP_BLOCK_NOT_FOUND");
          b.liftedAt = new Date();
          return ok;
        },
      },
      customerLimits: ({ input }) => ({ userId: input.userId, sendLimitHour: customer.get(input.userId)?.h ?? null, sendLimitDay: customer.get(input.userId)?.d ?? null }),
      setCustomerLimits: ({ input }) => {
        customer.set(input.userId, { h: input.sendLimitHour, d: input.sendLimitDay });
        return input;
      },
    },
    mailboxSecurity: {
      get: ({ input }) => view(box(input.id, null)),
      update: ({ input }) => {
        const m = box(input.id, null);
        const b = sec(m.id);
        if (input.sendLimitHour !== undefined) b.sendLimitHour = input.sendLimitHour;
        if (input.sendLimitDay !== undefined) b.sendLimitDay = input.sendLimitDay;
        if (input.webmailOnly !== undefined) b.webmailOnly = input.webmailOnly;
        return view(m);
      },
      unblockSending: ({ input }) => {
        const m = box(input.id, null);
        Object.assign(sec(m.id), { blockedAt: null, reason: null });
        hits = hits.filter((h) => h.mailboxId !== m.id);
        return view(m);
      },
      blockSending: ({ input }) => {
        const m = box(input.id, null);
        Object.assign(sec(m.id), { blockedAt: new Date(), reason: input.reason ?? "manual" });
        return view(m);
      },
      resetTotp: ({ input }) => {
        const m = box(input.id, null);
        sec(m.id).totp = false;
        return view(m);
      },
      createAppPassword: ({ input }) => createApp(box(input.mailboxId, null), input.name),
      revokeAppPassword: ({ input }) => revokeApp(input.id, null),
    },
    relay: {
      get: () => ({ ...relay }),
      update: ({ input }) => {
        if (input.enabled && input.username && input.password === "" ) fail("PRECONDITION_FAILED", "MAIL_RELAY_PASSWORD_REQUIRED");
        relay = { enabled: input.enabled, host: input.host, port: input.port, security: input.security, username: input.username, hasPassword: input.password === null ? relay.hasPassword : input.password !== "", updatedAt: new Date(), appliedAt: new Date(), applyError: null };
        return { ...relay };
      },
      test: ({ input }) => (input.host.endsWith(".test") ? { ok: true, stage: "done" as const, error: null } : { ok: false, stage: "connect" as const, error: `dial tcp ${input.host}:${input.port}: connection refused` }),
    },
  };
  // In de mock is de ingelogde klant gebruiker 2.
  const me = 2;
  const myMail: MySecImpl = {
    mailboxSecurity: {
      get: ({ input }) => view(box(input.id, me)),
      update: ({ input }) => {
        if (input.sendLimitHour !== undefined || input.sendLimitDay !== undefined) fail("FORBIDDEN", "MAIL_ADMIN_ONLY");
        const m = box(input.id, me);
        if (input.webmailOnly !== undefined) sec(m.id).webmailOnly = input.webmailOnly;
        return view(m);
      },
      resetTotp: ({ input }) => {
        const m = box(input.id, me);
        sec(m.id).totp = false;
        return view(m);
      },
      createAppPassword: ({ input }) => createApp(box(input.mailboxId, me), input.name),
      revokeAppPassword: ({ input }) => revokeApp(input.id, me),
    },
  };
  return { mail, myMail };
}
