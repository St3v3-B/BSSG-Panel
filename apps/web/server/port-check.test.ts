import { createSocket } from "node:dgram";
import { createServer, type AddressInfo } from "node:net";
import { eq } from "drizzle-orm";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { getDb, schema } from "./db";
import { probeHooks } from "./observability/probe";
import { interpret, portCheckDeps, probeFromPanel, udpPayload, vantagesFor, type ProbeTarget, type RawResult } from "./port-check";
import { portCheckCache } from "./port-check-cache";
import { OWNER, useHarness, type TestUser } from "./test/harness";

describe("interpret", () => {
  const r = (state: RawResult["state"]): RawResult => ({ port: 1, proto: "tcp", state, latencyMs: 1, error: null });
  it("TCP: open, geweigerd of geen antwoord = dicht, fout = onbekend", () => {
    expect(interpret({ proto: "tcp" }, r("open"))).toEqual({ state: "open", reason: null });
    expect(interpret({ proto: "tcp" }, r("refused"))).toEqual({ state: "closed", reason: "refused" });
    expect(interpret({ proto: "tcp" }, r("timeout"))).toEqual({ state: "closed", reason: "timeout" });
    expect(interpret({ proto: "tcp" }, r("error"))).toEqual({ state: "unknown", reason: "error" });
    expect(interpret({ proto: "tcp" }, null)).toEqual({ state: "unknown", reason: null });
  });
  it("UDP zonder antwoord: alleen bij Bedrock dicht, anders onbekend (geen vals rood)", () => {
    expect(interpret({ proto: "udp", kind: "bedrock" }, r("timeout"))).toEqual({ state: "closed", reason: "no_reply" });
    expect(interpret({ proto: "udp", kind: "generic" }, r("timeout"))).toEqual({ state: "unknown", reason: "no_reply" });
    expect(interpret({ proto: "udp", kind: "generic" }, r("refused"))).toEqual({ state: "closed", reason: "refused" });
  });
  it("Bedrock-ping heeft het RakNet-formaat", () => {
    const b = udpPayload("bedrock");
    expect(b.length).toBe(33);
    expect(b[0]).toBe(1);
    expect(b.subarray(9, 25).toString("hex")).toBe("00ffff00fefefefefdfdfdfd12345678");
    expect(udpPayload("generic").subarray(0, 5).toString("hex")).toBe("ffffffff54");
  });
});

describe("probeFromPanel (alleen 127.0.0.1)", () => {
  afterEach(() => void (probeHooks.allowPrivate = false));
  it("weigert privé-adressen zonder testhaak", async () => {
    const [x] = await probeFromPanel("127.0.0.1", [{ port: 1, proto: "tcp" }], 500);
    expect(x).toMatchObject({ state: "error", error: "blocked address" });
  });
  it("TCP open/geweigerd, UDP antwoord/ICMP/stil", async () => {
    probeHooks.allowPrivate = true;
    const tcp = createServer((s) => s.destroy());
    await new Promise<void>((r) => tcp.listen(0, "127.0.0.1", r));
    const closedSrv = createServer();
    await new Promise<void>((r) => closedSrv.listen(0, "127.0.0.1", r));
    const closed = (closedSrv.address() as AddressInfo).port;
    await new Promise((r) => closedSrv.close(r));
    const echo = createSocket("udp4");
    echo.on("message", (m, from) => echo.send(m[0] === 1 ? Buffer.from([0x1c]) : Buffer.from("x"), from.port, from.address));
    await new Promise<void>((r) => echo.bind(0, "127.0.0.1", r));
    const silent = createSocket("udp4");
    await new Promise<void>((r) => silent.bind(0, "127.0.0.1", r));
    const udpClosed = createSocket("udp4");
    await new Promise<void>((r) => udpClosed.bind(0, "127.0.0.1", r));
    const udpClosedPort = udpClosed.address().port;
    await new Promise<void>((r) => udpClosed.close(r));
    try {
      const targets: ProbeTarget[] = [
        { port: (tcp.address() as AddressInfo).port, proto: "tcp" },
        { port: closed, proto: "tcp" },
        { port: echo.address().port, proto: "udp", kind: "bedrock" },
        { port: udpClosedPort, proto: "udp", kind: "generic" },
        { port: silent.address().port, proto: "udp", kind: "bedrock" },
      ];
      const out = await probeFromPanel("127.0.0.1", targets, 600);
      expect(out.map((x) => x.state)).toEqual(["open", "refused", "open", "refused", "timeout"]);
    } finally {
      tcp.close();
      echo.close();
      silent.close();
    }
  });
});

