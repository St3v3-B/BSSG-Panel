/**
 * Automatische domeinverificatie (docs/websites.md, docs/mail.md, docs/dns.md: "Verificatie gaat vanzelf").
 *
 * Een periodieke taak (scheduler, hooguit eens per minuut) controleert alle niet-geverifieerde webdomeinen
 * (`domains`), maildomeinen (`mail.domains`) en zones op de eigen DNS (`dns_zones`) met precies dezelfde code als de
 * knop "Nu controleren" (`verifyWebDomain`, `verifyMailDomain`, `verifyZoneRow`). Klopt het TXT-record, dan gebeurt
 * wat de knop doet (route, certificaat, relay, DKIM, de zone naar PowerDNS, activiteitenlog met `auto: true`), en
 * krijgt de eigenaar de melding `domain_active`.
 *
 * Planning per rij (kolommen `auto_verify_since/_next_at/_last_at`):
 * - de eerste 15 minuten na `since` (toevoegen) elke minuut, daarna elke 5 minuten tot 24 uur, daarna elk uur;
 * - na 14 dagen stopt het (`next_at` null, state `expired`); "Nu controleren" start dan een nieuw venster.
 * Rijen zonder `next_at` binnen hun venster (net toegevoegd) zijn meteen aan de beurt.
 *
 * Belasting: per eigenaar hooguit `perOwner` controles per ronde (rate limit), in totaal `max`; wat overblijft komt de
 * volgende ronde. TXT-antwoorden worden binnen een ronde per naam gedeeld (één record op de apex dekt alle hostnamen
 * van een eigenaar). Twee panelprocessen of knop + taak tegelijk: de rij wordt eerst geclaimd (`next_at` naar voren
 * zetten), en elke verificatie schrijft alleen met `verified_at is null`.
 */
import type { Ctx, DomainActivation } from "@panel/api";
import { and, asc, eq, isNull, lte, or, sql, type AnyColumn, type SQL } from "drizzle-orm";
import { getDb, schema } from "./db";
import { dns, type DnsLookup } from "./lib/dns";

export const AUTO_VERIFY = {
  /** Elke minuut in de eerste 15 minuten. */
  fastMs: 15 * 60_000,
  fastStepMs: 60_000,
  /** Daarna elke 5 minuten tot 24 uur. */
  midMs: 24 * 3_600_000,
  midStepMs: 5 * 60_000,
  /** Daarna elk uur. */
  slowStepMs: 3_600_000,
  /** Na 14 dagen stoppen. */
  stopMs: 14 * 24 * 3_600_000,
  /** Zo lang houdt een claim de rij vast (tegen dubbel werk door een tweede proces). */
  leaseMs: 5 * 60_000,
  /** Controles per eigenaar per ronde (een ronde = hooguit eens per minuut). */
  perOwner: 10,
  /** Controles per ronde in totaal. */
  max: 200,
};

export type AutoKind = "web" | "mail" | "dns";

interface Schedule {
  createdAt: Date;
  verifiedAt: Date | null;
  autoVerifySince: Date | null;
  autoVerifyNextAt: Date | null;
  autoVerifyLastAt: Date | null;
}

export const sinceOf = (r: Pick<Schedule, "createdAt" | "autoVerifySince">) => r.autoVerifySince ?? r.createdAt;
export const isExpired = (r: Pick<Schedule, "createdAt" | "autoVerifySince">, now = new Date()) => now.getTime() - sinceOf(r).getTime() >= AUTO_VERIFY.stopMs;

/** Volgende controle na een controle op `now`, voor een venster dat op `since` begon; null = gestopt (14 dagen). */
export function nextCheckAt(since: Date, now: Date): Date | null {
  const age = now.getTime() - since.getTime();
  if (age >= AUTO_VERIFY.stopMs) return null;
  const step = age < AUTO_VERIFY.fastMs ? AUTO_VERIFY.fastStepMs : age < AUTO_VERIFY.midMs ? AUTO_VERIFY.midStepMs : AUTO_VERIFY.slowStepMs;
  return new Date(now.getTime() + step);
}

/**
 * Planning na een mislukte controle (knop of taak). `manual` op een verlopen rij start een nieuw venster van 14 dagen.
 */
