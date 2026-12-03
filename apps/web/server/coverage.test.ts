import { buildRouter, procedurePaths } from "@panel/api";
import { describe, expect, it } from "vitest";
import { implementation, implementedPaths } from "./index";

/** Fase 1 volgens apps/web/server/CLAUDE.md. */
/** Systeemstatus (check-registry + checklist na installatie). */
export const SYSTEM_STATUS = ["admin.systemStatus.list", "admin.systemStatus.run", "admin.systemStatus.ignore", "admin.systemStatus.fix", "admin.systemStatus.checklist", "admin.systemStatus.dismissChecklist"];

export const PHASE1 = [
  "auth.me", "auth.branding", "auth.discordLoginUrl", "auth.verifyTotp", "auth.logout",
  "account.get", "account.totpSetup", "account.totpEnable", "account.totpDisable",
  "servers.list", "servers.get", "servers.stats", "servers.power", "servers.sendCommand", "servers.consoleToken",
  "servers.rename", "servers.updateVariables", "servers.reinstall", "servers.activity", "servers.updateSleep",
  "servers.updateImagePolicy", "servers.updateImageNow", "admin.imageUpdates.list", "admin.imageUpdates.checkNow",
  "admin.dashboard",
  "admin.servers.list", "admin.servers.create", "admin.servers.updateLimits", "admin.servers.updateOwner", "admin.servers.updateAllocations", "admin.servers.delete", "admin.servers.transfer", "admin.servers.transferStatus",
  "admin.nodes.list", "admin.nodes.get",
  "admin.allocations.list", "admin.allocations.create", "admin.allocations.delete",
  "admin.users.list", "admin.users.get", "admin.users.create", "admin.users.setBlocked", "admin.users.resetTotp",
  "admin.admins.list", "admin.admins.add", "admin.admins.remove",
  "admin.templates.list", "admin.templates.get", "admin.templates.validate", "admin.templates.fromEgg",
  "admin.activity.search",
  "admin.settings.get",
];

/** Fase 2. */
export const PHASE2 = [
  "account.apiKeys", "account.createApiKey", "account.revokeApiKey", "account.setSftpPassword",
  "files.list", "files.read", "files.write", "files.mkdir", "files.rename", "files.delete", "files.compress", "files.decompress",
  "files.uploadUrl", "files.downloadUrl", "files.sftpDetails", "files.search", "files.chmod", "files.move", "files.archiveUrl",
  "admin.nodes.create", "admin.nodes.update", "admin.nodes.delete", "admin.nodes.regenerateToken",
  "subusers.list", "subusers.invite", "subusers.update", "subusers.remove",
];

/** Fase 3. */
export const PHASE3 = [
  "domains.list", "domains.add", "domains.update", "domains.remove", "domains.check", "domains.lastCheck", "domains.target", "domains.applyDns", "domains.verify", "domains.verificationValue",
  "admin.dnsProviders.list", "admin.dnsProviders.create", "admin.dnsProviders.delete", "admin.dnsProviders.refreshZones",
  "databases.list", "databases.create", "databases.resetPassword", "databases.delete", "databases.phpMyAdminInfo", "databases.phpMyAdminUrl",
  "admin.databaseHosts.list", "admin.databaseHosts.create", "admin.databaseHosts.update", "admin.databaseHosts.delete", "admin.databaseHosts.test",
];

/** One-click apps. */
export const UPDATES = ["admin.updates.status", "admin.updates.start", "admin.updates.setEnabled", "admin.updates.summary", "admin.updates.nodes", "admin.updates.updateNode", "admin.updates.updateAllNodes", "admin.updates.setNodeSettings"];

/** Git-deploy voor websites. */
export const DEPLOY = ["deploy.config", "deploy.configure", "deploy.disconnect", "deploy.generateKey", "deploy.scanHostKey", "deploy.trustHostKey", "deploy.rotateWebhookSecret", "deploy.start", "deploy.cancel", "deploy.list", "deploy.get"];

