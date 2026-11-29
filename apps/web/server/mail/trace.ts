/**
 * Message trace, quarantaine-spiegel en statistieken: de achtergrondtaak (vanuit mailTick) en de verwerking van
 * de daemon-gebeurtenissen (`GET /api/mail/events`, zie packages/api/openapi.yaml) in mail.trace_messages,
 * mail.trace_events en mail.trace_stats. Elke minuut: nieuwe gebeurtenissen en de hold-queue; elk uur: opruimen volgens de
 * bewaartermijn (settings `mail.quarantine`) en de toegestane afzenders opnieuw naar de daemon.
 */
import type { DaemonMailEvent, DaemonMailQuarantineItem, MailQuarantineSettings, MailStatsCategory } from "@panel/api";
import { and, desc, eq, gte, inArray, lt, notInArray, sql } from "drizzle-orm";
import { getDb, schema } from "../db";
import { DaemonHttpError } from "../daemon";
import { getEnv } from "../env";
import { MailDaemonClient, mailDaemon } from "./daemon";
import { dispatchSecurityEvents, ingestSecurityEvents, pruneSecurity, pushSecurity, securityDaemon } from "./security";
import type { NotifyEvent } from "../notify";

// ---------- daemon-client ----------

export class MailQuarantineClient extends MailDaemonClient {
  quarantine(timeoutMs = 20_000) {
    return this.request<{ items: DaemonMailQuarantineItem[]; total_bytes: number }>("GET", "/api/mail/quarantine", undefined, timeoutMs);
  }
  quarantinePreview(queueId: string) {
    return this.request<{ headers: { name: string; value: string }[]; text: string; truncated: boolean; from_html: boolean; attachments: { filename: string; content_type: string; size: number }[] }>(
      "GET",
      `/api/mail/quarantine/${encodeURIComponent(queueId)}/preview`,
      undefined,
      20_000,
    );
  }
  releaseQuarantined(queueId: string) {
    return this.request<void>("POST", `/api/mail/quarantine/${encodeURIComponent(queueId)}/release`, undefined, 20_000);
  }
  deleteQuarantined(queueId: string) {
    return this.request<void>("DELETE", `/api/mail/quarantine/${encodeURIComponent(queueId)}`, undefined, 20_000);
  }
  pruneQuarantine(maxAgeSeconds: number, maxBytes: number) {
    return this.request<{ deleted: string[] }>("POST", "/api/mail/quarantine/prune", { max_age_seconds: maxAgeSeconds, max_bytes: maxBytes }, 60_000);
  }
  putAllowlist(entries: { domain: string; sender: string }[]) {
    return this.request<void>("PUT", "/api/mail/quarantine/allowlist", { entries }, 30_000);
  }
  events(since: string | null, limit = 5000) {
    const q = new URLSearchParams({ limit: String(limit) });
    if (since) q.set("since", since);
    return this.request<{ events: DaemonMailEvent[]; cursor: string; more: boolean }>("GET", `/api/mail/events?${q}`, undefined, 60_000);
  }
}

/** Zoals mailDaemon(): de lokale node (DAEMON_URL + NODE_TOKEN). */
export async function quarantineDaemon(): Promise<MailQuarantineClient> {
  const d = await mailDaemon();
  return new MailQuarantineClient({ nodeId: d.nodeId, baseUrl: d.baseUrl, token: getEnv().NODE_TOKEN });
}

// ---------- instellingen ----------

export const SETTINGS_KEY = "mail.quarantine";
export const CURSOR_KEY = "mail.trace_cursor";
export const DEFAULT_SETTINGS: MailQuarantineSettings = { retentionDays: 14, maxSizeMb: 1024 };
const STATS_DAYS = 400;

async function readSetting<T>(key: string): Promise<T | undefined> {
  const [r] = await getDb().select().from(schema.settings).where(eq(schema.settings.key, key));
  return r?.value as T | undefined;
}