export function scheduleAfterCheck(r: Pick<Schedule, "createdAt" | "autoVerifySince">, now: Date, manual: boolean) {
  const since = manual && isExpired(r, now) ? now : sinceOf(r);
  return { autoVerifySince: since, autoVerifyLastAt: now, autoVerifyNextAt: nextCheckAt(since, now) };
}

/** Planning bij geslaagde verificatie: niets meer gepland. */
export const scheduleVerified = (now: Date) => ({ autoVerifyLastAt: now, autoVerifyNextAt: null });

/** Planning voor een nieuwe ongeverifieerde rij: meteen aan de beurt. */
export const scheduleNew = (now: Date) => ({ autoVerifySince: now, autoVerifyNextAt: now, autoVerifyLastAt: null });

/** Het `activation`-veld voor de API. `stopAt` overschrijft het einde (maildomeinen: opgeruimd na 7 dagen). */
export function activationOf(r: Schedule, lastResult: DomainActivation["lastResult"] | null | undefined, now = new Date(), stopAt?: Date): DomainActivation {
  const since = sinceOf(r);
  if (r.verifiedAt) return { state: "active", since, lastCheckAt: r.autoVerifyLastAt, nextCheckAt: null, lastResult: lastResult ?? "ok", expiresAt: null };
  const end = stopAt && stopAt.getTime() < since.getTime() + AUTO_VERIFY.stopMs ? stopAt : new Date(since.getTime() + AUTO_VERIFY.stopMs);
  const expired = now >= end;
  return {
    state: expired ? "expired" : "pending",
    since,
    lastCheckAt: r.autoVerifyLastAt,
    // Net toegevoegd (nog niet gepland): de eerstvolgende ronde.
    nextCheckAt: expired ? null : (r.autoVerifyNextAt ?? new Date(Math.max(now.getTime(), since.getTime()) + AUTO_VERIFY.fastStepMs)),
    lastResult: lastResult ?? "unchecked",
    expiresAt: end,
  };
}

/** Context voor het activiteitenlog bij een automatische actie (geen sessie). */
export const SYSTEM_CTX: Ctx = { session: null, ip: null, userAgent: null, resHeaders: new Headers() };

/** TXT-antwoorden per naam onthouden binnen één ronde (één lookup per `_bssg-verify.<apex>`). */
export function cachedLookup(base: DnsLookup = dns()): DnsLookup {
  const txt = new Map<string, Promise<string[]>>();
  return {
    ...base,
    txt: base.txt
      ? (n: string) => {
          const k = n.toLowerCase();
          let p = txt.get(k);
          if (!p) txt.set(k, (p = base.txt!(n)));
          return p;
        }
      : undefined,
  };
}

// ---------- de taak ----------

interface Candidate {
  kind: AutoKind;
  id: number;
  owner: number;
  dueAt: number;
}

export interface AutoVerifyResult {
  checked: number;
  verified: Array<{ kind: AutoKind; id: number; name: string }>;
  expired: number;
  /** Uitgesteld door de rate limit per eigenaar of de limiet per ronde. */
  deferred: number;
}

/** Aan de beurt: gepland en vervallen, of nog nooit gepland en binnen het venster. */
function dueWhere(t: { verifiedAt: AnyColumn; autoVerifyNextAt: AnyColumn; autoVerifySince: AnyColumn; createdAt: AnyColumn }, now: Date): SQL {
  const windowStart = new Date(now.getTime() - AUTO_VERIFY.stopMs);
  return and(
    isNull(t.verifiedAt),
    or(lte(t.autoVerifyNextAt, now), and(isNull(t.autoVerifyNextAt), sql`coalesce(${t.autoVerifySince}, ${t.createdAt}) > ${windowStart.toISOString()}::timestamptz`)),
  )!;
}

