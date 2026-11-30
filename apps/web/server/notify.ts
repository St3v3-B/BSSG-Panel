/**
 * Meldingen: gebeurtenis → ontvangers → kanalen (in het panel, Discord, e-mail).
 *
 * Ontvangers:
 * - de webhook van de server (Target.hooks) — een kanaal van de server zelf, zonder voorkeuren;
 * - gebruikers (Target.users, meestal de eigenaar): per gebeurtenis kiezen ze zelf de kanalen
 *   (`users.notification_prefs`, standaard DEFAULT_NOTIFICATION_PREFS): inbox, eigen webhook, e-mail
 *   (alleen een geverifieerd adres en als SMTP is ingesteld) en Web Push (hun aangemelde apparaten, ./push);
 * - de admin-brede webhook (settings `admin_webhook_enc`) bij Target.admin;
 * - admins als gebruikers, alleen voor admin-gebeurtenissen (node offline, image-update).
 * Dezelfde webhook-URL of hetzelfde adres krijgt een bericht één keer.
 *
 * Ontdubbelen: het eerste bericht gaat meteen; gelijke gebeurtenissen (zelfde soort en
 * server/domein/node) binnen het venster (COALESCE_MS) worden geteld en aan het eind als één
 * samenvatting verstuurd. Daarnaast begrenst de wachtrij (./outbox) per ontvanger per uur.
 * E-mail en Discord gaan via de wachtrij met retries; de eerste poging gebeurt direct.
 */
import { ADMIN_NOTIFICATION_EVENTS, DEFAULT_NOTIFICATION_PREFS, type Branding, type ChannelPrefs, type NotificationEvent, type NotificationPrefs } from "@panel/api";
import { eq, inArray, isNotNull, or } from "drizzle-orm";
import { getDb, schema } from "./db";
import { hookStatus, isWebhookUrl, sendWebhook, transport, type Embed, type SendResult } from "./discord-webhook";
import { renderMail, type MailField, type MailLevel } from "./email-render";
import { getEnv } from "./env";
import { decrypt, encrypt } from "./lib/crypto";
import { getSmtpConfig } from "./mailer";
import { deliverDue, enqueue, type OutboxItem } from "./outbox";
import { pushToUsers } from "./push";
import { publish } from "./realtime/bus";
import { getSettings } from "./settings";
import { reportErrorLater, type ErrorInput } from "./observability/errors";

export { hookStatus, isWebhookUrl, sendWebhook, transport, type Embed, type SendResult };

const dec = (enc: string | null | undefined): string | null => {
  if (!enc) return null;
  try {
    return decrypt(enc);
  } catch {
    return null;
  }
};

// ---------- webhooks in de database ----------

export const ADMIN_KEY = "admin_webhook_enc";

export async function getAdminHook(): Promise<string | null> {
  const [r] = await getDb().select().from(schema.settings).where(eq(schema.settings.key, ADMIN_KEY));
  return typeof r?.value === "string" ? dec(r.value) : null;
}

export async function setAdminHook(url: string | null): Promise<void> {
  const db = getDb();
  if (!url) {
    await db.delete(schema.settings).where(eq(schema.settings.key, ADMIN_KEY));
    return;
  }
  await db
    .insert(schema.settings)
    .values({ key: ADMIN_KEY, value: encrypt(url) })
    .onConflictDoUpdate({ target: schema.settings.key, set: { value: encrypt(url), updatedAt: new Date() } });
}

export async function getUserHook(userId: number): Promise<string | null> {
  const [r] = await getDb().select({ h: schema.users.discordWebhookEnc }).from(schema.users).where(eq(schema.users.id, userId));
  return dec(r?.h);
}

export async function setUserHook(userId: number, url: string | null): Promise<void> {
  await getDb().update(schema.users).set({ discordWebhookEnc: url ? encrypt(url) : null }).where(eq(schema.users.id, userId));
}

export const serverHookOf = (s: { discordWebhookEnc: string | null }): string | null => dec(s.discordWebhookEnc);

// ---------- voorkeuren ----------

/** Volledige voorkeurentabel: opgeslagen waarden over de standaard heen; admin-gebeurtenissen uit voor niet-admins. */
export function resolvePrefs(stored: Record<string, Partial<ChannelPrefs>> | null | undefined, isAdmin: boolean): NotificationPrefs {
  const out = structuredClone(DEFAULT_NOTIFICATION_PREFS);
  for (const k of Object.keys(out) as NotificationEvent[]) {
    const v = stored?.[k];
    if (v && typeof v === "object") out[k] = { panel: v.panel ?? out[k].panel, discord: v.discord ?? out[k].discord, email: v.email ?? out[k].email, push: v.push ?? out[k].push };
    if (!isAdmin && ADMIN_NOTIFICATION_EVENTS.includes(k)) out[k] = { panel: false, discord: false, email: false, push: false };
  }
  return out;
}

// ---------- gebeurtenissen ----------

