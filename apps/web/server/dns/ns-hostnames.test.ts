/**
 * Nameserver-hostnamen zelf instellen (Beheer › Instellingen › DNS-server › Nameservers) met een echte PowerDNS
 * (test/docker-dns.ts): rechten, validatie, de volgorde van de NS-set in de zones, glue in een eigen zone, de SOA-MNAME,
 * de startwaarde en de override uit panel.env, en dat een wijziging nameserversChanged() met de nieuwe set aanroept.
 * De secundaires krijgen de primaire op IP (NOTIFY-ACL), ook na een nieuwe hostnaam. Alleen .test en documentatie-IP's.
 */
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { getDb, schema } from "../db";
import { daemonUrlOverrides } from "../daemon";
import { onNameserversChanged, setTsigForNode, upsertNameserver, type Nameserver } from "../dns-nameservers";
import { dnsConfigFor, suggestHostname } from "../dns-secondary";
import { resetEnv } from "../env";
import { query } from "../lib/dnswire";
import { startDnsStack, type DnsStack } from "../test/docker-dns";
import { FakeDaemon } from "../test/fake-daemon";
import { OWNER, useHarness, type TestUser } from "../test/harness";
import { ensurePrimaryRow } from "./nameservers";
import { PdnsClient } from "./pdns";

let st: DnsStack;
const env: Record<string, string> = {};
beforeAll(async () => {
  st = await startDnsStack();
  Object.assign(env, {
    NODE_PUBLIC_IP: "192.0.2.10",
    PDNS_API_URL: st.apiUrl,
    PDNS_API_KEY: st.apiKey,
    PDNS_DB_PASSWORD: "pdnspdnspdnspdnspdns1234",
    DNS_PRIMARY_HOSTNAME: "ns1.panel.test",
    DNS_PRIMARY_IPV4: "192.0.2.53",
  });
}, 180_000);
const h = useHarness({ env });

const calls: Nameserver[][] = [];
let unsubscribe = () => {};
let admin: TestUser, alice: TestUser, noTotp: TestUser, unverified: TestUser;
let nodeB = 0, nodeC = 0;
let d2: FakeDaemon;
let zoneId = 0;
const ZONE = "klant.test";
const api = () => new PdnsClient(st.apiUrl, st.apiKey);
const ask = (name: string, type: string) => query("127.0.0.1", name, type, { port: st.udpPort, tcpPort: st.tcpPort, timeoutMs: 3000 });
const withEnv = async (vars: Record<string, string | undefined>, fn: () => Promise<void>) => {
  const old = Object.fromEntries(Object.keys(vars).map((k) => [k, process.env[k]]));
  for (const [k, v] of Object.entries(vars)) if (v === undefined) delete process.env[k];
  else process.env[k] = v;
  resetEnv();
  try {
    await fn();
  } finally {
    for (const [k, v] of Object.entries(old)) if (v === undefined) delete process.env[k];
    else process.env[k] = v;
    resetEnv();
  }
};

beforeAll(async () => {
  h.daemon.override = (r) => (r.path.startsWith("/api/pdns/") ? { status: 204 } : undefined);
  admin = await h.user({ discordId: OWNER, name: "eigenaar", admin: true, totp: true });
  alice = await h.user({ discordId: "297000000000000001", name: "alice" });
  noTotp = await h.user({ discordId: "297000000000000002", name: "admin-zonder-2fa", admin: true });
  unverified = await h.user({ discordId: "297000000000000003", name: "admin-niet-geverifieerd", admin: true, totp: true, verified: false });
  const b = await admin.api.admin.nodes.create({ name: "node2", fqdn: "node2.test", daemonPort: 8080, sftpPort: 2023, maxRamMb: 0, maxDiskMb: 0, s3TargetId: null });
  nodeB = b.node.id;
  d2 = new FakeDaemon(b.token);
  daemonUrlOverrides.set(nodeB, await d2.start());
  const c = await admin.api.admin.nodes.create({ name: "node3", fqdn: "node3.test", daemonPort: 8080, sftpPort: 2023, maxRamMb: 0, maxDiskMb: 0, s3TargetId: null });
  nodeC = c.node.id;
  await getDb().update(schema.nodes).set({ publicIp: "203.0.113.30" }).where(eq(schema.nodes.id, nodeC));
  unsubscribe = onNameserversChanged((list) => {
    calls.push(list);
  });
}, 180_000);
afterAll(async () => {
  unsubscribe();
  daemonUrlOverrides.clear();
  await d2?.stop();
  await st?.stop();
});

