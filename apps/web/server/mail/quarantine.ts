/**
 * mail.quarantine/allowlist/trace/stats (admin) en dezelfde onder myMail.* (klant). Bron: de spiegels uit
 * ./trace.ts; vrijgeven, verwijderen en de voorvertoning gaan naar de daemon. Een klant ziet alleen berichten met een
 * ontvanger in een eigen domein (uitgaand: een eigen afzender), en daarvan alleen de eigen ontvangers; andermans id →
 * NOT_FOUND. Fouten: packages/api/mail-quarantine-schemas.ts.
 */
import type { Ctx, Implementation, MailAllowEntry, MailQuarantineItem, MailTraceEvent, MailTraceMessage } from "@panel/api";
import { TRPCError } from "@trpc/server";
import { and, arrayOverlaps, asc, count, desc, eq, gte, ilike, inArray, lte, or, sql, sum, type SQL } from "drizzle-orm";
import { logActivity } from "../activity";
import { DaemonHttpError, toTrpcError } from "../daemon";
import { getDb, schema } from "../db";
import { ADMIN, customerScope, domainsWith, logMail, mailDomainAccess, type Scope } from "./access";
import { pushAllowlist, quarantineDaemon, quarantineSettings, saveQuarantineSettings, statsFor, syncQuarantine } from "./trace";

type Mail = Implementation["mail"];
type MyMail = Implementation["myMail"];
type QRow = typeof schema.mailQuarantine.$inferSelect;
type TRow = typeof schema.mailTraceMessages.$inferSelect;

