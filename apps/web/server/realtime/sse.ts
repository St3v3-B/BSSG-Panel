/**
 * `GET /api/events`: het realtime-kanaal als Server-Sent Events (zie packages/api/realtime.ts).
 *
 * Waarom SSE en geen websocket: de stroom is eenrichtingsverkeer (acties blijven tRPC-mutaties), een Next-route-handler
 * kan streamen maar geen HTTP-upgrade doen, het is same-origin (sessiecookie, `connect-src 'self'` in de CSP volstaat),
 * Caddy flusht `text/event-stream` direct (geen buffering), en EventSource herverbindt zelf.
 *
 * Alleen sessiecookies (geen API-sleutels): het kanaal is voor de UI. Toegangsniveau `user` (TOTP afgerond, niet
 * geblokkeerd). Elke minuut wordt de sessie opnieuw gecontroleerd (uitgelogd, geblokkeerd, admin-schap); daarna
 * gelden de nieuwe rechten. Hooguit MAX_PER_USER verbindingen per gebruiker per proces.
 */
import { checkAccess, REALTIME_HEARTBEAT_MS, type Ctx, type RealtimeEvent } from "@panel/api";
import { apiKeyOf } from "../apikey";
import { createContext } from "../context";
import { sessionTokenFrom } from "../session";
import { subscribe } from "./bus";
import { ensurePump } from "./pump";

export const MAX_PER_USER = 12;
export const REVALIDATE_MS = 60_000;

const perUser = new Map<number, number>();
const g = globalThis as unknown as { __panelSsePerUser?: Map<number, number> };
const counts = () => (g.__panelSsePerUser ??= perUser);

const HEADERS = {
  "content-type": "text/event-stream; charset=utf-8",
  // no-transform: geen compressie/buffering door proxy's; X-Accel-Buffering voor nginx-achtige proxy's ervoor.
  "cache-control": "no-cache, no-store, no-transform",
  "x-accel-buffering": "no",
};

const plain = (status: number, text: string) => new Response(text, { status, headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" } });

/** Toegang zoals een `user`-procedure; null = goed, anders het antwoord. */
function denied(ctx: Ctx): Response | null {
  try {
    checkAccess("user", ctx);
    return null;
  } catch (e) {
    const code = (e as { code?: string }).code;
    return code === "UNAUTHORIZED" ? plain(401, "unauthorized") : plain(403, (e as Error).message || "forbidden");
  }
}

export interface StreamOpts {
  heartbeatMs?: number;
  revalidateMs?: number;
  /** Mock: geen bus, alleen hello/hartslag en af en toe stats.tick. */
  mock?: { ctx: Ctx; tickMs?: number };
}

const encoder = new TextEncoder();
const frame = (e: RealtimeEvent) => encoder.encode(`data: ${JSON.stringify(e)}\n\n`);

export async function eventsResponse(req: Request, opts: StreamOpts = {}): Promise<Response> {
  let ctx: Ctx;
  if (opts.mock) ctx = opts.mock.ctx;
  else {
    if (!sessionTokenFrom(req)) return plain(401, "unauthorized");
    try {
      ctx = await createContext(new Request(req.url, { headers: req.headers }), new Headers());
    } catch (e) {
      return (e as { code?: string }).code === "TOO_MANY_REQUESTS" ? plain(429, "rate limited") : plain(503, "unavailable");
    }
    // Ongeldig cookie + Bearer: createContext valt terug op een API-sleutel; die is hier niet toegestaan.
    if (apiKeyOf(ctx)) return plain(401, "unauthorized");
  }
  const no = denied(ctx);
  if (no) return no;
  const userId = ctx.session!.userId;
  const c = counts();
  if ((c.get(userId) ?? 0) >= MAX_PER_USER) return plain(429, "too many connections");
  c.set(userId, (c.get(userId) ?? 0) + 1);

  let closed = false;
  let cleanup = () => {};
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      const write = (chunk: Uint8Array) => {
        if (closed) return;
        try {
          controller.enqueue(chunk);
        } catch {
          close();
        }
      };
      const close = () => {
        if (closed) return;
        closed = true;
        cleanup();
        try {
          controller.close();
        } catch {
          /* al dicht */
        }
      };
      write(encoder.encode(`retry: 3000\n\n`));
      write(frame({ type: "hello", userId, at: Date.now() }));
      const timers: ReturnType<typeof setInterval>[] = [];
      timers.push(setInterval(() => write(encoder.encode(`: ping\n\n`)), opts.heartbeatMs ?? REALTIME_HEARTBEAT_MS));
      let unsubscribe = () => {};
      if (opts.mock) {
        timers.push(setInterval(() => write(frame({ type: "stats.tick" })), opts.mock.tickMs ?? 30_000));
      } else {
        ensurePump();
        const sub = subscribe({ ctx, send: (e) => write(frame(e)) });
        unsubscribe = sub.unsubscribe;
        timers.push(
          setInterval(() => {
            void createContext(new Request(req.url, { headers: req.headers }), new Headers())
              .then((fresh) => {
                if (denied(fresh) || apiKeyOf(fresh) || fresh.session?.userId !== userId) return close();
                sub.setCtx(fresh);
              })
              .catch(() => {});
          }, opts.revalidateMs ?? REVALIDATE_MS),
        );
      }
      for (const t of timers) t.unref?.();
      cleanup = () => {
        for (const t of timers) clearInterval(t);
        unsubscribe();
        const n = (c.get(userId) ?? 1) - 1;
        if (n > 0) c.set(userId, n);
        else c.delete(userId);
      };
      req.signal?.addEventListener("abort", close, { once: true });
      if (req.signal?.aborted) close();
    },
    cancel() {
      if (closed) return;
      closed = true;
      cleanup();
    },
  });
  return new Response(stream, { status: 200, headers: HEADERS });
}

/** Alleen tests. */
export function sseConnections(userId: number): number {
  return counts().get(userId) ?? 0;
}