describe("rechten", () => {
  it("alleen een volledige admin (2FA, in deze sessie geverifieerd)", async () => {
    await expect((await h.anon()).admin.dnsServer.nameservers()).rejects.toMatchObject({ code: "UNAUTHORIZED" });
    await expect(alice.api.admin.dnsServer.nameservers()).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(noTotp.api.admin.dnsServer.nameservers()).rejects.toMatchObject({ code: "FORBIDDEN", message: "TOTP_REQUIRED" });
    await expect(unverified.api.admin.dnsServer.nameservers()).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(alice.api.admin.dnsServer.saveNameservers({ nameservers: [{ id: 1, hostname: "ns1.boos.test", ipv4: "192.0.2.1", ipv6: null, enabled: true }] })).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(noTotp.api.admin.dnsServer.saveNameservers({ nameservers: [{ id: 1, hostname: "ns1.boos.test", ipv4: "192.0.2.1", ipv6: null, enabled: true }] })).rejects.toMatchObject({ code: "FORBIDDEN" });
  });
});

describe("startwaarde en overzicht", () => {
  it("de primaire krijgt de eerste keer DNS_PRIMARY_* uit panel.env (niet vastgezet), met voorstellen", async () => {
    const o = await admin.api.admin.dnsServer.nameservers();
    expect(o.envOverride).toBe(false);
    expect(o.nameservers).toEqual([
      expect.objectContaining({ role: "primary", hostname: "ns1.panel.test", ipv4: "192.0.2.53", enabled: true, position: 1, suggestedIpv4: "192.0.2.53", locked: { hostname: false, ipv4: false, ipv6: false }, ownZone: null }),
    ]);
    expect(o.nsDomain).toBe("panel.test");
    expect(o.nsDomainSet).toBe(false);
  });

  it("aanzetten, een zone en twee secundaires (een uit)", async () => {
    await admin.api.admin.dnsServer.setEnabled({ enabled: true });
    zoneId = (await admin.api.dns.zones.create({ name: ZONE, ownerUserId: null })).id;
    await upsertNameserver({ nodeId: nodeB, role: "secondary", hostname: "ns2.panel.test", ipv4: "198.51.100.7", ipv6: "2001:db8::7", enabled: true });
    await setTsigForNode(nodeB);
    await upsertNameserver({ nodeId: nodeC, role: "secondary", hostname: "ns3.panel.test", ipv4: "203.0.113.30", ipv6: null, enabled: false });
    const o = await admin.api.admin.dnsServer.nameservers();
    expect(o.nameservers.map((n) => [n.hostname, n.position, n.enabled])).toEqual([
      ["ns1.panel.test", 1, true],
      ["ns2.panel.test", 2, true],
      ["ns3.panel.test", 3, false],
    ]);
    expect(o.nameservers[2]).toMatchObject({ nodeName: "node3", suggestedIpv4: "203.0.113.30" });
    expect(o.zones).toEqual([{ name: ZONE, verified: true }]);
    expect(o.registrar.zones).toEqual([ZONE]);
  });
});