const err = (code: TRPCError["code"], message: string): never => {
  throw new TRPCError({ code, message });
};
const ok = { ok: true as const };
const domainOf = (a: string) => a.slice(a.lastIndexOf("@") + 1).toLowerCase();
const like = (s: string) => `%${s.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;

async function log(ctx: Ctx, scope: Scope, action: string, metadata: Record<string, unknown>, domainId?: number | null) {
  await logMail(ctx, scope, action, metadata, domainId);
}

/** Domeinen (namen) waarvan de klant de quarantaine/trace mag zien: eigen domeinen en beheerde met het recht `quarantine`. */
async function ownDomains(scope: Scope): Promise<string[] | null> {
  const rows = await domainsWith(scope, "quarantine");
  return rows === null ? null : rows.map((r) => r.domain);
}

/** Id van een van deze domeinnamen (voor het activiteitenlog per domein). */
async function domainIdOf(names: string[]): Promise<number | null> {
  if (!names.length) return null;
  const [d] = await getDb().select({ id: schema.mailDomains.id }).from(schema.mailDomains).where(inArray(schema.mailDomains.domain, names)).limit(1);
  return d?.id ?? null;
}

/** Domeinen waartoe de aanvraag beperkt is (null = alles). Onbekend/andermans domein → NOT_FOUND, beheerder zonder recht → FORBIDDEN. */
async function domainFilter(scope: Scope, domainId: number | undefined): Promise<string[] | null> {
  if (domainId === undefined) return ownDomains(scope);
  const { domain } = await mailDomainAccess(scope, domainId, "quarantine");
  return [domain.domain];
}

// ---------- quarantaine ----------

const qVisible = (f: string[] | null): SQL | undefined => (f === null ? undefined : f.length ? arrayOverlaps(schema.mailQuarantine.rcptDomains, f) : sql`false`);

function toItem(r: QRow, own: string[] | null, retentionDays: number): MailQuarantineItem {
  const rcpts = own === null ? r.recipients : r.recipients.filter((a) => own.includes(domainOf(a)));
  return {
    id: r.id,
    queueId: r.queueId,
    receivedAt: r.receivedAt,
    sender: r.sender,
    fromHeader: r.fromHeader,
    recipients: rcpts,
    subject: r.subject,
    messageId: r.messageId,
    size: r.size,
    reason: r.reason === "spam" || r.reason === "virus" ? r.reason : "other",
    score: r.score,
    symbols: r.symbols ?? [],
    virus: r.virus,
    status: (["held", "released", "deleted", "expired"] as const).find((s) => s === r.status) ?? "deleted",
    closedAt: r.closedAt,
    expiresAt: new Date(r.receivedAt.getTime() + retentionDays * 86_400_000),
    shared: own !== null && rcpts.length < r.recipients.length,
  };
}

async function qRow(scope: Scope, id: number): Promise<{ row: QRow; own: string[] | null }> {
  const own = await ownDomains(scope);
  const [row] = await getDb()
    .select()
    .from(schema.mailQuarantine)
    .where(and(eq(schema.mailQuarantine.id, id), qVisible(own)));
  return row ? { row, own } : err("NOT_FOUND", "MAIL_QUARANTINE_NOT_FOUND");
}

/** Voor vrijgeven/verwijderen/preview: nog in quarantaine; voor een klant niet gedeeld met anderen (behalve preview). */
async function heldRow(scope: Scope, id: number, forChange: boolean) {
  const r = await qRow(scope, id);
  if (r.row.status !== "held") err("NOT_FOUND", "MAIL_QUARANTINE_NOT_FOUND");
  if (forChange && r.own !== null && r.row.recipients.some((a) => !r.own!.includes(domainOf(a)))) err("PRECONDITION_FAILED", "MAIL_QUARANTINE_SHARED");
  return r;
}

/** Daemon 404 = staat niet meer in de hold-queue: rij bijwerken en MAIL_QUARANTINE_GONE. */
async function qDaemon<T>(row: QRow, fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (e) {
    if (e instanceof DaemonHttpError && e.status === 404 && e.code === "not_found") {
      await getDb().update(schema.mailQuarantine).set({ status: "deleted", closedAt: new Date() }).where(eq(schema.mailQuarantine.id, row.id));
      err("PRECONDITION_FAILED", "MAIL_QUARANTINE_GONE");
    }
    throw toTrpcError(e);
  }
}

let lastListSync = 0;

function quarantineProcs(scopeOf: (ctx: Ctx) => Promise<Scope>) {
  return {
    list: async ({ input, ctx }: { input: { status: QRow["status"]; reason?: string; search?: string; domainId?: number; page: number; pageSize: number }; ctx: Ctx }) => {
      const scope = await scopeOf(ctx);
      // Verse stand van de hold-queue (best effort, hoogstens elke 15 s).
      if (input.status === "held" && Date.now() - lastListSync > 15_000) {
        lastListSync = Date.now();
        await syncQuarantine().catch(() => undefined);
      }
      const own = await ownDomains(scope);
      const f = await domainFilter(scope, input.domainId);
      const q = input.search?.trim();
      const where = and(
        eq(schema.mailQuarantine.status, input.status),
        input.reason ? eq(schema.mailQuarantine.reason, input.reason) : undefined,
        qVisible(f),
        q
          ? or(
              ilike(schema.mailQuarantine.sender, like(q)),
              ilike(schema.mailQuarantine.subject, like(q)),
              ilike(schema.mailQuarantine.messageId, like(q)),
              ilike(schema.mailQuarantine.queueId, like(q)),
              sql`array_to_string(${schema.mailQuarantine.recipients}, ' ') ilike ${like(q)}`,
            )
          : undefined,
      );
      const db = getDb();
      const [{ n }] = (await db.select({ n: count() }).from(schema.mailQuarantine).where(where)) as [{ n: number }];
      const rows = await db
        .select()
        .from(schema.mailQuarantine)
        .where(where)
        .orderBy(desc(schema.mailQuarantine.receivedAt), desc(schema.mailQuarantine.id))
        .limit(input.pageSize)
        .offset((input.page - 1) * input.pageSize);
      const [held] = await db
        .select({ b: sum(schema.mailQuarantine.size) })
        .from(schema.mailQuarantine)
        .where(and(eq(schema.mailQuarantine.status, "held"), qVisible(f)));
      const { retentionDays } = await quarantineSettings();
      return { items: rows.map((r) => toItem(r, own, retentionDays)), total: Number(n), page: input.page, pageSize: input.pageSize, heldBytes: Number(held?.b ?? 0) };
    },
    get: async ({ input, ctx }: { input: { id: number }; ctx: Ctx }) => {
      const { row, own } = await qRow(await scopeOf(ctx), input.id);
      return toItem(row, own, (await quarantineSettings()).retentionDays);
    },
    preview: async ({ input, ctx }: { input: { id: number }; ctx: Ctx }) => {
      const scope = await scopeOf(ctx);
      // Een klant ziet in To/Cc wat in het bericht zelf staat (het is aan hem gericht), niet de envelope-ontvangers.
      const { row } = await heldRow(scope, input.id, false);
      const d = await quarantineDaemon();
      const p = await qDaemon(row, () => d.quarantinePreview(row.queueId));
      return {
        id: row.id,
        headers: (p.headers ?? []).map((h) => ({ name: h.name, value: h.value })),
        text: p.text ?? "",
        truncated: !!p.truncated,
        fromHtml: !!p.from_html,
        attachments: (p.attachments ?? []).map((a) => ({ filename: a.filename, contentType: a.content_type, size: a.size })),
      };
    },
    release: async ({ input, ctx }: { input: { id: number; allowSender: boolean }; ctx: Ctx }) => {
      const scope = await scopeOf(ctx);
      const { row, own } = await heldRow(scope, input.id, true);
      const d = await quarantineDaemon();
      await qDaemon(row, () => d.releaseQuarantined(row.queueId));
      const [upd] = await getDb()
        .update(schema.mailQuarantine)
        .set({ status: "released", closedAt: new Date(), closedBy: ctx.session?.userId ?? null })
        .where(eq(schema.mailQuarantine.id, row.id))
        .returning();
      const allowed: string[] = [];
      if (input.allowSender && row.sender) {
        const doms = [...new Set(row.rcptDomains)].filter((x) => own === null || own.includes(x));
        if (doms.length) {
          const ds = await getDb().select({ id: schema.mailDomains.id, domain: schema.mailDomains.domain }).from(schema.mailDomains).where(inArray(schema.mailDomains.domain, doms));
          for (const x of ds) {
            const r = await getDb().insert(schema.mailQuarantineAllow).values({ domainId: x.id, sender: row.sender, createdBy: ctx.session?.userId ?? null }).onConflictDoNothing().returning();
            if (r.length) allowed.push(x.domain);
          }
          if (allowed.length) await pushAllowlist(d).catch((e) => console.warn(`[mail] allowlist: ${(e as Error).message}`));
        }
      }
      await log(ctx, scope, "quarantine.release", { id: row.id, queueId: row.queueId, sender: row.sender, reason: row.reason, allowedFor: allowed }, await domainIdOf(row.rcptDomains.filter((x) => own === null || own.includes(x))));
      return toItem(upd!, own, (await quarantineSettings()).retentionDays);
    },
    delete: async ({ input, ctx }: { input: { id: number }; ctx: Ctx }) => {
      const scope = await scopeOf(ctx);
      const { row, own } = await heldRow(scope, input.id, true);
      const d = await quarantineDaemon();
      await qDaemon(row, () => d.deleteQuarantined(row.queueId));
      await getDb().update(schema.mailQuarantine).set({ status: "deleted", closedAt: new Date(), closedBy: ctx.session?.userId ?? null }).where(eq(schema.mailQuarantine.id, row.id));
      await log(ctx, scope, "quarantine.delete", { id: row.id, queueId: row.queueId, sender: row.sender, reason: row.reason }, await domainIdOf(row.rcptDomains.filter((x) => own === null || own.includes(x))));
      return ok;
    },
  };
}

// ---------- toegestane afzenders ----------

function allowProcs(scopeOf: (ctx: Ctx) => Promise<Scope>) {
  const select = () =>
    getDb()
      .select({ id: schema.mailQuarantineAllow.id, domainId: schema.mailQuarantineAllow.domainId, domain: schema.mailDomains.domain, sender: schema.mailQuarantineAllow.sender, createdAt: schema.mailQuarantineAllow.createdAt })
      .from(schema.mailQuarantineAllow)
      .innerJoin(schema.mailDomains, eq(schema.mailDomains.id, schema.mailQuarantineAllow.domainId));
  const push = () => pushAllowlist().catch((e) => console.warn(`[mail] allowlist: ${(e as Error).message}`));
  return {
    list: async ({ input, ctx }: { input: { domainId?: number }; ctx: Ctx }): Promise<MailAllowEntry[]> => {
      const f = await domainFilter(await scopeOf(ctx), input.domainId);
      if (f && !f.length) return [];
      return select()
        .where(f ? inArray(schema.mailDomains.domain, f) : undefined)
        .orderBy(asc(schema.mailDomains.domain), asc(schema.mailQuarantineAllow.sender));
    },
    add: async ({ input, ctx }: { input: { domainId: number; sender: string }; ctx: Ctx }): Promise<MailAllowEntry> => {
      const scope = await scopeOf(ctx);
      const [dom] = (await domainFilter(scope, input.domainId))!; // met een domainId nooit null
      const [r] = await getDb().insert(schema.mailQuarantineAllow).values({ domainId: input.domainId, sender: input.sender, createdBy: ctx.session?.userId ?? null }).onConflictDoNothing().returning();
      if (!r) err("CONFLICT", "MAIL_ALLOW_EXISTS");
      await push();
      await log(ctx, scope, "allowlist.add", { id: r!.id, domain: dom, sender: input.sender }, input.domainId);
      return { id: r!.id, domainId: r!.domainId, domain: dom!, sender: r!.sender, createdAt: r!.createdAt };
    },
    remove: async ({ input, ctx }: { input: { id: number }; ctx: Ctx }) => {
      const scope = await scopeOf(ctx);
      const own = await ownDomains(scope);
      const [e] = await select().where(eq(schema.mailQuarantineAllow.id, input.id));
      if (!e || (own !== null && !own.includes(e.domain))) err("NOT_FOUND", "MAIL_ALLOW_NOT_FOUND");
      await getDb().delete(schema.mailQuarantineAllow).where(eq(schema.mailQuarantineAllow.id, input.id));
      await push();
      await log(ctx, scope, "allowlist.remove", { id: input.id, domain: e!.domain, sender: e!.sender }, e!.domainId);
      return ok;
    },
  };
}

// ---------- message trace ----------

const T = schema.mailTraceMessages;

/** Zichtbaar voor deze domeinen: binnenkomend met een ontvanger erin, uitgaand met de afzender erin. */
function tVisible(f: string[] | null): SQL | undefined {
  if (f === null) return undefined;
  if (!f.length) return sql`false`;
  return or(and(eq(T.direction, "out"), inArray(T.senderDomain, f)), and(eq(T.direction, "in"), arrayOverlaps(T.rcptDomains, f)));
}

const STATUSES = ["queued", "delivered", "spam", "deferred", "bounced", "rejected", "quarantined", "released", "deleted"] as const;

function toMessage(r: TRow, own: string[] | null): MailTraceMessage {
  return {
    id: r.id,
    queueId: r.queueId,
    messageId: r.messageId,
    sender: r.sender,
    recipients: own === null || r.direction === "out" ? r.recipients : r.recipients.filter((a) => own.includes(domainOf(a))),
    subject: r.subject,
    size: r.size,
    direction: r.direction === "out" ? "out" : "in",
    status: STATUSES.find((s) => s === r.status) ?? "queued",
    spamScore: r.spamScore,
    client: r.client,
    firstSeen: r.firstSeen,
    lastSeen: r.lastSeen,
  };
}

const KINDS = new Set(["received", "scanned", "queued", "delivered", "deferred", "bounced", "expired", "rejected", "held", "released", "deleted", "removed", "notice"]);

function traceProcs(scopeOf: (ctx: Ctx) => Promise<Scope>) {
  return {
    search: async ({ input, ctx }: { input: { sender?: string; recipient?: string; messageId?: string; from?: Date; to?: Date; status?: string; domainId?: number; page: number; pageSize: number }; ctx: Ctx }) => {
      const scope = await scopeOf(ctx);
      const own = await ownDomains(scope);
      const f = await domainFilter(scope, input.domainId);
      const mid = input.messageId?.trim().replace(/^<|>$/g, "");
      const where = and(
        tVisible(f),
        input.sender ? ilike(T.sender, like(input.sender.toLowerCase())) : undefined,
        input.recipient ? sql`array_to_string(${T.recipients}, ' ') ilike ${like(input.recipient.toLowerCase())}` : undefined,
        mid ? or(eq(T.messageId, mid), eq(T.queueId, mid)) : undefined,
        input.from ? gte(T.firstSeen, input.from) : undefined,
        input.to ? lte(T.firstSeen, input.to) : undefined,
        input.status ? eq(T.status, input.status) : undefined,
      );
      const db = getDb();
      const [{ n }] = (await db.select({ n: count() }).from(T).where(where)) as [{ n: number }];
      const rows = await db
        .select()
        .from(T)
        .where(where)
        .orderBy(desc(T.firstSeen), desc(T.id))
        .limit(input.pageSize)
        .offset((input.page - 1) * input.pageSize);
      return { items: rows.map((r) => toMessage(r, own)), total: Number(n), page: input.page, pageSize: input.pageSize, retentionDays: (await quarantineSettings()).retentionDays };
    },
    get: async ({ input, ctx }: { input: { id: number }; ctx: Ctx }) => {
      const scope = await scopeOf(ctx);
      const own = await ownDomains(scope);
      const db = getDb();
      const [r] = await db
        .select()
        .from(T)
        .where(and(eq(T.id, input.id), tVisible(own)));
      if (!r) err("NOT_FOUND", "MAIL_TRACE_NOT_FOUND");
      const evs = await db.select().from(schema.mailTraceEvents).where(eq(schema.mailTraceEvents.messageId, r!.id)).orderBy(asc(schema.mailTraceEvents.at), asc(schema.mailTraceEvents.id));
      const hideOthers = own !== null && r!.direction === "in";
      const events: MailTraceEvent[] = evs
        .filter((e) => KINDS.has(e.kind) && !(hideOthers && e.recipient && !own!.includes(domainOf(e.recipient))))
        .map((e) => ({ at: e.at, kind: e.kind as MailTraceEvent["kind"], queueId: e.queueId, recipient: e.recipient, relay: e.relay, dsn: e.dsn, detail: e.detail }));
      let quarantineId: number | null = null;
      if (r!.queueId && r!.status !== "delivered") {
        const [q] = await db
          .select({ id: schema.mailQuarantine.id })
          .from(schema.mailQuarantine)
          .where(and(eq(schema.mailQuarantine.queueId, r!.queueId), gte(schema.mailQuarantine.receivedAt, new Date(r!.firstSeen.getTime() - 86_400_000))))
          .orderBy(desc(schema.mailQuarantine.id))
          .limit(1);
        quarantineId = q?.id ?? null;
      }
      return { ...toMessage(r!, own), events, symbols: r!.symbols ?? [], spamAction: r!.spamAction, quarantineId };
    },
  };
}

// ---------- samenvoegen ----------

function statsProc(scopeOf: (ctx: Ctx) => Promise<Scope>) {
  return async ({ input, ctx }: { input: { range: "24h" | "7d" | "30d"; domainId?: number }; ctx: Ctx }) => {
    const scope = await scopeOf(ctx);
    const f = await domainFilter(scope, input.domainId);
    return statsFor(input.range, f === null ? [""] : f);
  };
}

const adminScope = async (): Promise<Scope> => ADMIN;

export const quarantineAdmin: Pick<Mail, "quarantine" | "allowlist" | "trace" | "stats"> = {
  quarantine: {
    ...quarantineProcs(adminScope),
    settings: () => quarantineSettings(),
    updateSettings: async ({ input, ctx }) => {
      const before = await quarantineSettings();
      await saveQuarantineSettings(input);
      await log(ctx, { userId: null }, "quarantine.settings", { from: before, to: input });
      return quarantineSettings();
    },
  },
  allowlist: allowProcs(adminScope),
  trace: traceProcs(adminScope),
  stats: statsProc(adminScope),
};

export const quarantineCustomer: Pick<MyMail, "quarantine" | "allowlist" | "trace" | "stats"> = {
  quarantine: quarantineProcs(customerScope),
  allowlist: allowProcs(customerScope),
  trace: traceProcs(customerScope),
  stats: statsProc(customerScope),
};