async function candidates(now: Date, limit: number, kinds: Set<AutoKind>): Promise<Candidate[]> {
  const db = getDb();
  const out: Candidate[] = [];
  const due = (n: Date | null, since: Date) => (n ?? since).getTime();
  if (kinds.has("web")) {
    const D = schema.domains;
    const rows = await db
      .select({ id: D.id, owner: schema.servers.ownerId, next: D.autoVerifyNextAt, since: sql<Date>`coalesce(${D.autoVerifySince}, ${D.createdAt})`.mapWith(D.createdAt) })
      .from(D)
      .innerJoin(schema.servers, eq(schema.servers.id, D.serverId))
      // Opgeschorte servers: de knop mag daar ook niets (requireServer met mutates).
      .where(and(dueWhere(D, now), isNull(schema.servers.suspendedAt)))
      .orderBy(asc(sql`coalesce(${D.autoVerifyNextAt}, ${D.createdAt})`))
      .limit(limit);
    for (const r of rows) out.push({ kind: "web", id: r.id, owner: r.owner, dueAt: due(r.next, r.since) });
  }
  if (kinds.has("mail")) {
    const M = schema.mailDomains;
    const rows = await db
      .select({ id: M.id, owner: M.ownerUserId, next: M.autoVerifyNextAt, since: sql<Date>`coalesce(${M.autoVerifySince}, ${M.createdAt})`.mapWith(M.createdAt) })
      .from(M)
      .where(and(dueWhere(M, now), sql`${M.verifyToken} is not null`))
      .orderBy(asc(sql`coalesce(${M.autoVerifyNextAt}, ${M.createdAt})`))
      .limit(limit);
    for (const r of rows) out.push({ kind: "mail", id: r.id, owner: r.owner ?? 0, dueAt: due(r.next, r.since) });
  }
  if (kinds.has("dns")) {
    const Z = schema.dnsZones;
    const rows = await db
      .select({ id: Z.id, owner: Z.ownerUserId, next: Z.autoVerifyNextAt, since: sql<Date>`coalesce(${Z.autoVerifySince}, ${Z.createdAt})`.mapWith(Z.createdAt) })
      .from(Z)
      .where(dueWhere(Z, now))
      .orderBy(asc(sql`coalesce(${Z.autoVerifyNextAt}, ${Z.createdAt})`))
      .limit(limit);
    for (const r of rows) out.push({ kind: "dns", id: r.id, owner: r.owner, dueAt: due(r.next, r.since) });
  }
  return out.sort((a, b) => a.dueAt - b.dueAt || a.id - b.id);
}

const tableOf = (k: AutoKind) => (k === "web" ? schema.domains : k === "mail" ? schema.mailDomains : schema.dnsZones);

/** Claimt een rij voor deze ronde: alleen als hij (nog) aan de beurt is. Geeft false als een ander proces hem al heeft. */
async function claim(kind: AutoKind, id: number, now: Date): Promise<boolean> {
  const T = tableOf(kind) as typeof schema.domains;
  const [r] = await getDb()
    .update(T)
    .set({ autoVerifyNextAt: new Date(now.getTime() + AUTO_VERIFY.leaseMs) })
    .where(and(eq(T.id, id), isNull(T.verifiedAt), or(isNull(T.autoVerifyNextAt), lte(T.autoVerifyNextAt, now))))
    .returning({ id: T.id });
  return !!r;
}

/** Eén rij controleren met de code van de knop; true = nu geverifieerd. Gooit niet. */
async function checkOne(c: Candidate, now: Date, lookup: DnsLookup): Promise<{ verified: boolean; expired: boolean; name: string }> {
  const T = tableOf(c.kind) as typeof schema.domains;
  const db = getDb();
  const [row] = await db.select().from(T).where(eq(T.id, c.id));
  if (!row || row.verifiedAt) return { verified: false, expired: false, name: "" };
  const name = c.kind === "web" ? (row as typeof schema.domains.$inferSelect).hostname : c.kind === "mail" ? (row as unknown as typeof schema.mailDomains.$inferSelect).domain : (row as unknown as typeof schema.dnsZones.$inferSelect).name;
  if (isExpired(row, now)) {
    await db.update(T).set({ autoVerifyNextAt: null }).where(and(eq(T.id, c.id), isNull(T.verifiedAt)));
    await announce(c, null);
    return { verified: false, expired: true, name };
  }
  try {
    let verified = false;
    let uuid: string | null = null;
    if (c.kind === "web") {
      const { autoVerifyWebDomain } = await import("./routers/domains");
      const r = await autoVerifyWebDomain(c.id, { now, lookup });
      verified = r.verified;
      uuid = r.uuid;
    } else if (c.kind === "mail") {
      const { autoVerifyMailDomain } = await import("./mail/router");
      verified = await autoVerifyMailDomain(c.id, { now, lookup });
    } else {
      const { autoVerifyZone } = await import("./dns/router");
      verified = await autoVerifyZone(c.id, { now, lookup });
    }
    if (verified) await announce(c, uuid, name);
    return { verified, expired: false, name };
  } catch (e) {
    console.warn(`[auto-verify] ${c.kind} ${name}: ${(e as Error).message}`);
    // Mislukt (bv. daemon onbereikbaar): gewoon volgens schema opnieuw.
    await db
      .update(T)
      .set({ autoVerifyLastAt: now, autoVerifyNextAt: nextCheckAt(sinceOf(row), now) })
      .where(and(eq(T.id, c.id), isNull(T.verifiedAt)))
      .catch(() => {});
    return { verified: false, expired: false, name };
  }
}

