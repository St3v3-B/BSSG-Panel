/**
 * DNS meeverhuizen (dns/move.ts) zonder PowerDNS of netwerk: een nep-zone in het geheugen, nep-secundaires en een
 * nep-klok. Alleen .test-namen en documentatie-IP's.
 */
import { describe, expect, it } from "vitest";
import type { PdnsRrset, RrsetChange } from "./pdns";
import { addrMap, applyDnsMove, finishDnsMove, MOVE_TTL, planDnsMove, revertDnsMove, rewriteContents, rewriteManaged, waitForDns, type AddrMap, type DnsMoveDeps, type ManagedRecord, type NodeAddrs } from "./move";

const OLD: NodeAddrs = { v4: "192.0.2.10", v6: "2001:db8::10", fqdns: ["node1.test"] };
const NEW: NodeAddrs = { v4: "198.51.100.20", v6: "2001:db8::20", fqdns: ["node2.test"] };
const map = addrMap(OLD, NEW);
const maps = { http: map, node: map };
const ZONE = "klant.test.";

const rr = (name: string, type: string, contents: string[], ttl = 3600): PdnsRrset => ({ name, type, ttl, records: contents.map((content) => ({ content, disabled: false })) });

/** Nep-omgeving: zones met RRsets, beheerde rijen, secundaires met een serial die na `lagMs` bij is. */
function fake(o: { zones?: Record<string, PdnsRrset[]>; managed?: ManagedRecord[]; secondaries?: Array<{ hostname: string; ip: string; lagMs: number }>; failPatch?: (zone: string, n: number) => boolean } = {}) {
  const zones = new Map(Object.entries(o.zones ?? { [ZONE]: [] }).map(([k, v]) => [k, v.map((r) => ({ ...r, records: [...r.records] }))]));
  const serial = new Map<string, number>([...zones.keys()].map((z) => [z, 2026120100]));
  const changedAt = new Map<string, number>();
  let managed = [...(o.managed ?? [])];
  let clock = 0;
  let patches = 0;
  const log: string[] = [];
  const deps: DnsMoveDeps = {
    zoneFor: async (h) => {
      const z = [...zones.keys()].find((z) => `${h}.`.endsWith(`.${z}`) || `${h}.` === z);
      return z ? { id: 1, name: z.slice(0, -1) } : null;
    },
    rrsets: async (z) => (zones.get(z) ?? []).map((r) => ({ ...r, records: [...r.records] })),
    patch: async (z, changes: RrsetChange[]) => {
      if (o.failPatch?.(z, ++patches)) throw new Error("PowerDNS unreachable");
      const list = zones.get(z)!;
      for (const c of changes) {
        const i = list.findIndex((r) => r.name === c.name && r.type === c.type);
        if (i >= 0) list.splice(i, 1);
        if (c.changetype === "REPLACE") list.push({ name: c.name, type: c.type, ttl: c.ttl!, records: c.records! });
      }
      serial.set(z, serial.get(z)! + 1);
      changedAt.set(z, clock);
      log.push(`patch ${z} ${changes.map((c) => `${c.changetype} ${c.name} ${c.type} ${c.ttl ?? "-"} ${(c.records ?? []).map((r) => r.content).join(",")}`).join("; ")}`);
    },
    notify: async (z) => void log.push(`notify ${z}`),
    primarySerial: async (z) => serial.get(z) ?? null,
    secondaries: async () => (o.secondaries ?? []).map(({ hostname, ip }) => ({ hostname, ip })),
    soa: async (ip, z) => {
      const ns = o.secondaries!.find((s) => s.ip === ip)!;
      if (ns.lagMs < 0) throw new Error("timeout");
      const at = changedAt.get(z);
      return at !== undefined && clock - at < ns.lagMs ? serial.get(z)! - 1 : serial.get(z)!;
    },
    managedRows: async (_id, name, type) => managed.filter((m) => m.name === name && m.type === type),
    setManagedRows: async (_id, name, type, rows) => {
      managed = [...managed.filter((m) => !(m.name === name && m.type === type)), ...rows];
    },
    now: () => clock,
    sleep: async (ms) => void (clock += ms),
  };
  return { deps, zones, log, managed: () => managed, clock: () => clock };
}

const mrow = (name: string, type: string, content: string, adopted = false): ManagedRecord => ({ name, type, content, source: "site", ref: name.replace(/\.$/, ""), ttl: 3600, adopted });
const web = (hostname: string, wildcard = false) => ({ hostname, wildcard, protocol: "http" });

