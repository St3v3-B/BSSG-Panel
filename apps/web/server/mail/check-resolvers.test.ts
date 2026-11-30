/**
 * PTR/FCrDNS/HELO via de publieke resolvers (mail/check-resolvers.ts): een nep-resolver die per server iets anders
 * antwoordt, een host-antwoord uit /etc/hosts dat genegeerd wordt, en de wire-decoder (PTR/A/AAAA met TTL).
 */
import type { MailCheckReport } from "@panel/api";
import { afterEach, describe, expect, it } from "vitest";
import { decodeRecords, QTYPE, reverseName } from "../lib/dns-wire";
import { setResolverLookup, withPublicResolvers, type ResolverAnswer, type ResolverLookup } from "./check-resolvers";

const IP = "203.0.113.41";
const HOST = "mail.post.test";

/** Wat de daemon (resolver van de host + /etc/hosts) vond: oude PTR van de hoster, en die naam via /etc/hosts op 127.0.1.1. */
const daemonReport = (): MailCheckReport => ({
  checkedAt: new Date(),
  ok: false,
  checks: [
    { id: "ptr", ok: false, required: true, detail: `PTR must be exactly ${HOST}`, hint: "x", data: { ipv4: { ip: IP, names: ["vmi1.hoster.test"] } } },
    { id: "fcrdns", ok: false, required: true, detail: "A record of vmi1.hoster.test is [127.0.1.1], expected 203.0.113.41", hint: "x", data: { results: [{ ip: IP, name: "vmi1.hoster.test", resolved: ["127.0.1.1"], ok: false }] } },
    { id: "helo", ok: false, required: true, detail: "HELO name mail.post.test does not match", hint: "x", data: { myhostname: HOST, source: "postfix" } },
    { id: "clock", ok: true, required: false, detail: "ok", hint: null, data: null },
  ],
});

function fake(ptr: Record<string, ResolverAnswer[]>, addr: Record<string, string[]>): ResolverLookup {
  return {
    ptr: async (ip) => ptr[ip] ?? [],
    addr: async (name) => [
      { server: "1.1.1.1", values: addr[name] ?? [], ttl: 300 },
      { server: "8.8.8.8", values: addr[name] ?? [], ttl: 300 },
    ],
  };
}

afterEach(() => setResolverLookup(null));

describe("withPublicResolvers", () => {
  it("publieke resolvers goed, host cachet nog de oude PTR en /etc/hosts wijst naar 127.0.1.1: groen, met beide antwoorden en een hint", async () => {
    setResolverLookup(
      fake(
        { [IP]: [{ server: "1.1.1.1", values: [HOST], ttl: 86400 }, { server: "8.8.8.8", values: [HOST], ttl: 86400 }] },
        { [HOST]: [IP], "vmi1.hoster.test": ["127.0.1.1"] },
      ),
    );
    const r = await withPublicResolvers(daemonReport(), HOST);
    const by = Object.fromEntries(r.checks.map((c) => [c.id, c]));
    expect(by.ptr!.ok).toBe(true);
    expect(by.fcrdns!.ok).toBe(true);
    expect(by.helo!.ok).toBe(true);
    expect(r.ok).toBe(true);
    expect(by.ptr!.hint).toMatch(/caching the old value \(TTL 24 h\)/);
    expect(by.ptr!.data!.resolvers).toEqual([
      {
        family: "ipv4",
        ip: IP,
        answers: [
          { server: "1.1.1.1", names: [HOST], ttl: 86400, error: null },
          { server: "8.8.8.8", names: [HOST], ttl: 86400, error: null },
          { server: "host", names: ["vmi1.hoster.test"], ttl: null, error: null },
        ],
      },
    ]);
    // FCrDNS gebruikt de publieke A-records, nooit 127.0.1.1 uit /etc/hosts.
    expect(by.fcrdns!.data!.results).toEqual([{ ip: IP, name: HOST, resolved: [IP], ok: true }]);
    expect(by.clock).toEqual(daemonReport().checks[3]);
  });

  it("resolvers verschillen onderling (wijziging onderweg): rood, met beide antwoorden", async () => {
    setResolverLookup(fake({ [IP]: [{ server: "1.1.1.1", values: [HOST], ttl: 3600 }, { server: "8.8.8.8", values: ["vmi1.hoster.test"], ttl: 7200 }] }, { [HOST]: [IP] }));
    const r = await withPublicResolvers(daemonReport(), HOST);
    const ptr = r.checks.find((c) => c.id === "ptr")!;
    expect(ptr.ok).toBe(false);
    expect(ptr.hint).toMatch(/Public resolvers disagree .*1\.1\.1\.1 mail\.post\.test \/ 8\.8\.8\.8 vmi1\.hoster\.test/);
    expect(r.ok).toBe(false);
  });

  it("echt fout (ook publiek de oude naam): rood met de gewone hint", async () => {
    setResolverLookup(fake({ [IP]: [{ server: "1.1.1.1", values: ["vmi1.hoster.test"], ttl: 60 }, { server: "8.8.8.8", values: ["vmi1.hoster.test"], ttl: 60 }] }, { "vmi1.hoster.test": [IP] }));
    const r = await withPublicResolvers(daemonReport(), HOST);
    const ptr = r.checks.find((c) => c.id === "ptr")!;
    expect(ptr.ok).toBe(false);
    expect(ptr.hint).toMatch(/^Set the reverse DNS/);
    expect(r.checks.find((c) => c.id === "fcrdns")!.ok).toBe(true); // vmi1 wijst publiek wel naar het IP
    expect(r.checks.find((c) => c.id === "helo")!.ok).toBe(false);
  });

  it("geen publiek antwoord (resolvers onbereikbaar): het oordeel van de daemon blijft", async () => {
    setResolverLookup(fake({ [IP]: [{ server: "1.1.1.1", values: [], ttl: null, error: "timeout" }, { server: "8.8.8.8", values: [], ttl: null, error: "timeout" }] }, {}));
    const before = daemonReport();
    const r = await withPublicResolvers(before, HOST);
    expect(r.checks.map((c) => [c.id, c.ok])).toEqual(before.checks.map((c) => [c.id, c.ok]));
  });
});

