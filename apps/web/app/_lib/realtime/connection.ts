/**
 * Verbinding met het realtime-kanaal van het panel (`GET /api/events`, Server-Sent Events; zie packages/api/realtime.ts).
 *
 * - EventSource herverbindt zelf na een afgebroken stroom (`retry: 3000` van de server). Sluit de server af met een
 *   foutstatus (401 na uitloggen, 429, 503) of is de bron dicht, dan verbinden we zelf opnieuw met exponentiële
 *   backoff (1 s … 60 s, met wat spreiding).
 * - Tussen een fout en de volgende `hello` is de staat `offline`: de UI pollt dan zoals vroeger (fallback).
 * - Een `hello` na een onderbreking betekent dat er gebeurtenissen gemist kunnen zijn: `onResync`.
 */
import { parseRealtime, REALTIME_PATH, type RealtimeEvent } from "@panel/api/realtime";

export type LiveState = "connecting" | "live" | "offline";

/** Het deel van EventSource dat we gebruiken (testbaar met een nep-bron). */
export interface SourceLike {
  readonly readyState: number;
  onopen: ((this: never, ev: Event) => unknown) | null;
  onmessage: ((this: never, ev: MessageEvent) => unknown) | null;
  onerror: ((this: never, ev: Event) => unknown) | null;
  close(): void;
}

export interface RealtimeOptions {
  url?: string;
  onEvent: (e: RealtimeEvent) => void;
  onState: (s: LiveState) => void;
  /** Na herverbinden (niet bij de eerste verbinding). */
  onResync?: () => void;
  createSource?: (url: string) => SourceLike;
  /** Backoff-grenzen (ms). */
  minDelayMs?: number;
  maxDelayMs?: number;
  random?: () => number;
}

const CLOSED = 2;

export function backoffDelay(attempt: number, min = 1000, max = 60_000, random = Math.random): number {
  const base = Math.min(max, min * 2 ** Math.min(attempt, 16));
  return Math.round(base * (0.8 + 0.4 * random()));
}

export function connectRealtime(opts: RealtimeOptions): { close: () => void } {
  const url = opts.url ?? REALTIME_PATH;
  const make = opts.createSource ?? ((u: string) => new EventSource(u, { withCredentials: true }) as unknown as SourceLike);
  let src: SourceLike | null = null;
  let closed = false;
  let attempt = 0;
  let everLive = false;
  let missed = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let state: LiveState | null = null;
  const set = (s: LiveState) => {
    if (s === state) return;
    state = s;
    opts.onState(s);
  };

  const open = () => {
    if (closed) return;
    set(everLive ? "offline" : "connecting");
    try {
      src = make(url);
    } catch {
      set("offline");
      return schedule();
    }
    src.onmessage = (ev) => {
      const e = parseRealtime(ev.data);
      if (!e) return;
      if (e.type === "hello") {
        attempt = 0;
        set("live");
        if (everLive && missed) opts.onResync?.();
        everLive = true;
        missed = false;
      }
      opts.onEvent(e);
    };
    src.onerror = () => {
      if (closed) return;
      missed = true;
      set("offline");
      // Dicht (foutstatus, verkeerd content-type): zelf opnieuw met backoff. Anders herverbindt EventSource zelf.
      if (src && src.readyState === CLOSED) {
        src.close();
        src = null;
        schedule();
      }
    };
  };

  const schedule = () => {
    if (closed) return;
    clearTimeout(timer);
    timer = setTimeout(open, backoffDelay(attempt++, opts.minDelayMs, opts.maxDelayMs, opts.random));
  };

  if (typeof EventSource === "undefined" && !opts.createSource) set("offline");
  else open();

  return {
    close: () => {
      closed = true;
      clearTimeout(timer);
      src?.close();
      src = null;
    },
  };
}