describe("addrMap / rewriteContents", () => {
  it("vervangt alleen waarden die naar de oude node wijzen (A, AAAA, CNAME)", () => {
    expect(rewriteContents("A", ["192.0.2.10", "203.0.113.5"], map)).toEqual(["198.51.100.20", "203.0.113.5"]);
    expect(rewriteContents("AAAA", ["2001:DB8::10"], map)).toEqual(["2001:db8::20"]);
    expect(rewriteContents("CNAME", ["node1.test."], map)).toEqual(["node2.test."]);
    expect(rewriteContents("A", ["203.0.113.5"], map)).toBeNull();
    expect(rewriteContents("CNAME", ["elders.test."], map)).toBeNull();
  });

  it("doelnode zonder IPv6: de oude AAAA-waarde verdwijnt (anders faalt ACME over IPv6)", () => {
    const m = addrMap(OLD, { ...NEW, v6: null });
    expect(rewriteContents("AAAA", ["2001:db8::10"], m)).toEqual([]);
    expect(rewriteContents("A", ["192.0.2.10"], m)).toEqual(["198.51.100.20"]);
  });

  it("zelfde adres (bv. dezelfde relay): niets te doen", () => {
    const m: AddrMap = addrMap(OLD, { ...OLD, fqdns: ["node1.test", "relay.test"] });
    expect(m.A.size + m.AAAA.size + m.CNAME.size).toBe(0);
  });

  it("beheerde rijen gaan mee, zonder dubbelen", () => {
    expect(rewriteManaged([mrow("a.klant.test.", "A", "192.0.2.10"), mrow("a.klant.test.", "A", "198.51.100.20")], "A", map).map((r) => r.content)).toEqual(["198.51.100.20"]);
  });
});

describe("planDnsMove", () => {
  it("records in de eigen DNS naar de oude node; domeinen buiten de eigen DNS zijn handwerk", async () => {
    const f = fake({
      zones: {
        [ZONE]: [
          rr("www.klant.test.", "A", ["192.0.2.10"]),
          rr("www.klant.test.", "AAAA", ["2001:db8::10"]),
          rr("*.wild.klant.test.", "A", ["192.0.2.10"]),
          rr("wild.klant.test.", "A", ["192.0.2.10"]),
          rr("app.klant.test.", "CNAME", ["node1.test."]),
          rr("elders.klant.test.", "A", ["203.0.113.5"]),
          rr("www.klant.test.", "TXT", ['"192.0.2.10"']),
        ],
      },
    });
    const p = await planDnsMove([web("www.klant.test"), web("wild.klant.test", true), web("app.klant.test"), web("elders.klant.test"), web("shop.extern.test")], maps, f.deps);
    expect(p.switched).toEqual(["www.klant.test", "wild.klant.test", "app.klant.test"]);
    expect(p.unchanged).toEqual(["elders.klant.test"]);
    expect(p.manual).toEqual(["shop.extern.test"]);
    expect(p.edits.map((e) => `${e.name} ${e.type} ${e.after.contents.join(",")} ${e.after.ttl}`)).toEqual([
      `www.klant.test. A 198.51.100.20 ${MOVE_TTL}`,
      `www.klant.test. AAAA 2001:db8::20 ${MOVE_TTL}`,
      `*.wild.klant.test. A 198.51.100.20 ${MOVE_TTL}`,
      `wild.klant.test. A 198.51.100.20 ${MOVE_TTL}`,
      `app.klant.test. CNAME node2.test. ${MOVE_TTL}`,
    ]);
  });

  it("PowerDNS onbereikbaar: domein wordt handwerk met een fout, geen wijzigingen", async () => {
    const f = fake();
    f.deps.rrsets = async () => {
      throw new Error("PowerDNS unreachable");
    };
    const p = await planDnsMove([web("www.klant.test")], maps, f.deps);
    expect(p.edits).toEqual([]);
    expect(p.manual).toEqual(["www.klant.test"]);
    expect(p.errors[0]).toMatch(/unreachable/);
  });
});

