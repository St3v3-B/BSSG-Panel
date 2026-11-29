/**
 * Mock voor quarantaine, toegestane afzenders, message trace en statistieken (`mail.*` en `myMail.*`).
 * Domeinen zoals in ./mail.ts: 1 panel.test, 2 shop.panel.test, 3 node1.test (beheerder), 4 blokgenoot.test en
 * 5 bakkerij.test (gebruiker 2). Alle adressen fictief; IP's uit de documentatiereeksen.
 */
import { TRPCError } from "@trpc/server";
import type * as s from "../schemas";
import type { Implementation } from "../trpc-builder";

type Mail = Implementation["mail"];
type MyMail = Implementation["myMail"];
type QuarantineImpl = Pick<Mail, "quarantine" | "allowlist" | "trace" | "stats">;
type MyQuarantineImpl = Pick<MyMail, "quarantine" | "allowlist" | "trace" | "stats">;

const H = 3600_000;
const D = 24 * H;
const ok = { ok: true as const };
const fail = (code: TRPCError["code"], message: string): never => {
  throw new TRPCError({ code, message });
};

export interface MockMailDomainRef {
  id: number;
  domain: string;
  ownerUserId: number | null;
}

const domainOf = (a: string) => a.slice(a.lastIndexOf("@") + 1).toLowerCase();

/** Deterministische pseudo-random (zelfde grafiek bij elke start). */
function rng(seed: number) {
  let x = seed;
  return () => {
    x = (x * 1103515245 + 12345) % 2147483648;
    return x / 2147483648;
  };
}

type QRow = s.MailQuarantineItem & { body: string; html: boolean };
type TRow = s.MailTraceDetail;

