/**
 * Mock van Beheer › Systeemstatus (admin.systemStatus): een vaste set uitslagen per node, per domein en voor het panel,
 * met een checklist na installatie die nog open staat. Negeren, "los dit op" en de banner leven in het geheugen.
 */
import { TRPCError } from "@trpc/server";
import type * as s from "../schemas";
import type { Implementation } from "../trpc-builder";

type I = Implementation["admin"]["systemStatus"];

const SSH_COMMANDS = [
  "sudo install -d /etc/ssh/sshd_config.d",
  "echo 'PasswordAuthentication no' | sudo tee /etc/ssh/sshd_config.d/00-panel-hardening.conf",
  "sudo sshd -t && (sudo systemctl reload ssh || sudo systemctl reload sshd)",
];

export function createSystemStatusMock(o: { nodes: () => Array<{ id: number; name: string }> }): { systemStatus: I } {
  const now = () => new Date();
  let lastRunAt: Date | null = new Date(Date.now() - 6 * 60_000);
  let dismissed = false;
  const ignored = new Set<string>();
  const fixed = new Set<string>();

  const base = (r: Partial<s.SystemCheckResult> & Pick<s.SystemCheckResult, "checkId" | "category" | "target" | "status" | "title" | "message">): s.SystemCheckResult => {
    const t = r.target;
    const key = `${r.checkId}|${t.kind === "global" ? "global" : t.kind === "node" ? `node:${t.id}` : `domain:${t.name}`}`;
    return { key, messageKey: null, params: {}, fixHint: null, fixHintKey: null, commands: [], fixAction: null, checklist: false, checkedAt: lastRunAt ?? now(), ignored: ignored.has(key), ...r };
  };

  function results(): s.SystemCheckResult[] {
    const out: s.SystemCheckResult[] = [];
    out.push(base({ checkId: "panel.update", category: "panel", target: { kind: "global" }, status: "warn", title: "Panel update", message: "2 updates available", messageKey: "panel.update.behind", params: { behind: "2", version: "0.9.9" }, fixAction: { kind: "link", href: "/admin/settings/updates" } }));
    out.push(base({ checkId: "backups.panel", category: "panel", target: { kind: "global" }, status: "ok", title: "Panel backup", message: "Last panel backup succeeded", messageKey: "backups.panel.ok", params: {} }));
    out.push(base({ checkId: "mail.checks", category: "mail", target: { kind: "global" }, status: "fail", title: "Mail system check", message: "1 required check failed: port25_out", messageKey: "mail.checks.failed", params: { failed: "port25_out" }, fixAction: { kind: "link", href: "/admin/mail" } }));
    out.push(base({ checkId: "dns.delegation", category: "dns", target: { kind: "domain", name: "voorbeeld.test" }, status: "ok", title: "Delegation", message: "NS at the registrar match", messageKey: "dns.delegation.ok" }));
    out.push(base({ checkId: "dns.dnssec", category: "dns", target: { kind: "domain", name: "voorbeeld.test" }, status: "warn", title: "DNSSEC", message: "No DS record at the parent", messageKey: "dns.dnssec.missing", fixAction: { kind: "link", href: "/dns" } }));
    for (const n of o.nodes()) {
      const node = { kind: "node" as const, id: n.id, name: n.name };
      const first = n.id === o.nodes()[0]?.id;
      out.push(base({ checkId: "node.online", category: "node", target: node, status: "ok", title: "Node online", message: "Online", messageKey: "node.online.ok" }));
      out.push(base({ checkId: "node.version", category: "node", target: node, status: first ? "ok" : "warn", title: "Daemon version", message: first ? "Up to date" : "Behind the panel", messageKey: first ? "node.version.ok" : "node.version.outdated", fixAction: first ? null : { kind: "link", href: `/admin/nodes/${n.id}` } }));
      out.push(base({ checkId: "backups.servers", category: "node", target: node, status: first ? "warn" : "ok", title: "Server backups", message: first ? "1 server's last backup failed" : "No failed backups", messageKey: first ? "backups.servers.failed" : "backups.servers.ok", params: { count: "1", names: "survival" }, fixAction: first ? { kind: "link", href: "/admin/backups" } : null }));
      const host = (id: string, status: s.SystemCheckStatus, code: string, extra: Partial<s.SystemCheckResult> = {}) =>
        out.push(base({ checkId: `host.${id}`, category: "security", target: node, status, title: id, message: code, messageKey: `host.${id}.${code}`, checklist: true, ...extra }));
      host("dns_resolver", "ok", "ok", { params: { nameservers: "127.0.0.53", name: "cloudflare.com" } });
      host("hostname_fqdn", first ? "ok" : "warn", first ? "ok" : "not_fqdn", { params: { hostname: first ? "node1.test" : "vps123" } });
      host("hosts_mapping", "ok", first ? "ok" : "not_mailhost", { params: {} });
      const ntpFixed = fixed.has(`host.time_sync|node:${n.id}`);
      host("time_sync", ntpFixed ? "ok" : "fail", ntpFixed ? "ok" : "ntp_off", { fixAction: ntpFixed ? null : { kind: "action", id: "enable_ntp" }, params: { timezone: "Europe/Amsterdam" } });
      host("ssh_password_auth", "warn", "enabled", { params: { value: "yes", file: "/etc/ssh/sshd_config.d/50-cloud-init.conf" }, commands: SSH_COMMANDS, fixHintKey: "host.ssh_password_auth.hint" });
      host("ssh_root_login", "ok", "ok", { params: { value: "prohibit-password" } });
      host("firewall", first ? "ok" : "warn", first ? "ok" : "none", { params: { firewall: "ufw" }, commands: first ? [] : ["sudo ufw allow OpenSSH", "sudo ufw allow 80,443/tcp", "sudo ufw enable"], fixHintKey: first ? null : "host.firewall.hint" });
    }
    return out;
  }

  const checklist = (): s.SystemChecklistState => {
    const items = results().filter((r) => r.checklist);
    const open = items.filter((r) => r.status !== "ok" && !r.ignored).length;
    return { show: !dismissed && open > 0, open, total: items.length };
  };

  const overview = (): s.SystemStatusOverview => {
    // Zoals de echte registry: rood bovenaan, genegeerd onderaan.
    const rank = { fail: 0, warn: 1, unknown: 2, ok: 3 } as const;
    const rs = results().sort((a, b) => Number(a.ignored) - Number(b.ignored) || rank[a.status] - rank[b.status] || a.key.localeCompare(b.key));
    return {
      results: rs,
      lastRunAt,
      running: false,
      checklist: checklist(),
      checks: [...new Map(rs.map((r) => [r.checkId, { id: r.checkId, category: r.category, scope: r.target.kind }])).values()],
    };
  };

  const find = (key: string) => {
    const r = results().find((x) => x.key === key);
    if (!r) throw new TRPCError({ code: "NOT_FOUND", message: "CHECK_NOT_FOUND" });
    return r;
  };

  return {
    systemStatus: {
      list: () => overview(),
      run: () => {
        lastRunAt = now();
        return overview();
      },
      ignore: ({ input }) => {
        find(input.key);
        if (input.ignored) ignored.add(input.key);
        else ignored.delete(input.key);
        return { ok: true };
      },
      fix: ({ input }) => {
        const r = find(input.key);
        if (r.fixAction?.kind !== "action") throw new TRPCError({ code: "BAD_REQUEST", message: "FIX_NOT_AVAILABLE" });
        fixed.add(input.key);
        return find(input.key);
      },
      checklist: () => checklist(),
      dismissChecklist: () => {
        dismissed = true;
        return { ok: true };
      },
    },
  };
}
