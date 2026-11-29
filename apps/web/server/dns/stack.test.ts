/**
 * De DNS-stack uit deploy/ (PowerDNS + dnsdist + Postgres) zelf: configuratie, geen recursie, rate limiting, AXFR-regels,
 * DNSSEC en een nieuwe naam die binnen seconden met TTL 60 te resolven is.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { axfr, DnsWireError, query, soaSerial } from "../lib/dnswire";
import { startDnsStack, type DnsStack } from "../test/docker-dns";
import { PdnsClient } from "./pdns";

let st: DnsStack;
let api: PdnsClient;
const q = (name: string, type: string, o: { tcp?: boolean; dnssec?: boolean; recursive?: boolean; noTcpFallback?: boolean } = {}) =>
  query("127.0.0.1", name, type, { port: st.udpPort, tcpPort: st.tcpPort, timeoutMs: 3000, ...o });

beforeAll(async () => {
  st = await startDnsStack({ rateLimitQps: 20, blockQps: 2000 });
  api = new PdnsClient(st.apiUrl, st.apiKey);
}, 180_000);
afterAll(async () => {
  await st?.stop();
});

describe("DNS-stack (PowerDNS + dnsdist)", () => {
  it("draait PowerDNS 5 met gpgsql", async () => {
    const s = await api.server();
    expect(s.version).toMatch(/^5\./);
  });

  it("nieuw record is binnen seconden te resolven met TTL 60; negative TTL 60", async () => {
    await api.createZone({
      name: "speed.test",
      kind: "Native",
      nameservers: ["ns1.panel.test."],
      soa_edit_api: "DEFAULT",
      rrsets: [{ name: "speed.test.", type: "SOA", ttl: 3600, records: [{ content: "ns1.panel.test. hostmaster.panel.test. 0 10800 3600 604800 60", disabled: false }] }],
    });
    // Eerst bestaat de naam niet: NXDOMAIN met de SOA (minimum 60) in de authority.
    const before = await q("testing.speed.test", "A");
    expect(before.rcode).toBe("NXDOMAIN");
    const soa = before.authorities.find((a) => a.type === "SOA");
    expect(soa?.content?.split(" ")[6]).toBe("60");
    expect(soa?.ttl).toBeLessThanOrEqual(60);
    const t0 = Date.now();
    await api.patchRrsets("speed.test", [{ name: "testing.speed.test.", type: "A", ttl: 60, changetype: "REPLACE", records: [{ content: "192.0.2.55", disabled: false }] }]);
    let ans: Awaited<ReturnType<typeof q>> | null = null;
    while (Date.now() - t0 < 5000) {
      ans = await q("testing.speed.test", "A");
      if (ans.answers.length) break;
      await new Promise((r) => setTimeout(r, 200));
    }
    expect(ans!.answers).toEqual([{ name: "testing.speed.test.", type: "A", ttl: 60, content: "192.0.2.55" }]);
    expect(ans!.authoritative).toBe(true);
    expect(Date.now() - t0).toBeLessThan(5000);
    // Serial loopt op (SOA-EDIT-API DEFAULT).
    const s1 = await soaSerial("127.0.0.1", "speed.test", { port: st.udpPort });
    await api.patchRrsets("speed.test", [{ name: "two.speed.test.", type: "A", ttl: 60, changetype: "REPLACE", records: [{ content: "192.0.2.56", disabled: false }] }]);
    const s2 = await soaSerial("127.0.0.1", "speed.test", { port: st.udpPort });
    expect(s2).toBeGreaterThan(s1!);
  });

  it("geen recursie: een vreemde zone geeft REFUSED, ook met RD", async () => {
    const r = await q("example.com", "A", { recursive: true });
    expect(r.rcode).toBe("REFUSED");
    expect(r.answers).toEqual([]);
  });

  it("ANY over UDP krijgt TC (versterking), over TCP een antwoord", async () => {
    const r = await q("speed.test", "ANY", { noTcpFallback: true });
    expect(r.truncated).toBe(true);
    expect(r.answers).toEqual([]);
    const t = await q("speed.test", "ANY", { tcp: true });
    expect(t.rcode).toBe("NOERROR");
  });

  it("rate limiting: boven de limiet per bron krijgen UDP-antwoorden TC", async () => {
    const res = await Promise.all(Array.from({ length: 80 }, () => query("127.0.0.1", "speed.test", "SOA", { port: st.udpPort, tcpPort: st.tcpPort, timeoutMs: 3000, noTcpFallback: true }).catch(() => null)));
    const truncated = res.filter((r) => r?.truncated).length;
    expect(truncated).toBeGreaterThan(0);
  });

  it("AXFR zonder TSIG of toestemming: geweigerd; met ALLOW-AXFR-FROM (oude provider): via dnsdist", async () => {
    await expect(axfr("127.0.0.1", "speed.test", { port: st.tcpPort, timeoutMs: 5000 })).rejects.toBeInstanceOf(DnsWireError);
    await api.setMetadata("speed.test", "ALLOW-AXFR-FROM", ["0.0.0.0/0", "::/0"]);
    const recs = await axfr("127.0.0.1", "speed.test", { port: st.tcpPort, timeoutMs: 5000 });
    expect(recs.find((r) => r.name === "testing.speed.test." && r.type === "A")?.content).toBe("192.0.2.55");
    await api.setMetadata("speed.test", "ALLOW-AXFR-FROM", []);
  });

  it("DNSSEC: ECDSAP256SHA256 (13) als CSK, DS te lezen, RRSIG in antwoorden", async () => {
    await api.updateZone("speed.test", { dnssec: true });
    const keys = await api.cryptokeys("speed.test");
    expect(keys.length).toBe(1);
    expect(keys[0]!.keytype).toBe("csk");
    expect(keys[0]!.dnskey.split(" ")[2]).toBe("13");
    expect(keys[0]!.ds?.some((d) => / 13 2 [0-9a-f]{64}$/i.test(d))).toBe(true);
    const r = await q("testing.speed.test", "A", { dnssec: true, tcp: true });
    expect(r.answers.some((a) => a.type === "RRSIG")).toBe(true);
  });

  it("catalog zone (producer) en TSIG-sleutels", async () => {
    await api.createZone({ name: "catalog.invalid", kind: "Producer", nameservers: ["invalid."] });
    await api.updateZone("speed.test", { catalog: "catalog.invalid." });
    const cat = await api.getZone("catalog.invalid");
    expect(cat?.kind).toBe("Producer");
    const z = await api.getZone("speed.test", false);
    expect(z?.catalog).toBe("catalog.invalid.");
    const k = await api.createTsigKey("panel-ns-1", "hmac-sha256");
    expect(Buffer.from(k.key, "base64").length).toBeGreaterThanOrEqual(32);
    expect((await api.getTsigKey("panel-ns-1"))?.key).toBe(k.key);
  });
});