export const APPS = ["apps.catalog", "apps.check", "apps.install", "apps.job", "apps.jobs"];

/** Website-instellingen (PHP). */
export const SITE_SETTINGS = ["siteSettings.php", "siteSettings.updatePhp"];

/** Incrementele backups (restic). */
export const INCREMENTAL_BACKUPS = ["backups.settings", "backups.updateSettings", "backups.browse", "backups.restoreFiles"];

/** Versleuteling, herstelsleutel en hersteltests van backups. */
export const BACKUP_SECURITY = ["admin.backupSecurity.get", "admin.backupSecurity.update", "admin.backupSecurity.createRecoveryKey", "admin.backupSecurity.verifyNow", "admin.backupSecurity.rotateKey", "admin.backupSecurity.deleteKey"];

/** Fase 4: backups, schema's en S3-doelen. */
export const PHASE4 = [
  "backups.list", "backups.create", "backups.restore", "backups.delete", "backups.downloadUrl", "backups.progress", "backups.cancel",
  "schedules.list", "schedules.create", "schedules.update", "schedules.delete", "schedules.runNow",
  "admin.s3Targets.list", "admin.s3Targets.create", "admin.s3Targets.update", "admin.s3Targets.delete", "admin.s3Targets.test",
];

/** Auth-hardening: noodlogin, herstelcodes, sessies. */
export const AUTH_HARDENING = [
  "auth.emergencyLogin", "account.recoveryCodesStatus", "account.regenerateRecoveryCodes",
  "account.sessions", "account.revokeSession", "account.revokeOtherSessions", "admin.users.revokeSessions",
  "auth.passwordLogin", "account.passwordLogin", "account.setPasswordLogin", "account.disablePasswordLogin",
  "admin.users.getPasswordLogin", "admin.users.setPasswordLogin", "admin.users.disablePasswordLogin",
  "auth.passkeyLoginOptions", "auth.passkeyLogin", "auth.passkeyVerifyOptions", "auth.passkeyVerify",
  "account.passkeys.list", "account.passkeys.registerOptions", "account.passkeys.register", "account.passkeys.rename", "account.passkeys.delete",
  "admin.users.passkeys", "admin.users.deletePasskeys",
  // Accounts aanmaken (Beheer › Gebruikers › Nieuwe gebruiker), uitnodigingen, tijdelijk wachtwoord, admin-rol.
  "admin.users.createAccount", "admin.users.setAdmin", "admin.users.invite", "admin.users.revokeInvite", "admin.users.temporaryPassword",
  "auth.inviteInfo", "auth.inviteTotpSetup", "auth.acceptInvite", "auth.changeRequiredPassword",
  // Inlogmethoden koppelen (Discord aan een bestaand account, de vraag na het inloggen).
  "account.loginMethods", "account.discordLinkUrl", "account.unlinkDiscord", "account.dismissLoginPrompt",
];

/** Admin-beheer (opschorten, template wisselen, instellingen). */
export const ADMIN2 = ["admin.servers.setSuspended", "admin.servers.changeTemplate", "admin.settings.update", "admin.servers.setDomainsAllowed", "admin.templates.create", "admin.templates.update", "admin.templates.delete", "servers.networkCandidates", "servers.updateNetwork", "servers.bedrock", "servers.setBedrock"];