describe("validatie", () => {
  const base = async () => (await admin.api.admin.dnsServer.nameservers()).nameservers.map((n) => ({ id: n.id, hostname: n.hostname, ipv4: n.ipv4, ipv6: n.ipv6, enabled: n.enabled }));

  it("geldige FQDN, uniek, geen zone-apex, een IP, de hele lijst", async () => {
    const l = await base();
    const save = (nameservers: typeof l) => admin.api.admin.dnsServer.saveNameservers({ nameservers });
    await expect(save([{ ...l[0]!, hostname: "ns1" }, l[1]!, l[2]!])).rejects.toMatchObject({ code: "BAD_REQUEST", message: "DNS_NS_INVALID: ns1" });
    await expect(save([{ ...l[0]!, hostname: "ns_1.panel.test" }, l[1]!, l[2]!])).rejects.toMatchObject({ code: "BAD_REQUEST", message: "DNS_NS_INVALID: ns_1.panel.test" });
    await expect(save([l[0]!, { ...l[1]!, hostname: "NS1.panel.test." }, l[2]!])).rejects.toMatchObject({ code: "BAD_REQUEST", message: "DNS_NS_DUPLICATE: ns1.panel.test" });
    await expect(save([l[0]!, { ...l[1]!, hostname: ZONE }, l[2]!])).rejects.toMatchObject({ code: "BAD_REQUEST", message: `DNS_NS_ZONE_APEX: ${ZONE}` });
    await expect(save([l[0]!, { ...l[1]!, ipv4: null, ipv6: null }, l[2]!])).rejects.toMatchObject({ code: "BAD_REQUEST", message: "DNS_IP_REQUIRED: ns2.panel.test" });
    await expect(save([{ ...l[0]!, ipv4: null, ipv6: null }, l[1]!, l[2]!])).rejects.toMatchObject({ code: "BAD_REQUEST", message: "DNS_IP_REQUIRED: ns1.panel.test" });
    await expect(save([l[0]!, l[1]!])).rejects.toMatchObject({ code: "BAD_REQUEST", message: "DNS_NS_LIST_MISMATCH" });
    await expect(save([l[0]!, l[1]!, l[1]!])).rejects.toMatchObject({ code: "BAD_REQUEST", message: "DNS_NS_LIST_MISMATCH" });
    await expect(admin.api.admin.dnsServer.saveNameservers({ nameservers: l, nsDomain: "geen domein" })).rejects.toMatchObject({ code: "BAD_REQUEST" });
    // Niets veranderd.
    expect((await base()).map((n) => n.hostname)).toEqual(["ns1.panel.test", "ns2.panel.test", "ns3.panel.test"]);
  });

  it("per node (Beheer › Nodes › DNS) gelden dezelfde regels", async () => {
    await expect(admin.api.admin.nodes.setDns({ id: nodeB, enabled: true, hostname: ZONE, ipv4: "198.51.100.7", ipv6: null })).rejects.toMatchObject({ code: "BAD_REQUEST", message: `DNS_NS_ZONE_APEX: ${ZONE}` });
    await expect(admin.api.admin.nodes.setDns({ id: nodeB, enabled: true, hostname: "ns1.panel.test", ipv4: "198.51.100.7", ipv6: null })).rejects.toMatchObject({ code: "CONFLICT", message: "DNS_HOSTNAME_TAKEN" });
  });
});