async function writeSetting(key: string, value: unknown, tx: Pick<ReturnType<typeof getDb>, "insert"> = getDb()) {
  await tx
    .insert(schema.settings)
    .values({ key, value })
    .onConflictDoUpdate({ target: schema.settings.key, set: { value, updatedAt: new Date() } });
}

export async function quarantineSettings(): Promise<MailQuarantineSettings> {
  const v = await readSetting<Partial<MailQuarantineSettings>>(SETTINGS_KEY);
  return {
    retentionDays: Number.isInteger(v?.retentionDays) ? v!.retentionDays! : DEFAULT_SETTINGS.retentionDays,
    maxSizeMb: Number.isInteger(v?.maxSizeMb) ? v!.maxSizeMb! : DEFAULT_SETTINGS.maxSizeMb,
  };
}

export async function saveQuarantineSettings(s: MailQuarantineSettings) {
  await writeSetting(SETTINGS_KEY, s);
}

// ---------- gebeurtenissen verwerken ----------

const domainOf = (a: string) => {
  const i = a.lastIndexOf("@");
  return i < 0 ? null : a.slice(i + 1).toLowerCase() || null;
};
const OUT_SERVICES = new Set(["submission", "submissions", "internal"]);
const SPAM_ACTIONS = new Set(["add header", "rewrite subject"]);

type MsgRow = typeof schema.mailTraceMessages.$inferSelect;
type NewEvent = typeof schema.mailTraceEvents.$inferInsert;
type Tx = Parameters<Parameters<ReturnType<typeof getDb>["transaction"]>[0]>[0];

const fmtScore = (n: number | null | undefined) => (typeof n === "number" ? n.toFixed(2) : "?");

/**
 * Verwerkt één pagina gebeurtenissen in één transactie (cursor erbij), zodat een fout niets half achterlaat.
 * `auth_failed` en `ratelimit` gaan naar de beveiliging (./security.ts); hun meldingen gaan pas na de commit.
 */