const h = useHarness({ env: { NODE_PUBLIC_IP: "203.0.113.10" } });
const limits = { cpuPct: 100, ramMb: 1024, swapMb: 0, diskMb: 1024 };
let admin: TestUser, alice: TestUser, bob: TestUser;
let uuid = "";
type NodeRow = typeof schema.nodes.$inferSelect;
let remote: NodeRow, sameIp: NodeRow;
const ips = new Map<number, string>();
const panelCalls: string[] = [];
const nodeCalls: string[] = [];
let online = new Set<number>();

beforeAll(async () => {
  admin = await h.user({ discordId: OWNER, name: "eigenaar", admin: true, totp: true });
  alice = await h.user({ discordId: "290000000000000071", name: "alice" });
  bob = await h.user({ discordId: "290000000000000072", name: "bob" });
  const a1 = await h.allocation(34500, "0.0.0.0");
  const a2 = await h.allocation(34501, "0.0.0.0");
  uuid = (await admin.api.admin.servers.create({ name: "Thuis", ownerId: alice.id, nodeId: h.localNodeId, templateId: await h.templateId("testgame"), limits, allocationIds: [a1, a2], variables: {}, startOnInstall: false })).uuid;
  const db = getDb();
  [remote] = await db.insert(schema.nodes).values({ name: "vps", fqdn: "node2.test", tokenHash: "pc-vps", tokenEnc: "x" }).returning() as [NodeRow];
  [sameIp] = await db.insert(schema.nodes).values({ name: "zolder", fqdn: "node3.test", tokenHash: "pc-zolder", tokenEnc: "x" }).returning() as [NodeRow];
  ips.set(h.localNodeId, "203.0.113.10").set(remote.id, "198.51.100.7").set(sameIp.id, "203.0.113.10");
  portCheckDeps.nodeIp = async (n) => {
    const ip = ips.get(n.id);
    if (!ip) throw new Error("NODE_IP_UNKNOWN");
    return ip;
  };
  portCheckDeps.lanIp = async () => "192.168.178.20";
  portCheckDeps.online = async (ids) => new Set(ids.filter((id) => online.has(id)));
  // Panel: alles open; node: eerste poort open, de rest dicht (geen port-forward).
  portCheckDeps.fromPanel = async (host, t) => (panelCalls.push(host), t.map((x) => ({ port: x.port, proto: x.proto, state: "open", latencyMs: 5, error: null })));
  portCheckDeps.fromNode = async (n, host, t) => (nodeCalls.push(`${n.name}:${host}`), t.map((x, i) => ({ port: x.port, proto: x.proto, state: i === 0 ? "open" : "timeout", latencyMs: 9, error: null })));
}, 180_000);

afterEach(() => {
  portCheckCache.clear();
  panelCalls.length = 0;
  nodeCalls.length = 0;
  online = new Set();
});

const setStatus = (status: "online" | "offline") => getDb().update(schema.servers).set({ status }).where(eq(schema.servers.uuid, uuid));

