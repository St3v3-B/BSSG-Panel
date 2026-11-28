"use client";
/**
 * Live-verbinding met de daemon (wss://<node>/api/webmail/ws): token uit webmail.liveToken, eerste bericht
 * {"event":"auth","token"}, daarna platte gebeurtenissen (new_mail, flags, expunge, folder_counts, token_expired).
 * Token vernieuwen vóór expiresAt (opnieuw `auth` op dezelfde socket), reconnect met backoff.
 *
 * In mock-modus (NEXT_PUBLIC_PANEL_MOCK=1 of een socket-host op .test) bestaat de daemon niet: dan stuurt een
 * mock-transport af en toe een `new_mail` (en de mock-server heeft dat bericht dan ook).
 */
import { useEffect, useRef, useState } from "react";

export type LiveEvent =
  | { event: "new_mail"; folder: string; uid: number }
  | { event: "flags"; folder: string; uid: number; flags: string[] }
  | { event: "expunge"; folder: string; uid: number }
  | { event: "folder_counts"; folder: string; unseen: number; total: number }
  | { event: "token_expired" };

export interface LiveToken {
  token: string;
  socketUrl: string;
  expiresAt: Date;
}

export type LiveState = "connecting" | "live" | "offline";

export interface LiveTransport {
  close(): void;
}

export interface LiveOptions {
  getToken: () => Promise<LiveToken>;
  onEvent: (e: LiveEvent) => void;
  onState: (s: LiveState) => void;
  /** Mock: laat de server een nieuw bericht maken en geef het event terug (null = niets). */
  simulate?: () => Promise<LiveEvent | null>;
  /** Mock-interval (ms). */
  mockEveryMs?: number;
}

export const isMockSocket = (url: string) => {
  if (process.env.NEXT_PUBLIC_PANEL_MOCK === "1") return true;
  try {
    return new URL(url).hostname.endsWith(".test");
  } catch {
    return false;
  }
};

function parse(raw: unknown): LiveEvent | null {
  if (typeof raw !== "string") return null;
  try {
    const v = JSON.parse(raw) as { event?: unknown };
    return typeof v.event === "string" ? (v as LiveEvent) : null;
  } catch {
    return null;
  }
}

/** Echte socket met token-refresh en backoff. */
export function connectLive(opts: LiveOptions): LiveTransport {
  let ws: WebSocket | null = null;
  let closed = false;
  let attempt = 0;
  let refreshTimer: ReturnType<typeof setTimeout> | undefined;
  let retryTimer: ReturnType<typeof setTimeout> | undefined;
  let mockTimer: ReturnType<typeof setInterval> | undefined;

  const scheduleRefresh = (tok: LiveToken) => {
    clearTimeout(refreshTimer);
    const ms = Math.max(5_000, new Date(tok.expiresAt).getTime() - Date.now() - 60_000);
    refreshTimer = setTimeout(async () => {
      try {
        const next = await opts.getToken();
        if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ event: "auth", token: next.token }));
        scheduleRefresh(next);
      } catch {
        ws?.close();
      }
    }, ms);
  };

  const open = async () => {
    if (closed) return;
    opts.onState("connecting");
    let tok: LiveToken;
    try {
      tok = await opts.getToken();
    } catch {
      return retry();
    }
    if (closed) return;
    if (isMockSocket(tok.socketUrl)) {
      opts.onState("live");
      const every = opts.mockEveryMs ?? 45_000;
      mockTimer = setInterval(async () => {
        const e = await opts.simulate?.().catch(() => null);
        if (e && !closed) opts.onEvent(e);
      }, every);
      return;
    }
    try {
      ws = new WebSocket(tok.socketUrl);
    } catch {
      return retry();
    }
    ws.onopen = () => {
      attempt = 0;
      ws?.send(JSON.stringify({ event: "auth", token: tok.token }));
      opts.onState("live");
      scheduleRefresh(tok);
    };
    ws.onmessage = (m) => {
      const e = parse(m.data);
      if (!e) return;
      if (e.event === "token_expired") {
        ws?.close();
        return;
      }
      opts.onEvent(e);
    };
    ws.onclose = () => {
      clearTimeout(refreshTimer);
      ws = null;
      if (!closed) retry();
    };
    ws.onerror = () => ws?.close();
  };

  const retry = () => {
    if (closed) return;
    opts.onState("offline");
    const ms = Math.min(30_000, 1000 * 2 ** attempt++) + Math.random() * 500;
    retryTimer = setTimeout(open, ms);
  };

  void open();
  return {
    close() {
      closed = true;
      clearTimeout(refreshTimer);
      clearTimeout(retryTimer);
      clearInterval(mockTimer);
      ws?.close();
    },
  };
}

/** React-hook rond connectLive. */
export function useLive(opts: Omit<LiveOptions, "onState"> & { enabled: boolean }): LiveState {
  const [state, setState] = useState<LiveState>("connecting");
  const ref = useRef(opts);
  ref.current = opts;
  useEffect(() => {
    if (!opts.enabled) return;
    const tr = connectLive({
      getToken: () => ref.current.getToken(),
      onEvent: (e) => ref.current.onEvent(e),
      onState: setState,
      simulate: () => ref.current.simulate?.() ?? Promise.resolve(null),
      mockEveryMs: ref.current.mockEveryMs,
    });
    return () => tr.close();
  }, [opts.enabled]);
  return state;
}