export async function ingestEvents(events: DaemonMailEvent[], cursor: string | null): Promise<number> {
  const security: NotifyEvent[] = [];
  const n = await getDb().transaction(async (tx) => {
    security.push(...(await ingestSecurityEvents(tx, events.filter((e) => e.kind === "auth_failed" || e.kind === "ratelimit"))));
    events = events.filter((e) => e.kind !== "auth_failed" && e.kind !== "ratelimit");
    const localDomains = new Set((await tx.select({ d: schema.mailDomains.domain }).from(schema.mailDomains)).map((r) => r.d));
    const qids = [...new Set(events.map((e) => e.queue_id).filter((q): q is string => !!q))];
    const open = new Map<string, MsgRow>();
    if (qids.length) {
      const rows = await tx
        .select()
        .from(schema.mailTraceMessages)
        .where(and(inArray(schema.mailTraceMessages.queueId, qids), eq(schema.mailTraceMessages.closed, false)))
        .orderBy(schema.mailTraceMessages.id);
      for (const r of rows) open.set(r.queueId!, r);
    }
    const dirty = new Set<MsgRow>();
    const newEvents: NewEvent[] = [];
    const counts = new Map<string, number>(); // bucket|domain|category

    const create = async (e: DaemonMailEvent, at: Date): Promise<MsgRow> => {
      const [r] = await tx.insert(schema.mailTraceMessages).values({ queueId: e.queue_id ?? null, firstSeen: at, lastSeen: at }).returning();
      if (e.queue_id) open.set(e.queue_id, r!);
      return r!;
    };
    const addRcpt = (m: MsgRow, a: string | undefined) => {
      if (!a || m.recipients.includes(a) || m.recipients.length >= 200) return;
      m.recipients = [...m.recipients, a];
      const d = domainOf(a);
      if (d && !m.rcptDomains.includes(d)) m.rcptDomains = [...m.rcptDomains, d];
    };
    const setSender = (m: MsgRow, s: string | undefined) => {
      if (s === undefined || (m.sender && s === "")) return;
      m.sender = s.slice(0, 254);
      m.senderDomain = domainOf(s);
    };
    const count = (m: MsgRow, category: MailStatsCategory, at: Date) => {
      if (m.counted) return;
      m.counted = category;
      const hour = new Date(Math.floor(at.getTime() / 3_600_000) * 3_600_000).toISOString();
      const doms = new Set<string>([""]);
      for (const d of m.direction === "out" ? [m.senderDomain] : m.rcptDomains) if (d && localDomains.has(d)) doms.add(d);
      for (const d of doms) {
        const k = `${hour}|${d}|${category}`;
        counts.set(k, (counts.get(k) ?? 0) + 1);
      }
    };
    const ev = (m: MsgRow, e: DaemonMailEvent, at: Date, kind: string, detail?: string | null) =>
      newEvents.push({ messageId: m.id, at, kind, queueId: e.queue_id ?? null, recipient: e.recipient || null, relay: e.relay || null, dsn: e.dsn || null, detail: (detail ?? e.detail ?? null)?.slice(0, 500) || null });

    for (const e of events) {
      const at = new Date(e.time);
      if (Number.isNaN(at.getTime())) continue;
      let m: MsgRow | undefined;
      const outService = OUT_SERVICES.has(e.service ?? "");
      if (e.kind === "rejected" && !e.queue_id) {
        m = await create(e, at);
        setSender(m, e.sender);
        addRcpt(m, e.recipient);
        m.client = e.client ?? null;
        m.direction = outService ? "out" : "in";
        m.status = "rejected";
        m.closed = true;
        ev(m, e, at, "rejected");
        count(m, "rejected", at);
        dirty.add(m);
        continue;
      }
      if (!e.queue_id) continue;
      m = open.get(e.queue_id);
      if (e.kind === "connect" || e.kind === "pickup") {
        if (m) {
          m.closed = true; // een oude (korte) queue-id die opnieuw gebruikt wordt
          dirty.add(m);
        }
        m = await create(e, at);
      } else if (!m) {
        if (e.kind === "removed") continue;
        m = await create(e, at);
      }
      dirty.add(m);
      if (at > m.lastSeen) m.lastSeen = at;
      switch (e.kind) {
        case "connect":
          m.client = e.client ?? null;
          m.direction = e.authenticated || outService ? "out" : "in";
          ev(m, e, at, "received", e.authenticated ? `${e.service ?? "smtpd"} from ${e.client}, authenticated` : `${e.service ?? "smtpd"} from ${e.client}`);
          break;
        case "pickup":
          setSender(m, e.sender);
          m.direction = "out";
          ev(m, e, at, "received", "local submission (pickup)");
          break;
        case "message_id":
          m.messageId ??= e.message_id ?? null;
          break;
        case "queued":
          setSender(m, e.sender);
          if (e.size) m.size = e.size;
          ev(m, e, at, "queued", `size=${e.size ?? 0}, nrcpt=${e.nrcpt ?? 0}`);
          break;
        case "scanned":
          m.spamAction = e.action ?? null;
          m.spamScore = typeof e.score === "number" ? e.score : null;
          m.symbols = (e.symbols ?? []).slice(0, 12);
          if (e.subject) m.subject = e.subject.slice(0, 300);
          if (e.message_id) m.messageId ??= e.message_id;
          if (!m.sender) setSender(m, e.sender);
          for (const r of e.recipients ?? []) addRcpt(m, r);
          if (e.authenticated) m.direction = "out";
          ev(m, e, at, "scanned", `${e.action ?? "?"} (score ${fmtScore(e.score)})${e.virus ? `, virus ${e.virus}` : ""}`);
          break;
        case "held":
          setSender(m, e.sender);
          addRcpt(m, e.recipient);
          m.status = "quarantined";
          ev(m, e, at, "held");
          count(m, "quarantined", at);
          break;
        case "rejected":
        case "discarded":
          setSender(m, e.sender);
          addRcpt(m, e.recipient);
          if (m.status === "queued") m.status = "rejected";
          ev(m, e, at, "rejected", e.kind === "discarded" ? `discarded: ${e.detail ?? ""}` : undefined);
          count(m, "rejected", at);
          break;
        case "delivered": {
          addRcpt(m, e.recipient);
          const spam = SPAM_ACTIONS.has(m.spamAction ?? "");
          if (m.status === "quarantined" || m.status === "released") m.status = "released";
          else if (m.status !== "bounced") m.status = spam ? "spam" : "delivered";
          ev(m, e, at, "delivered");
          count(m, spam ? "spam" : "delivered", at);
          break;
        }
        case "deferred":
          addRcpt(m, e.recipient);
          if (m.status === "queued") m.status = "deferred";
          ev(m, e, at, "deferred");
          break;
        case "bounced":
        case "expired":
          addRcpt(m, e.recipient);
          m.status = "bounced";
          ev(m, e, at, e.kind);
          count(m, "bounced", at);
          break;
        case "released":
          m.status = "released";
          ev(m, e, at, "released", "released from quarantine");
          break;
        case "deleted":
          m.status = "deleted";
          m.closed = true;
          ev(m, e, at, "deleted", "deleted by an administrator (postsuper)");
          break;
        case "removed":
          m.closed = true;
          ev(m, e, at, "removed");
          if (e.queue_id) open.delete(e.queue_id);
          break;
        case "bounce_notice":
          ev(m, e, at, "notice", e.new_queue_id ? `sender notification: ${e.new_queue_id}` : undefined);
          break;
      }
      if (m.closed && e.queue_id && open.get(e.queue_id) === m) open.delete(e.queue_id);
    }

    for (const m of dirty) {
      const { id, ...rest } = m;
      await tx.update(schema.mailTraceMessages).set(rest).where(eq(schema.mailTraceMessages.id, id));
    }
    for (let i = 0; i < newEvents.length; i += 1000) await tx.insert(schema.mailTraceEvents).values(newEvents.slice(i, i + 1000));
    for (const [k, n] of counts) {
      const [bucket, domain, category] = k.split("|") as [string, string, string];
      await tx
        .insert(schema.mailTraceStats)
        .values({ bucket: new Date(bucket), domain, category, count: n })
        .onConflictDoUpdate({ target: [schema.mailTraceStats.bucket, schema.mailTraceStats.domain, schema.mailTraceStats.category], set: { count: sql`${schema.mailTraceStats.count} + ${n}` } });
    }
    if (cursor) await writeSetting(CURSOR_KEY, cursor, tx as unknown as Tx);
    return events.length;
  });
  await dispatchSecurityEvents(security);
  return n;
}

