/**
 * Panelrecords voor mail en gameservers in een zone op eigen DNS (echte PowerDNS): MX/SPF/DMARC/MTA-STS/TLS-RPT/autoconfig
 * van een geverifieerd maildomein, A + SRV `_minecraft._tcp` van een gameserver, en een conflict met een eigen SPF.
 */
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { exchangeJoinCode } from "../join";
import { setCheckDeps } from "../join-checks";
import { joinChecks } from "../join-routes";
import { getDb, schema } from "../db";
import { setDnsLookup } from "../lib/dns";
import { query } from "../lib/dnswire";
import { startDnsStack, type DnsStack } from "../test/docker-dns";
import { OWNER, useHarness, type TestUser } from "../test/harness";
import { dnsTouch } from "./zones";

let st: DnsStack;
const env: Record<string, string> = {};
beforeAll(async () => {
  st = await startDnsStack();
  Object.assign(env, { NODE_PUBLIC_IP: "192.0.2.10", MAIL_HOSTNAME: "mail.panel.test", MAIL_PUBLIC_IPV4: "192.0.2.25", PDNS_API_URL: st.apiUrl, PDNS_API_KEY: st.apiKey, PDNS_DB_PASSWORD: "pdnspdnspdnspdnspdns1234", DNS_PRIMARY_HOSTNAME: "ns1.panel.test", DNS_PRIMARY_IPV4: "192.0.2.53" });
}, 180_000);
const h = useHarness({ env });
afterAll(async () => {
  setDnsLookup(null);
  await st?.stop();
});

const ZONE = "spel.test";
const ask = (name: string, type: string) => query("127.0.0.1", name, type, { port: st.udpPort, tcpPort: st.tcpPort, timeoutMs: 3000 });
let admin: TestUser, alice: TestUser;
let zoneId = 0;

beforeAll(async () => {
  setDnsLookup({ a: async () => [], aaaa: async () => [], cname: async () => [], ns: async () => [], srv: async () => [], txt: async () => [] });
  h.daemon.override = (r) => (r.path.startsWith("/api/pdns/") ? { status: 204 } : undefined);
  admin = await h.user({ discordId: OWNER, name: "eigenaar", admin: true, totp: true });
  alice = await h.user({ discordId: "297000000000000001", name: "alice" });
  await admin.api.admin.dnsServer.setEnabled({ enabled: true });
  // Alice heeft toegang tot eigen DNS (anders is haar zone alleen-lezen; zie access.test.ts).
  await admin.api.admin.users.setDnsZones({ id: alice.id, maxZones: 5 });
  zoneId = (await admin.api.dns.zones.create({ name: ZONE, ownerUserId: alice.id })).id;
}, 180_000);