describe("apply / wait / revert / finish", () => {
  const zones = () => ({ [ZONE]: [rr("www.klant.test.", "A", ["192.0.2.10"]), rr("www.klant.test.", "AAAA", ["2001:db8::10"])] });

  it("zet om met korte TTL, neemt beheerde rijen mee en zet bij een fout precies terug", async () => {
    const f = fake({ zones: zones(), managed: [mrow("www.klant.test.", "A", "192.0.2.10")] });
    const p = await planDnsMove([web("www.klant.test")], maps, f.deps);
    await applyDnsMove(p, maps, f.deps);
    expect(f.zones.get(ZONE)!.find((r) => r.type === "A")).toMatchObject({ ttl: MOVE_TTL, records: [{ content: "198.51.100.20" }] });
    expect(f.managed().map((m) => m.content)).toEqual(["198.51.100.20"]);
    expect(f.log).toContain(`notify ${ZONE}`);

    await revertDnsMove(p, f.deps);
    expect(f.zones.get(ZONE)!.find((r) => r.type === "A")).toMatchObject({ ttl: 3600, records: [{ content: "192.0.2.10" }] });
    expect(f.zones.get(ZONE)!.find((r) => r.type === "AAAA")).toMatchObject({ ttl: 3600, records: [{ content: "2001:db8::10" }] });
    expect(f.managed().map((m) => m.content)).toEqual(["192.0.2.10"]);
  });

  it("terugzetten laat een RRset staan die intussen door iemand anders is veranderd", async () => {
    const f = fake({ zones: zones() });
    const p = await planDnsMove([web("www.klant.test")], maps, f.deps);
    await applyDnsMove(p, maps, f.deps);
    await f.deps.patch(ZONE, [{ name: "www.klant.test.", type: "A", ttl: 300, changetype: "REPLACE", records: [{ content: "203.0.113.9", disabled: false }] }]);
    await revertDnsMove(p, f.deps);
    expect(f.zones.get(ZONE)!.find((r) => r.type === "A")!.records[0]!.content).toBe("203.0.113.9");
    expect(f.zones.get(ZONE)!.find((r) => r.type === "AAAA")!.records[0]!.content).toBe("2001:db8::10");
  });

  it("mislukte PATCH in de tweede zone: de eerste zone wordt teruggezet en de fout komt door", async () => {
    const f = fake({ zones: { [ZONE]: [rr("www.klant.test.", "A", ["192.0.2.10"])], "ander.test.": [rr("ander.test.", "A", ["192.0.2.10"])] }, failPatch: (z, n) => z === "ander.test." && n === 2 });
    const p = await planDnsMove([web("www.klant.test"), web("ander.test")], maps, f.deps);
    await expect(applyDnsMove(p, maps, f.deps)).rejects.toThrow(/unreachable/);
    expect(f.zones.get(ZONE)![0]).toMatchObject({ ttl: 3600, records: [{ content: "192.0.2.10" }] });
    expect(f.zones.get("ander.test.")![0]!.records[0]!.content).toBe("192.0.2.10");
  });

  it("finish: nieuwe inhoud, oorspronkelijke TTL", async () => {
    const f = fake({ zones: zones() });
    const p = await planDnsMove([web("www.klant.test")], maps, f.deps);
    await applyDnsMove(p, maps, f.deps);
    await finishDnsMove(p, f.deps);
    expect(f.zones.get(ZONE)!.find((r) => r.type === "A")).toMatchObject({ ttl: 3600, records: [{ content: "198.51.100.20" }] });
  });

  it("wacht tot alle secundaires de nieuwe serial hebben", async () => {
    const f = fake({ zones: zones(), secondaries: [{ hostname: "ns2.panel.test", ip: "192.0.2.53", lagMs: 0 }, { hostname: "ns3.panel.test", ip: "192.0.2.54", lagMs: 5000 }] });
    const p = await planDnsMove([web("www.klant.test")], maps, f.deps);
    await applyDnsMove(p, maps, f.deps);
    expect(await waitForDns([ZONE], f.deps, { timeoutMs: 60_000, pollMs: 1000 })).toEqual([]);
    expect(f.clock()).toBe(5000);
  });

  it("begrensd wachten: een secundaire die niet bijkomt (of niet antwoordt) wordt na de timeout gemeld", async () => {
    const f = fake({ zones: zones(), secondaries: [{ hostname: "ns2.panel.test", ip: "192.0.2.53", lagMs: 0 }, { hostname: "ns3.panel.test", ip: "192.0.2.54", lagMs: 10 * 60_000 }, { hostname: "ns4.panel.test", ip: "192.0.2.55", lagMs: -1 }] });
    const p = await planDnsMove([web("www.klant.test")], maps, f.deps);
    await applyDnsMove(p, maps, f.deps);
    expect(await waitForDns([ZONE], f.deps, { timeoutMs: 60_000, pollMs: 2000 })).toEqual(["ns3.panel.test", "ns4.panel.test"]);
    expect(f.clock()).toBe(60_000);
  });

  it("geen secundaires of geen wijzigingen: niet wachten", async () => {
    const f = fake({ zones: zones() });
    expect(await waitForDns([ZONE], f.deps)).toEqual([]);
    expect(await waitForDns([], f.deps)).toEqual([]);
    expect(f.clock()).toBe(0);
  });
});