export type NotifyEvent =
  | { kind: "server_crashed"; exitCode: number | null; oom: boolean; logTail: string[]; crashReport: string | null; restart: "restarted" | "gave_up" | "disabled"; attempt: number }
  | { kind: "disk_warning"; usedBytes: number; limitBytes: number }
  | { kind: "disk_exceeded"; usedBytes: number; limitBytes: number }
  | { kind: "backup_failed"; name: string; error: string }
  | { kind: "backup_completed"; name: string; sizeBytes: number | null }
  /** Hersteltest mislukt (voorkeur: backup_failed). */
  | { kind: "backup_verify_failed"; name: string; error: string }
  | { kind: "install_failed"; error: string }
  | { kind: "ssl_failed"; hostname: string }
  | { kind: "node_offline"; nodeName: string; error: string | null }
  | { kind: "node_online"; nodeName: string }
  /** Admin: een nameserver (secundaire op een node) is onbereikbaar, loopt langer dan N minuten achter, of is weer in orde. */
  | { kind: "dns_nameserver"; state: "down" | "lagging" | "ok"; hostname: string; nodeName: string | null; zones: string[]; minutes: number | null; error: string | null }
  | { kind: "login_new_ip"; ip: string; userAgent: string | null }
  /** Eigen inlogmethode gewijzigd (Discord gekoppeld of ontkoppeld); persoonlijk, voorkeur als login_new_ip. */
  | { kind: "login_method"; change: "discord_linked" | "discord_unlinked"; discordId: string }
  | { kind: "image_update"; reinstallRequired: boolean }
  | { kind: "usage_alarm"; metric: "cpu" | "ram" | "disk"; state: "triggered" | "resolved"; valuePct: number; thresholdPct: number; durationMinutes: number }
  | { kind: "server_cloned"; result: "succeeded" | "failed"; sourceName: string; targetName: string; error: string | null }
  | { kind: "node_maintenance"; nodeName: string; message: string | null; plannedStart: Date | null; plannedEnd: Date | null; ended: boolean; servers: string[] }
  | { kind: "server_moved"; fromNode: string; toNode: string; newAddress: string | null; dnsChanged: string[] }
  | { kind: "server_move_failed"; nodeName: string; error: string }
  | { kind: "deploy_failed"; branch: string; commit: string | null; error: string; logTail: string[] }
  | { kind: "deploy_succeeded"; branch: string; commit: string | null }
  | { kind: "panel_update"; version: string | null; behind: number }
  | { kind: "mail_send_limit"; address: string; window: "hour" | "day"; limit: number; sent: number; refused: number; blocked: boolean }
  | { kind: "mail_ip_blocked"; ip: string; failures: number; minutes: number; level: number; services: string[]; usernames: string[] }
  /**
   * Domeinbeheerder van een maildomein: toegevoegd, rechten gewijzigd of verwijderd, of gepauzeerd/hersteld omdat de
   * eigenaar zijn mail verliest of terugkrijgt (alleen naar die gebruiker).
   */
  | { kind: "mail_access"; change: "added" | "updated" | "removed" | "paused" | "resumed"; domain: string; domainId: number; permissions: string[]; by: string | null }
  /** Uptime-check van buitenaf: N keer op rij mislukt (`down`) of weer bereikbaar (`up`). */
  | { kind: "uptime"; state: "down" | "up"; checkKind: "http" | "tcp" | "minecraft"; target: string; failures: number; error: string | null; downMinutes: number | null }
  /** Admin: een nieuwe soort fout in het foutenoverzicht (of een opgeloste die terugkomt). */
  | { kind: "error_new"; groupId: number; source: string; errorKind: string; cause: string; count: number; reopened: boolean }
  /** Admin: nieuw admin-account (Beheer › Gebruikers) of een bestaande gebruiker admin gemaakt; `by` = de admin die het deed. */
  | { kind: "admin_created"; userId: number; name: string; username: string | null; by: string; promoted: boolean }
  /** Een eigen domein is vanzelf geverifieerd (./auto-verify.ts): webdomein, maildomein of zone op de eigen DNS. */
  | { kind: "domain_active"; hostname: string; domainKind: "web" | "mail" | "dns"; refId: number };
  /** Admin: een pakket kon niet helemaal geleverd worden (abonnement "deels geleverd"; opnieuw proberen onder Beheer › Facturatie). */
  | { kind: "plan_delivery"; subscriptionId: number; planName: string; userName: string; missing: number; total: number; error: string };

export interface Target {
  /** Voor de titel en de link; null bij node- en accountgebeurtenissen. */
  server: { uuid: string; name: string } | null;
  /** Webhooks van de server(s) (al ontsleuteld). */
  hooks: string[];
  /** Ook naar de admin-webhook (en admins, bij admin-gebeurtenissen). */
  admin: boolean;
  /** Gebruikers die het krijgen volgens hun eigen voorkeuren (meestal de eigenaar). */
  users?: number[];
}

/** Voorkeur-sleutel voor gewone ontvangers. */
export function prefKeyOf(e: NotifyEvent): NotificationEvent {
  switch (e.kind) {
    case "disk_warning":
    case "disk_exceeded":
      return "disk";
    case "node_offline":
    case "node_online":
    case "dns_nameserver":
      return "server_unreachable";
    case "node_maintenance":
    case "server_moved":
    case "server_move_failed":
      return "maintenance";
    case "mail_send_limit":
    case "mail_ip_blocked":
      return "mail_security";
    case "backup_verify_failed":
      return "backup_failed";
    case "admin_created":
      return "admin_security";
    case "login_method":
      return "login_new_ip";
    case "plan_delivery":
      return "error_new";
    default:
      return e.kind;
  }
}

/** Voorkeur-sleutel voor admins (alleen admin-gebeurtenissen). */
export function adminPrefKeyOf(e: NotifyEvent): NotificationEvent | null {
  if (e.kind === "node_offline" || e.kind === "node_online" || e.kind === "dns_nameserver") return "node_offline";
  if (e.kind === "image_update") return "image_update";
  if (e.kind === "panel_update") return "panel_update";
  if (e.kind === "mail_send_limit" || e.kind === "mail_ip_blocked") return "mail_security";
  if (e.kind === "error_new") return "error_new";
  if (e.kind === "admin_created") return "admin_security";
  if (e.kind === "plan_delivery") return "error_new";
  return null;
}

/** Persoonlijk: nooit naar server- of admin-webhooks. */
const isPersonal = (e: NotifyEvent) => e.kind === "login_new_ip" || e.kind === "login_method" || e.kind === "mail_access" || e.kind === "domain_active";
/**
 * Te veel ruis voor gedeelde kanalen (alleen wie het zelf aanzet). `error_new` gaat alleen naar admins persoonlijk
 * (inbox, eigen webhook, e-mail, push): de fout zelf (crash, mislukte backup, …) ging al naar de gedeelde webhooks.
 */
const isQuiet = (e: NotifyEvent) => e.kind === "backup_completed" || e.kind === "deploy_succeeded" || e.kind === "error_new";