/** Haalt alle nieuwe gebeurtenissen op (max 20 pagina's per keer). Eerste keer: vanaf de bewaartermijn. */
export async function syncTrace(d?: MailQuarantineClient): Promise<number> {
  const client = d ?? (await quarantineDaemon());
  let cursor = (await readSetting<string>(CURSOR_KEY)) ?? null;
  if (!cursor) cursor = new Date(Date.now() - (await quarantineSettings()).retentionDays * 86_400_000).toISOString();
  let total = 0;
  for (let i = 0; i < 20; i++) {
    const r = await client.events(cursor);
    total += await ingestEvents(r.events ?? [], r.cursor || cursor);
    cursor = r.cursor || cursor;
    if (!r.more) break;
  }
  return total;
}

// ---------- quarantaine-spiegel ----------

/** Zet de hold-queue van de daemon in mail.quarantine: nieuwe erbij, verdwenen als `gone` (standaard deleted). */
export async function syncQuarantine(d?: MailQuarantineClient, gone: Map<string, "expired" | "deleted"> = new Map()): Promise<void> {
  const client = d ?? (await quarantineDaemon());
  const r = await client.quarantine();
  const items = r.items ?? [];
  const db = getDb();
  const held = await db.select({ id: schema.mailQuarantine.id, queueId: schema.mailQuarantine.queueId }).from(schema.mailQuarantine).where(eq(schema.mailQuarantine.status, "held"));
  const have = new Set(held.map((h) => h.queueId));
  const now = new Set(items.map((i) => i.queue_id));
  const fresh = items.filter((i) => !have.has(i.queue_id));
  if (fresh.length) {
    await db
      .insert(schema.mailQuarantine)
      .values(
        fresh.map((i) => {
          const rcpts = (i.recipients ?? []).map((a) => a.toLowerCase()).slice(0, 200);
          const at = new Date(i.arrival_time);
          return {
            queueId: i.queue_id,
            receivedAt: Number.isNaN(at.getTime()) ? new Date() : at,
            sender: (i.sender ?? "").toLowerCase(),
            fromHeader: i.from ?? null,
            recipients: rcpts,
            rcptDomains: [...new Set(rcpts.map(domainOf).filter((x): x is string => !!x))],
            subject: i.subject ?? null,
            messageId: i.message_id ?? null,
            size: i.size ?? 0,
            reason: i.reason === "spam" || i.reason === "virus" ? i.reason : "other",
            score: typeof i.score === "number" ? i.score : null,
            symbols: (i.symbols ?? []).slice(0, 12),
            virus: i.virus ?? null,
          };
        }),
      )
      .onConflictDoNothing();
  }
  const vanished = held.filter((h) => !now.has(h.queueId));
  for (const status of ["expired", "deleted"] as const) {
    const ids = vanished.filter((v) => (gone.get(v.queueId) ?? "deleted") === status).map((v) => v.id);
    if (ids.length) await db.update(schema.mailQuarantine).set({ status, closedAt: new Date() }).where(inArray(schema.mailQuarantine.id, ids));
  }
}