/** Minecraft-inhoud: plugins, mods, modpacks, versiekiezer. */
export const CONTENT = ["content.info", "content.search", "content.resolve", "content.install", "content.list", "content.checkUpdates", "content.update", "content.uninstall", "content.importModpack", "content.versionOptions", "content.templateVersions", "content.searchModpacks"];
/** Minecraft-spelers: online, whitelist, ops, bans. */
export const PLAYERS = ["players.info", "players.online", "players.manage"];
/** Speleractiviteit: tijdlijn, spelers, piekuren, huidige sessies. */
export const PLAYER_ACTIVITY = ["playerActivity.timeline", "playerActivity.players", "playerActivity.heatmap", "playerActivity.current"];
/** Quota's per gebruiker. */
export const NOTIFY = ["account.webhook", "account.setWebhook", "account.testWebhook", "servers.notifications", "servers.updateNotifications", "servers.testWebhook", "admin.notifications.get", "admin.notifications.set", "admin.notifications.test"];
/** Meldingssysteem (inbox, e-mail, voorkeuren, SMTP) en openbare statuspagina's. */
export const NOTIFY2 = [
  "auth.verifyEmail", "account.notificationSettings", "account.setNotificationPrefs", "account.setEmail", "account.resendEmailVerification", "account.testEmail",
  "inbox.list", "inbox.unreadCount", "inbox.markRead", "admin.smtp.get", "admin.smtp.set", "admin.smtp.test",
  "statusPages.list", "statusPages.create", "statusPages.update", "statusPages.delete", "statusPages.candidates", "statusPages.serverPage", "statusPages.setServerPage", "statusPages.public",
];
/** Node-join: join-codes, voortgang, daemon bijwerken. */
export const NODE_JOIN = ["admin.nodes.createJoin", "admin.nodes.joinCommand", "admin.nodes.joinStatus", "admin.nodes.checkReachability", "admin.nodes.dnsPreview", "admin.nodes.updateDaemon", "admin.nodes.uninstallCommand", "admin.nodes.setHttpRelay", "admin.nodes.relayStatus", "admin.nodes.npmStatus", "admin.nodes.setNpm", "admin.nodes.testNpm", "admin.nodes.dnsStatus", "admin.nodes.setDns", "admin.nodes.rotateDnsTsig", "admin.nodes.checkDnsPort", "admin.nodes.checkSftpPort", "admin.nodes.upnp", "admin.nodes.setUpnp", "servers.problems", "servers.portCheck", "servers.checkPorts"];
/** Verbruiksgrafieken. */
export const STATS = ["servers.statsHistory", "servers.statsSparklines"];
/** Rondleiding bij het eerste gebruik. */
export const ONBOARDING = ["account.tours", "account.saveTour", "account.resetTour"];
export const QUOTA = ["account.quota", "servers.create", "servers.updateOwnLimits", "servers.deleteOwn", "admin.users.getQuota", "admin.users.setQuota", "admin.users.clearQuota", "admin.quotas.usage"];
/** Server dupliceren en verbruiksalarmen. */
/** Staging → productie (websites publiceren). */
export const PUBLISH = ["publish.info", "publish.createStaging", "publish.start", "publish.job", "publish.history"];
export const CLONE_ALARMS = ["servers.cloneOptions", "servers.clone", "servers.cloneJob", "servers.clones", "servers.cancelClone", "servers.alarms", "servers.updateAlarms", "admin.alarms.defaults", "admin.alarms.setDefaults", "admin.alarms.active"];
/** Pakketten en facturatie. */
export const BILLING = [
  "billing.status", "billing.plans", "billing.subscriptions", "billing.invoices", "billing.invoice", "billing.subscribe", "billing.pay", "billing.cancel", "billing.resume",
  "admin.plans.list", "admin.plans.create", "admin.plans.update", "admin.plans.delete",
  "admin.subscriptions.list", "admin.subscriptions.grant", "admin.subscriptions.cancel", "admin.subscriptions.retry",
  "admin.invoices.list", "admin.invoices.markPaid", "admin.invoices.void",
  "admin.billing.get", "admin.billing.update",
];

