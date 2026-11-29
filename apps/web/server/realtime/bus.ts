/**
 * Realtime-bus van het panel: bronnen (node-monitor, meldingen, meetronde, updates, backups) publiceren een
 * gebeurtenis met een **bereik**; de bus stuurt hem alleen naar abonnees (SSE-verbindingen, ./sse.ts) die hem mogen
 * zien. De rechten zijn dezelfde als in de tRPC-procedures (`accessFor` in servers-data): eigenaar, subuser met het
 * recht, of volledige admin (TOTP geverifieerd); het kanaal kent geen API-sleutels. Goedkoop bij veel servers en
 * verbindingen: één index uuid → (id, eigenaar) voor alle servers (SERVERS_TTL_MS) en per verbinding één query naar
 * zijn subuser-rechten (ACCESS_TTL_MS). Wijzigingen aan subusers/eigenaar wissen beide meteen (`invalidateAccess`).
 *
 * In het geheugen van dit proces (globalThis: instrumentation en route handlers kunnen in Next aparte bundels zijn).
 * Eén panelproces volstaat; met meerdere processen zien verbindingen alleen wat hun eigen proces publiceert
 * (de UI valt dan terug op polling voor de rest).
 */
import { ALL_PERMISSIONS, type Ctx, type Permission, type RealtimeEvent } from "@panel/api";
import { eq } from "drizzle-orm";
import { getDb, schema } from "../db";
import { isFullAdmin } from "../servers-data";

export type Need = "any" | Permission | "backup";
export type Scope = { kind: "all" } | { kind: "user"; userId: number } | { kind: "admins" } | { kind: "server"; uuid: string; need: Need };

export interface Subscriber {
  ctx: Ctx;
  send: (e: RealtimeEvent) => void;
}

interface Entry {
  sub: Subscriber;
  /** server-id → subuser-rechten van deze gebruiker, en wanneer opgehaald. */
  subPerms: { at: number; map: Map<number, Permission[]> } | null;
}

export const ACCESS_TTL_MS = 30_000;
const SERVERS_TTL_MS = 10_000;

interface State {
  entries: Set<Entry>;
  servers: { at: number; byUuid: Map<string, { id: number; ownerId: number }> } | null;
  listeners: Set<(count: number) => void>;
  inflight: Set<Promise<unknown>>;
}
const g = globalThis as unknown as { __panelRealtime?: State };
const st = (): State => (g.__panelRealtime ??= { entries: new Set(), servers: null, listeners: new Set(), inflight: new Set() });

export function subscriberCount(): number {
  return st().entries.size;
}

/** Wordt aangeroepen bij elke aan-/afmelding (de pomp start/stopt erop). */
export function onSubscribers(fn: (count: number) => void): () => void {
  st().listeners.add(fn);
  return () => st().listeners.delete(fn);
}

/** Meldt een verbinding aan; geeft de afmelder en een functie om de context te vervangen (na hercontrole sessie). */
export function subscribe(sub: Subscriber): { unsubscribe: () => void; setCtx: (ctx: Ctx) => void } {
  const s = st();
  const e: Entry = { sub, subPerms: null };
  s.entries.add(e);
  for (const l of s.listeners) l(s.entries.size);
  return {
    unsubscribe: () => {
      if (!s.entries.delete(e)) return;
      for (const l of s.listeners) l(s.entries.size);
    },
    setCtx: (ctx) => {
      e.sub.ctx = ctx;
      e.subPerms = null;
    },
  };
}

/** Na een wijziging van subusers, eigenaar of verwijderen: rechten opnieuw bepalen. */
export function invalidateAccess(_uuid?: string): void {
  const s = st();
  s.servers = null;
  for (const e of s.entries) e.subPerms = null;
}

async function serverIndex(): Promise<Map<string, { id: number; ownerId: number }>> {
  const s = st();
  if (s.servers && Date.now() - s.servers.at < SERVERS_TTL_MS) return s.servers.byUuid;
  const rows = await getDb().select({ id: schema.servers.id, uuid: schema.servers.uuid, ownerId: schema.servers.ownerId }).from(schema.servers);
  s.servers = { at: Date.now(), byUuid: new Map(rows.map((r) => [r.uuid, { id: r.id, ownerId: r.ownerId }])) };
  return s.servers.byUuid;
}

async function subuserPerms(e: Entry): Promise<Map<number, Permission[]>> {
  if (e.subPerms && Date.now() - e.subPerms.at < ACCESS_TTL_MS) return e.subPerms.map;
  const rows = await getDb().select({ serverId: schema.subusers.serverId, permissions: schema.subusers.permissions }).from(schema.subusers).where(eq(schema.subusers.userId, e.sub.ctx.session!.userId));
  const map = new Map(rows.map((r) => [r.serverId, (r.permissions ?? []).filter((p): p is Permission => (ALL_PERMISSIONS as readonly string[]).includes(p))]));
  e.subPerms = { at: Date.now(), map };
  return map;
}

/** Rechten van de verbinding op de server (null = geen toegang), zoals `accessFor` voor een sessie. */
async function permsFor(e: Entry, uuid: string): Promise<Permission[] | null> {
  const srv = (await serverIndex()).get(uuid);
  const session = e.sub.ctx.session;
  if (!srv || !session) return null;
  if (srv.ownerId === session.userId || isFullAdmin(e.sub.ctx)) return [...ALL_PERMISSIONS];
  return (await subuserPerms(e)).get(srv.id) ?? null;
}

/** Mag deze verbinding de gebeurtenis zien? */
export async function allowed(e: Entry, scope: Scope): Promise<boolean> {
  const session = e.sub.ctx.session;
  if (!session || session.blocked) return false;
  switch (scope.kind) {
    case "all":
      return true;
    case "user":
      return session.userId === scope.userId;
    case "admins":
      return isFullAdmin(e.sub.ctx);
    case "server": {
      const perms = await permsFor(e, scope.uuid);
      if (!perms) return false;
      if (scope.need === "any") return true;
      if (scope.need === "backup") return perms.includes("backup.create") || perms.includes("backup.restore");
      return perms.includes(scope.need);
    }
  }
}

/** Stuurt naar iedereen die het mag zien; wacht tot alles gefilterd is. Gooit nooit. */
export async function deliver(event: RealtimeEvent, scope: Scope): Promise<number> {
  let n = 0;
  await Promise.all(
    [...st().entries].map(async (e) => {
      try {
        if (await allowed(e, scope)) {
          e.sub.send(event);
          n++;
        }
      } catch {
        /* één kapotte verbinding mag de rest niet tegenhouden */
      }
    }),
  );
  return n;
}

/** Vuur-en-vergeet vanuit bronnen; zonder abonnees kost het niets. */
export function publish(event: RealtimeEvent, scope: Scope): void {
  const s = st();
  if (!s.entries.size) return;
  const p = deliver(event, scope);
  s.inflight.add(p);
  void p.finally(() => s.inflight.delete(p));
}

/** Alleen tests: wacht tot gepubliceerde gebeurtenissen afgeleverd zijn. */
export async function flushRealtime(): Promise<void> {
  while (st().inflight.size) await Promise.allSettled([...st().inflight]);
}

/** Alleen tests. */
export function resetRealtime(): void {
  g.__panelRealtime = undefined;
}
