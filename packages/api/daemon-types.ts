/**
 * Types voor de daemon-API, gegenereerd uit openapi.yaml en panel-remote.yaml
 * (`pnpm --filter @panel/api gen`). De test controleert dat de .gen-bestanden actueel zijn.
 */
import type { components as D, paths as DP } from "./daemon-types.gen";
import type { components as R, paths as RP } from "./panel-remote-types.gen";

export type DaemonPaths = DP;
export type DaemonSchemas = D["schemas"];
export type RemotePaths = RP;
export type RemoteSchemas = R["schemas"];

export type DaemonServerSpec = D["schemas"]["ServerSpec"];
export type DaemonServerState = D["schemas"]["ServerState"];
export type DaemonStats = D["schemas"]["Stats"];
export type DaemonServerStats = D["schemas"]["ServerStats"];
export type DaemonSystemInfo = D["schemas"]["SystemInfo"];
export type DaemonHostCheckReport = D["schemas"]["HostCheckReport"];
export type DaemonRoute = D["schemas"]["Route"];
export type DaemonRouteWithStatus = D["schemas"]["RouteWithStatus"];
export type DaemonFileEntry = D["schemas"]["FileEntry"];
export type DaemonSearchResult = D["schemas"]["SearchResult"];
export type DaemonChmodRequest = D["schemas"]["ChmodRequest"];
export type DaemonMailCheckRequest = D["schemas"]["MailCheckRequest"];
export type DaemonMailCheckReport = D["schemas"]["MailCheckReport"];
export type DaemonMailCheck = D["schemas"]["MailCheck"];
export type DaemonMailStatus = D["schemas"]["MailStatus"];
export type DaemonMailQueueItem = D["schemas"]["MailQueueItem"];
export type DaemonMailQuotaItem = D["schemas"]["MailQuotaItem"];
export type DaemonMailAutoconfig = D["schemas"]["MailAutoconfig"];
export type DaemonMailDmarcBatch = D["schemas"]["MailDmarcBatch"];
export type DaemonMailDmarcReport = D["schemas"]["MailDmarcReport"];
export type DaemonMailDmarcRecord = D["schemas"]["MailDmarcRecord"];
export type DaemonMailQuarantineItem = D["schemas"]["MailQuarantineItem"];
export type DaemonMailQuarantine = D["schemas"]["MailQuarantine"];
export type DaemonMailMessagePreview = D["schemas"]["MailMessagePreview"];
export type DaemonMailQuarantinePruned = D["schemas"]["MailQuarantinePruned"];
export type DaemonMailAllowlist = D["schemas"]["MailAllowlist"];
export type DaemonMailEvent = D["schemas"]["MailEvent"];
export type DaemonMailEvents = D["schemas"]["MailEvents"];
export type DaemonMailTlsBatch = D["schemas"]["MailTlsBatch"];
export type DaemonMailTlsReport = D["schemas"]["MailTlsReport"];
export type DaemonMailLists = D["schemas"]["MailLists"];
export type DaemonMailboxAcl = D["schemas"]["MailboxAcl"];
export type DaemonMailFolders = D["schemas"]["MailFolders"];
export type DaemonMailImportRequest = D["schemas"]["MailImportRequest"];
export type DaemonMailBackupRequest = D["schemas"]["MailBackupRequest"];
export type DaemonMailRestoreRequest = D["schemas"]["MailRestoreRequest"];
export type DaemonMailJobStatus = D["schemas"]["MailJobStatus"];
export type DaemonPanelBackupRequest = D["schemas"]["PanelBackupRequest"];
export type DaemonPanelBackupJob = D["schemas"]["PanelBackupJob"];
export type DaemonMailDavStatus = D["schemas"]["MailDavStatus"];
export type DaemonMailRateLimits = D["schemas"]["MailRateLimits"];
export type DaemonMailPostscreen = D["schemas"]["MailPostscreen"];
export type DaemonMailRelay = D["schemas"]["MailRelay"];
export type DaemonMailRelayTestResult = D["schemas"]["MailRelayTestResult"];
export type DaemonWebmailFolder = D["schemas"]["WebmailFolder"];
export type DaemonWebmailAddress = D["schemas"]["WebmailAddress"];
export type DaemonMessageSummary = D["schemas"]["MessageSummary"];
export type DaemonMessageList = D["schemas"]["WebmailMessageList"];
export type DaemonMessage = D["schemas"]["Message"];
export type DaemonWebmailAttachment = D["schemas"]["WebmailAttachment"];
export type DaemonWebmailOutgoing = D["schemas"]["WebmailOutgoing"];
export type DaemonWebmailSendResult = D["schemas"]["WebmailSendResult"];
export type DaemonWebmailVacation = D["schemas"]["WebmailVacation"];
export type WsClientMessage = D["schemas"]["WsClientMessage"];
export type WsServerMessage = D["schemas"]["WsServerMessage"];

/** Claims in de browser-JWT (zie openapi.yaml, Authenticatie). */
export interface BrowserJwtClaims {
  iss: string;
  aud: string;
  sub: string;
  server_uuid: string;
  permissions: string[];
  /** Alleen bij download: het pad uit de URL moet hieraan gelijk zijn. */
  path?: string;
  /** Alleen bij upload: de map uit de URL moet hieraan gelijk zijn. */
  directory?: string;
  /** Alleen bij een archief-download (`/files/archive`): wat er ingepakt wordt. */
  archive?: { root: string; paths: string[]; format: "zip" | "tar.gz" };
  /** Alleen bij de webterminal (`/terminal`): "terminal". Andere tokens worden daar geweigerd. */
  purpose?: "terminal";
  jti: string;
  iat: number;
  exp: number;
}

/** Claims in de webmail-JWT voor `/api/webmail/ws` (zie openapi.yaml, Webmail-websocket). */
export interface WebmailJwtClaims {
  iss: string;
  aud: string;
  sub: string;
  purpose: "webmail";
  /** Lowercase mailadres van de ingelogde webmailgebruiker. */
  mailbox: string;
  jti: string;
  iat: number;
  exp: number;
}