/** Onderhoudsmodus per node + evacueren, en import vanuit Pterodactyl/Pelican. */
export const HOSTOPS = [
  "admin.maintenance.set", "admin.maintenance.end", "admin.maintenance.plan", "admin.maintenance.evacuate", "admin.maintenance.evacuation", "admin.maintenance.cancel",
  "admin.importer.get", "admin.importer.connect", "admin.importer.refresh", "admin.importer.setMapping", "admin.importer.convertEgg", "admin.importer.dryRun", "admin.importer.start", "admin.importer.cancel", "admin.importer.disconnect",
];
/** Toegang voor ontwikkelaars: webterminal. */
export const DEVACCESS = ["servers.terminalToken", "admin.servers.setTerminalAllowed"];
/** Mailmodule (fase 1-3). */
export const MAIL = [
  "mail.status", "mail.checks.run", "mail.checks.last", "mail.enable", "mail.disable",
  "mail.domains.list", "mail.domains.get", "mail.domains.create", "mail.domains.update", "mail.domains.delete", "mail.domains.dnsRecords", "mail.domains.checkDns", "mail.domains.rotateDkim", "mail.domains.applyDns",
  "mail.mailboxes.list", "mail.mailboxes.create", "mail.mailboxes.update", "mail.mailboxes.setPassword", "mail.mailboxes.delete",
  "mail.aliases.list", "mail.aliases.create", "mail.aliases.update", "mail.aliases.delete",
  "mail.queue.list", "mail.queue.flush", "mail.queue.delete",
  // quarantaine, toegestane afzenders, trace en statistieken (mail/quarantine.ts)
  "mail.quarantine.list", "mail.quarantine.get", "mail.quarantine.preview", "mail.quarantine.release", "mail.quarantine.delete", "mail.quarantine.settings", "mail.quarantine.updateSettings",
  "mail.allowlist.list", "mail.allowlist.add", "mail.allowlist.remove", "mail.trace.search", "mail.trace.get", "mail.stats",
  "myMail.quarantine.list", "myMail.quarantine.get", "myMail.quarantine.preview", "myMail.quarantine.release", "myMail.quarantine.delete",
  "myMail.allowlist.list", "myMail.allowlist.add", "myMail.allowlist.remove", "myMail.trace.search", "myMail.trace.get", "myMail.stats",
  // mailhosting voor klanten
  "mail.domains.markVerified", "mail.quotas.get", "mail.quotas.set", "mail.quotas.clear",
  "myMail.quota",
  "myMail.domains.list", "myMail.domains.get", "myMail.domains.create", "myMail.domains.delete", "myMail.domains.dnsRecords", "myMail.domains.checkDns", "myMail.domains.verify",
  "myMail.mailboxes.list", "myMail.mailboxes.create", "myMail.mailboxes.update", "myMail.mailboxes.setPassword", "myMail.mailboxes.delete",
  "myMail.aliases.list", "myMail.aliases.create", "myMail.aliases.update", "myMail.aliases.delete",
  // beveiliging (mail/security.ts)
  "mail.security.settings", "mail.security.updateSettings", "mail.security.sendHits", "mail.security.blockedSenders", "mail.security.authFailures",
  "mail.security.ipBlocks.list", "mail.security.ipBlocks.add", "mail.security.ipBlocks.lift", "mail.security.customerLimits", "mail.security.setCustomerLimits",
  "mail.mailboxSecurity.get", "mail.mailboxSecurity.update", "mail.mailboxSecurity.unblockSending", "mail.mailboxSecurity.blockSending", "mail.mailboxSecurity.resetTotp",
  "mail.mailboxSecurity.createAppPassword", "mail.mailboxSecurity.revokeAppPassword",
  "mail.relay.get", "mail.relay.update", "mail.relay.test",
  "myMail.mailboxSecurity.get", "myMail.mailboxSecurity.update", "myMail.mailboxSecurity.resetTotp", "myMail.mailboxSecurity.createAppPassword", "myMail.mailboxSecurity.revokeAppPassword",
];

/** Mailrecords automatisch zetten (mail/dns-auto.ts): de mailserver zelf en "records opnieuw zetten" per domein. */
export const MAIL_DNS_AUTO = ["mail.dns.get", "mail.dns.check", "mail.dns.sync", "mail.domains.syncDns", "myMail.domains.syncDns"];

