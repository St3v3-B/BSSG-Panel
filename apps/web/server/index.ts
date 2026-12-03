/**
 * Ingang van de echte backend. Eigenaar: panel-api.
 * Procedures die nog niet aan de beurt zijn (latere fases) blijven NOT_IMPLEMENTED.
 */
import { notImplemented, type Implementation } from "@panel/api";
import { admin } from "./routers/admin";
import { accountsAuth } from "./invite-auth";
import { apps } from "./routers/apps";
import { backupSecurity, backups, s3Targets } from "./routers/backups";
import { panelBackups } from "./routers/panel-backups";
import { schedules } from "./routers/schedules";
import { siteSettings } from "./routers/site-settings";
import { deploy } from "./routers/deploy";
import { account, auth } from "./routers/auth";
import { tourAccount } from "./routers/tours";
import { credentials } from "./routers/credentials";
import { databaseHosts, databases } from "./routers/databases";
import { dnsProviders } from "./routers/dns-providers";
import { dnsRouter, dnsServerRouter } from "./dns/router";
import { domains } from "./routers/domains";
import { nodeMutations } from "./routers/nodes";
import { nodeDns } from "./routers/nodes-dns";
import { problemServers } from "./routers/problems";
import { upnpNodes } from "./routers/nodes-upnp";
import { portCheckNodes, portCheckServers } from "./routers/port-check";
import { content } from "./routers/content";
import { files } from "./routers/files";
import { network } from "./routers/network";
import { bedrock } from "./bedrock";
import { players } from "./players";
import { playerActivity } from "./player-activity";
import { quotaAccount, quotaAdmin, quotaServers } from "./routers/quotas";
import { notificationsAccount, notificationsAdmin, notificationsServer } from "./routers/notifications";
import { inbox, notifyAccount, smtpAdmin, verifyEmail } from "./routers/notify-center";
import { statusPages } from "./routers/status-pages";
import { servers } from "./routers/servers";
import { stats } from "./routers/stats";
import { subusers } from "./routers/subusers";
import { invites } from "./sharing";
import { billing, billingAdmin } from "./billing/router";
import { cloneProcedures } from "./clone";
import { publishProcedures } from "./publish";
import { alarmAdmin, alarmProcedures } from "./alarms";
import { maintenance } from "./routers/maintenance";
import { importer } from "./importer/router";
import { mail, myMail } from "./mail/router";
import { mailDmarc, myMailDmarc } from "./mail/dmarc";
import { mailTlsRpt, myMailTlsRpt } from "./mail/tlsrpt";
import { mailImports, myMailImports } from "./mail/imports";
import { mailBackups as mailBoxBackups, myMailBackups } from "./mail/backups";
import { mailDav } from "./mail/dav";
import { passwordLoginAccount, passwordLoginAdmin, passwordLoginAuth } from "./password-login";
import { passkeyAccount, passkeyAdmin, passkeyAuth } from "./passkeys";
import { loginMethodsAccount } from "./login-methods";
import { withGuards } from "./setup/guard";
import { setup, setupSettings } from "./setup/router";
import { search } from "./routers/search";
import { invalidateAccess } from "./realtime/bus";
import { pushAccount, usage, usageAdmin } from "./routers/usage-push";
import { bluemap } from "./bluemap";
import { curseforgeSettings } from "./curseforge-settings";
import { restarts } from "./routers/restarts";
import { setProcedureObserver } from "@panel/api";
import { randomBytes } from "node:crypto";
import { logActivity } from "./activity";
import { sha256 } from "./lib/crypto";
import { errorsAdmin, reportErrorLater } from "./observability/errors";
import { monitoringAdmin } from "./observability/monitoring";
import { isServerError, observeProcedure } from "./observability/registry";
import { uptimeProcedures } from "./observability/uptime";
import { systemStatusAdmin } from "./system-status/router";

export { createContext } from "./context";

