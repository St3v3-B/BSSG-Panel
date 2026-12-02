/**
 * Ingebouwde checks van Systeemstatus. Ze lezen wat er al is (node-cache, laatste mailrapport, laatste zonecontrole,
 * backups, updates) en draaien die controles niet opnieuw; alleen de host-checks vragen de daemon.
 * Nieuwe checks: een eigen bestand met registerCheck(...) en één import in ./index.ts (zie docs/system-status.md).
 */
import type { DaemonHostCheckReport, DnsZoneCheck } from "@panel/api";
import { and, desc, eq, gt, inArray, isNotNull } from "drizzle-orm";
import { getDb, schema } from "../db";
import { daemonFor, DaemonHttpError } from "../daemon";
import { getEnv } from "../env";
import { lastReport } from "../mail/checks";
import { nodeHealth } from "../routers/admin";
import { updatesEnabled, updatesSummary } from "../updates";
import { registerCheck, type CheckOutcome } from "./registry";

const nodeRow = async (id: number) => (await getDb().select().from(schema.nodes).where(eq(schema.nodes.id, id)))[0] ?? null;

// ---------- nodes ----------

registerCheck({
  id: "node.online",
  title: "Node online",
  category: "node",
  scope: "node",
  run: async (t) => {
    if (t.kind !== "node") return null;
    const n = await nodeRow(t.id);
    if (!n) return null;
    const h = await nodeHealth(n, 0);
    if (h.online) return { status: "ok", message: "Online", messageKey: "node.online.ok" };
    return { status: "fail", message: `Unreachable${h.error ? `: ${h.error}` : ""}`, messageKey: "node.online.offline", params: { error: h.error ?? "" }, fixAction: { kind: "link", href: `/admin/nodes/${t.id}` } };
  },
});

registerCheck({
  id: "node.version",
  title: "Daemon version",
  category: "node",
  scope: "node",
  run: async (t) => {
    if (t.kind !== "node") return null;
    const n = await nodeRow(t.id);
    if (!n) return null;
    const h = await nodeHealth(n, 0);
    if (!h.commit && !h.version) return { status: "unknown", message: "Version unknown", messageKey: "node.version.unknown" };
    if (h.outdated) return { status: "warn", message: "Daemon is behind the panel", messageKey: "node.version.outdated", params: { version: h.version ?? "" }, fixAction: { kind: "link", href: `/admin/nodes/${t.id}` } };
    return { status: "ok", message: "Up to date", messageKey: "node.version.ok", params: { version: h.version ?? "" } };
  },
});

// ---------- panel ----------

registerCheck({
  id: "panel.update",
  title: "Panel update",
  category: "panel",
  scope: "global",
  run: async () => {
    if (!(await updatesEnabled())) return null;
    const s = await updatesSummary([]);
    if (s.panelUpdates && s.panelUpdates > 0) return { status: "warn", message: `${s.panelUpdates} update(s) available`, messageKey: "panel.update.behind", params: { behind: s.panelUpdates, version: s.latestVersion ?? "" }, fixAction: { kind: "link", href: "/admin/settings/updates" } };
    return { status: "ok", message: "Up to date", messageKey: "panel.update.ok" };
  },
});

// ---------- backups: servers per node waarvan de laatste backup (afgelopen 7 dagen) mislukte ----------

registerCheck({
  id: "backups.servers",
  title: "Server backups",
  category: "node",
  scope: "node",
  run: async (t, { now }) => {
    if (t.kind !== "node") return null;
    const db = getDb();
    const since = new Date(now.getTime() - 7 * 86_400_000);
    const rows = await db
      .select({ serverId: schema.backups.serverId, name: schema.servers.name, status: schema.backups.status })
      .from(schema.backups)
      .innerJoin(schema.servers, eq(schema.servers.id, schema.backups.serverId))
      .where(and(eq(schema.servers.nodeId, t.id), gt(schema.backups.createdAt, since), inArray(schema.backups.status, ["completed", "failed"])))
      .orderBy(desc(schema.backups.createdAt));
    if (!rows.length) return null;
    const latest = new Map<number, { name: string; status: string }>();
    for (const r of rows) if (!latest.has(r.serverId)) latest.set(r.serverId, { name: r.name, status: r.status });
    const failed = [...latest.values()].filter((r) => r.status === "failed").map((r) => r.name);
    if (!failed.length) return { status: "ok", message: "Last backups succeeded", messageKey: "backups.servers.ok" };
    return { status: "warn", message: `Last backup failed: ${failed.join(", ")}`, messageKey: "backups.servers.failed", params: { count: failed.length, names: failed.slice(0, 5).join(", ") }, fixAction: { kind: "link", href: "/admin/errors" } };
  },
});

