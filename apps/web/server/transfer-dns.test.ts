/**
 * admin.servers.transfer met eigen DNS: de records gaan vóór de route (en dus de certificaataanvraag) op de doelnode om,
 * worden bij een mislukte verhuizing teruggezet, en domeinen buiten de eigen DNS staan in `dns.manual`.
 * PowerDNS, nameservers en node-adressen zijn nep (transferDnsDeps); alleen .test-namen en documentatie-IP's.
 */
import { and, eq, inArray } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { daemonUrlOverrides } from "./daemon";
import { getDb, schema } from "./db";
import { nodeAddrs, realDnsMoveDeps, type DnsMoveDeps, type NodeAddrs } from "./dns/move";
import type { PdnsRrset } from "./dns/pdns";
import { setDnsEnabled } from "./dns/state";
import { transferDnsDeps, transferPollMs } from "./routers/transfer";
import { FakeDaemon } from "./test/fake-daemon";
import { OWNER, useHarness, type TestUser } from "./test/harness";

const h = useHarness();
let admin: TestUser, player: TestUser;
let d2: FakeDaemon;
let node2 = 0;
let webId = 0;
const limits = { cpuPct: 100, ramMb: 512, swapMb: 0, diskMb: 1024 };
const ZONE = "klant.test.";

const ADDRS: Record<string, NodeAddrs> = {
  local: { v4: "192.0.2.10", v6: null, fqdns: ["node1.test"] },
  node2: { v4: "198.51.100.20", v6: null, fqdns: ["node2.test"] },
};

/** Eén zone in het geheugen, met een log van wat er gebeurde. */
let zone: PdnsRrset[] = [];
let serial = 1;
const events: string[] = [];
const aOf = (name: string) => zone.find((r) => r.name === name && r.type === "A");
const fakeDeps = (): DnsMoveDeps => ({
  zoneFor: async (host) => (`${host}.`.endsWith(`.${ZONE}`) ? { id: 1, name: ZONE.slice(0, -1) } : null),
  rrsets: async () => zone.map((r) => ({ ...r, records: [...r.records] })),
  patch: async (_z, changes) => {
    for (const c of changes) {
      zone = zone.filter((r) => !(r.name === c.name && r.type === c.type));
      if (c.changetype === "REPLACE") zone.push({ name: c.name, type: c.type, ttl: c.ttl!, records: c.records! });
      events.push(`dns ${c.name} ${c.type} ${(c.records ?? []).map((x) => x.content).join(",")}`);
    }
    serial++;
  },
  notify: async () => undefined,
  primarySerial: async () => serial,
  secondaries: async () => [{ hostname: "ns2.panel.test", ip: "192.0.2.53" }],
  soa: async () => {
    events.push("soa");
    return serial;
  },
  managedRows: async () => [],
  setManagedRows: async () => undefined,
  now: () => Date.now(),
  sleep: async () => undefined,
});

beforeAll(async () => {
  transferPollMs.value = 10;
  admin = await h.user({ discordId: OWNER, name: "eigenaar", admin: true, totp: true });
  player = await h.user({ discordId: "290000000000000071", name: "speler" });
  webId = await h.templateId("testweb");
  const n = await admin.api.admin.nodes.create({ name: "node2", fqdn: "node2.test", daemonPort: 8080, sftpPort: 2023, maxRamMb: 0, maxDiskMb: 0, s3TargetId: null });
  node2 = n.node.id;
  d2 = new FakeDaemon(n.token);
  daemonUrlOverrides.set(node2, await d2.start());
  transferDnsDeps.deps = fakeDeps;
  transferDnsDeps.addrs = async (node) => (node.id === node2 ? ADDRS.node2! : ADDRS.local!);
  await setDnsEnabled(true);
});
afterAll(async () => {
  transferDnsDeps.deps = realDnsMoveDeps;
  transferDnsDeps.addrs = nodeAddrs;
  await setDnsEnabled(false);
  daemonUrlOverrides.clear();
  await d2.stop();
});
beforeEach(async () => {
  d2.reset();
  await getDb().delete(schema.domains).where(inArray(schema.domains.hostname, ["www.klant.test", "app.klant.test", "shop.extern.test"]));
  events.length = 0;
  zone = [
    { name: "www.klant.test.", type: "A", ttl: 3600, records: [{ content: "192.0.2.10", disabled: false }] },
    { name: "app.klant.test.", type: "CNAME", ttl: 3600, records: [{ content: "node1.test.", disabled: false }] },
  ];
});