/** Alle toegestane afzenders naar de daemon (die schrijft alleen bij een wijziging). */
export async function pushAllowlist(d?: MailQuarantineClient): Promise<void> {
  const client = d ?? (await quarantineDaemon());
  const rows = await getDb()
    .select({ domain: schema.mailDomains.domain, sender: schema.mailQuarantineAllow.sender })
    .from(schema.mailQuarantineAllow)
    .innerJoin(schema.mailDomains, eq(schema.mailDomains.id, schema.mailQuarantineAllow.domainId));
  await client.putAllowlist(rows);
}

/** Opruimen: daemon (bewaartermijn + omvang), daarna de tabellen. */
export async function pruneAll(now = new Date(), d?: MailQuarantineClient): Promise<void> {
  const s = await quarantineSettings();
  const cutoff = new Date(now.getTime() - s.retentionDays * 86_400_000);
  const client = d ?? (await quarantineDaemon());
  try {
    const r = await client.pruneQuarantine(s.retentionDays * 86_400, s.maxSizeMb * 1024 * 1024);
    await syncQuarantine(client, new Map((r.deleted ?? []).map((q) => [q, "expired" as const])));
  } catch (e) {
    if (!(e instanceof DaemonHttpError)) throw e; // mailstack uit: alleen de tabellen
  }
  const db = getDb();
  await db.delete(schema.mailTraceMessages).where(lt(schema.mailTraceMessages.lastSeen, cutoff));
  await db.delete(schema.mailQuarantine).where(and(notInArray(schema.mailQuarantine.status, ["held"]), lt(schema.mailQuarantine.closedAt, cutoff)));
  await db.delete(schema.mailTraceStats).where(lt(schema.mailTraceStats.bucket, new Date(now.getTime() - STATS_DAYS * 86_400_000)));
}

let lastSync = 0;
let lastHourly = 0;
let warned = "";

/** Vanuit mailTick (elke scheduler-tick): elke minuut trace + quarantaine, elk uur opruimen en de allowlist. */
export async function quarantineTick(now = new Date()): Promise<void> {
  if (now.getTime() - lastSync < 60_000) return;
  lastSync = now.getTime();
  const d = await quarantineDaemon();
  const step = async (name: string, fn: () => Promise<unknown>) => {
    try {
      await fn();
    } catch (e) {
      const msg = `${name}: ${(e as Error).message}`;
      if (msg !== warned) console.warn(`[mail] ${msg}`);
      warned = msg;
    }
  };
  await step("trace", () => syncTrace(d));
  await step("quarantine", () => syncQuarantine(d));
  if (now.getTime() - lastHourly >= 3_600_000) {
    lastHourly = now.getTime();
    await step("prune", () => pruneAll(now, d));
    await step("allowlist", () => pushAllowlist(d));
    await step("security-prune", () => pruneSecurity(now));
    // Limieten, postscreen en relay opnieuw (een nieuwe container heeft ze uit het volume; dit vangt gemiste pushes op).
    await step("security", async () => pushSecurity(await securityDaemon()));
  }
}

