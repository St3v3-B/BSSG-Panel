/**
 * Client voor `/api/mail/*` van de lokale daemon (zie INTERFACE van de mailmodule). Gebruikt de gewone
 * daemon-fetchlaag (DaemonClient: Bearer node-token, timeouts, DaemonUnreachableError/DaemonHttpError).

 * Types komen uit packages/api/openapi.yaml (gegenereerd).
 */
import { eq } from "drizzle-orm";
import { getDb, schema } from "../db";
import { DaemonClient } from "../daemon";
import { getEnv } from "../env";

export type {
  DaemonMailCheck,
  DaemonMailCheckReport,
  DaemonMailCheckRequest,
  DaemonMailQueueItem,
  DaemonMailQuotaItem,
  DaemonMailStatus,
} from "@panel/api";
import type {
  DaemonMailBackupRequest,
  DaemonMailCheckReport,
  DaemonMailCheckRequest,
  DaemonMailDavStatus,
  DaemonMailFolders,
  DaemonMailImportRequest,
  DaemonMailJobStatus,
  DaemonMailLists,
  DaemonMailQueueItem,
  DaemonMailQuotaItem,
  DaemonMailRestoreRequest,
  DaemonMailStatus,
  DaemonMailTlsBatch,
  DaemonSchemas,
  DaemonMailboxAcl,
} from "@panel/api";

/** Soort achtergrondtaak bij de daemon (pad `/api/mail/<soort>/<id>`). */
export type MailJobKind = "imports" | "backups" | "restores" | "verifies";

// ---------- client ----------

export class MailDaemonClient extends DaemonClient {
  mailChecks(body: DaemonMailCheckRequest) {
    return this.request<DaemonMailCheckReport>("POST", "/api/mail/checks", body, 40_000);
  }
  mailStatus(timeoutMs = 5000) {
    return this.request<DaemonMailStatus>("GET", "/api/mail/status", undefined, timeoutMs);
  }
  mailEnable() {
    return this.request<void>("POST", "/api/mail/enable", undefined, 180_000);
  }
  mailDisable() {
    return this.request<void>("POST", "/api/mail/disable", undefined, 120_000);
  }
  mailReload() {
    return this.request<void>("POST", "/api/mail/reload", undefined, 60_000);
  }
  putDkim(domain: string, body: { selector: string; private_key_pem: string }) {
    return this.request<void>("PUT", `/api/mail/dkim/${encodeURIComponent(domain)}`, body, 30_000);
  }
  deleteDkim(domain: string) {
    return this.request<void>("DELETE", `/api/mail/dkim/${encodeURIComponent(domain)}`, undefined, 30_000);
  }
  mailQueue() {
    return this.request<{ items: DaemonMailQueueItem[] }>("GET", "/api/mail/queue", undefined, 15_000);
  }
  flushQueue() {
    return this.request<void>("POST", "/api/mail/queue/flush", undefined, 30_000);
  }
  deleteQueueItem(queueId: string) {
    return this.request<void>("DELETE", `/api/mail/queue/${encodeURIComponent(queueId)}`, undefined, 15_000);
  }
  mailboxQuota(addresses: string[], timeoutMs = 5000) {
    return this.request<{ items: DaemonMailQuotaItem[] }>("POST", "/api/mail/mailboxes/quota", { addresses }, timeoutMs);
  }
  /** Set maildomeinen met autoconfig-/autodiscover-routes (en mta-sts.<domein> voor `mta_sts`) vervangen (zie mail/autoconfig.ts). */
  putMailAutoconfig(body: { domains: string[]; mta_sts?: string[] }) {
    return this.request<void>("PUT", "/api/mail/autoconfig", body, 30_000);
  }
  getMailAutoconfig() {
    return this.request<{ domains: string[]; mta_sts?: string[] }>("GET", "/api/mail/autoconfig", undefined, 10_000);
  }
  tlsReports(limit = 20) {
    return this.request<DaemonMailTlsBatch>("GET", `/api/mail/tlsrpt/reports?limit=${limit}`, undefined, 60_000);
  }
  ackTlsReports(ids: string[]) {
    return this.request<void>("POST", "/api/mail/tlsrpt/reports/ack", { ids }, 30_000);
  }
  putLists(body: DaemonMailLists) {
    return this.request<void>("PUT", "/api/mail/lists", body, 30_000);
  }
  putMailboxAcl(address: string, body: DaemonMailboxAcl) {
    return this.request<void>("PUT", `/api/mail/mailboxes/${encodeURIComponent(address)}/acl`, body, 120_000);
  }
  mailboxFolders(address: string) {
    return this.request<DaemonMailFolders>("GET", `/api/mail/mailboxes/${encodeURIComponent(address)}/folders`, undefined, 15_000);
  }
  startImport(id: number, body: DaemonMailImportRequest) {
    return this.request<void>("PUT", `/api/mail/imports/${id}`, body, 30_000);
  }
  startMailBackup(id: number, body: DaemonMailBackupRequest) {
    return this.request<void>("PUT", `/api/mail/backups/${id}`, body, 30_000);
  }
  startMailRestore(id: number, body: DaemonMailRestoreRequest) {
    return this.request<void>("PUT", `/api/mail/restores/${id}`, body, 30_000);
  }
  /** Hersteltest van een mailbox-object (id = backup-item); resultaat in `verify` van mailJob("verifies", id). */
  startMailVerify(id: number, body: DaemonSchemas["MailVerifyRequest"]) {
    return this.request<void>("PUT", `/api/mail/verifies/${id}`, body, 30_000);
  }
  mailJob(kind: MailJobKind, id: number) {
    return this.request<DaemonMailJobStatus>("GET", `/api/mail/${kind}/${id}`, undefined, 10_000);
  }
  cancelMailJob(kind: MailJobKind, id: number) {
    return this.request<void>("DELETE", `/api/mail/${kind}/${id}`, undefined, 10_000);
  }
  davStatus() {
    return this.request<DaemonMailDavStatus>("GET", "/api/mail/dav", undefined, 10_000);
  }
  setDav(enabled: boolean) {
    return this.request<DaemonMailDavStatus>("POST", "/api/mail/dav", { enabled }, 600_000);
  }
  deleteMailboxData(address: string) {
    return this.request<void>("DELETE", `/api/mail/mailboxes/${encodeURIComponent(address)}/data`, undefined, 60_000);
  }
}

/** De mailstack draait alleen op de lokale node: DAEMON_URL + NODE_TOKEN. */
export async function mailDaemon(): Promise<MailDaemonClient> {
  const env = getEnv();
  const [n] = await getDb().select({ id: schema.nodes.id }).from(schema.nodes).where(eq(schema.nodes.isLocal, true));
  return new MailDaemonClient({ nodeId: n?.id ?? 0, baseUrl: env.DAEMON_URL, token: env.NODE_TOKEN });
}
