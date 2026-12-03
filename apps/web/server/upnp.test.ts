import { beforeAll, describe, expect, it } from "vitest";
import { OWNER, useHarness, type TestUser } from "./test/harness";

const h = useHarness();
let admin: TestUser, player: TestUser;
const settings = { enabled: true, games: true, sftp: true, web: false, mail: false };

beforeAll(async () => {
  admin = await h.user({ discordId: OWNER, name: "eigenaar", admin: true, totp: true });
  player = await h.user({ discordId: "290000000000000071", name: "speler" });
});

describe("UPnP op een node", () => {
  it("alleen voor admins", async () => {
    await expect(player.api.admin.nodes.upnp({ id: h.localNodeId })).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(player.api.admin.nodes.setUpnp({ id: h.localNodeId, settings })).rejects.toMatchObject({ code: "FORBIDDEN" });
  });

  it("status en instellen via de daemon", async () => {
    let sent: unknown = null;
    h.daemon.override = (r) => {
      if (!r.path.startsWith("/api/upnp")) return undefined;
      if (r.method === "PUT") sent = r.body;
      return { status: 200, body: { settings: r.method === "PUT" ? settings : { enabled: false, games: false, sftp: false, web: false, mail: false }, state: r.method === "PUT" ? "working" : "off", double_nat: true, leftover: 0, checked_at: "2026-12-03T10:00:00Z", ports: [{ port: 2022, proto: "tcp", kind: "sftp", state: "open" }] } };
    };
    try {
      expect(await admin.api.admin.nodes.upnp({ id: h.localNodeId })).toMatchObject({ supported: true, state: "off", settings: { enabled: false, games: true, mail: false } });
      const st = await admin.api.admin.nodes.setUpnp({ id: h.localNodeId, settings });
      expect(sent).toEqual(settings);
      expect(st).toMatchObject({ state: "working", doubleNat: true, settings, ports: [{ port: 2022, kind: "sftp", state: "open", serverName: null }] });
      expect(st.checkedAt).toBeInstanceOf(Date);
    } finally {
      h.daemon.override = null;
    }
  });

  it("oude daemon: niet ondersteund", async () => {
    h.daemon.override = (r) => (r.path.startsWith("/api/upnp") ? { status: 404, body: { error: "not_found" } } : undefined);
    try {
      expect((await admin.api.admin.nodes.upnp({ id: h.localNodeId })).supported).toBe(false);
      await expect(admin.api.admin.nodes.setUpnp({ id: h.localNodeId, settings })).rejects.toThrow(/UPNP_UNSUPPORTED/);
    } finally {
      h.daemon.override = null;
    }
  });
});