/** Realtime naar de schermen van de eigenaar (en wie de server ziet), en bij verificatie de melding. */
async function announce(c: Candidate, uuid: string | null, verifiedName?: string): Promise<void> {
  const { publish } = await import("./realtime/bus");
  const ev = { type: "domain.changed" as const, kind: c.kind, id: c.id, uuid };
  if (uuid) publish(ev, { kind: "server", uuid, need: "any" });
  if (c.owner) publish(ev, { kind: "user", userId: c.owner });
  if (!verifiedName || !c.owner) return;
  const { notify } = await import("./notify");
  let server: { uuid: string; name: string } | null = null;
  if (uuid) {
    const [s] = await getDb().select({ name: schema.servers.name }).from(schema.servers).where(eq(schema.servers.uuid, uuid));
    if (s) server = { uuid, name: s.name };
  }
  await notify({ kind: "domain_active", hostname: verifiedName, domainKind: c.kind, refId: c.id }, { server, hooks: [], admin: false, users: [c.owner] });
}

export interface RunOptions {
  perOwner?: number;
  max?: number;
  lookup?: DnsLookup;
  kinds?: AutoKind[];
}

/** Eén ronde: alles wat aan de beurt is (binnen de limieten) controleren. */
export async function runAutoVerify(now = new Date(), o: RunOptions = {}): Promise<AutoVerifyResult> {
  const perOwner = o.perOwner ?? AUTO_VERIFY.perOwner;
  const max = o.max ?? AUTO_VERIFY.max;
  const kinds = new Set<AutoKind>(o.kinds ?? ["web", "mail", "dns"]);
  // Mail alleen met een mailserver; eigen DNS alleen als die aan staat (zoals de knoppen).
  const { getEnv } = await import("./env");
  if (!getEnv().MAIL_HOSTNAME) kinds.delete("mail");
  const { isDnsEnabled } = await import("./dns/state");
  if (!(await isDnsEnabled())) kinds.delete("dns");
  const all = await candidates(now, max * 4, kinds);
  const lookup = cachedLookup(o.lookup ?? dns());
  const used = new Map<number, number>();
  const res: AutoVerifyResult = { checked: 0, verified: [], expired: 0, deferred: 0 };
  for (const c of all) {
    const n = used.get(c.owner) ?? 0;
    if (n >= perOwner || res.checked >= max) {
      res.deferred++;
      continue;
    }
    if (!(await claim(c.kind, c.id, now))) continue;
    used.set(c.owner, n + 1);
    res.checked++;
    const r = await checkOne(c, now, lookup);
    if (r.verified) res.verified.push({ kind: c.kind, id: c.id, name: r.name });
    if (r.expired) res.expired++;
  }
  return res;
}

let lastRun = 0;
let running = false;
/** Scheduler: hooguit eens per minuut een ronde. */
export async function autoVerifyTick(now = new Date()): Promise<void> {
  if (running || now.getTime() - lastRun < 60_000) return;
  lastRun = now.getTime();
  running = true;
  try {
    const r = await runAutoVerify(now);
    if (r.verified.length) console.log(`[auto-verify] verified ${r.verified.map((v) => v.name).join(", ")}`);
  } finally {
    running = false;
  }
}