/** DMARC-rapporten (mail.dmarc, myMail.dmarc). */
export const DMARC = [
  "mail.dmarc.overview", "mail.dmarc.reports", "mail.dmarc.report", "mail.dmarc.authorizations", "mail.dmarc.fetchNow",
  "myMail.dmarc.overview", "myMail.dmarc.reports", "myMail.dmarc.report",
];

/** Uitbreidingen van de mailmodule: MTA-STS/TLS-RPT, lijsten, gedeelde mailboxen, import, backups, DAV. */
/** Domeinbeheerders per maildomein (+ activiteitenlog per domein, myMail.access voor de navigatie). */
export const MAIL_DOMAIN_ADMINS = [
  "myMail.access", "myMail.domains.activity", "mail.domains.activity",
  "myMail.domainAdmins.list", "myMail.domainAdmins.invite", "myMail.domainAdmins.update", "myMail.domainAdmins.remove",
  "mail.domainAdmins.list", "mail.domainAdmins.invite", "mail.domainAdmins.update", "mail.domainAdmins.remove",
];

export const MAIL_FEATURES = [
  "mail.domains.setMtaSts", "myMail.domains.setMtaSts",
  "mail.mailboxes.createShared", "mail.mailboxes.members", "mail.mailboxes.setMembers",
  "myMail.mailboxes.createShared", "myMail.mailboxes.members", "myMail.mailboxes.setMembers",
  "mail.lists.list", "mail.lists.create", "mail.lists.update", "mail.lists.delete",
  "myMail.lists.list", "myMail.lists.create", "myMail.lists.update", "myMail.lists.delete",
  "mail.imports.list", "mail.imports.get", "mail.imports.create", "mail.imports.rerun", "mail.imports.cancel", "mail.imports.delete",
  "myMail.imports.list", "myMail.imports.get", "myMail.imports.create", "myMail.imports.rerun", "myMail.imports.cancel", "myMail.imports.delete",
  "mail.backups.policies", "mail.backups.createPolicy", "mail.backups.updatePolicy", "mail.backups.deletePolicy",
  "mail.backups.list", "mail.backups.get", "mail.backups.create", "mail.backups.delete", "mail.backups.restore", "mail.backups.folders",
  "myMail.backups.list", "myMail.backups.get", "myMail.backups.restore", "myMail.backups.folders",
  "mail.tlsrpt.overview", "mail.tlsrpt.reports", "mail.tlsrpt.fetchNow", "myMail.tlsrpt.overview", "myMail.tlsrpt.reports",
  "mail.dav.status", "mail.dav.enable", "mail.dav.disable",
];

/** Installatiewizard en de gedeelde instellingen (Discord, functies, panel.env). */
export const SETUP = [
  "setup.status", "setup.verifyCode", "setup.adminTotp", "setup.createAdmin", "setup.complete",
  "admin.settings.discord", "admin.settings.setDiscord", "admin.settings.testDiscord", "admin.settings.features", "admin.settings.setFeatures", "admin.settings.panelEnv", "admin.settings.setPanelEnv",
];

/** Realtime, commandopalet, PWA-push en verbruiksoverzicht. */
export const REALTIME_UI = [
  "account.push.config", "account.push.subscribe", "account.push.unsubscribe", "account.push.test",
  "search.global", "usage.mine", "admin.usage.users", "admin.usage.user",
];
/** Minecraft-extra's: BlueMap, herstart met aftellen, CurseForge-sleutel. */
export const MC_EXTRAS = ["bluemap.status", "bluemap.enable", "bluemap.disable", "restarts.status", "restarts.start", "restarts.cancel", "admin.settings.curseforge", "admin.settings.setCurseforge"];

/** Disaster recovery: panelbackups. */
export const DISASTER_RECOVERY = ["admin.panelBackups.overview", "admin.panelBackups.list", "admin.panelBackups.create", "admin.panelBackups.cancel", "admin.panelBackups.delete", "admin.panelBackups.downloadUrl", "admin.panelBackups.updateSettings", "admin.panelBackups.generateKey", "admin.panelBackups.checkKey"];

