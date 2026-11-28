/**
 * Client voor `/api/webmail/*` van de lokale daemon (IMAP/SMTP namens de mailbox, via de Dovecot-master-login).
 * Bearer node-token; het panel heeft `mailbox` al tegen de sessie gecontroleerd.
 *
 * TODO(webmail): de types hieronder zijn met de hand overgenomen uit WEBMAIL.md (snake_case). Na de merge van de
 * daemon-branch staan ze in packages/api/openapi.yaml (tag webmail); vervang ze dan door de gegenereerde types uit
 * `@panel/api` (DaemonSchemas["Webmail…"]) en verwijder dit blok.
 *
 * Fouten: netwerk/timeout/503/504 → DaemonUnreachableError; anders WebmailDaemonError (status + code). 502 is hier
 * GEEN onbereikbaar: de daemon gebruikt 502 voor `imap_error`/`smtp_error`.
 */
import { eq } from "drizzle-orm";
import { getDb, schema } from "../db";
import { DaemonUnreachableError } from "../daemon/client";
import { getEnv } from "../env";

// ---------- TODO(webmail): vervangen door gegenereerde types ----------

export interface DaemonWebmailAddress {
  name?: string | null;
  address: string;
}
export interface DaemonWebmailFolder {
  name: string;
  delimiter: string | null;
  special_use?: string | null;
  unseen: number;
  total: number;
}
export interface DaemonWebmailSummary {
  uid: number;
  folder: string;
  message_id?: string | null;
  in_reply_to?: string | null;
  references: string[] | null;
  subject: string;
  from: DaemonWebmailAddress | null;
  to: DaemonWebmailAddress[] | null;
  cc: DaemonWebmailAddress[] | null;
  date: string;
  size: number;
  flags: string[] | null;
  has_attachments: boolean;
  preview: string;
}
export interface DaemonWebmailAttachment {
  part: string;
  filename: string;
  content_type: string;
  size: number;
  content_id?: string | null;
}
export interface DaemonWebmailMessage extends DaemonWebmailSummary {
  html?: string | null;
  text?: string | null;
  attachments: DaemonWebmailAttachment[] | null;
  headers: { auth_results?: string | null; list_unsubscribe?: string | null; list_unsubscribe_post?: string | null; reply_to?: string | DaemonWebmailAddress[] | null } | null;
}
export interface DaemonWebmailCompose {
  mailbox: string;
  from: DaemonWebmailAddress;
  to: DaemonWebmailAddress[];
  cc: DaemonWebmailAddress[];
  bcc: DaemonWebmailAddress[];
  subject: string;
  html: string;
  text: string;
  in_reply_to?: string;
  references: string[];
  attachments: Array<{ filename: string; content_type: string; data_base64: string }>;
}
export interface DaemonWebmailVacation {
  enabled: boolean;
  subject: string;
  body: string;
  from_date?: string | null;
  to_date?: string | null;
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
    return this.json<void>("POST", "/api/webmail/folders/rename", { body: { mailbox, name, to } });
  }
  deleteFolder(mailbox: string, name: string) {
    return this.json<void>("DELETE", "/api/webmail/folders", { query: { mailbox, name } });
  }
  messages(mailbox: string, q: { folder: string; cursor?: string | null; limit: number; search?: string | null }) {
    return this.json<{ items: DaemonWebmailSummary[] | null; next_cursor?: string | null }>("GET", "/api/webmail/messages", { query: { mailbox, ...q }, timeoutMs: 30_000 });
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
    return this.json<{ message_id: string }>("POST", "/api/webmail/send", { body: { ...body, save_sent: true }, timeoutMs: 120_000 });
  }
  draft(body: DaemonWebmailCompose & { replace_uid?: number }) {
    return this.json<{ uid: number }>("POST", "/api/webmail/draft", { body, timeoutMs: 60_000 });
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