export function createMailQuarantineMock(d: { domains: () => MockMailDomainRef[] }): { mail: QuarantineImpl; myMail: MyQuarantineImpl } {
  const now = Date.now();
  const ago = (ms: number) => new Date(now - ms);
  let settings: s.MailQuarantineSettings = { retentionDays: 14, maxSizeMb: 1024 };
  const expires = (at: Date) => new Date(at.getTime() + settings.retentionDays * D);

  const q = (id: number, ageMs: number, sender: string, rcpts: string[], subject: string, reason: s.MailQuarantineReason, score: number | null, symbols: string[], virus: string | null = null, size = 18_000): QRow => {
    const receivedAt = ago(ageMs);
    return {
      id,
      queueId: `4X${(0x9a10 + id).toString(16).toUpperCase()}z${id}Q`,
      receivedAt,
      sender,
      fromHeader: sender ? `"${sender.split("@")[0]}" <${sender}>` : null,
      recipients: rcpts,
      subject,
      messageId: `<${id}.${(now - ageMs).toString(36)}@${sender ? domainOf(sender) : "bounce.invalid"}>`,
      size,
      reason,
      score,
      symbols,
      virus,
      status: "held",
      closedAt: null,
      expiresAt: expires(receivedAt),
      shared: false,
      html: id % 3 === 0,
      body:
        reason === "virus"
          ? "Beste klant,\n\nIn de bijlage vindt u de factuur van deze maand.\n\nMet vriendelijke groet,\nDe administratie"
          : `Hello friend,\n\nYou have been selected for an exclusive offer! Click here: hxxp://offer.invalid/claim?id=${id}\n\nUnsubscribe at any time.\n\n<script>alert(1)</script> (wordt als tekst getoond)`,
    };
  };
  const quarantine: QRow[] = [
    q(1, 25 * 60_000, "promo@deals.invalid", ["sanne@panel.test"], "You won a prize!!!", "spam", 18.4, ["BAYES_SPAM(5.10)", "RBL_SPAMHAUS_ZEN(4.00)", "MIME_HTML_ONLY(0.20)", "R_SPF_FAIL(1.00)"]),
    q(2, 2 * H, "billing@invoice-copy.invalid", ["info@panel.test"], "Factuur 2026-1188", "virus", null, ["CLAM_VIRUS(15.00)"], "Win.Trojan.Agent-1234", 245_000),
    q(3, 5 * H, "newsletter@shopping.invalid", ["orders@shop.panel.test", "jan@shop.panel.test"], "Mega sale – 90% off", "spam", 15.9, ["BAYES_SPAM(5.10)", "URIBL_BLACK(7.50)", "HTML_SHORT_LINK_IMG_1(2.00)"]),
    q(4, 9 * H, "noreply@crypto-gains.invalid", ["kees@panel.test"], "Investeer nu en verdubbel", "spam", 21.2, ["FUZZY_DENIED(12.00)", "BAYES_SPAM(5.10)", "R_DKIM_REJECT(1.00)"]),
    q(5, 26 * H, "hello@blokgenoot-partner.invalid", ["info@blokgenoot.test"], "Samenwerkingsvoorstel", "spam", 15.2, ["BAYES_SPAM(5.10)", "RBL_SEM(1.00)", "FORGED_SENDER(0.30)"]),
    q(6, 30 * H, "security@bank-login.invalid", ["info@blokgenoot.test", "support@panel.test"], "Uw rekening is geblokkeerd", "spam", 24.8, ["PHISHING(5.00)", "URIBL_BLACK(7.50)", "BAYES_SPAM(5.10)"]),
    q(7, 3 * D, "scan@printer.invalid", ["info@blokgenoot.test"], "Scan van de printer", "virus", null, ["CLAM_VIRUS(15.00)"], "Eicar-Signature", 1_200),
    q(8, 4 * D, "", ["anna@panel.test"], "Undelivered Mail Returned to Sender", "other", null, []),
    q(9, 6 * D, "deals@bakkerij-leverancier.invalid", ["info@blokgenoot.test"], "Meel en gist in de aanbieding", "spam", 16.1, ["BAYES_SPAM(5.10)", "MANY_INVISIBLE_PARTS(1.00)"]),
    q(10, 9 * D, "promo@deals.invalid", ["billing@panel.test"], "Last chance: claim your reward", "spam", 17.7, ["BAYES_SPAM(5.10)", "RBL_SPAMHAUS_ZEN(4.00)"]),
    q(11, 12 * D, "office@docs-share.invalid", ["support@panel.test"], "Gedeeld document: offerte.docm", "virus", null, ["CLAM_VIRUS(15.00)"], "Doc.Dropper.Agent-6371", 88_000),
  ];
  // Een paar afgehandelde berichten (voor de filters).
  quarantine.push({ ...q(12, 2 * D, "team@tools.invalid", ["sanne@panel.test"], "Je weekoverzicht", "spam", 15.1, ["BAYES_SPAM(5.10)"]), status: "released", closedAt: ago(2 * D - H) });
  quarantine.push({ ...q(13, 3 * D, "promo@deals.invalid", ["info@blokgenoot.test"], "Bonus inside", "spam", 19.0, ["BAYES_SPAM(5.10)"]), status: "deleted", closedAt: ago(3 * D - 2 * H) });

  const allow: s.MailAllowEntry[] = [
    { id: 1, domainId: 1, domain: "panel.test", sender: "team@tools.invalid", createdAt: ago(2 * D) },
    { id: 2, domainId: 4, domain: "blokgenoot.test", sender: "@leverancier.invalid", createdAt: ago(5 * D) },
  ];
  let nextAllow = 3;

  // ---------- trace ----------
  const trace: TRow[] = [];
  const statuses: s.MailTraceStatus[] = ["delivered", "delivered", "delivered", "delivered", "spam", "delivered", "rejected", "delivered", "deferred", "delivered", "bounced", "delivered", "quarantined", "delivered", "queued"];
  const inboxes = ["sanne@panel.test", "info@panel.test", "support@panel.test", "orders@shop.panel.test", "info@blokgenoot.test", "jan@shop.panel.test"];
  const outsiders = ["alice@voorbeeld.test", "bob@leverancier.invalid", "noreply@tools.invalid", "klant@klant.test", "post@example.invalid"];
  const r = rng(7);
  for (let i = 0; i < 64; i++) {
    const out = i % 4 === 1;
    const local = inboxes[i % inboxes.length]!;
    const ext = outsiders[i % outsiders.length]!;
    const status = statuses[i % statuses.length]!;
    const first = ago(Math.round((i + 1) * 3.1 * H * (0.6 + r() * 0.4)));
    const qid = status === "rejected" && i % 2 === 0 ? null : `4X${(0x7000 + i * 37).toString(16).toUpperCase()}z${i}T`;
    const sender = out ? local : ext;
    const rcpt = out ? ext : local;
    const t = (s: number) => new Date(first.getTime() + s * 1000);
    const events: s.MailTraceEvent[] = [];
    const ev = (sec: number, kind: s.MailTraceEventKind, extra: Partial<s.MailTraceEvent> = {}) => events.push({ at: t(sec), kind, queueId: qid, recipient: null, relay: null, dsn: null, detail: null, ...extra });
    if (out) ev(0, "received", { detail: `submission, authenticated as ${local}` });
    else ev(0, "received", { detail: `smtpd from mx${i % 9}.mail.invalid[198.51.100.${10 + (i % 200)}]` });
    if (status === "rejected") {
      ev(1, "rejected", { recipient: rcpt, dsn: i % 2 ? "5.7.1" : "5.1.1", detail: i % 2 ? "Spam message rejected" : `<${rcpt}>: Recipient address rejected: User unknown in virtual mailbox table` });
    } else {
      ev(1, "scanned", { detail: status === "spam" ? "add header (score 7.40)" : status === "quarantined" ? "quarantine (score 16.20)" : "no action (score -0.80)" });
      if (status === "quarantined") ev(1, "held", { detail: "milter triggers HOLD action" });
      else {
        ev(2, "queued", { detail: `size=${4000 + i * 311}, nrcpt=1` });
        const relay = out ? `mx.${domainOf(ext)}[203.0.113.${20 + (i % 50)}]:25` : "dovecot[172.20.0.5]:24";
        if (status === "delivered" || status === "spam") ev(3, "delivered", { recipient: rcpt, relay, dsn: "2.0.0", detail: out ? "250 2.0.0 OK queued as 9F2C1" : `250 2.0.0 <${rcpt}> Saved` });
        if (status === "deferred") ev(30, "deferred", { recipient: rcpt, relay, dsn: "4.4.1", detail: "connect to mx.example.invalid[203.0.113.77]:25: Connection timed out" });
        if (status === "bounced") {
          ev(4, "bounced", { recipient: rcpt, relay, dsn: "5.1.1", detail: "host said: 550 5.1.1 <" + rcpt + ">: Recipient address rejected: User unknown" });
          ev(4, "notice", { detail: "sender non-delivery notification: 4X99AAz0B" });
        }
        if (status !== "queued" && status !== "deferred") ev(5, "removed");
      }
    }
    trace.push({
      id: i + 1,
      queueId: qid,
      messageId: `<${(first.getTime() / 1000).toFixed(0)}.${i}@${domainOf(sender)}>`,
      sender,
      recipients: [rcpt],
      subject: status === "rejected" ? null : ["Offerte", "Re: afspraak dinsdag", "Weekoverzicht", "Bestelling #10" + i, "Factuur", "Vraag over hosting"][i % 6]!,
      size: status === "rejected" ? null : 4000 + i * 311,
      direction: out ? "out" : "in",
      status,
      spamScore: status === "rejected" ? null : status === "spam" ? 7.4 : status === "quarantined" ? 16.2 : -0.8,
      client: out ? null : `mx${i % 9}.mail.invalid[198.51.100.${10 + (i % 200)}]`,
      firstSeen: first,
      lastSeen: events[events.length - 1]!.at,
      events,
      symbols: status === "spam" ? ["BAYES_SPAM(5.10)", "MIME_HTML_ONLY(0.20)"] : status === "quarantined" ? ["BAYES_SPAM(5.10)", "URIBL_BLACK(7.50)"] : ["DKIM_SIGNED(0.00)", "R_SPF_ALLOW(-0.20)"],
      spamAction: status === "rejected" ? null : status === "spam" ? "add header" : status === "quarantined" ? "quarantine" : "no action",
      quarantineId: null,
    });
  }
  trace.sort((a, b) => b.firstSeen.getTime() - a.firstSeen.getTime());

  // ---------- helpers voor het bereik (admin = alles, klant = eigen domeinen) ----------
  type Scope = { userId: number | null };
  const own = (sc: Scope) => new Set(d.domains().filter((x) => sc.userId === null || x.ownerUserId === sc.userId).map((x) => x.domain));
  const domainFilter = (sc: Scope, domainId: number | undefined): Set<string> | null => {
    if (domainId === undefined) return sc.userId === null ? null : own(sc);
    const x = d.domains().find((y) => y.id === domainId && (sc.userId === null || y.ownerUserId === sc.userId));
    return x ? new Set([x.domain]) : fail("NOT_FOUND", "MAIL_DOMAIN_NOT_FOUND");
  };
  const viewQ = (sc: Scope, x: QRow): s.MailQuarantineItem => {
    const { body: _b, html: _h, ...item } = x;
    if (sc.userId === null) return { ...item, recipients: [...item.recipients], symbols: [...item.symbols] };
    const mine = own(sc);
    const rc = item.recipients.filter((a) => mine.has(domainOf(a)));
    return { ...item, recipients: rc, symbols: [...item.symbols], shared: rc.length < item.recipients.length };
  };
  const visibleQ = (sc: Scope, x: QRow, f: Set<string> | null) => !f || x.recipients.some((a) => f.has(domainOf(a)));
  const findQ = (sc: Scope, id: number) => {
    const x = quarantine.find((y) => y.id === id);
    return x && visibleQ(sc, x, sc.userId === null ? null : own(sc)) ? x : fail("NOT_FOUND", "MAIL_QUARANTINE_NOT_FOUND");
  };
  const heldQ = (sc: Scope, id: number) => {
    const x = findQ(sc, id);
    if (x.status !== "held") fail("NOT_FOUND", "MAIL_QUARANTINE_NOT_FOUND");
    if (sc.userId !== null && viewQ(sc, x).shared) fail("PRECONDITION_FAILED", "MAIL_QUARANTINE_SHARED");
    return x;
  };
  const visibleT = (x: TRow, f: Set<string> | null) => !f || (x.direction === "out" ? f.has(domainOf(x.sender)) : x.recipients.some((a) => f.has(domainOf(a))));
  const viewT = (sc: Scope, x: TRow) => {
    if (sc.userId === null || x.direction === "out") return x;
    const mine = own(sc);
    return { ...x, recipients: x.recipients.filter((a) => mine.has(domainOf(a))) };
  };
  const summary = ({ events: _e, symbols: _s, spamAction: _a, quarantineId: _q, ...m }: TRow): s.MailTraceMessage => m;

  // ---------- statistieken ----------
  const BUCKET = { "24h": H, "7d": 6 * H, "30d": D } as const;
  const COUNT = { "24h": 24, "7d": 28, "30d": 30 } as const;
  const stats = (sc: Scope, input: { range: s.MailStatsRange; domainId?: number }): s.MailStats => {
    const f = domainFilter(sc, input.domainId);
    const scale = f ? Math.max(0.05, [...f].length * 0.12) : 1;
    const step = BUCKET[input.range];
    const n = COUNT[input.range];
    const end = input.range === "30d" ? Math.floor(now / D) * D : Math.floor(now / step) * step;
    const g = rng(input.range.length * 31 + (input.domainId ?? 0) * 7 + 3);
    const per = step / H;
    const buckets = Array.from({ length: n }, (_, i) => {
      const start = new Date(end - (n - 1 - i) * step);
      const hour = start.getUTCHours();
      const day = 0.55 + 0.45 * Math.sin(((hour - 6) / 24) * Math.PI * 2) ** 2;
      const v = (base: number) => Math.round(base * per * scale * (input.range === "24h" ? day : 1) * (0.6 + g() * 0.8));
      return { start, delivered: v(42), spam: v(6), quarantined: v(1.6), rejected: v(9), bounced: v(0.7) };
    });
    const totals = { delivered: 0, spam: 0, quarantined: 0, rejected: 0, bounced: 0 };
    for (const b of buckets) for (const k of Object.keys(totals) as (keyof typeof totals)[]) totals[k] += b[k];
    return { range: input.range, bucketSeconds: step / 1000, buckets, totals };
  };

  // ---------- procedures ----------
  const build = (scopeOf: (userId: number) => Scope) => ({
    quarantine: {
      list: ({ input, ctx }: { input: { status: s.MailQuarantineStatus; reason?: s.MailQuarantineReason; search?: string; domainId?: number; page: number; pageSize: number }; ctx: { session: { userId: number } | null } }): s.MailQuarantineList => {
        const sc = scopeOf(ctx.session!.userId);
        const f = domainFilter(sc, input.domainId);
        const needle = input.search?.toLowerCase();
        const rows = quarantine
          .filter((x) => x.status === input.status && (!input.reason || x.reason === input.reason) && visibleQ(sc, x, f))
          .filter((x) => !needle || [x.sender, x.subject ?? "", x.messageId ?? "", x.queueId, ...x.recipients].some((v) => v.toLowerCase().includes(needle)))
          .sort((a, b) => b.receivedAt.getTime() - a.receivedAt.getTime());
        const held = quarantine.filter((x) => x.status === "held" && visibleQ(sc, x, f));
        return { items: rows.slice((input.page - 1) * input.pageSize, input.page * input.pageSize).map((x) => viewQ(sc, x)), total: rows.length, page: input.page, pageSize: input.pageSize, heldBytes: held.reduce((n, x) => n + x.size, 0) };
      },
      get: ({ input, ctx }: { input: { id: number }; ctx: { session: { userId: number } | null } }) => {
        const sc = scopeOf(ctx.session!.userId);
        return viewQ(sc, findQ(sc, input.id));
      },
      preview: ({ input, ctx }: { input: { id: number }; ctx: { session: { userId: number } | null } }): s.MailQuarantinePreview => {
        const sc = scopeOf(ctx.session!.userId);
        const x = findQ(sc, input.id);
        if (x.status !== "held") fail("NOT_FOUND", "MAIL_QUARANTINE_NOT_FOUND");
        const item = viewQ(sc, x);
        return {
          id: x.id,
          headers: [
            { name: "From", value: x.fromHeader ?? "<>" },
            { name: "To", value: item.recipients.join(", ") },
            { name: "Subject", value: x.subject ?? "" },
            { name: "Date", value: x.receivedAt.toUTCString() },
            { name: "Message-ID", value: x.messageId ?? "" },
            { name: "X-Panel-Quarantine", value: `reason=${x.reason}${x.score !== null ? `; score=${x.score.toFixed(2)}` : ""}${x.virus ? `; virus=${x.virus}` : ""}` },
          ],
          text: x.body,
          truncated: false,
          fromHtml: x.html,
          attachments: x.reason === "virus" ? [{ filename: "factuur.zip", contentType: "application/zip", size: x.size - 2000 }] : [],
        };
      },
      release: ({ input, ctx }: { input: { id: number; allowSender: boolean }; ctx: { session: { userId: number } | null } }) => {
        const sc = scopeOf(ctx.session!.userId);
        const x = heldQ(sc, input.id);
        x.status = "released";
        x.closedAt = new Date();
        if (input.allowSender && x.sender) {
          const mine = sc.userId === null ? null : own(sc);
          for (const dom of new Set(x.recipients.map(domainOf))) {
            const ref = d.domains().find((y) => y.domain === dom);
            if (!ref || (mine && !mine.has(dom)) || allow.some((a) => a.domainId === ref.id && a.sender === x.sender)) continue;
            allow.push({ id: nextAllow++, domainId: ref.id, domain: ref.domain, sender: x.sender, createdAt: new Date() });
          }
        }
        return viewQ(sc, x);
      },
      delete: ({ input, ctx }: { input: { id: number }; ctx: { session: { userId: number } | null } }) => {
        const x = heldQ(scopeOf(ctx.session!.userId), input.id);
        x.status = "deleted";
        x.closedAt = new Date();
        return ok;
      },
    },
    allowlist: {
      list: ({ input, ctx }: { input: { domainId?: number }; ctx: { session: { userId: number } | null } }) => {
        const sc = scopeOf(ctx.session!.userId);
        const f = domainFilter(sc, input.domainId);
        return allow.filter((a) => !f || f.has(a.domain)).map((a) => ({ ...a }));
      },
      add: ({ input, ctx }: { input: { domainId: number; sender: string }; ctx: { session: { userId: number } | null } }) => {
        const sc = scopeOf(ctx.session!.userId);
        const ref = d.domains().find((y) => y.id === input.domainId && (sc.userId === null || y.ownerUserId === sc.userId)) ?? fail("NOT_FOUND", "MAIL_DOMAIN_NOT_FOUND");
        if (allow.some((a) => a.domainId === ref.id && a.sender === input.sender)) fail("CONFLICT", "MAIL_ALLOW_EXISTS");
        const e = { id: nextAllow++, domainId: ref.id, domain: ref.domain, sender: input.sender, createdAt: new Date() };
        allow.push(e);
        return { ...e };
      },
      remove: ({ input, ctx }: { input: { id: number }; ctx: { session: { userId: number } | null } }) => {
        const sc = scopeOf(ctx.session!.userId);
        const mine = sc.userId === null ? null : own(sc);
        const i = allow.findIndex((a) => a.id === input.id && (!mine || mine.has(a.domain)));
        if (i < 0) fail("NOT_FOUND", "MAIL_ALLOW_NOT_FOUND");
        allow.splice(i, 1);
        return ok;
      },
    },
    trace: {
      search: ({ input, ctx }: { input: { sender?: string; recipient?: string; messageId?: string; from?: Date; to?: Date; status?: s.MailTraceStatus; domainId?: number; page: number; pageSize: number }; ctx: { session: { userId: number } | null } }): s.MailTraceList => {
        const sc = scopeOf(ctx.session!.userId);
        const f = domainFilter(sc, input.domainId);
        const mid = input.messageId?.replace(/^<|>$/g, "").toLowerCase();
        const rows = trace
          .filter((x) => visibleT(x, f))
          .map((x) => viewT(sc, x))
          .filter((x) => !input.sender || x.sender.toLowerCase().includes(input.sender.toLowerCase()))
          .filter((x) => !input.recipient || x.recipients.some((a) => a.includes(input.recipient!.toLowerCase())))
          .filter((x) => !mid || x.messageId?.replace(/^<|>$/g, "").toLowerCase() === mid || x.queueId?.toLowerCase() === mid)
          .filter((x) => (!input.from || x.firstSeen >= input.from) && (!input.to || x.firstSeen <= input.to))
          .filter((x) => !input.status || x.status === input.status);
        return { items: rows.slice((input.page - 1) * input.pageSize, input.page * input.pageSize).map(summary), total: rows.length, page: input.page, pageSize: input.pageSize, retentionDays: settings.retentionDays };
      },
      get: ({ input, ctx }: { input: { id: number }; ctx: { session: { userId: number } | null } }) => {
        const sc = scopeOf(ctx.session!.userId);
        const x = trace.find((y) => y.id === input.id && visibleT(y, sc.userId === null ? null : own(sc))) ?? fail("NOT_FOUND", "MAIL_TRACE_NOT_FOUND");
        return viewT(sc, x);
      },
    },
    stats: ({ input, ctx }: { input: { range: s.MailStatsRange; domainId?: number }; ctx: { session: { userId: number } | null } }) => stats(scopeOf(ctx.session!.userId), input),
  });

  const adminImpl = build(() => ({ userId: null }));
  const userImpl = build((userId) => ({ userId }));
  const mail = {
    ...adminImpl,
    quarantine: {
      ...adminImpl.quarantine,
      settings: () => ({ ...settings }),
      updateSettings: ({ input }: { input: s.MailQuarantineSettings }) => {
        settings = { ...input };
        for (const x of quarantine) x.expiresAt = expires(x.receivedAt);
        return { ...settings };
      },
    },
  } as unknown as QuarantineImpl;
  return { mail, myMail: userImpl as unknown as MyQuarantineImpl };
}