/** Monitoring, foutenoverzicht en uptime-checks (observability/). */
export const OBSERVABILITY = [
  "admin.monitoring.overview", "admin.monitoring.metricsSettings", "admin.monitoring.setMetricsSettings", "admin.monitoring.regenerateMetricsToken", "admin.monitoring.clearMetricsToken",
  "admin.errors.list", "admin.errors.get", "admin.errors.summary", "admin.errors.resolve", "admin.errors.reopen",
  "uptime.list", "uptime.targets", "uptime.create", "uptime.update", "uptime.delete", "uptime.history", "uptime.checkNow",
];

/** Eigen DNS (primaire): zones, records en de DNS-server (dns/router.ts). */
export const OWN_DNS = [
  "dns.status", "dns.zones.list", "dns.zones.create", "dns.zones.get", "dns.zones.verify", "dns.zones.delete", "dns.zones.update", "dns.zones.sync",
  "dns.zones.check", "dns.zones.lastCheck", "dns.zones.export", "dns.zones.import", "dns.zones.activity", "dns.records.set", "dns.records.delete",
  "admin.dnsServer.status", "admin.dnsServer.setEnabled", "admin.dnsServer.syncAll", "admin.dnsServer.nameservers", "admin.dnsServer.saveNameservers",
  // Wie mag zones aanmaken (dns/quota.ts).
  "admin.dnsServer.setAccess", "admin.users.getDnsAccess", "admin.users.setDnsZones",
];

/** Delen: uitnodigen per e-mail (servers en zones, sharing.ts) en leden van een zone (dns/members.ts). */
export const SHARING = [
  "invites.info", "invites.accept", "invites.acceptNew", "invites.list", "invites.create", "invites.resend", "invites.update", "invites.revoke",
  "dns.members.list", "dns.members.add", "dns.members.update", "dns.members.remove", "dns.members.leave",
];
/** Maildomein uit een domein dat de gebruiker al heeft (mail/suggestions.ts). */
export const MAIL_FROM_DNS = ["myMail.domainSuggestions", "mail.domainSuggestions", "myMail.domains.replaceDnsConflicts", "mail.domains.replaceDnsConflicts"];

describe("dekking fase 1 + 2 + 3", () => {
  it("elke fase-1-procedure is geïmplementeerd en bestaat in het contract", () => {
    const contract = new Set(procedurePaths().map((p) => p.path));
    const all = [...PHASE1, ...PHASE2, ...PHASE3, ...PHASE4, ...AUTH_HARDENING, ...ADMIN2, ...QUOTA, ...ONBOARDING, ...CONTENT, ...APPS, ...NOTIFY, ...SITE_SETTINGS, ...NODE_JOIN, ...UPDATES, ...STATS, ...NOTIFY2, ...BILLING, ...PLAYERS, ...PLAYER_ACTIVITY, ...CLONE_ALARMS, ...HOSTOPS, ...DEVACCESS, ...DEPLOY, ...INCREMENTAL_BACKUPS, ...BACKUP_SECURITY, ...PUBLISH, ...MAIL, ...DMARC, ...MAIL_FEATURES, ...MAIL_DOMAIN_ADMINS, ...SETUP, ...REALTIME_UI, ...MC_EXTRAS, ...DISASTER_RECOVERY, ...OBSERVABILITY, ...OWN_DNS, ...SHARING, ...MAIL_FROM_DNS, ...MAIL_DNS_AUTO, ...SYSTEM_STATUS];
    for (const p of all) expect(contract.has(p), p).toBe(true);
    expect(implementedPaths().sort()).toEqual(all.sort());
  });
  it("de router bouwt met de volledige implementatie", () => {
    expect(() => buildRouter(implementation)).not.toThrow();
  });
});
