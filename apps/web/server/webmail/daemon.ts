/**
 * Client voor `/api/webmail/*` van de lokale daemon (IMAP/SMTP namens de mailbox, via de Dovecot-master-login).
 * Bearer node-token; het panel heeft `mailbox` al tegen de sessie gecontroleerd.

 * Types: gegenereerd uit packages/api/openapi.yaml (tag webmail).
 *
 * Fouten: netwerk/timeout/503/504 → DaemonUnreachableError; anders WebmailDaemonError (status + code). 502 is hier
 * GEEN onbereikbaar: de daemon gebruikt 502 voor `imap_error`/`smtp_error`.
 */
import { eq } from "drizzle-orm";
import { getDb, schema } from "../db";
import { DaemonUnreachableError } from "../daemon/client";
import { getEnv } from "../env";

import type {
  DaemonMessage,
  DaemonMessageSummary,
  DaemonWebmailAddress,
  DaemonWebmailAttachment,
  DaemonWebmailFolder,
  DaemonWebmailOutgoing,
  DaemonWebmailSendResult,
  DaemonWebmailVacation,
} from "@panel/api";

// Gegenereerde types uit packages/api/openapi.yaml (tag webmail), onder de namen die de rest van server/webmail gebruikt.
export type { DaemonWebmailAddress, DaemonWebmailAttachment, DaemonWebmailFolder, DaemonWebmailVacation };
export type DaemonWebmailSummary = DaemonMessageSummary;
export type DaemonWebmailMessage = DaemonMessage;
/** Wat het panel altijd volledig invult; strenger dan het gegenereerde DaemonWebmailOutgoing (waar het op past). */
export interface DaemonWebmailCompose {
  mailbox: string;
  from: { name?: string; address: string };
  to: Array<{ name?: string; address: string }>;
  cc: Array<{ name?: string; address: string }>;
  bcc: Array<{ name?: string; address: string }>;
  subject: string;
  html: string;
  text: string;
  in_reply_to?: string;
  references: string[];
  attachments: Array<{ filename: string; content_type: string; data_base64: string; content_id?: string }>;
}

// ---------- client ----------

export class WebmailDaemonError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) {
    super(message);
  }
}

type Method = "GET" | "POST" | "PUT" | "DELETE";

export class WebmailDaemonClient {
  constructor(readonly nodeId: number, private readonly baseUrl: string, private readonly token: string) {}

  /** Ruwe aanroep; geeft de Response (status 2xx) terug, gooit anders. */
  async fetch(method: Method, path: string, o: { query?: Record<string, string | number | undefined | null>; body?: unknown; timeoutMs?: number; signal?: AbortSignal } = {}): Promise<Response> {
    const q = new URLSearchParams();
    for (const [k, v] of Object.entries(o.query ?? {})) if (v !== undefined && v !== null) q.set(k, String(v));
    const url = `${this.baseUrl.replace(/\/+$/, "")}${path}${q.size ? `?${q}` : ""}`;
    const timeout = AbortSignal.timeout(o.timeoutMs ?? 20_000);
    let res: Response;
    try {
      res = await fetch(url, {
        method,
        headers: { authorization: `Bearer ${this.token}`, accept: "application/json", ...(o.body !== undefined ? { "content-type": "application/json" } : {}) },
        body: o.body !== undefined ? JSON.stringify(o.body) : undefined,
        signal: o.signal ? AbortSignal.any([timeout, o.signal]) : timeout,
        cache: "no-store",
      });
    } catch (e) {
      throw new DaemonUnreachableError(this.nodeId, e);
    }
    if (res.ok) return res;
    const text = await res.text().catch(() => "");
    let code = `http_${res.status}`;
    let message = text.slice(0, 300);
    try {
      const j = JSON.parse(text) as { error?: string; message?: string };
      if (j.error) code = j.error;
      if (j.message) message = j.message.slice(0, 300);
    } catch {
      /* geen JSON */
    }
    if (res.status === 503 || res.status === 504) throw new DaemonUnreachableError(this.nodeId, new Error(`${res.status} ${message}`));
    // Een gateway (Caddy) die de daemon niet bereikt geeft 502 zonder JSON van de daemon.
    if (res.status === 502 && code === "http_502") throw new DaemonUnreachableError(this.nodeId, new Error(`502 ${message}`));
    throw new WebmailDaemonError(res.status, code, message || code);
  }