describe("nieuwe hostnamen en volgorde", () => {
  it("ns1/ns2 in de eigen zone, de secundaire vooraan: NS-records in volgorde, glue, SOA-MNAME, ALSO-NOTIFY", async () => {
    const before = (await dnsConfigFor((await getDb().select().from(schema.nodes).where(eq(schema.nodes.id, nodeB)))[0]!));
    expect(before.primaries).toEqual(["192.0.2.53"]);
    const o0 = await admin.api.admin.dnsServer.nameservers();
    const [p, b, c] = o0.nameservers;
    calls.length = 0;
    const refreshes = d2.requests.filter((r) => r.path === "/api/dns/refresh").length;
    const o = await admin.api.admin.dnsServer.saveNameservers({
      nameservers: [
        { id: b!.id, hostname: `ns1.${ZONE}`, ipv4: "198.51.100.7", ipv6: "2001:db8::7", enabled: true },
        { id: p!.id, hostname: `ns2.${ZONE}`, ipv4: "192.0.2.53", ipv6: "2001:db8::53", enabled: true },
        { id: c!.id, hostname: `ns3.${ZONE}`, ipv4: "203.0.113.30", ipv6: null, enabled: false },
      ],
      nsDomain: ZONE,
    });
    expect(o.errors).toEqual([]);
    expect(o.nameservers.map((n) => [n.role, n.hostname, n.position, n.ownZone])).toEqual([
      ["secondary", `ns1.${ZONE}`, 1, ZONE],
      ["primary", `ns2.${ZONE}`, 2, ZONE],
      ["secondary", `ns3.${ZONE}`, 3, ZONE],
    ]);
    expect(o.nsDomain).toBe(ZONE);
    expect(o.nsDomainSet).toBe(true);
    // Registrar: de NS-set in volgorde (alleen de ingeschakelde), glue voor beide.
    expect(o.registrar.nameservers).toEqual([`ns1.${ZONE}`, `ns2.${ZONE}`]);
    expect(o.registrar.glue).toEqual([
      { hostname: `ns1.${ZONE}`, zone: ZONE, ipv4: "198.51.100.7", ipv6: "2001:db8::7" },
      { hostname: `ns2.${ZONE}`, zone: ZONE, ipv4: "192.0.2.53", ipv6: "2001:db8::53" },
    ]);
    expect(o.registrar.external).toEqual([]);
    // nameserversChanged() kreeg de nieuwe set in de nieuwe volgorde.
    expect(calls.at(-1)!.map((n) => n.hostname)).toEqual([`ns1.${ZONE}`, `ns2.${ZONE}`]);

    // In PowerDNS: NS-set, glue (A/AAAA in de zone), SOA met de primaire als MNAME, ACL ongewijzigd op IP.
    const z = await admin.api.dns.zones.get({ id: zoneId });
    expect(z.nameservers.map((n) => n.hostname)).toEqual([`ns1.${ZONE}`, `ns2.${ZONE}`]);
    expect(z.rrsets.find((r) => r.name === "@" && r.type === "NS")!.values.map((v) => v.value)).toEqual([`ns1.${ZONE}`, `ns2.${ZONE}`]);
    expect(z.rrsets.find((r) => r.name === "ns1" && r.type === "A")!.values.map((v) => v.value)).toEqual(["198.51.100.7"]);
    expect(z.rrsets.find((r) => r.name === "ns2" && r.type === "A")!.values.map((v) => v.value)).toEqual(["192.0.2.53"]);
    expect(z.rrsets.find((r) => r.name === "ns2" && r.type === "AAAA")!.values.map((v) => v.value)).toEqual(["2001:db8::53"]);
    expect(z.rrsets.find((r) => r.name === "ns3")).toBeUndefined();
    expect((await ask(ZONE, "SOA")).answers[0]!.content).toMatch(new RegExp(`^ns2\\.klant\\.test\\. `));
    expect((await ask(`ns1.${ZONE}`, "A")).answers.map((a) => a.content)).toEqual(["198.51.100.7"]);
    expect(await api().getMetadata(ZONE, "ALSO-NOTIFY")).toEqual(expect.arrayContaining(["198.51.100.7:53", "[2001:db8::7]:53"]));
    expect(await api().getMetadata("catalog.invalid", "TSIG-ALLOW-AXFR")).toEqual([`panel-ns-node${nodeB}-g1`]);
    // dns.status voor gebruikers: dezelfde volgorde.
    expect((await alice.api.dns.status()).nameservers.map((n) => n.hostname)).toEqual([`ns1.${ZONE}`, `ns2.${ZONE}`]);

    // De secundaire kent de primaire op IP: andere hostnaam, zelfde NOTIFY-ACL; hij krijgt een seintje.
    const nodeRow = (await getDb().select().from(schema.nodes).where(eq(schema.nodes.id, nodeB)))[0]!;
    const after = await dnsConfigFor(nodeRow);
    expect(after).toMatchObject({ enabled: true, hostname: `ns1.${ZONE}`, primaries: ["192.0.2.53", "2001:db8::53"], tsig: before.tsig });
    expect(after.primaries!.every((a) => /^[\d.:a-f]+$/.test(a))).toBe(true);
    await new Promise((r) => setTimeout(r, 300));
    expect(d2.requests.filter((r) => r.path === "/api/dns/refresh").length).toBeGreaterThan(refreshes);
    // Nieuwe secundaires krijgen een voorstel in het ingestelde NS-domein.
    expect(await suggestHostname()).toBe(`ns4.${ZONE}`);
    // Activiteitenlog.
    const log = await getDb().select().from(schema.activityLog).where(eq(schema.activityLog.action, "admin.dns_server.nameservers"));
    expect(log.length).toBe(1);
  });

  it("hostnamen ruilen en een secundaire aanzetten (krijgt een sleutel); per node zelfde bron", async () => {
    const [b, p, c] = (await admin.api.admin.dnsServer.nameservers()).nameservers;
    const o = await admin.api.admin.dnsServer.saveNameservers({
      nameservers: [
        { id: p!.id, hostname: `ns1.${ZONE}`, ipv4: p!.ipv4, ipv6: p!.ipv6, enabled: true },
        { id: b!.id, hostname: `ns2.${ZONE}`, ipv4: b!.ipv4, ipv6: b!.ipv6, enabled: true },
        { id: c!.id, hostname: "ns.extern.test", ipv4: c!.ipv4, ipv6: null, enabled: true },
      ],
    });
    expect(o.nameservers.map((n) => [n.role, n.hostname])).toEqual([
      ["primary", `ns1.${ZONE}`],
      ["secondary", `ns2.${ZONE}`],
      ["secondary", "ns.extern.test"],
    ]);
    expect(o.registrar.external).toEqual([{ hostname: "ns.extern.test", ipv4: "203.0.113.30", ipv6: null }]);
    const rowC = (await getDb().select().from(schema.dnsNameservers).where(eq(schema.dnsNameservers.nodeId, nodeC)))[0]!;
    expect(rowC.tsigKeyName).toBe(`panel-ns-node${nodeC}-g1.`);
    expect(rowC.health).toBe("unknown");
    expect((await ask(ZONE, "SOA")).answers[0]!.content).toMatch(/^ns1\.klant\.test\. /);
    // Per node: de hostnaam is daar ook te bewerken en het overzicht volgt.
    const d = await admin.api.admin.nodes.setDns({ id: nodeC, enabled: true, hostname: "ns3.extern.test", ipv4: "203.0.113.30", ipv6: null });
    expect(d.hostname).toBe("ns3.extern.test");
    expect(d.nameservers.map((n) => n.hostname)).toEqual([`ns1.${ZONE}`, `ns2.${ZONE}`, "ns3.extern.test"]);
    expect((await admin.api.admin.dnsServer.nameservers()).nameservers[2]).toMatchObject({ hostname: "ns3.extern.test", position: 3 });
  });
});

