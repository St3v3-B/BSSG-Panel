/**
 * Realtime-bus van het panel: bronnen (node-monitor, meldingen, meetronde, updates, backups) publiceren een
 * gebeurtenis met een **bereik**; de bus stuurt hem alleen naar abonnees (SSE-verbindingen, ./sse.ts) die hem mogen
 * zien. De rechten zijn dezelfde als in de tRPC-procedures (`accessFor`): eigenaar, subuser met het recht, of
 * volledige admin (TOTP geverifieerd). Rechten per (verbinding, server) worden ACCESS_TTL_MS onthouden; wijzigingen
 * aan subusers/eigenaar wissen die cache meteen (`invalidateAccess`).
 *
 * In het geheugen van dit proces (globalThis: instrumentation en route handlers kunnen in Next aparte bundels zijn).
 * Eén panelproces volstaat; met meerdere processen zien verbindingen alleen wat hun eigen proces publiceert
 * (de UI valt dan terug op polling voor de rest).
 */
import type { Ctx, Permission, RealtimeEvent } from "@panel/api";
import { accessFor, fetchServerByUuid, isFullAdmin, type ServerBundle } from "../servers-data";

export type Need = "any" | Permission | "backup";
export type Scope = { kind: "all" } | { kind: "user"; userId: number } | { kind: "admins" } | { kind: "server"; uuid: string; need: Need };

export interface Subscriber {
  ctx: Ctx;
  send: (e: RealtimeEvent) => void;
}

interface Entry {
  sub: Subscriber;
  /** uuid → rechten (null = geen toegang) en wanneer bepaald. */
  access: Map<string, { perms: Permission[] | null; at: number }>;
}

export const ACCESS_TTL_MS = 30_000;
const BUNDLE_TTL_MS = 10_000;

interface State {
  entries: Set<Entry>;
  bundles: Map<string, { b: ServerBundle | null; at: number }>;
  listeners: Set<(count: number) => void>;
  inflight: Set<Promise<unknown>>;
}
const g = globalThis as unknown as { __panelRealtime?: State };
const st = (): State => (g.__panelRealtime ??= { entries: new Set(), bundles: new Map(), listeners: new Set(), inflight: new Set() });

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
  const e: Entry = { sub, access: new Map() };
  s.entries.add(e);
  for (const l of s.listeners) l(s.entries.size);
  return {
    unsubscribe: () => {
      if (!s.entries.delete(e)) return;
      for (const l of s.listeners) l(s.entries.size);
    },
    setCtx: (ctx) => {
      e.sub.ctx = ctx;
      e.access.clear();
    },
  };
}

/** Na een wijziging van subusers, eigenaar of verwijderen: rechten opnieuw bepalen (alle servers als `uuid` ontbreekt). */
export function invalidateAccess(uuid?: string): void {
  const s = st();
  if (uuid) s.bundles.delete(uuid);
  else s.bundles.clear();
  for (const e of s.entries) {
    if (uuid) e.access.delete(uuid);
    else e.access.clear();
  }
}

async function bundleOf(uuid: string): Promise<ServerBundle | null> {
  const s = st();
  const c = s.bundles.get(uuid);
  if (c && Date.now() - c.at < BUNDLE_TTL_MS) return c.b;
  const b = await fetchServerByUuid(uuid).catch(() => null);
  s.bundles.set(uuid, { b, at: Date.now() });
  if (s.bundles.size > 5000) s.bundles.delete(s.bundles.keys().next().value!);
  return b;
}

async function permsFor(e: Entry, uuid: string): Promise<Permission[] | null> {
  const c = e.access.get(uuid);
  if (c && Date.now() - c.at < ACCESS_TTL_MS) return c.perms;
  const b = await bundleOf(uuid);
  let perms: Permission[] | null = null;
  if (b && e.sub.ctx.session) {
    const a = await accessFor(e.sub.ctx, b).catch(() => null);
    if (a && (a.canManage || a.isSubuser)) perms = a.permissions;
  }
  e.access.set(uuid, { perms, at: Date.now() });
  return perms;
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