  private async json<T>(method: Method, path: string, o: Parameters<WebmailDaemonClient["fetch"]>[2] = {}): Promise<T> {
    const res = await this.fetch(method, path, o);
    const text = await res.text().catch((e) => {
      throw new DaemonUnreachableError(this.nodeId, e);
    });
    return (text ? JSON.parse(text) : undefined) as T;
  }

  folders(mailbox: string) {
    return this.json<{ folders: DaemonWebmailFolder[] }>("GET", "/api/webmail/folders", { query: { mailbox } });
  }
  createFolder(mailbox: string, name: string) {
    return this.json<void>("POST", "/api/webmail/folders", { body: { mailbox, name } });
  }
  renameFolder(mailbox: string, name: string, to: string) {
    return this.json<void>("POST", "/api/webmail/folders/rename", { body: { mailbox, name, new_name: to } });
  }
  deleteFolder(mailbox: string, name: string) {
    return this.json<void>("DELETE", "/api/webmail/folders", { query: { mailbox, name } });
  }
  messages(mailbox: string, q: { folder: string; cursor?: string | null; limit: number; search?: string | null }) {
    return this.json<{ items: DaemonWebmailSummary[] | null; next_cursor?: string | number | null }>("GET", "/api/webmail/messages", { query: { mailbox, ...q }, timeoutMs: 30_000 });
  }
  message(mailbox: string, folder: string, uid: number) {
    return this.json<DaemonWebmailMessage>("GET", "/api/webmail/message", { query: { mailbox, folder, uid }, timeoutMs: 30_000 });
  }
  /** Bijlage als stream (Response met Content-Type/Content-Disposition van de daemon). */
  attachment(mailbox: string, folder: string, uid: number, part: string, signal?: AbortSignal) {
    return this.fetch("GET", "/api/webmail/attachment", { query: { mailbox, folder, uid, part }, timeoutMs: 120_000, signal });
  }
  flags(mailbox: string, folder: string, uids: number[], add: string[], remove: string[]) {
    return this.json<void>("POST", "/api/webmail/flags", { body: { mailbox, folder, uids, add, remove } });
  }
  move(mailbox: string, folder: string, uids: number[], to: string) {
    return this.json<void>("POST", "/api/webmail/move", { body: { mailbox, folder, uids, to }, timeoutMs: 60_000 });
  }
  expunge(mailbox: string, folder: string, uids: number[]) {
    return this.json<void>("POST", "/api/webmail/delete", { body: { mailbox, folder, uids }, timeoutMs: 60_000 });
  }
  send(body: DaemonWebmailCompose) {
    const out: DaemonWebmailOutgoing = { ...body, save_sent: true };
    return this.json<DaemonWebmailSendResult>("POST", "/api/webmail/send", { body: out, timeoutMs: 120_000 });
  }
  draft(body: DaemonWebmailCompose & { replace_uid?: number }) {
    const out: DaemonWebmailOutgoing = { ...body, save_sent: false };
    return this.json<{ uid: number }>("POST", "/api/webmail/draft", { body: out, timeoutMs: 60_000 });
  }
  learn(mailbox: string, folder: string, uids: number[], as: "spam" | "ham") {
    return this.json<void>("POST", "/api/webmail/learn", { body: { mailbox, folder, uids, as }, timeoutMs: 60_000 });
  }
  getVacation(mailbox: string) {
    return this.json<DaemonWebmailVacation>("GET", "/api/webmail/vacation", { query: { mailbox } });
  }
  putVacation(mailbox: string, v: DaemonWebmailVacation) {
    return this.json<void>("PUT", "/api/webmail/vacation", { query: { mailbox }, body: { mailbox, ...v } });
  }
  deleteVacation(mailbox: string) {
    return this.json<void>("DELETE", "/api/webmail/vacation", { query: { mailbox } });
  }
  quota(addresses: string[], timeoutMs = 3000) {
    return this.json<{ items: Array<{ address: string; used_bytes: number; limit_bytes: number }> }>("POST", "/api/mail/mailboxes/quota", { body: { addresses }, timeoutMs });
  }
}

/** De mailstack draait alleen op de lokale node: DAEMON_URL + NODE_TOKEN. */
export async function webmailDaemon(): Promise<WebmailDaemonClient> {
  const env = getEnv();
  const [n] = await getDb().select({ id: schema.nodes.id }).from(schema.nodes).where(eq(schema.nodes.isLocal, true));
  return new WebmailDaemonClient(n?.id ?? 0, env.DAEMON_URL, env.NODE_TOKEN);
}