describe("meetpunt", () => {
  it("lokale node: nooit het panel; alleen online nodes met een ander IP", async () => {
    const [local] = await getDb().select().from(schema.nodes).where(eq(schema.nodes.id, h.localNodeId));
    expect(await vantagesFor(local!, "203.0.113.10")).toEqual([]);
    online = new Set([remote.id, sameIp.id]);
    expect((await vantagesFor(local!, "203.0.113.10")).map((v) => (v.kind === "node" ? v.node.name : v.kind))).toEqual(["vps"]);
  });
  it("remote node met eigen IP: het panel; met het IP van het panel: een andere node", async () => {
    online = new Set([h.localNodeId, remote.id, sameIp.id]);
    expect((await vantagesFor(remote, "198.51.100.7")).map((v) => (v.kind === "node" ? v.node.name : v.kind))).toEqual(["panel"]);
    expect((await vantagesFor(sameIp, "203.0.113.10")).map((v) => (v.kind === "node" ? v.node.name : v.kind))).toEqual(["vps"]);
  });
});

describe("servers.checkPorts", () => {
  it("vreemde gebruiker: FORBIDDEN", async () => {
    await expect(bob.api.servers.checkPorts({ uuid })).rejects.toThrow(/FORBIDDEN|NO_ACCESS/);
    await expect(bob.api.servers.portCheck({ uuid })).rejects.toThrow(/FORBIDDEN|NO_ACCESS/);
  });

  it("server uit: niets gemeten, alles onbekend", async () => {
    await setStatus("offline");
    online = new Set([remote.id]);
    const r = await alice.api.servers.checkPorts({ uuid });
    expect(r.unavailable).toBe("SERVER_OFFLINE");
    expect(r.ports.every((p) => p.state === "unknown")).toBe(true);
    expect(nodeCalls).toEqual([]);
  });

  it("geen ander meetpunt: eerlijk onbekend", async () => {
    await setStatus("online");
    const r = await alice.api.servers.checkPorts({ uuid });
    expect(r.vantage).toBeNull();
    expect(r.unavailable).toBe("NO_EXTERNAL_VANTAGE");
    expect(r.ports.every((p) => p.state === "unknown")).toBe(true);
    expect(panelCalls).toEqual([]);
  });

  it("lokale node: via een andere node; dichte poort met forward-doel, gecachet en in het overzicht", async () => {
    await setStatus("online");
    online = new Set([remote.id]);
    const r = await alice.api.servers.checkPorts({ uuid });
    expect(r.vantage).toEqual({ kind: "node", nodeName: "vps" });
    expect(nodeCalls).toEqual(["vps:203.0.113.10"]);
    expect(panelCalls).toEqual([]);
    expect(r.lanIp).toBe("192.168.178.20");
    expect(r.behindNat).toBe(true);
    const tcp = r.ports.filter((p) => p.protocol === "tcp");
    expect(tcp.map((p) => [p.port, p.state])).toEqual([[34500, "open"], [34501, "closed"]]);
    expect(tcp[1]).toMatchObject({ reason: "timeout", host: "203.0.113.10", forwardTo: "192.168.178.20" });
    // UDP zonder antwoord (geen Bedrock): onbekend, niet dicht.
    expect(r.ports.filter((p) => p.protocol === "udp").every((p) => p.state !== "closed")).toBe(true);

    expect((await alice.api.servers.portCheck({ uuid }))?.checkedAt).toEqual(r.checkedAt);
    // Binnen 20 s: de cache, geen nieuwe meting.
    await alice.api.servers.checkPorts({ uuid });
    expect(nodeCalls).toHaveLength(1);
    const list = await alice.api.servers.list();
    expect(list.find((s) => s.uuid === uuid)?.closedPorts).toEqual(["34501/TCP"]);
  });
});

describe("admin.nodes.checkSftpPort", () => {
  it("remote node met eigen IP: vanaf het panel; alleen admin", async () => {
    await expect(alice.api.admin.nodes.checkSftpPort({ id: remote.id })).rejects.toThrow(/NOT_ADMIN/);
    const r = await admin.api.admin.nodes.checkSftpPort({ id: remote.id });
    expect(r.vantage).toEqual({ kind: "panel", nodeName: null });
    expect(panelCalls).toEqual(["198.51.100.7"]);
    expect(r.ports).toEqual([expect.objectContaining({ port: 2022, protocol: "tcp", role: "sftp", state: "open" })]);
  });
});