// ---------- mail: het laatste rapport van de systeemcheck (de mailmodule draait hem zelf elk uur) ----------

registerCheck({
  id: "mail.checks",
  title: "Mail system check",
  category: "mail",
  scope: "global",
  run: async (_t, { now }) => {
    if (!getEnv().MAIL_HOSTNAME) return null;
    const r = await lastReport();
    if (!r) return { status: "unknown", message: "Never checked", messageKey: "mail.checks.never", fixAction: { kind: "link", href: "/admin/mail" } };
    const failedReq = r.checks.filter((c) => c.required && !c.ok).map((c) => c.id);
    const failedOpt = r.checks.filter((c) => !c.required && !c.ok).map((c) => c.id);
    const stale = now.getTime() - r.checkedAt.getTime() > 26 * 3_600_000;
    if (failedReq.length) return { status: "fail", message: `Failed: ${failedReq.join(", ")}`, messageKey: "mail.checks.failed", params: { failed: failedReq.join(", ") }, fixAction: { kind: "link", href: "/admin/mail" } };
    if (failedOpt.length || stale) return { status: "warn", message: failedOpt.length ? `Warnings: ${failedOpt.join(", ")}` : "Report is older than a day", messageKey: failedOpt.length ? "mail.checks.warnings" : "mail.checks.stale", params: { failed: failedOpt.join(", ") }, fixAction: { kind: "link", href: "/admin/mail" } };
    return { status: "ok", message: "All checks passed", messageKey: "mail.checks.ok" };
  },
});

// ---------- eigen DNS: de laatste zonecontrole (NS bij de registrar, DS bij de parent) per zone ----------

registerCheck({
  id: "dns.zone",
  title: "DNS zone",
  category: "dns",
  scope: "domain",
  targets: async () => {
    const rows = await getDb().select({ name: schema.dnsZones.name }).from(schema.dnsZones).where(isNotNull(schema.dnsZones.verifiedAt)).orderBy(schema.dnsZones.name);
    return rows.map((r) => ({ kind: "domain" as const, name: r.name }));
  },
  run: async (t) => {
    if (t.kind !== "domain") return null;
    const [z] = await getDb().select({ id: schema.dnsZones.id, lastCheck: schema.dnsZones.lastCheck }).from(schema.dnsZones).where(eq(schema.dnsZones.name, t.name));
    if (!z) return null;
    const link = { kind: "link" as const, href: `/dns/${z.id}` };
    const c = z.lastCheck as DnsZoneCheck | null;
    if (!c) return [{ id: "dns.delegation", title: "Delegation", status: "unknown", message: "Not checked yet", messageKey: "dns.unchecked", fixAction: link }];
    const map = { ok: "ok", missing: "fail", wrong: "fail", partial: "warn", unchecked: "unknown", off: "ok" } as const;
    const out: CheckOutcome[] = [
      { id: "dns.delegation", title: "Delegation", status: map[c.delegation.status], message: `Delegation: ${c.delegation.status}`, messageKey: `dns.delegation.${c.delegation.status}`, params: { expected: c.delegation.expected.join(", "), actual: c.delegation.actual.join(", ") }, fixAction: c.delegation.status === "ok" ? null : link },
    ];
    // DNSSEC alleen zinvol als de delegatie klopt; "missing" is dan een waarschuwing (DS nog bij de registrar zetten).
    out.push({ id: "dns.dnssec", title: "DNSSEC", status: c.dnssec.status === "missing" ? "warn" : map[c.dnssec.status], message: `DNSSEC: ${c.dnssec.status}`, messageKey: `dns.dnssec.${c.dnssec.status}`, params: { expected: c.dnssec.expected.join(" | ") }, fixAction: c.dnssec.status === "ok" || c.dnssec.status === "off" ? null : link });
    return out;
  },
});