describe("panelrecords voor mail en gameservers", () => {
  it("maildomein: MX, SPF, DMARC, MTA-STS, TLS-RPT en autoconfig in de zone; een eigen tweede SPF is een conflict", async () => {
    await alice.api.dns.records.set({ zoneId, name: "@", type: "TXT", ttl: 300, values: ["v=spf1 include:elders.test -all"], previous: null });
    await getDb().insert(schema.mailDomains).values({ domain: ZONE, ownerUserId: alice.id, verifiedAt: new Date() });
    await dnsTouch(ZONE);
    const z = await alice.api.dns.zones.get({ id: zoneId });
    const vals = (n: string, t: string) => z.rrsets.find((r) => r.name === n && r.type === t)?.values ?? [];
    expect(vals("@", "MX")).toEqual([{ value: "10 mail.panel.test", managed: { source: "mail", ref: `${ZONE}:mx` } }]);
    expect(vals("_dmarc", "TXT")[0]!.value).toMatch(/^v=DMARC1;/);
    expect(vals("_mta-sts", "TXT")[0]!.value).toMatch(/^v=STSv1; id=/);
    expect(vals("mta-sts", "CNAME")[0]!.value).toBe("mail.panel.test");
    expect(vals("_smtp._tls", "TXT")[0]!.value).toMatch(/^v=TLSRPTv1; rua=mailto:/);
    expect(vals("autoconfig", "CNAME")[0]!.value).toBe("mail.panel.test");
    expect(vals("_imaps._tcp", "SRV")[0]!.value).toBe("0 1 993 mail.panel.test");
    // SPF: de eigen waarde blijft staan, het panel meldt het conflict.
    expect(vals("@", "TXT")).toEqual([{ value: "v=spf1 include:elders.test -all", managed: null }]);
    expect(z.conflictList).toContainEqual(expect.objectContaining({ name: ZONE, type: "TXT", source: "mail", found: ['"v=spf1 include:elders.test -all"'] }));
    expect((await ask(ZONE, "MX")).answers[0]!.content).toBe("10 mail.panel.test.");
    // Eigen SPF weg → het panel zet de zijne bij de volgende synchronisatie.
    await alice.api.dns.records.delete({ zoneId, name: "@", type: "TXT" });
    const s = await alice.api.dns.zones.sync({ id: zoneId });
    expect(s.rrsets.find((r) => r.name === "@" && r.type === "TXT")!.values).toEqual([{ value: "v=spf1 mx -all", managed: { source: "mail", ref: `${ZONE}:spf` } }]);
    expect(s.conflicts).toBe(0);
  });

  it("node-domein in de zone: A/AAAA (TTL 300) na de join, verhuist mee bij een nieuw domein en verdwijnt bij verwijderen", async () => {
    expect(await admin.api.admin.nodes.dnsPreview({ name: "x", fqdn: `node7.${ZONE}` })).toEqual({ fqdn: `node7.${ZONE}`, via: "own_dns", zone: ZONE });
    expect((await admin.api.admin.nodes.dnsPreview({ name: "x", fqdn: "node7.elders.test" })).via).toBe("manual");
    const created = await admin.api.admin.nodes.createJoin({ name: "node7", fqdn: `node7.${ZONE}`, supportsDomains: true, daemonPort: 8080, sftpPort: 2022, maxRamMb: 0, maxDiskMb: 0, s3TargetId: null, allocationPorts: "", httpRelayNodeId: null, role: "full" });
    const out = await exchangeJoinCode(created.joinCommand.split("-- ")[1]!, "198.51.100.7", "2001:db8::7");
    expect(out?.dns_mode).toBe("own_dns");
    expect((await admin.api.admin.nodes.joinStatus({ id: created.node.id })).dns.mode).toBe("own_dns");
    let z = await alice.api.dns.zones.get({ id: zoneId });
    expect(z.rrsets.find((r) => r.name === "node7" && r.type === "A")).toMatchObject({ ttl: 300, values: [{ value: "198.51.100.7", managed: { source: "node", ref: `node7.${ZONE}` } }] });
    expect(z.rrsets.find((r) => r.name === "node7" && r.type === "AAAA")!.values[0]!.value).toBe("2001:db8::7");
    expect((await ask(`node7.${ZONE}`, "A")).answers[0]!.content).toBe("198.51.100.7");

    // GET /api/join/checks (join.sh): node-token, tekstvorm; nep-resolver en nep-fetch.
    setCheckDeps({ addr: async (_n, v6) => [{ server: "1.1.1.1", values: v6 ? ["2001:db8::7"] : ["198.51.100.7"], ttl: 300 }], fetch: (async () => { throw Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNREFUSED", message: "connect ECONNREFUSED" } }); }) as typeof fetch });
    const req = (tok: string, q = "?format=text") => new Request(`http://panel.test/api/join/checks${q}`, { headers: { authorization: `Bearer ${tok}` } });
    const ctx0 = { params: Promise.resolve({}) } as never;
    expect((await joinChecks(req("x".repeat(40)), ctx0)).status).toBe(401);
    const txt = await (await joinChecks(req(out!.node_token), ctx0)).text();
    expect(txt).toContain(`OK dns: node7.${ZONE} A 198.51.100.7`);
    expect(txt).toContain("OK dns6:");
    expect(txt).toMatch(/^FAIL http: The panel cannot reach http:\/\/node7\./m);
    const j = await (await joinChecks(req(out!.node_token, "?only=dns"), ctx0)).json();
    expect(j.checks.map((c: { id: string }) => c.id)).toEqual(["dns", "dns6"]);
    expect((await admin.api.admin.nodes.checkReachability({ id: created.node.id, fresh: true })).expectedIp).toBe("198.51.100.7");
    setCheckDeps(null);

    const n = await admin.api.admin.nodes.get({ id: created.node.id });
    await admin.api.admin.nodes.update({ id: n.id, name: n.name, fqdn: `node8.${ZONE}`, daemonPort: n.daemonPort, sftpPort: n.sftpPort, maxRamMb: 0, maxDiskMb: 0, s3TargetId: null, supportsDomains: true, publicPort: 443 });
    await vi.waitFor(async () => {
      z = await alice.api.dns.zones.get({ id: zoneId });
      expect(z.rrsets.find((r) => r.name === "node7")).toBeUndefined();
      expect(z.rrsets.find((r) => r.name === "node8" && r.type === "A")!.values[0]!.value).toBe("198.51.100.7");
    });
    await admin.api.admin.nodes.delete({ id: n.id });
    await vi.waitFor(async () => {
      z = await alice.api.dns.zones.get({ id: zoneId });
      expect(z.rrsets.find((r) => r.name === "node8")).toBeUndefined();
    });
  });

  it("gameserver met een Minecraft-domein: A naar de node en SRV naar de poort", async () => {
    const alloc = await h.allocation(25570, "192.0.2.10");
    const srv = await admin.api.admin.servers.create({ name: "MC", ownerId: alice.id, nodeId: h.localNodeId, templateId: await h.templateId("testgame"), limits: { cpuPct: 100, ramMb: 512, swapMb: 0, diskMb: 1024 }, allocationIds: [alloc], variables: {}, startOnInstall: false });
    await getDb().update(schema.servers).set({ domainsAllowed: true }).where(eq(schema.servers.uuid, srv.uuid));
    await alice.api.domains.add({ uuid: srv.uuid, hostname: `play.${ZONE}`, protocol: "minecraft", targetPort: null, redirectTo: null, wildcard: false, dnsProviderId: null });
    const z = await alice.api.dns.zones.get({ id: zoneId });
    expect(z.rrsets.find((r) => r.name === "play" && r.type === "A")!.values).toEqual([{ value: "192.0.2.10", managed: { source: "game", ref: `play.${ZONE}` } }]);
    expect(z.rrsets.find((r) => r.name === "_minecraft._tcp.play" && r.type === "SRV")!.values[0]!.value).toBe(`0 5 25570 play.${ZONE}`);
    expect((await ask(`_minecraft._tcp.play.${ZONE}`, "SRV")).answers[0]!.content).toBe(`0 5 25570 play.${ZONE}.`);
  });
});