describe("panel.env: startwaarde of override", () => {
  it("zonder DNS_PRIMARY_OVERRIDE zet een start de UI-waarde niet terug", async () => {
    expect(await ensurePrimaryRow()).toBe(false);
    const [p] = await getDb().select().from(schema.dnsNameservers).where(eq(schema.dnsNameservers.role, "primary"));
    expect(p!.hostname).toBe(`ns1.${ZONE}`);
  });

  it("met DNS_PRIMARY_OVERRIDE=1 wint panel.env bij de start en zijn die velden alleen-lezen", async () => {
    await withEnv({ DNS_PRIMARY_OVERRIDE: "1", DNS_PRIMARY_HOSTNAME: "ns9.panel.test", DNS_PRIMARY_IPV4: "192.0.2.99", DNS_PRIMARY_IPV6: undefined }, async () => {
      expect(await ensurePrimaryRow()).toBe(true);
      expect(await ensurePrimaryRow()).toBe(false);
      const o = await admin.api.admin.dnsServer.nameservers();
      expect(o.envOverride).toBe(true);
      const p = o.nameservers.find((n) => n.role === "primary")!;
      expect(p).toMatchObject({ hostname: "ns9.panel.test", ipv4: "192.0.2.99", ipv6: "2001:db8::53", locked: { hostname: true, ipv4: true, ipv6: false } });
      expect(o.nameservers.filter((n) => n.role === "secondary").every((n) => !n.locked.hostname && !n.locked.ipv4)).toBe(true);
      const list = o.nameservers.map((n) => ({ id: n.id, hostname: n.hostname, ipv4: n.ipv4, ipv6: n.ipv6, enabled: n.enabled }));
      const pi = list.findIndex((n) => n.id === p.id);
      const changed = list.map((n, i) => (i === pi ? { ...n, hostname: "ns8.panel.test" } : n));
      await expect(admin.api.admin.dnsServer.saveNameservers({ nameservers: changed })).rejects.toMatchObject({ code: "PRECONDITION_FAILED", message: "DNS_PRIMARY_ENV_OVERRIDE" });
      // Het niet vastgezette veld (IPv6) en de volgorde mogen wel.
      const ok = await admin.api.admin.dnsServer.saveNameservers({ nameservers: [...list.map((n, i) => (i === pi ? { ...n, ipv6: null } : n))].reverse() });
      expect(ok.nameservers.at(-1)).toMatchObject({ role: "primary", ipv6: null, hostname: "ns9.panel.test" });
      // NS-records van de zone in de volgorde van de NS-set (niet alfabetisch, de primaire achteraan).
      const want = ["ns3.extern.test", `ns2.${ZONE}`, "ns9.panel.test"];
      expect(ok.registrar.nameservers).toEqual(want);
      expect((await admin.api.dns.zones.get({ id: zoneId })).rrsets.find((r) => r.name === "@" && r.type === "NS")!.values.map((v) => v.value)).toEqual(want);
      expect((await ask(ZONE, "SOA")).answers[0]!.content).toMatch(/^ns9\.panel\.test\. /);
    });
    // Zonder override weer bewerkbaar (de waarde uit panel.env blijft staan tot de admin hem verandert).
    const o = await admin.api.admin.dnsServer.nameservers();
    expect(o.envOverride).toBe(false);
    expect(o.nameservers.find((n) => n.role === "primary")).toMatchObject({ hostname: "ns9.panel.test", locked: { hostname: false, ipv4: false, ipv6: false } });
  });
});
