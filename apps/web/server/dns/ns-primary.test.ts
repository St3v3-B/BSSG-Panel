/**
 * Een secundaire die wacht op de primaire (uit uit de praktijk): eigen DNS staat uit en/of de primaire heeft geen IP.
 * Dan geen configuratie voor de node, health `waiting_primary` (niet `unreachable`), waarschuwingen in het overzicht, op
 * de DNS-kaart van de node en op het dashboard, een IP-voorstel uit de publieke DNS (nep-resolver), en ensurePrimaryRow
 * neemt DNS_PRIMARY_IPV4 alsnog over als de primaire geen IP heeft. Zonder PowerDNS (eigen DNS staat uit).
 */
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { getDb, schema } from "../db";
import { onNameserversChanged, type Nameserver } from "../dns-nameservers";
import { checkNameservers, dnsConfigFor, resetDnsMonitor } from "../dns-secondary";
import { resetEnv } from "../env";
import { setDnsLookup, type DnsLookup } from "../lib/dns";
import { OWNER, useHarness, type TestUser } from "../test/harness";
import { ensurePrimaryRow } from "./nameservers";
import { clearDetectCache } from "./ns-admin";
import { setDnsEnabled } from "./state";

const h = useHarness();
let admin: TestUser;
let nodeB = 0;
const calls: Nameserver[][] = [];
let unsubscribe = () => {};
const fake: DnsLookup = {
  a: async (n) => (n === "node1.test" ? ["10.0.0.5", "203.0.113.99"] : []),
  aaaa: async () => [],
  cname: async () => [],
  ns: async () => [],
  srv: async () => [],
};
const nodeRow = async (id: number) => (await getDb().select().from(schema.nodes).where(eq(schema.nodes.id, id)))[0]!;
const primaryRow = async () => (await getDb().select().from(schema.dnsNameservers).where(eq(schema.dnsNameservers.role, "primary")))[0]!;

beforeAll(async () => {
  setDnsLookup(fake);
  clearDetectCache();
  admin = await h.user({ discordId: OWNER, name: "eigenaar", admin: true, totp: true });
  const b = await admin.api.admin.nodes.create({ name: "node2", fqdn: "node2.test", daemonPort: 8080, sftpPort: 2023, maxRamMb: 0, maxDiskMb: 0, s3TargetId: null });
  nodeB = b.node.id;
  unsubscribe = onNameserversChanged((list) => {
    calls.push(list);
  });
}, 180_000);
afterAll(() => {
  unsubscribe();
  setDnsLookup(null);
});

describe("secundaire zonder bruikbare primaire", () => {
  it("DNS uit en primaire zonder IP: geen configuratie, waiting_primary, twee waarschuwingen, IP-voorstel uit de DNS", async () => {
    await admin.api.admin.nodes.setDns({ id: nodeB, enabled: true, hostname: "ns2.panel.test", ipv4: "198.51.100.7", ipv6: null });
    expect(await primaryRow()).toMatchObject({ hostname: "ns1.panel.test", ipv4: null, ipv6: null });
    expect(await dnsConfigFor(await nodeRow(nodeB))).toEqual({ enabled: false, known: true });

    const o = await admin.api.admin.dnsServer.nameservers();
    expect(o.warnings.map((w) => w.kind)).toEqual(["primary_off", "primary_no_ip"]);
    expect(o.nameservers.find((n) => n.role === "secondary")!.health).toBe("waiting_primary");
    // Voorstel: het publieke A-record van NODE_DOMAIN (het privé-adres overgeslagen), geen externe IP-dienst.
    expect(o.nameservers.find((n) => n.role === "primary")!.suggestedIpv4).toBe("203.0.113.99");

    const d = await admin.api.admin.nodes.dnsStatus({ id: nodeB });
    expect(d.health).toBe("waiting_primary");
    expect(d.warnings.map((w) => w.kind)).toEqual(expect.arrayContaining(["primary_off", "primary_no_ip"]));

    const dash = await admin.api.admin.dashboard();
    const msgs = dash.alerts.filter((a) => a.kind === "dns_nameserver").map((a) => a.message);
    expect(msgs.some((m) => /primary DNS server is switched off/.test(m))).toBe(true);
    expect(msgs.some((m) => /no IP address/.test(m))).toBe(true);
    expect(msgs.some((m) => /does not report/.test(m))).toBe(false);
  });

  it("een oude melding van de node: waiting_primary, geen melding 'down'", async () => {
    const old = new Date(Date.now() - 30 * 60_000).toISOString();
    await getDb().update(schema.dnsNameservers).set({ status: { running: false, error: null, zones: [], errors: [], reportedAt: old } }).where(eq(schema.dnsNameservers.nodeId, nodeB));
    resetDnsMonitor();
    await checkNameservers();
    expect((await getDb().select().from(schema.dnsNameservers).where(eq(schema.dnsNameservers.nodeId, nodeB)))[0]!.health).toBe("waiting_primary");
  });

  it("ensurePrimaryRow neemt DNS_PRIMARY_IPV4 over als de primaire geen IP heeft (zonder DNS_PRIMARY_HOSTNAME)", async () => {
    process.env.DNS_PRIMARY_IPV4 = "192.0.2.53";
    resetEnv();
    try {
      expect(await ensurePrimaryRow()).toBe(true);
      expect(await primaryRow()).toMatchObject({ hostname: "ns1.panel.test", ipv4: "192.0.2.53" });
      // Een IP dat er staat, blijft staan (geen override).
      await getDb().update(schema.dnsNameservers).set({ ipv4: "192.0.2.54" }).where(eq(schema.dnsNameservers.role, "primary"));
      expect(await ensurePrimaryRow()).toBe(false);
      expect((await primaryRow()).ipv4).toBe("192.0.2.54");
    } finally {
      delete process.env.DNS_PRIMARY_IPV4;
      resetEnv();
    }
    await getDb().update(schema.dnsNameservers).set({ ipv4: null }).where(eq(schema.dnsNameservers.role, "primary"));
  });

  it("IP van de primaire in het panel opslaan: meteen nameserversChanged, de node krijgt zijn configuratie", async () => {
    const o = await admin.api.admin.dnsServer.nameservers();
    calls.length = 0;
    const saved = await admin.api.admin.dnsServer.saveNameservers({
      nameservers: o.nameservers.map((n) => ({ id: n.id, hostname: n.hostname, ipv4: n.role === "primary" ? n.suggestedIpv4 : n.ipv4, ipv6: n.ipv6, enabled: n.enabled })),
    });
    expect(calls.length).toBe(1);
    expect(calls[0]!.find((n) => n.role === "primary")!.ipv4).toBe("203.0.113.99");
    expect(saved.warnings.map((w) => w.kind)).toEqual(["primary_off"]);
    expect(await dnsConfigFor(await nodeRow(nodeB))).toMatchObject({ enabled: true, primaries: ["203.0.113.99"] });
    // DNS aan: geen waarschuwingen meer, de secundaire wacht niet meer.
    await setDnsEnabled(true);
    try {
      const on = await admin.api.admin.dnsServer.nameservers();
      expect(on.warnings).toEqual([]);
      expect(on.nameservers.find((n) => n.role === "secondary")!.health).toBe("unreachable");
      expect((await admin.api.admin.nodes.dnsStatus({ id: nodeB })).warnings.map((w) => w.kind)).not.toContain("primary_off");
    } finally {
      await setDnsEnabled(false);
    }
  });
});