/** Per soort: hoe lang herhalingen samengevoegd worden. */
export const COALESCE_MS: Record<NotifyEvent["kind"], number> = {
  server_crashed: 5 * 60_000,
  disk_warning: 6 * 3_600_000,
  disk_exceeded: 3_600_000,
  backup_failed: 5 * 60_000,
  backup_completed: 60_000,
  backup_verify_failed: 5 * 60_000,
  install_failed: 5 * 60_000,
  ssl_failed: 3_600_000,
  node_offline: 30 * 60_000,
  node_online: 60_000,
  // Per nameserver en toestand (dedupKey); de drempel (onbereikbaar, N minuten achter) zit al in ./dns-secondary.
  dns_nameserver: 30 * 60_000,
  login_new_ip: 10 * 60_000,
  login_method: 0,
  image_update: 24 * 3_600_000,
  // Hysterese en cooldown zitten al in ./alarms; hier alleen dubbele aanroepen samenvoegen.
  usage_alarm: 60_000,
  server_cloned: 1000,
  node_maintenance: 60_000,
  server_moved: 1_000,
  server_move_failed: 0,
  deploy_failed: 60_000,
  deploy_succeeded: 10_000,
  panel_update: 24 * 3_600_000,
  // Per mailbox / per IP (dedupKey): één bericht per uur, herhalingen als samenvatting.
  mail_send_limit: 3_600_000,
  mail_ip_blocked: 3_600_000,
  // Elke wijziging is een eigen bericht (dedupKey per domein en soort wijziging); alleen dubbele aanroepen samenvoegen.
  mail_access: 1_000,
  // Per check en richting (dedupKey); de drempel (N mislukte checks) zit al in ./uptime.
  uptime: 60_000,
  // Per foutgroep: hooguit één bericht per uur, herhalingen als samenvatting.
  error_new: 3_600_000,
  // Elk nieuw admin-account is een eigen bericht (dedupKey per gebruiker).
  admin_created: 1_000,
  // Per domein (dedupKey); gebeurt één keer per verificatie.
  domain_active: 60_000,
  // Per abonnement (dedupKey).
  plan_delivery: 1_000,
};

// ---------- opmaak (kanaalonafhankelijk) ----------

const COLORS = { red: 0xed4245, orange: 0xf0a232, green: 0x3ba55d, grey: 0x95a5a6, blue: 0x5865f2 } as const;
const LEVEL_COLORS: Record<MailLevel, number> = { error: COLORS.red, warning: COLORS.orange, success: COLORS.green, info: COLORS.blue };

