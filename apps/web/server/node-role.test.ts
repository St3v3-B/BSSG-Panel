/**
 * DNS-only nodes (role "dns"): nooit een host. Elke plek die een node kiest of automatisch zoekt weigert of slaat hem
 * over (PRECONDITION_FAILED NODE_DNS_ONLY); de rol staat in de node-lijst; de hello van de daemon zet de rol.
 */
import { eq } from "drizzle-orm";
import { beforeAll, describe, expect, it } from "vitest";
import { POST as hello } from "@/app/api/remote/node/hello/route";
import { pickNode } from "./billing/core";
import { getDb, schema } from "./db";
import { OWNER, useHarness, type TestUser } from "./test/harness";

const h = useHarness();
let admin: TestUser, player: TestUser;
let dnsId = 0, dnsToken = "", fullId = 0, fullToken = "", uuid = "", gameId = 0;

const req = (token: string, body: unknown) =>
  new Request("http://panel.test/api/remote/node/hello", { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify(body) });
const params = { params: Promise.resolve({}) } as never;
const dnsOnly = { code: "PRECONDITION_FAILED", message: expect.stringMatching(/^NODE_DNS_ONLY/) };
const node = async (id: number) => (await getDb().select().from(schema.nodes).where(eq(schema.nodes.id, id)))[0]!;

beforeAll(async () => {
  admin = await h.user({ discordId: OWNER, name: "eigenaar", admin: true, totp: true });
  player = await h.user({ discordId: "320000000000000001", name: "speler" });
  gameId = await h.templateId("testgame");
  const d = await admin.api.admin.nodes.create({ name: "ns-only", fqdn: "ns.panel.test", daemonPort: 8080, sftpPort: 2022, maxRamMb: 4096, maxDiskMb: 9000, s3TargetId: null, role: "dns" });
  dnsId = d.node.id;
  dnsToken = d.token;
  expect(d.installCommand).toContain("install.sh --node-only --non-interactive --dns-only");
  expect(d.installCommand).toContain("DAEMON_TLS_PORT='8443'");
  expect(d.installCommand).not.toContain("SFTP_PORT");
  const f = await admin.api.admin.nodes.create({ name: "full2", fqdn: "full2.panel.test", daemonPort: 8080, sftpPort: 2022, maxRamMb: 0, maxDiskMb: 0, s3TargetId: null });
  fullId = f.node.id;
  fullToken = f.token;
  const s = await admin.api.admin.servers.create({
    name: "G", ownerId: player.id, nodeId: h.localNodeId, templateId: gameId,
    limits: { cpuPct: 100, ramMb: 512, swapMb: 0, diskMb: 1024 }, allocationIds: [await h.allocation(25610)], variables: {}, startOnInstall: false,
  });
  uuid = s.uuid;
  // Een vrije allocatie op de DNS-only node (bv. van vóór de omzetting): mag toch nooit gebruikt worden.
  await getDb().insert(schema.allocations).values({ nodeId: dnsId, ip: "192.0.2.53", port: 25700 });
}, 180_000);