// Metrics per procedure en 5xx naar het foutenoverzicht (observability/). Het pad is begrensd (contract).
setProcedureObserver(({ path, ms, error }) => {
  observeProcedure(path, ms, error?.code ?? null);
  if (error && isServerError(error.code)) reportErrorLater({ source: "panel_5xx", kind: path, message: error.message || error.code, link: "/admin/errors" });
});

const monitoring = monitoringAdmin({
  logActivity: (o) => logActivity(o),
  newToken: () => {
    const token = `pm_${randomBytes(24).toString("base64url")}`;
    return { token, hash: sha256(token) };
  },
});

type Tree = { [k: string]: Tree | ((...a: never[]) => unknown) };

function merge(base: Tree, over: Tree): Tree {
  const out: Tree = { ...base };
  for (const [k, v] of Object.entries(over)) {
    const b = base[k];
    out[k] = typeof v === "function" || typeof b === "function" || !b ? v : merge(b, v);
  }
  return out;
}

/** Na wijzigingen in wie bij een server mag: rechten van realtime-verbindingen opnieuw bepalen. */
function afterAccessChange<T extends Record<string, unknown>>(procs: T, names: string[]): T {
  const out: Record<string, unknown> = { ...procs };
  for (const n of names) {
    const fn = procs[n] as ((o: unknown) => unknown) | undefined;
    if (typeof fn === "function") out[n] = async (o: unknown) => {
      const r = await fn(o);
      invalidateAccess();
      return r;
    };
  }
  return out as T;
}

const phase1 = { uptime: uptimeProcedures, setup, mail: { ...mail, dmarc: mailDmarc, tlsrpt: mailTlsRpt, imports: mailImports, backups: mailBoxBackups, dav: mailDav }, myMail: { ...myMail, dmarc: myMailDmarc, tlsrpt: myMailTlsRpt, imports: myMailImports, backups: myMailBackups }, deploy, publish: publishProcedures, billing, inbox, statusPages, apps, auth: { ...auth, verifyEmail, ...passwordLoginAuth, ...passkeyAuth, ...accountsAuth }, backups, schedules, restarts, bluemap, siteSettings, account: { ...account, ...tourAccount, ...credentials, ...quotaAccount, ...notificationsAccount, ...notifyAccount, ...passwordLoginAccount, ...loginMethodsAccount, passkeys: passkeyAccount, push: pushAccount }, search, usage, servers: { ...servers, ...stats, ...network, ...bedrock, ...quotaServers, ...notificationsServer, ...cloneProcedures, ...alarmProcedures, ...portCheckServers, ...problemServers }, files, content, players, playerActivity, subusers: afterAccessChange(subusers, ["invite", "update", "remove"]), invites, domains, dns: dnsRouter, databases, admin: { ...admin, ...billingAdmin, servers: afterAccessChange(admin.servers, ["updateOwner", "delete"]), alarms: alarmAdmin, usage: usageAdmin, notifications: notificationsAdmin, smtp: smtpAdmin, users: { ...admin.users, ...quotaAdmin.users, ...passwordLoginAdmin, ...passkeyAdmin }, quotas: quotaAdmin.quotas, nodes: { ...admin.nodes, ...nodeMutations, ...nodeDns, ...portCheckNodes, ...upnpNodes }, maintenance, importer, databaseHosts, dnsProviders, dnsServer: dnsServerRouter, s3Targets, monitoring, systemStatus: systemStatusAdmin, errors: errorsAdmin, backupSecurity, panelBackups, settings: { ...admin.settings, ...setupSettings, ...curseforgeSettings } } };

/** Paden die echt geïmplementeerd zijn (de rest is NOT_IMPLEMENTED). */
export function implementedPaths(tree: Tree = phase1 as unknown as Tree, prefix = ""): string[] {
  return Object.entries(tree).flatMap(([k, v]) => (typeof v === "function" ? [`${prefix}${k}`] : implementedPaths(v, `${prefix}${k}.`)));
}

/** Elke procedure loopt eerst door de centrale poort: setup-modus en functies aan/uit (server/setup/guard.ts). */
export const implementation: Implementation = withGuards(merge(notImplemented() as unknown as Tree, phase1 as unknown as Tree) as unknown as Implementation);