/** Alleen voor tests: de klok van de taak terugzetten. */
export function resetQuarantineTick() {
  lastSync = 0;
  lastHourly = 0;
}

// ---------- statistieken ----------

const TZ = "Europe/Amsterdam";
const H = 3_600_000;

function tzOffsetMs(at: number): number {
  const p = Object.fromEntries(new Intl.DateTimeFormat("en-US", { timeZone: TZ, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit" }).formatToParts(new Date(at)).map((x) => [x.type, x.value]));
  const local = Date.UTC(Number(p.year), Number(p.month) - 1, Number(p.day), Number(p.hour), Number(p.minute), Number(p.second));
  return local - Math.floor(at / 1000) * 1000;
}

/** Begin (UTC-instant) van de dag in Europe/Amsterdam waarin `at` valt. */
export function amsterdamMidnight(at: number): number {
  const off = tzOffsetMs(at);
  const local = at + off;
  const midLocal = Math.floor(local / 86_400_000) * 86_400_000;
  let guess = midLocal - off;
  guess = midLocal - tzOffsetMs(guess); // zomer-/wintertijdwissel
  return guess;
}

/** Begin van elk tijdvak voor een bereik (oudste eerst). */
export function bucketStarts(range: "24h" | "7d" | "30d", now = Date.now()): { starts: number[]; step: number } {
  if (range === "24h") {
    const end = Math.floor(now / H) * H;
    return { starts: Array.from({ length: 24 }, (_, i) => end - (23 - i) * H), step: H };
  }
  if (range === "7d") {
    const end = Math.floor(now / (6 * H)) * 6 * H;
    return { starts: Array.from({ length: 28 }, (_, i) => end - (27 - i) * 6 * H), step: 6 * H };
  }
  const starts: number[] = [];
  let day = amsterdamMidnight(now);
  for (let i = 0; i < 30; i++) {
    starts.unshift(day);
    day = amsterdamMidnight(day - H);
  }
  return { starts, step: 86_400_000 };
}

export async function statsFor(range: "24h" | "7d" | "30d", domains: string[], now = Date.now()) {
  const { starts, step } = bucketStarts(range, now);
  const zero = () => ({ delivered: 0, spam: 0, quarantined: 0, rejected: 0, bounced: 0 });
  const buckets = starts.map((s) => ({ start: new Date(s), ...zero() }));
  const totals = zero();
  if (domains.length) {
    const rows = await getDb()
      .select({ bucket: schema.mailTraceStats.bucket, category: schema.mailTraceStats.category, n: sql<number>`sum(${schema.mailTraceStats.count})::int` })
      .from(schema.mailTraceStats)
      .where(and(inArray(schema.mailTraceStats.domain, domains), gte(schema.mailTraceStats.bucket, new Date(starts[0]!))))
      .groupBy(schema.mailTraceStats.bucket, schema.mailTraceStats.category)
      .orderBy(desc(schema.mailTraceStats.bucket));
    for (const r of rows) {
      const t = r.bucket.getTime();
      let i = starts.length - 1;
      while (i >= 0 && starts[i]! > t) i--;
      if (i < 0 || (range !== "30d" && t >= starts[i]! + step)) continue;
      const c = r.category as keyof ReturnType<typeof zero>;
      if (!(c in totals)) continue;
      buckets[i]![c] += Number(r.n);
      totals[c] += Number(r.n);
    }
  }
  return { range, bucketSeconds: step / 1000, buckets, totals };
}