describe("DNS-only node", () => {
  it("de rol staat in de node-lijst en in de gezondheid; geen domeinen, poort 8443, geen capaciteit", async () => {
    const list = await admin.api.admin.nodes.list();
    expect(list.find((n) => n.id === dnsId)).toMatchObject({ role: "dns", supportsDomains: false, publicPort: 8443, maxRamMb: 0, maxDiskMb: 0 });
    expect(list.find((n) => n.id === fullId)).toMatchObject({ role: "full" });
    expect((await admin.api.admin.nodes.get({ id: dnsId })).health.role).toBe("dns");
    expect((await admin.api.admin.dashboard()).nodes.find((n) => n.nodeId === dnsId)?.role).toBe("dns");
  });

  it("nooit een host: servers, allocaties, quota, pakketten, verplaatsen, klonen, evacuatie, relay, NPM, databasehosts", async () => {
    await expect(admin.api.admin.allocations.create({ nodeId: dnsId, ip: "192.0.2.53", ports: "25701", protocol: "both" })).rejects.toMatchObject(dnsOnly);
    const [alloc] = await getDb().select().from(schema.allocations).where(eq(schema.allocations.nodeId, dnsId));
    await expect(
      admin.api.admin.servers.create({ name: "X", ownerId: player.id, nodeId: dnsId, templateId: gameId, limits: { cpuPct: 100, ramMb: 512, swapMb: 0, diskMb: 1024 }, allocationIds: [alloc!.id], variables: {}, startOnInstall: false }),
    ).rejects.toMatchObject(dnsOnly);
    // Quotum: de DNS-node mag niet in de toegestane nodes; zelf aanmaken op die node faalt; de lijst laat hem weg.
    const q = { maxRamMb: 4096, maxDiskMb: 8192, maxCpuPct: 200, maxServers: 3, maxDatabases: 1, templateIds: null, maxPortsPerServer: null };
    await expect(admin.api.admin.users.setQuota({ id: player.id, ...q, nodeIds: [dnsId] })).rejects.toMatchObject(dnsOnly);
    await admin.api.admin.users.setQuota({ id: player.id, ...q, nodeIds: null });
    const mine = await player.api.account.quota();
    expect(mine!.nodes.map((n) => n.id)).not.toContain(dnsId);
    expect(mine!.nodes.map((n) => n.id)).toContain(h.localNodeId);
    await expect(player.api.servers.create({ name: "Y", templateId: gameId, nodeId: dnsId, limits: { cpuPct: 100, ramMb: 512, diskMb: 1024 }, ports: 1, variables: {} })).rejects.toMatchObject(dnsOnly);
    // Pakketten: niet als toegestane node; automatische plaatsing slaat hem over.
    const item = { type: "game" as const, templateIds: [gameId], ramMb: 512, cpuPct: 100, diskMb: 1024, maxDatabases: 0, maxBackups: 0, allocations: 1 };
    const plan = { name: "P", description: "x", priceCents: 100, currency: "EUR", visible: true, sortOrder: 0 };
    await expect(admin.api.admin.plans.create({ ...plan, items: [{ ...item, nodeIds: [dnsId] }] })).rejects.toMatchObject(dnsOnly);
    const picked = await getDb()
      .transaction(async (tx) => {
        const c = await pickNode(tx, { type: "game", nodeIds: [dnsId], ramMb: 512, diskMb: 1024, allocations: 1 });
        throw Object.assign(new Error("rollback"), { c });
      })
      .catch((e: Error & { c?: unknown }) => e.c ?? e);
    expect(picked).toMatchObject({ message: expect.stringMatching(/NO_CAPACITY|NO_NODE/) });
    // Verplaatsen en klonen naar de DNS-node.
    await expect(admin.api.admin.servers.transfer({ uuid, nodeId: dnsId })).rejects.toMatchObject(dnsOnly);
    await expect(admin.api.servers.clone({ uuid, name: "Kopie", nodeId: dnsId })).rejects.toMatchObject(dnsOnly);
    // Evacuatie: geen doel.
    await admin.api.admin.maintenance.set({ id: h.localNodeId, message: null, plannedStart: null, plannedEnd: null, notifyOwners: false });
    const ev = await admin.api.admin.maintenance.plan({ id: h.localNodeId });
    expect(JSON.stringify(ev)).not.toContain(`"nodeId":${dnsId},`);
    await expect(admin.api.admin.maintenance.evacuate({ id: h.localNodeId, items: [{ uuid, nodeId: dnsId }], concurrency: 1 })).rejects.toMatchObject(dnsOnly);
    await admin.api.admin.maintenance.end({ id: h.localNodeId });
    // Relay: niet als relay-node en zelf niet via een relay.
    await expect(admin.api.admin.nodes.setHttpRelay({ id: fullId, relayNodeId: dnsId })).rejects.toMatchObject({ message: expect.stringMatching(/RELAY_NOT_ALLOWED.*only runs DNS/) });
    await expect(admin.api.admin.nodes.setHttpRelay({ id: dnsId, relayNodeId: h.localNodeId })).rejects.toMatchObject({ message: expect.stringMatching(/RELAY_NOT_ALLOWED.*only runs DNS/) });
    expect((await admin.api.admin.nodes.relayStatus({ id: fullId })).candidates.map((c) => c.id)).not.toContain(dnsId);
    await expect(admin.api.admin.nodes.setNpm({ id: dnsId, settings: { url: "http://127.0.0.1:81", email: "a@panel.test", password: "x", forwardHost: null, forwardPort: null, ssl: "http", forceSsl: true } })).rejects.toMatchObject({ message: expect.stringMatching(/NPM_NOT_ALLOWED/) });
    // Databasehosts (phpMyAdmin/MariaDB): niet op een DNS-node.
    await expect(admin.api.admin.databaseHosts.create({ name: "x", host: "db.panel.test", port: 3306, adminUser: "root", adminPassword: "pw", nodeId: dnsId })).rejects.toMatchObject(dnsOnly);
  });

  it("hello: een DNS-only daemon registreert geen MariaDB; full ↔ dns volgt NODE_ROLE (dns alleen zonder servers)", async () => {
    expect((await hello(req(dnsToken, { version: "1", disk_quota_mode: "soft", has_mariadb: true, node_role: "dns" }), params)).status).toBe(204);
    expect(await getDb().select().from(schema.databaseHosts).where(eq(schema.databaseHosts.nodeId, dnsId))).toHaveLength(0);
    // Opnieuw geïnstalleerd zonder --dns-only: volledige node.
    await hello(req(dnsToken, { version: "1", disk_quota_mode: "soft", node_role: "full" }), params);
    expect((await node(dnsId)).role).toBe("full");
    await hello(req(dnsToken, { version: "1", disk_quota_mode: "soft", node_role: "dns" }), params);
    expect((await node(dnsId)).role).toBe("dns");
    // Oudere daemon zonder node_role: niets veranderen.
    await hello(req(fullToken, { version: "1", disk_quota_mode: "soft" }), params);
    expect((await node(fullId)).role).toBe("full");
    // De lokale node blijft altijd full; een node met servers wordt niet stilletjes dns.
    await hello(req(h.env.NODE_TOKEN!, { version: "1", disk_quota_mode: "soft", node_role: "dns" }), params);
    expect((await node(h.localNodeId)).role).toBe("full");
  });

  it("rol wijzigen: full → dns alleen zonder servers; lokale node nooit dns; dns → full mag", async () => {
    const base = { name: "full2", fqdn: "full2.panel.test", daemonPort: 8080, sftpPort: 2022, maxRamMb: 0, maxDiskMb: 0, s3TargetId: null, supportsDomains: true, publicPort: 443 };
    const r = await admin.api.admin.nodes.update({ id: fullId, ...base, role: "dns" });
    expect(r).toMatchObject({ role: "dns", supportsDomains: false, publicPort: 8443 });
    expect((await admin.api.admin.nodes.update({ id: fullId, ...base, role: "full" })).role).toBe("full");
    // Zonder role: ongewijzigd.
    expect((await admin.api.admin.nodes.update({ id: dnsId, ...base, name: "ns-only", fqdn: "ns.panel.test" })).role).toBe("dns");
    await expect(admin.api.admin.nodes.update({ id: h.localNodeId, ...base, role: "dns" })).rejects.toMatchObject({ message: expect.stringMatching(/^LOCAL_NODE/) });
    const [srv] = await getDb().select().from(schema.servers).where(eq(schema.servers.uuid, uuid));
    await getDb().update(schema.servers).set({ nodeId: fullId }).where(eq(schema.servers.id, srv!.id));
    await expect(admin.api.admin.nodes.update({ id: fullId, ...base, role: "dns" })).rejects.toMatchObject({ code: "CONFLICT", message: expect.stringMatching(/^NODE_HAS_SERVERS/) });
    await hello(req(fullToken, { version: "1", disk_quota_mode: "soft", node_role: "dns" }), params);
    expect((await node(fullId)).role).toBe("full");
    await getDb().update(schema.servers).set({ nodeId: h.localNodeId }).where(eq(schema.servers.id, srv!.id));
  });

  it("secundaire nameserver op de DNS-only node kan gewoon", async () => {
    const st = await admin.api.admin.nodes.dnsStatus({ id: dnsId });
    expect(st.available).toBe(true);
  });
});
