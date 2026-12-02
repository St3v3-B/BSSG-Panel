import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { OWNER, useHarness, type TestUser } from "../test/harness";
import { clearStoredStatus, initChecklist, setStatusStore } from "./index";

const h = useHarness();
let admin: TestUser, user: TestUser;

const report = (ntp: "yes" | "no") => ({
  checked_at: new Date().toISOString(),
  hostname: "node1.test",
  checks: [
    { id: "dns_resolver", status: "ok", code: "ok", data: { nameservers: "127.0.0.53" } },
    { id: "time_sync", status: ntp === "yes" ? "ok" : "fail", code: ntp === "yes" ? "ok" : "ntp_off", ...(ntp === "no" ? { fix: "enable_ntp" } : {}) },
    { id: "ssh_password_auth", status: "warn", code: "enabled", data: { value: "yes" } },
    { id: "firewall", status: "warn", code: "none" },
  ],
});

beforeAll(async () => {
  admin = await h.user({ discordId: OWNER, name: "eigenaar", admin: true, totp: true });
  user = await h.user({ discordId: "293000000000000001", name: "gewoon" });
});

beforeEach(async () => {
  setStatusStore(null);
  await clearStoredStatus();
});

describe("admin.systemStatus", () => {
  it("is admin-only", async () => {
    await expect(user.api.admin.systemStatus.list()).rejects.toMatchObject({ code: "FORBIDDEN" });
  });

  it("runs the built-in checks, host checks via the daemon, fix and ignore", async () => {
    let ntp: "yes" | "no" = "no";
    h.daemon.override = (r) => {
      if (r.path === "/api/system/host-checks") return { status: 200, body: report(ntp) };
      if (r.path === "/api/system/host-fix" && r.method === "POST") {
        ntp = "yes";
        return { status: 200, body: report(ntp) };
      }
      return undefined;
    };
    await initChecklist(async () => true);
    const empty = await admin.api.admin.systemStatus.list();
    expect(empty.lastRunAt).toBeNull();
    expect(empty.checks.map((c) => c.id)).toEqual(expect.arrayContaining(["node.online", "node.version", "host", "mail.checks", "dns.zone", "backups.servers", "panel.update"]));

    const o = await admin.api.admin.systemStatus.run();
    expect(o.lastRunAt).not.toBeNull();
    const key = `host.time_sync|node:${h.localNodeId}`;
    const time = o.results.find((r) => r.key === key)!;
    expect(time).toMatchObject({ status: "fail", category: "security", checklist: true, messageKey: "host.time_sync.ntp_off", fixAction: { kind: "action", id: "enable_ntp" } });
    expect(o.results[0]!.status).toBe("fail"); // rood bovenaan
    const ssh = o.results.find((r) => r.key === `host.ssh_password_auth|node:${h.localNodeId}`)!;
    expect(ssh.fixAction).toBeNull(); // nooit automatisch
    expect(ssh.commands.join("\n")).toContain("PasswordAuthentication no");
    expect(o.checklist).toMatchObject({ show: true, total: 4 });

    // Los dit op: alleen de veilige actie, daarna opnieuw gecontroleerd.
    await expect(admin.api.admin.systemStatus.fix({ key: ssh.key })).rejects.toMatchObject({ code: "BAD_REQUEST", message: "FIX_NOT_AVAILABLE" });
    const fixed = await admin.api.admin.systemStatus.fix({ key });
    expect(fixed.status).toBe("ok");
    expect(h.daemon.requests.some((r) => r.path === "/api/system/host-fix" && (r.body as { action: string }).action === "enable_ntp")).toBe(true);

    // Negeren tot de checklist klaar is.
    await admin.api.admin.systemStatus.ignore({ key: ssh.key, ignored: true });
    expect((await admin.api.admin.systemStatus.checklist()).open).toBe(1);
    await admin.api.admin.systemStatus.ignore({ key: `host.firewall|node:${h.localNodeId}`, ignored: true });
    expect(await admin.api.admin.systemStatus.checklist()).toMatchObject({ show: false, open: 0 });
    await expect(admin.api.admin.systemStatus.ignore({ key: "nope|global", ignored: true })).rejects.toMatchObject({ code: "NOT_FOUND" });
    h.daemon.override = null;
  });

  it("an old daemon without host checks gives unknown, not an error", async () => {
    h.daemon.override = (r) => (r.path === "/api/system/host-checks" ? { status: 404, body: { error: "not_found", message: "unknown path" } } : undefined);
    const o = await admin.api.admin.systemStatus.run({ checkId: "host" });
    expect(o.results.find((r) => r.checkId === "host.daemon")).toMatchObject({ status: "unknown", messageKey: "host.daemon.too_old" });
    await admin.api.admin.systemStatus.dismissChecklist();
    expect((await admin.api.admin.systemStatus.checklist()).show).toBe(false);
    h.daemon.override = null;
  });
});