async function site(hosts: string[]) {
  const s = await admin.api.admin.servers.create({ name: "W", ownerId: player.id, nodeId: h.localNodeId, templateId: webId, limits, allocationIds: [], variables: {}, startOnInstall: false });
  h.daemon.servers.get(s.uuid)!.state = "offline";
  const [srv] = await getDb().select().from(schema.servers).where(eq(schema.servers.uuid, s.uuid));
  for (const hostname of hosts) await getDb().insert(schema.domains).values({ serverId: srv!.id, hostname, targetPort: 8080, verifiedAt: new Date() });
  return { uuid: s.uuid, id: srv!.id };
}
const activity = async (serverId: number, action: string) => getDb().select().from(schema.activityLog).where(and(eq(schema.activityLog.serverId, serverId), eq(schema.activityLog.action, action)));

describe("admin.servers.transfer: DNS meeverhuizen", () => {
  it("zet de records in de eigen DNS om vóór de route op het doel; externe domeinen zijn handwerk", async () => {
    const s = await site(["www.klant.test", "app.klant.test", "shop.extern.test"]);
    // Op het moment dat de route (met de certificaataanvraag) op het doel komt, moet de DNS al omgezet zijn.
    const seen: Record<string, string | undefined> = {};
    d2.override = (r) => {
      if (r.method === "PUT" && r.path.startsWith("/api/routes/")) {
        events.push(`route ${decodeURIComponent(r.path.slice("/api/routes/".length))}`);
        seen.www = aOf("www.klant.test.")?.records[0]?.content;
      }
      return undefined;
    };
    const res = await admin.api.admin.servers.transfer({ uuid: s.uuid, nodeId: node2 });
    expect(res.dns).toEqual({ switched: ["www.klant.test", "app.klant.test"], manual: ["shop.extern.test"], notPropagated: [] });
    expect(seen.www).toBe("198.51.100.20");
    const firstRoute = events.findIndex((e) => e.startsWith("route "));
    expect(events.findIndex((e) => e.startsWith("dns www.klant.test. A"))).toBeLessThan(firstRoute);
    expect(events.indexOf("soa")).toBeLessThan(firstRoute); // eerst gewacht op de secundaire
    // Na afloop: nieuwe inhoud met de oorspronkelijke TTL.
    expect(aOf("www.klant.test.")).toMatchObject({ ttl: 3600, records: [{ content: "198.51.100.20" }] });
    expect(zone.find((r) => r.name === "app.klant.test.")!.records[0]!.content).toBe("node2.test.");
    expect(await activity(s.id, "admin.server.transfer.dns")).toHaveLength(1);
    expect((await activity(s.id, "admin.server.transfer"))[0]!.metadata).toMatchObject({ dns: { switched: ["www.klant.test", "app.klant.test"], manual: ["shop.extern.test"] } });
    expect(await admin.api.admin.servers.transferStatus({ uuid: s.uuid })).toBeNull();
  });

  it("mislukte verhuizing na het omzetten: records terug naar de oude node", async () => {
    const s = await site(["www.klant.test"]);
    let during: string | undefined;
    let status: unknown = null;
    d2.override = (r) => {
      if (r.method === "PUT" && r.path.startsWith("/api/routes/")) {
        during = aOf("www.klant.test.")?.records[0]?.content;
        return { status: 500, body: { error: "internal", message: "caddy kapot" } };
      }
      return undefined;
    };
    // Voortgang tijdens de DNS-stap opvangen.
    const orig = transferDnsDeps.deps;
    transferDnsDeps.deps = () => ({
      ...fakeDeps(),
      soa: async () => {
        status = await admin.api.admin.servers.transferStatus({ uuid: s.uuid });
        return serial;
      },
    });
    try {
      await expect(admin.api.admin.servers.transfer({ uuid: s.uuid, nodeId: node2 })).rejects.toThrow();
    } finally {
      transferDnsDeps.deps = orig;
    }
    expect(during).toBe("198.51.100.20");
    expect(status).toMatchObject({ step: "dns" });
    expect(aOf("www.klant.test.")).toMatchObject({ ttl: 3600, records: [{ content: "192.0.2.10" }] });
    expect((await getDb().select().from(schema.servers).where(eq(schema.servers.id, s.id)))[0]!.nodeId).toBe(h.localNodeId);
    expect(await activity(s.id, "admin.server.transfer.dns_reverted")).toHaveLength(1);
  });

  it("eigen DNS uit: niets omgezet, alle domeinen handwerk", async () => {
    await setDnsEnabled(false);
    try {
      const s = await site(["www.klant.test"]);
      const res = await admin.api.admin.servers.transfer({ uuid: s.uuid, nodeId: node2 });
      expect(res.dns).toEqual({ switched: [], manual: ["www.klant.test"], notPropagated: [] });
      expect(aOf("www.klant.test.")!.records[0]!.content).toBe("192.0.2.10");
    } finally {
      await setDnsEnabled(true);
    }
  });
});