const mib = (n: number) => `${Math.round(n / 1048576).toLocaleString("en-US")} MB`;
const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
const code = (s: string, n: number) => "```\n" + clip(s.replace(/```/g, "'''"), n - 8) + "\n```";

type Fmt = (s: string) => string;
export interface Message {
  title: string;
  level: MailLevel;
  /** Beschrijving; `strong` markeert namen (vet in Discord), `mono` hostnamen. */
  describe: (strong: Fmt, mono: Fmt) => string;
  fields: (MailField & { inline?: boolean; limit?: number })[];
  /** Pad binnen het panel. */
  link: string | null;
}

const plain = (m: Message) => m.describe((s) => s, (s) => s);

export function buildMessage(e: NotifyEvent, server: Target["server"], opts: { repeats?: number } = {}): Message {
  const sname = server ? clip(server.name, 100) : "";
  const f: Message["fields"] = [];
  let title = "";
  let level: MailLevel = "error";
  let describe: Message["describe"] = () => "";
  let link: string | null = server ? `/servers/${server.uuid}` : null;
  switch (e.kind) {
    case "server_crashed": {
      title = "Server crashed";
      describe = (b) => `${b(sname)} stopped unexpectedly.`;
      f.push({ name: "Reason", value: [e.exitCode === null ? "unknown exit" : `exit code ${e.exitCode}`, e.oom ? "out of memory (OOM-killed)" : null].filter(Boolean).join(", "), inline: true });
      f.push({
        name: "Auto-restart",
        value: e.restart === "restarted" ? `restarting (attempt ${e.attempt})` : e.restart === "gave_up" ? "gave up (too many restarts); the server stays offline" : "off",
        inline: true,
      });
      if (e.restart === "restarted") level = "warning";
      if (e.crashReport) f.push({ name: "Crash report", value: e.crashReport, code: true, limit: 1000 });
      if (e.logTail.length) f.push({ name: "Last console lines", value: e.logTail.slice(-12).join("\n"), code: true, limit: 1000 });
      break;
    }
    case "disk_warning":
      title = "Disk almost full";
      level = "warning";
      describe = (b) => `${b(sname)} uses ${mib(e.usedBytes)} of ${mib(e.limitBytes)} (${e.limitBytes ? Math.round((e.usedBytes * 100) / e.limitBytes) : 0}%).`;
      break;
    case "disk_exceeded":
      title = "Disk limit exceeded";
      describe = (b) => `${b(sname)} is over its disk limit (${mib(e.usedBytes)} of ${mib(e.limitBytes)}). The server was stopped and cannot start until space is freed.`;
      break;
    case "backup_failed":
      title = "Backup failed";
      describe = (b) => `Backup "${clip(e.name, 100)}" of ${b(sname)} failed.`;
      f.push({ name: "Error", value: e.error, code: true, limit: 900 });
      if (server) link = `/servers/${server.uuid}/backups`;
      break;
    case "backup_verify_failed":
      title = "Backup restore test failed";
      describe = (b) => `The automatic restore test of backup "${clip(e.name, 100)}" of ${b(sname)} failed. This backup may not be restorable; check the location and make a new backup.`;
      f.push({ name: "Error", value: e.error, code: true, limit: 900 });
      if (server) link = `/servers/${server.uuid}/backups`;
      break;
    case "backup_completed":
      title = "Backup completed";
      level = "success";
      describe = (b) => `Backup "${clip(e.name, 100)}" of ${b(sname)} is complete${e.sizeBytes !== null ? ` (${mib(e.sizeBytes)})` : ""}.`;
      if (server) link = `/servers/${server.uuid}/backups`;
      break;
    case "install_failed":
      title = "Installation failed";
      describe = (b) => `The installation of ${b(sname)} failed.`;
      f.push({ name: "Error", value: e.error, code: true, limit: 900 });
      break;
    case "ssl_failed":
      title = "SSL certificate failed";
      describe = (b, c) => `No certificate could be issued for ${c(clip(e.hostname, 200))}${server ? ` (${b(sname)})` : ""}. Check that the DNS records point to the node.`;
      if (server) link = `/servers/${server.uuid}/domains`;
      break;
    case "node_offline":
      title = "Node offline";
      describe = (b) => `Node ${b(clip(e.nodeName, 100))} is not responding. Servers on this node are unreachable.`;
      if (e.error) f.push({ name: "Error", value: e.error, code: true, limit: 500 });
      link = "/";
      break;
    case "node_online":
      title = "Node back online";
      level = "success";
      describe = (b) => `Node ${b(clip(e.nodeName, 100))} responds again.`;
      link = "/";
      break;
    case "dns_nameserver": {
      const host = clip(e.hostname, 100);
      const on = e.nodeName ? ` (node ${clip(e.nodeName, 100)})` : "";
      if (e.state === "down") {
        title = "Nameserver unreachable";
        describe = (b, m) => `Nameserver ${m(host)}${on} does not answer or does not report. Resolvers use the other nameservers meanwhile.`;
      } else if (e.state === "lagging") {
        title = "Nameserver behind the primary";
        level = "warning";
        describe = (b, m) => `Nameserver ${m(host)}${on} has had an older serial than the primary for ${e.minutes ?? "?"} minutes in ${e.zones.length} zone(s). Check the zone transfers (TSIG, firewall TCP 53).`;
        if (e.zones.length) f.push({ name: "Zones", value: e.zones.slice(0, 10).join(", "), limit: 500 });
      } else {
        title = "Nameserver in sync again";
        level = "success";
        describe = (b, m) => `Nameserver ${m(host)}${on} answers and has the serials of the primary again.`;
      }
      if (e.error) f.push({ name: "Error", value: e.error, code: true, limit: 500 });
      link = "/admin/nodes";
      break;
    }
    case "login_new_ip":
      title = "New sign-in to your account";
      level = "info";
      describe = (b) => `Someone signed in to your account from an IP address that was not used before: ${b(clip(e.ip, 60))}. If this was not you, sign out all other sessions and check your Discord account.`;
      if (e.userAgent) f.push({ name: "Browser", value: clip(e.userAgent, 300) });
      link = "/account";
      break;
    case "usage_alarm": {
      const what = e.metric === "cpu" ? "CPU" : e.metric === "ram" ? "Memory" : "Disk";
      const pct = (n: number) => `${Math.round(n)}%`;
      if (e.state === "triggered") {
        title = `High ${what.toLowerCase()} usage`;
        level = "warning";
        describe = (b) =>
          e.metric === "disk"
            ? `${b(sname)} uses ${pct(e.valuePct)} of its disk limit (alarm at ${pct(e.thresholdPct)}).`
            : `${b(sname)} used more than ${pct(e.thresholdPct)} of its ${what.toLowerCase()} limit for ${e.durationMinutes} minutes (now ${pct(e.valuePct)}).`;
      } else {
        title = `${what} usage back to normal`;
        level = "success";
        describe = (b) => `${b(sname)} is back below the alarm (${what.toLowerCase()} ${pct(e.valuePct)}, alarm at ${pct(e.thresholdPct)}).`;
      }
      if (server) link = `/servers/${server.uuid}/stats`;
      break;
    }
    case "server_cloned":
      if (e.result === "succeeded") {
        title = "Server copy ready";
        level = "success";
        describe = (b) => `${b(clip(e.targetName, 100))} is a copy of ${b(clip(e.sourceName, 100))} and is ready to use.`;
      } else {
        title = "Server copy failed";
        describe = (b) => `Copying ${b(clip(e.sourceName, 100))} to ${b(clip(e.targetName, 100))} failed; the partial copy was removed.`;
        if (e.error) f.push({ name: "Error", value: e.error, code: true, limit: 900 });
      }
      break;
    case "image_update":
      title = "Image update available";
      level = "info";
      describe = (b) => `A newer image is available for ${b(sname)}.${e.reinstallRequired ? " It requires a reinstall." : ""}`;
      link = "/admin/settings/image-updates";
      break;
    case "node_maintenance": {
      // Tijden in Europe/Amsterdam (zelfde zone als schema's en containers).
      const when = (d: Date) => d.toLocaleString("en-GB", { timeZone: "Europe/Amsterdam", dateStyle: "medium", timeStyle: "short" });
      level = e.ended ? "success" : "warning";
      title = e.ended ? "Maintenance finished" : "Node maintenance";
      const list = e.servers.length ? ` (${e.servers.slice(0, 10).map((x) => clip(x, 60)).join(", ")}${e.servers.length > 10 ? ", …" : ""})` : "";
      describe = (b) =>
        e.ended
          ? `The maintenance of node ${b(clip(e.nodeName, 100))} has ended${list}.`
          : `Node ${b(clip(e.nodeName, 100))} is in maintenance${list}. Your server may be moved to another node or be unavailable for a while.`;
      if (!e.ended && (e.plannedStart || e.plannedEnd)) f.push({ name: "Planned (Europe/Amsterdam)", value: `${e.plannedStart ? when(e.plannedStart) : "now"} – ${e.plannedEnd ? when(e.plannedEnd) : "until further notice"}`, inline: false });
      if (!e.ended && e.message) f.push({ name: "Message", value: clip(e.message, 1000) });
      if (!server) link = "/";
      break;
    }
    case "server_moved":
      level = "info";
      title = "Server moved to another node";
      describe = (b) => `${b(sname)} was moved from node ${b(clip(e.fromNode, 100))} to ${b(clip(e.toNode, 100))}.`;
      if (e.newAddress) f.push({ name: "New address", value: e.newAddress, inline: true });
      if (e.dnsChanged.length) {
        f.push({ name: "Update your DNS", value: `These records must point to the new node: ${e.dnsChanged.slice(0, 20).join(", ")}` });
        if (server) link = `/servers/${server.uuid}/domains`;
      }
      break;
    case "server_move_failed":
      title = "Moving a server failed";
      describe = (b) => `${b(sname)} could not be moved off node ${b(clip(e.nodeName, 100))} and stays there.`;
      f.push({ name: "Error", value: e.error, code: true, limit: 900 });
      if (server) link = `/admin/servers/${server.uuid}`;
      break;
    case "deploy_failed":
      title = "Deploy failed";
      describe = (b, c) => `The Git deploy of ${b(sname)} (branch ${c(clip(e.branch, 100))}) failed. The previous version is still online.`;
      if (e.commit) f.push({ name: "Commit", value: e.commit, inline: true });
      f.push({ name: "Error", value: e.error, code: true, limit: 900 });
      if (e.logTail.length) f.push({ name: "Last log lines", value: e.logTail.join("\n"), code: true, limit: 1000 });
      if (server) link = `/servers/${server.uuid}/deploy`;
      break;
    case "mail_send_limit":
      title = e.blocked ? "Mailbox blocked for sending" : "Outgoing mail limit reached";
      level = e.blocked ? "error" : "warning";
      describe = (b, c) =>
        e.blocked
          ? `${c(clip(e.address, 254))} tried to send far more than its limit of ${e.limit} per ${e.window} and may no longer send. Check the mailbox (compromised password?) and unblock it in the panel.`
          : `${c(clip(e.address, 254))} reached its limit of ${e.limit} messages per ${e.window}; further mail is refused temporarily.`;
      f.push({ name: "Sent this " + e.window, value: String(e.sent), inline: true }, { name: "Refused", value: String(e.refused), inline: true });
      link = "/admin/mail/security";
      break;
    case "mail_ip_blocked":
      title = "IP blocked after failed logins";
      level = "warning";
      describe = (b, c) => `${c(clip(e.ip, 60))} was blocked for ${e.minutes >= 60 ? `${Math.round(e.minutes / 60)} h` : `${e.minutes} min`} after ${e.failures} failed logins${e.level > 1 ? ` (block #${e.level} in 30 days)` : ""}.`;
      if (e.services.length) f.push({ name: "Services", value: e.services.join(", "), inline: true });
      if (e.usernames.length) f.push({ name: "Tried", value: e.usernames.slice(0, 5).join(", "), limit: 300 });
      link = "/admin/mail/security";
      break;
    case "deploy_succeeded":
      title = "Deploy succeeded";
      level = "success";
      describe = (b, c) => `${b(sname)} was deployed from branch ${c(clip(e.branch, 100))}.`;
      if (e.commit) f.push({ name: "Commit", value: e.commit, inline: true });
      if (server) link = `/servers/${server.uuid}/deploy`;
      break;
    case "panel_update":
      title = "Panel update available";
      level = "info";
      describe = (b) => (e.version ? `Version ${b(clip(e.version, 40))} of the panel is available.` : `${e.behind} new panel ${e.behind === 1 ? "commit is" : "commits are"} available.`);
      link = "/admin/settings/updates";
      break;
    case "mail_access": {
      const dom = clip(e.domain, 200);
      const by = e.by ? ` by ${clip(e.by, 100)}` : "";
      if (e.change === "removed") {
        title = "Mail domain access removed";
        level = "info";
        describe = (b, c) => `You can no longer manage the mail domain ${c(dom)}${by}.`;
        link = "/mail";
      } else if (e.change === "paused") {
        title = "Mail domain access paused";
        level = "warning";
        describe = (b, c) =>
          `Your access as domain administrator of ${c(dom)} is paused: the owner's mail hosting is no longer active. Nothing was removed; your access comes back automatically when the owner has mail again.`;
        link = "/mail";
      } else if (e.change === "resumed") {
        title = "Mail domain access restored";
        level = "success";
        describe = (b, c) => `The owner of ${c(dom)} has mail hosting again, so you can manage this mail domain again with the same rights.`;
        f.push({ name: "Rights", value: e.permissions.length ? e.permissions.join(", ") : "view only", limit: 500 });
        link = `/mail/domains/${e.domainId}`;
      } else {
        title = e.change === "added" ? "You can now manage a mail domain" : "Your rights on a mail domain changed";
        level = "info";
        describe = (b, c) => (e.change === "added" ? `You were added as a domain administrator of ${c(dom)}${by}.` : `Your rights as domain administrator of ${c(dom)} were changed${by}.`);
        f.push({ name: "Rights", value: e.permissions.length ? e.permissions.join(", ") : "view only", limit: 500 });
        link = `/mail/domains/${e.domainId}`;
      }
      break;
    }
  }
  if (e.kind === "uptime") {
    const what = e.checkKind === "http" ? "website" : e.checkKind === "minecraft" ? "Minecraft server" : "port";
    if (e.state === "down") {
      title = "Uptime check failed";
      describe = (b, c) => `The ${what} ${c(clip(e.target, 200))}${server ? ` of ${b(sname)}` : ""} did not respond to ${e.failures} checks in a row.`;
      if (e.error) f.push({ name: "Error", value: e.error, code: true, limit: 500 });
    } else {
      title = "Back online";
      level = "success";
      describe = (b, c) => `The ${what} ${c(clip(e.target, 200))}${server ? ` of ${b(sname)}` : ""} responds again${e.downMinutes !== null ? ` after about ${Math.max(1, e.downMinutes)} min` : ""}.`;
    }
    if (server) link = `/servers/${server.uuid}/uptime`;
  }
  if (e.kind === "error_new") {
    title = e.reopened ? "Resolved error is back" : "New kind of error";
    level = "warning";
    describe = (b) => `${e.reopened ? "An error marked as resolved occurred again" : "A new kind of error occurred"}: ${b(clip(e.source, 40))} / ${b(clip(e.errorKind, 100))}.`;
    f.push({ name: "Cause", value: e.cause, code: true, limit: 600 });
    f.push({ name: "Occurrences", value: String(e.count), inline: true });
    link = `/admin/errors?id=${e.groupId}`;
  }
  if (e.kind === "login_method") {
    const linked = e.change === "discord_linked";
    title = linked ? "Discord linked to your account" : "Discord unlinked from your account";
    level = linked ? "warning" : "info";
    describe = (b, c) =>
      linked
        ? `The Discord account ${c(clip(e.discordId, 30))} was linked to your panel account. You can now sign in with it.`
        : `The Discord account ${c(clip(e.discordId, 30))} was unlinked. You can no longer sign in with it.`;
    f.push({ name: "Was this not you?", value: "Sign out all other sessions and check your sign-in methods under Account." });
    link = "/account";
  }
  if (e.kind === "admin_created") {
    title = e.promoted ? "User made admin" : "New admin account created";
    level = "warning";
    const who = clip(e.name, 100);
    describe = (b) => (e.promoted ? `${b(who)} was made an admin by ${b(clip(e.by, 100))}.` : `New admin ${b(who)} created by ${b(clip(e.by, 100))}.`);
    if (e.username) f.push({ name: "Username", value: clip(e.username, 64), inline: true });
    f.push({ name: "Did you not expect this?", value: "Check the activity log and remove the admin right under Admin › Users." });
    link = e.userId ? `/admin/users/${e.userId}` : "/admin/users";
  }
  if (e.kind === "domain_active") {
    title = "Domain active";
    level = "success";
    const host = clip(e.hostname, 200);
    describe = (b, c) =>
      e.domainKind === "mail"
        ? `The mail domain ${c(host)} is verified and now active.`
        : e.domainKind === "dns"
          ? `The DNS zone ${c(host)} is verified and is now served by our name servers.`
          : `The domain ${c(host)}${server ? ` of ${b(sname)}` : ""} is verified and now active. The certificate is requested automatically.`;
    link = e.domainKind === "mail" ? `/mail/domains/${e.refId}` : e.domainKind === "dns" ? `/dns/${e.refId}` : server ? `/servers/${server.uuid}/domains` : null;
  }
  if (e.kind === "plan_delivery") {
    title = "Plan only partly delivered";
    level = "warning";
    describe = (b) => `${e.missing} of ${e.total} servers of plan ${b(clip(e.planName, 100))} for ${b(clip(e.userName, 100))} could not be created. The other servers were kept; retry under Admin › Billing.`;
    f.push({ name: "Error", value: e.error, code: true, limit: 500 });
    link = "/admin/billing";
  }
  if (opts.repeats && opts.repeats > 0) f.push({ name: "Repeats", value: `${opts.repeats} more since the previous message (merged)`, inline: true });
  return { title, level, describe, fields: f, link };
}

const md: Fmt = (s) => `**${s.replace(/\*/g, "")}**`;
const tick: Fmt = (s) => `\`${s.replace(/`/g, "")}\``;

/** Embed volgens de Discord-limieten (beschrijving 2000, velden 1024). */
export function buildEmbed(e: NotifyEvent, server: Target["server"], opts: { repeats?: number; now?: Date; panelName?: string; panelUrl?: string } = {}): Embed {
  const m = buildMessage(e, server, opts);
  const base = opts.panelUrl;
  return {
    title: m.title,
    description: clip(m.describe(md, tick), 2000),
    color: LEVEL_COLORS[m.level],
    fields: m.fields.map((x) => ({ name: x.name, value: x.code ? code(x.value, x.limit ?? 1000) : clip(x.value, 1024), ...(x.inline ? { inline: true } : {}) })),
    ...(base && m.link ? { url: `${base}${server ? `/servers/${server.uuid}` : m.link}` } : {}),
    timestamp: (opts.now ?? new Date()).toISOString(),
    footer: { text: opts.panelName ?? "Panel" },
  };
}

/** Mail (onderwerp, HTML, tekst) in panelstijl. */
export function buildEmail(e: NotifyEvent, server: Target["server"], branding: Branding, panelUrl: string, opts: { repeats?: number } = {}) {
  const m = buildMessage(e, server, opts);
  return renderMail(
    {
      subject: `${m.title}${server ? `: ${clip(server.name, 80)}` : ""}`,
      title: m.title,
      level: m.level,
      paragraphs: [plain(m)],
      fields: m.fields.map((x) => ({ name: x.name, value: x.code ? clip(x.value, 4000) : x.value, code: x.code })),
      button: m.link ? { label: server ? "Open in the panel" : "Open the panel", url: `${panelUrl}${m.link}` } : undefined,
      footer: `You get this e-mail because of your notification settings. Change them under Account > Notifications (${panelUrl}/account).`,
    },
    branding,
    panelUrl,
  );
}

// ---------- bezorgen ----------

/** `inline: true` (tests): notify() wacht tot de eerste bezorgpoging klaar is. Anders zie `flushNotify`. */
export const delivery = { inline: false };
const inflight = new Set<Promise<unknown>>();

function track(p: Promise<unknown>): Promise<unknown> {
  inflight.add(p);
  void p.finally(() => inflight.delete(p));
  return p;
}

/** Wacht tot lopende bezorgingen (inclusief samenvattingen) klaar zijn. */
export async function flushNotify(): Promise<void> {
  while (inflight.size) await Promise.allSettled([...inflight]);
}

interface UserRow {
  id: number;
  blocked: boolean;
  email: string | null;
  emailVerifiedAt: Date | null;
  discordWebhookEnc: string | null;
  notificationPrefs: Record<string, Partial<ChannelPrefs>>;
}

/** Gebruikers met de kanalen die ze voor deze gebeurtenis willen. */
export async function recipients(e: NotifyEvent, t: Target): Promise<Map<number, { row: UserRow; ch: ChannelPrefs; key: NotificationEvent }>> {
  const db = getDb();
  const userKey = prefKeyOf(e);
  const adminKey = t.admin ? adminPrefKeyOf(e) : null;
  const ids = new Set(t.users ?? []);
  let adminIds = new Set<number>();
  const adminRows = await db
    .select({ id: schema.users.id })
    .from(schema.users)
    .leftJoin(schema.adminDiscordIds, eq(schema.adminDiscordIds.discordId, schema.users.discordId))
    .where(or(isNotNull(schema.adminDiscordIds.discordId), eq(schema.users.isAdmin, true)));
  adminIds = new Set(adminRows.map((a) => a.id));
  if (adminKey) for (const a of adminIds) ids.add(a);
  if (!ids.size) return new Map();
  const rows: UserRow[] = await db
    .select({ id: schema.users.id, blocked: schema.users.blocked, email: schema.users.email, emailVerifiedAt: schema.users.emailVerifiedAt, discordWebhookEnc: schema.users.discordWebhookEnc, notificationPrefs: schema.users.notificationPrefs })
    .from(schema.users)
    .where(inArray(schema.users.id, [...ids]));
  const out = new Map<number, { row: UserRow; ch: ChannelPrefs; key: NotificationEvent }>();
  for (const r of rows) {
    if (r.blocked) continue;
    const isAdmin = adminIds.has(r.id);
    const p = resolvePrefs(r.notificationPrefs, isAdmin);
    const ch: ChannelPrefs = { panel: false, discord: false, email: false, push: false };
    const add = (c: ChannelPrefs) => {
      ch.panel ||= c.panel;
      ch.discord ||= c.discord;
      ch.email ||= c.email;
      ch.push ||= c.push;
    };
    if (t.users?.includes(r.id)) add(p[userKey]);
    if (adminKey && isAdmin) add(p[adminKey]);
    // Een nieuw admin-account komt altijd in de inbox van elke admin (niet uit te zetten).
    if (adminKey === "admin_security" && isAdmin) ch.panel = true;
    const key = t.users?.includes(r.id) || !adminKey ? userKey : adminKey;
    if (ch.panel || ch.discord || ch.email || ch.push) out.set(r.id, { row: r, ch, key });
  }
  return out;
}

let brandingCache: { at: number; b: Branding } | null = null;
async function branding(): Promise<Branding> {
  if (brandingCache && Date.now() - brandingCache.at < 30_000) return brandingCache.b;
  const s = await getSettings();
  const b = { panelName: s.panelName, logoUrl: s.logoUrl, accentColor: s.accentColor };
  brandingCache = { at: Date.now(), b };
  return b;
}

async function deliver(e: NotifyEvent, t: Target, repeats: number): Promise<void> {
  const db = getDb();
  const env = getEnv();
  const users = await recipients(e, t);
  const urls = new Set<string>();
  if (!isPersonal(e) && !isQuiet(e)) {
    for (const h of t.hooks) urls.add(h);
    if (t.admin) {
      const a = await getAdminHook();
      if (a) urls.add(a);
    }
  }
  const emails = new Set<string>();
  const pushUsers: number[] = [];
  const inbox: (typeof schema.notifications.$inferInsert)[] = [];
  const m = buildMessage(e, t.server, { repeats });
  const serverId = t.server ? ((await db.select({ id: schema.servers.id }).from(schema.servers).where(eq(schema.servers.uuid, t.server.uuid)))[0]?.id ?? null) : null;
  const wantsEmail = [...users.values()].some((u) => u.ch.email && u.row.email && u.row.emailVerifiedAt);
  const smtp = wantsEmail ? await getSmtpConfig().catch(() => null) : null;
  for (const { row, ch, key } of users.values()) {
    if (ch.panel) {
      inbox.push({ userId: row.id, event: key, level: m.level, title: m.title, body: clip(plain(m) + (repeats ? ` (${repeats} more since the previous message)` : ""), 1000), serverId, link: m.link });
    }
    if (ch.discord) {
      const h = dec(row.discordWebhookEnc);
      if (h) urls.add(h);
    }
    if (ch.email && smtp && row.email && row.emailVerifiedAt) emails.add(row.email.toLowerCase());
    if (ch.push) pushUsers.push(row.id);
  }
  if (inbox.length) {
    const ids = await db.insert(schema.notifications).values(inbox).returning({ id: schema.notifications.id, userId: schema.notifications.userId });
    // Live naar de bel van precies die ontvanger (realtime-kanaal).
    for (const r of ids) publish({ type: "notification", id: r.id, level: m.level, title: m.title, link: m.link }, { kind: "user", userId: r.userId });
  }
  if (pushUsers.length) {
    const body = clip(plain(m) + (repeats ? ` (${repeats} more since the previous message)` : ""), 500);
    void track(pushToUsers(pushUsers, { title: t.server ? `${m.title}: ${clip(t.server.name, 60)}` : m.title, body, link: m.link, tag: dedupKey(e, t), level: m.level }));
  }
  const items: OutboxItem[] = [];
  if (urls.size || emails.size) {
    const b = await branding();
    if (urls.size) {
      const embed = buildEmbed(e, t.server, { repeats, panelName: b.panelName, panelUrl: env.PANEL_PUBLIC_URL });
      for (const u of urls) if (isWebhookUrl(u)) items.push({ channel: "discord", target: u, event: e.kind, payload: { embeds: [embed], username: clip(b.panelName, 80) } });
    }
    if (emails.size) {
      const mail = buildEmail(e, t.server, b, env.PANEL_PUBLIC_URL, { repeats });
      for (const to of emails) items.push({ channel: "email", target: to, event: e.kind, payload: mail });
    }
  }
  const ids = await enqueue(items);
  if (ids.length) await deliverDue({ ids });
}

// ---------- ontdubbelen ----------

interface Window {
  until: number;
  repeats: number;
  timer: ReturnType<typeof setTimeout> | null;
  latest: { e: NotifyEvent; t: Target } | null;
}
const windows = new Map<string, Window>();
export const clock: { now: () => number; timer: (fn: () => void, ms: number) => ReturnType<typeof setTimeout> } = {
  now: () => Date.now(),
  timer: (fn, ms) => setTimeout(fn, ms),
};

/** Alleen voor tests. */
export function resetNotify(): void {
  for (const w of windows.values()) if (w.timer) clearTimeout(w.timer);
  windows.clear();
  brandingCache = null;
}

function dedupKey(e: NotifyEvent, t: Target): string {
  const id =
    e.kind === "node_offline" || e.kind === "node_online"
      ? e.nodeName
      : e.kind === "dns_nameserver"
        ? `${e.hostname}:${e.state}`
      : e.kind === "node_maintenance"
        ? `${e.nodeName}:${e.ended}:${(t.users ?? []).join(",")}`
      : e.kind === "ssl_failed"
        ? e.hostname
        : e.kind === "login_new_ip"
          ? `${e.ip}:${(t.users ?? []).join(",")}`
        : e.kind === "login_method"
          ? `${e.change}:${(t.users ?? []).join(",")}`
          : e.kind === "usage_alarm"
            ? `${t.server?.uuid ?? "-"}:${e.metric}:${e.state}`
            : e.kind === "server_cloned"
              ? `${t.server?.uuid ?? "-"}:${e.targetName}:${e.result}`
              : e.kind === "mail_send_limit"
                ? `${e.address}:${e.blocked}`
                : e.kind === "mail_ip_blocked"
                  ? e.ip
                  : e.kind === "mail_access"
                    ? `${e.domainId}:${e.change}:${(t.users ?? []).join(",")}`
                    : e.kind === "uptime"
                      ? `${t.server?.uuid ?? "-"}:${e.target}:${e.checkKind}:${e.state}`
                      : e.kind === "error_new"
                        ? String(e.groupId)
                        : e.kind === "admin_created"
                          ? String(e.userId)
                        : e.kind === "domain_active"
                          ? `${e.domainKind}:${e.refId}`
                        : e.kind === "plan_delivery"
                          ? String(e.subscriptionId)
                        : (t.server?.uuid ?? "-");
  return `${e.kind}:${id}`;
}

/**
 * Meldt een gebeurtenis. Het eerste bericht gaat meteen; gelijke gebeurtenissen binnen het venster
 * worden geteld en aan het eind van het venster als één samenvattend bericht verstuurd. Gooit nooit.
 * Wacht niet op Discord/SMTP (tenzij `delivery.inline`); zie `flushNotify`.
 */
export async function notify(e: NotifyEvent, t: Target): Promise<void> {
  // Mislukte jobs en crashes ook in het foutenoverzicht (vóór het ontdubbelen: elk voorval telt).
  errorFromNotify(e, t);
  try {
    const key = dedupKey(e, t);
    const now = clock.now();
    const w = windows.get(key);
    if (w && now < w.until) {
      w.repeats++;
      w.latest = { e, t };
      return;
    }
    const win: Window = { until: now + COALESCE_MS[e.kind], repeats: 0, timer: null, latest: null };
    windows.set(key, win);
    win.timer = clock.timer(() => {
      if (windows.get(key) === win) windows.delete(key);
      if (win.repeats > 0 && win.latest) void track(deliver(win.latest.e, win.latest.t, win.repeats).catch((err) => console.error("[notify] summary:", err)));
    }, COALESCE_MS[e.kind]);
    win.timer.unref?.();
    const p = track(deliver(e, t, 0).catch((err) => console.error(`[notify] ${e.kind}:`, err)));
    if (delivery.inline) await p;
  } catch (err) {
    console.error(`[notify] ${e.kind}:`, err);
  }
}

/** Fouten die als melding binnenkomen naar het foutenoverzicht (observability/errors). Gooit nooit. */
function errorFromNotify(e: NotifyEvent, t: Target): void {
  const uuid = t.server?.uuid ?? null;
  const at = (p: string) => (uuid ? `/servers/${uuid}${p}` : null);
  let x: ErrorInput | null = null;
  switch (e.kind) {
    case "server_crashed":
      x = { source: "server_crash", kind: e.oom ? "oom" : "exit", message: [e.oom ? "out of memory (OOM-killed)" : e.exitCode === null ? "unknown exit" : `exit code ${e.exitCode}`, e.crashReport?.split("\n").find((l) => l.trim())?.slice(0, 300)].filter(Boolean).join(": "), link: at("") };
      break;
    case "backup_failed":
      x = { source: "backup", kind: uuid ? "server_backup" : "panel_backup", message: e.error, link: at("/backups") ?? "/admin/settings/disaster-recovery" };
      break;
    case "backup_verify_failed":
      x = { source: "backup_verify", kind: "restore_test", message: e.error, link: at("/backups") };
      break;
    case "install_failed":
      x = { source: "install", kind: "install", message: e.error, link: at("") };
      break;
    case "deploy_failed":
      x = { source: "deploy", kind: "git_deploy", message: e.error, link: at("/deploy") };
      break;
    case "server_cloned":
      if (e.result === "failed") x = { source: "clone", kind: "clone", message: e.error ?? "unknown error", link: at("") };
      break;
    case "server_move_failed":
      x = { source: "move", kind: "evacuation", message: e.error, link: uuid ? `/admin/servers/${uuid}` : null };
      break;
  }
  if (x) reportErrorLater({ ...x, serverUuid: uuid });
}

/** Server + eigenaar uit de database, als ontvangerslijst. */
export async function targetForServer(serverId: number): Promise<Target | null> {
  const [r] = await getDb().select({ s: schema.servers }).from(schema.servers).where(eq(schema.servers.id, serverId));
  if (!r) return null;
  const hook = serverHookOf(r.s);
  return { server: { uuid: r.s.uuid, name: r.s.name }, hooks: hook ? [hook] : [], admin: true, users: [r.s.ownerId] };
}

/** Testbericht; true bij succes. */
export async function sendTest(url: string, what: string): Promise<boolean> {
  const embed: Embed = {
    title: "Test notification",
    description: `This webhook is connected: ${what}.`,
    color: COLORS.green,
    timestamp: new Date().toISOString(),
    footer: { text: "Panel" },
  };
  return (await sendWebhook(url, [embed])).ok;
}