// ---------- checklist na installatie: host-hardening via de daemon (GET /api/system/host-checks) ----------

type HostCheck = DaemonHostCheckReport["checks"][number];

export const SSH_PASSWORD_COMMANDS = [
  "sudo install -d /etc/ssh/sshd_config.d",
  "echo 'PasswordAuthentication no' | sudo tee /etc/ssh/sshd_config.d/00-panel-hardening.conf",
  "sudo sshd -t && (sudo systemctl reload ssh || sudo systemctl reload sshd)",
];
export const SSH_ROOT_COMMANDS = [
  "sudo install -d /etc/ssh/sshd_config.d",
  "echo 'PermitRootLogin prohibit-password' | sudo tee /etc/ssh/sshd_config.d/01-panel-root.conf",
  "sudo sshd -t && (sudo systemctl reload ssh || sudo systemctl reload sshd)",
];
const FIREWALL_COMMANDS = ["sudo ufw allow OpenSSH", "sudo ufw allow 80,443/tcp", "sudo ufw status verbose", "sudo ufw enable"];

/** Daemon-uitslag → uitslag van de registry (tekst via messageKey `host.<id>.<code>`, commando's om te kopiëren). */
export function hostOutcome(c: HostCheck): CheckOutcome {
  const params: Record<string, string> = { ...(c.data ?? {}) };
  const o: CheckOutcome = { id: `host.${c.id}`, title: c.id, status: c.status, message: `${c.id}: ${c.code}`, messageKey: `host.${c.id}.${c.code}`, params, category: "security", checklist: true };
  if (c.status === "ok") return o;
  if (c.fix) o.fixAction = { kind: "action", id: c.fix };
  switch (c.id) {
    case "ssh_password_auth":
      // Nooit automatisch: wie nog geen werkende SSH-sleutel heeft, sluit zichzelf buiten.
      if (c.code === "enabled") Object.assign(o, { commands: SSH_PASSWORD_COMMANDS, fixHintKey: "host.ssh_password_auth.hint", fixHint: "Test key login in a second session first." });
      break;
    case "ssh_root_login":
      if (c.code === "password_allowed") Object.assign(o, { commands: SSH_ROOT_COMMANDS, fixHintKey: "host.ssh_root_login.hint" });
      break;
    case "firewall":
      Object.assign(o, { commands: FIREWALL_COMMANDS, fixHintKey: "host.firewall.hint", fixHint: "Allow SSH before enabling the firewall." });
      break;
    case "hostname_fqdn":
      Object.assign(o, { commands: [`sudo hostnamectl set-hostname ${params.mail_hostname || "<fqdn>"}`], fixHintKey: "host.hostname_fqdn.hint" });
      break;
    case "hosts_mapping":
      Object.assign(o, { fixHintKey: "host.hosts_mapping.hint" });
      break;
    case "dns_resolver":
      Object.assign(o, { commands: ["resolvectl status", "cat /etc/resolv.conf"], fixHintKey: "host.dns_resolver.hint" });
      break;
    case "time_sync":
      if (!c.fix) Object.assign(o, { commands: ["timedatectl status"] });
      break;
  }
  return o;
}

async function hostClient(nodeId: number) {
  const n = await nodeRow(nodeId);
  if (!n) return null;
  return daemonFor(n);
}

registerCheck({
  id: "host",
  title: "Host hardening",
  category: "security",
  scope: "node",
  checklist: true,
  timeoutMs: 25_000,
  run: async (t) => {
    if (t.kind !== "node") return null;
    const d = await hostClient(t.id);
    if (!d) return null;
    try {
      const r = await d.hostChecks(20_000);
      return r.checks.map((c) => hostOutcome(c));
    } catch (e) {
      if (e instanceof DaemonHttpError && e.status === 404) return [{ id: "host.daemon", title: "host", status: "unknown", message: "Daemon too old for host checks", messageKey: "host.daemon.too_old", checklist: true, fixAction: { kind: "link", href: `/admin/nodes/${t.id}` } }];
      throw e;
    }
  },
  fix: {
    enable_ntp: async (t) => {
      if (t.kind !== "node") return;
      const d = await hostClient(t.id);
      if (d) await d.hostFix("enable_ntp");
    },
  },
});