describe("dns-wire", () => {
  it("reverseName", () => {
    expect(reverseName("203.0.113.41")).toBe("41.113.0.203.in-addr.arpa");
    expect(reverseName("2001:db8::1")).toBe(`1.${"0.".repeat(23)}8.b.d.0.1.0.0.2.ip6.arpa`);
  });

  it("decodeRecords: PTR met compressie en TTL, A en AAAA", () => {
    // Antwoord op PTR 41.113.0.203.in-addr.arpa: één PTR → mail.post.test (TTL 86400).
    const qname = Buffer.concat(["41", "113", "0", "203", "in-addr", "arpa"].map((l) => Buffer.concat([Buffer.from([l.length]), Buffer.from(l)])).concat([Buffer.from([0])]));
    const header = Buffer.from([0x12, 0x34, 0x81, 0x80, 0, 1, 0, 1, 0, 0, 0, 0]);
    const q = Buffer.concat([qname, Buffer.from([0, 12, 0, 1])]);
    const target = Buffer.concat([Buffer.from([4]), Buffer.from("mail"), Buffer.from([4]), Buffer.from("post"), Buffer.from([4]), Buffer.from("test"), Buffer.from([0])]);
    const rr = Buffer.concat([Buffer.from([0xc0, 12, 0, 12, 0, 1, 0, 1, 0x51, 0x80]), Buffer.from([0, target.length]), target]);
    expect(decodeRecords(Buffer.concat([header, q, rr]), 0x1234, QTYPE.PTR)).toEqual({ rcode: 0, records: [{ value: "mail.post.test", ttl: 86400 }] });
    const a = Buffer.concat([Buffer.from([0xc0, 12, 0, 1, 0, 1, 0, 0, 1, 44, 0, 4, 203, 0, 113, 41])]);
    expect(decodeRecords(Buffer.concat([header, q, a]), 0x1234, QTYPE.A).records).toEqual([{ value: "203.0.113.41", ttl: 300 }]);
    const v6 = Buffer.concat([Buffer.from([0xc0, 12, 0, 28, 0, 1, 0, 0, 0, 60, 0, 16]), Buffer.from([0x20, 0x01, 0x0d, 0xb8, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0x25])]);
    expect(decodeRecords(Buffer.concat([header, q, v6]), 0x1234, QTYPE.AAAA).records).toEqual([{ value: "2001:db8::25", ttl: 60 }]);
    expect(() => decodeRecords(Buffer.concat([header, q, rr]), 0x9999, QTYPE.PTR)).toThrow(/wrong id/);
  });
});
