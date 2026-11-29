import { describe, expect, it } from "vitest";
import { absName, contentToTxt, contentToValue, isIp, isZoneName, nsHostnameErrors, nsHostnamesFor, parseZoneFile, relName, txtToContent, validateRrset, valueToContent, zoneOfHost } from "./dns-util";

describe("dns-util: namen", () => {
  it("absName/relName", () => {
    expect(absName("@", "example.test")).toBe("example.test.");
    expect(absName("", "example.test")).toBe("example.test.");
    expect(absName("www", "example.test")).toBe("www.example.test.");
    expect(absName("WWW.Example.test", "example.test")).toBe("www.example.test.");
    expect(absName("www.example.test.", "example.test")).toBe("www.example.test.");
    expect(absName("other.test.", "example.test")).toBeNull();
    expect(absName("_dmarc", "example.test")).toBe("_dmarc.example.test.");
    expect(absName("*.shop", "example.test")).toBe("*.shop.example.test.");
    expect(absName("a.*.shop", "example.test")).toBeNull();
    expect(absName("bad name", "example.test")).toBeNull();
    expect(absName("-x", "example.test")).toBeNull();
    expect(relName("www.example.test.", "example.test")).toBe("www");
    expect(relName("example.test", "example.test")).toBe("@");
  });
  it("zonenamen", () => {
    expect(isZoneName("example.test")).toBe(true);
    expect(isZoneName("Example.Test.")).toBe(true);
    expect(isZoneName("test")).toBe(false);
    expect(isZoneName("*.example.test")).toBe(false);
    expect(isZoneName("_x.example.test")).toBe(false);
  });
  it("IP's", () => {
    expect(isIp.v4("192.0.2.1")).toBe(true);
    expect(isIp.v4("192.0.2.256")).toBe(false);
    expect(isIp.v6("2001:db8::1")).toBe(true);
    expect(isIp.v6("::ffff:192.0.2.1")).toBe(true);
    expect(isIp.v6("2001:db8::1::2")).toBe(false);
    expect(isIp.v6("2001:db8:0:0:0:0:0:1")).toBe(true);
    expect(isIp.v6("2001:db8")).toBe(false);
  });
});

describe("dns-util: waarden", () => {
  it("TXT: quotes, escapes en stukken van 255 bytes", () => {
    expect(txtToContent('v=spf1 "x" \\ -all')).toBe('"v=spf1 \\"x\\" \\\\ -all"');
    const long = "a".repeat(300);
    const c = txtToContent(long);
    expect(c).toBe(`"${"a".repeat(255)}" "${"a".repeat(45)}"`);
    expect(contentToTxt(c)).toBe(long);
    expect(contentToTxt('"v=DKIM1; k=rsa; " "p=abc"')).toBe("v=DKIM1; k=rsa; p=abc");
    // UTF-8 niet doormidden
    const u = "é".repeat(200);
    expect(contentToTxt(txtToContent(u))).toBe(u);
  });
  it("valueToContent per type", () => {
    expect(valueToContent("A", "192.0.2.1")).toEqual({ ok: true, content: "192.0.2.1" });
    expect(valueToContent("A", "nope")).toEqual({ ok: false, error: "invalid_ipv4" });
    expect(valueToContent("AAAA", "2001:DB8::1")).toEqual({ ok: true, content: "2001:db8::1" });
    expect(valueToContent("CNAME", "Target.example.test")).toEqual({ ok: true, content: "target.example.test." });
    expect(valueToContent("MX", "10 mail.example.test.")).toEqual({ ok: true, content: "10 mail.example.test." });
    expect(valueToContent("MX", "mail.example.test")).toEqual({ ok: false, error: "invalid_mx" });
    expect(valueToContent("SRV", "0 5 25565 mc.example.test")).toEqual({ ok: true, content: "0 5 25565 mc.example.test." });
    expect(valueToContent("SRV", "0 5 99999 mc.example.test")).toEqual({ ok: false, error: "invalid_srv" });
    expect(valueToContent("CAA", "0 issue letsencrypt.org")).toEqual({ ok: true, content: '0 issue "letsencrypt.org"' });
    expect(valueToContent("CAA", '0 iodef "mailto:a@example.test"')).toEqual({ ok: true, content: '0 iodef "mailto:a@example.test"' });
    expect(valueToContent("CAA", "0 issue evil\"")).toEqual({ ok: false, error: "invalid_caa" });
    expect(valueToContent("TXT", "x".repeat(4001))).toEqual({ ok: false, error: "txt_too_long" });
    expect(valueToContent("HINFO", "x")).toEqual({ ok: false, error: "unsupported_type" });
    expect(contentToValue("MX", "10 mail.example.test.")).toBe("10 mail.example.test");
    expect(contentToValue("SRV", "0 5 25565 mc.example.test.")).toBe("0 5 25565 mc.example.test");
  });
  it("validateRrset", () => {
    expect(validateRrset("example.test", { name: "@", type: "CNAME", ttl: 60, values: ["x.test"] })).toMatchObject({ ok: false, error: "cname_at_apex" });
    expect(validateRrset("example.test", { name: "www", type: "CNAME", ttl: 60, values: ["a.test", "b.test"] })).toMatchObject({ ok: false, error: "cname_single" });
    expect(validateRrset("example.test", { name: "www", type: "ALIAS", ttl: 60, values: ["a.test"] })).toMatchObject({ ok: false, error: "alias_not_apex" });
    expect(validateRrset("example.test", { name: "@", type: "NS", ttl: 60, values: ["ns.test"] })).toMatchObject({ ok: false, error: "ns_at_apex" });
    expect(validateRrset("example.test", { name: "sub", type: "NS", ttl: 3600, values: ["ns1.other.test", "ns2.other.test"] })).toEqual({ ok: true, fqdn: "sub.example.test.", contents: ["ns1.other.test.", "ns2.other.test."] });
    expect(validateRrset("example.test", { name: "x", type: "A", ttl: 10, values: ["192.0.2.1"] })).toMatchObject({ ok: false, error: "invalid_ttl" });
    expect(validateRrset("example.test", { name: "x", type: "A", ttl: 60, values: ["192.0.2.1", "192.0.2.1"] })).toMatchObject({ ok: false, error: "duplicate_value", index: 1 });
    expect(validateRrset("example.test", { name: "x", type: "A", ttl: 60, values: ["192.0.2.1", "bad"] })).toMatchObject({ ok: false, error: "invalid_ipv4", index: 1 });
    expect(validateRrset("example.test", { name: "@", type: "ALIAS", ttl: 60, values: ["lb.other.test"] })).toMatchObject({ ok: true });
  });
});

describe("dns-util: zonebestand", () => {
  it("leest een export van een provider", () => {
    const zone = `$ORIGIN example.test.
$TTL 1h
@   IN SOA ns1.old.test. hostmaster.example.test. ( 2024010101 ; serial
        3600 900 604800 300 )
@       IN NS   ns1.old.test.
@       IN NS   ns2.old.test.
@   300 IN A    192.0.2.1
        IN AAAA 2001:db8::1
www     IN CNAME @
mail    IN A 192.0.2.25
@       IN MX 10 mail
@       IN TXT "v=spf1 mx -all" ; spf
@       IN TXT ( "v=DKIM1; k=rsa; "
                 "p=abc" )
_sip._tcp IN SRV 10 5 5060 sip.other.test.
sub     IN NS ns.sub.example.test.
@       IN CAA 0 issue "letsencrypt.org"
host.example.test. 60 IN A 192.0.2.2
outside.other.test. IN A 192.0.2.3
x       IN DNSKEY 257 3 13 abc
weird   IN HINFO "a" "b"
bad     IN A 999.1.1.1
broken  IN
`;
    const r = parseZoneFile(zone, "example.test");
    const get = (n: string, t: string) => r.rrsets.find((x) => x.name === n && x.type === t);
    expect(get("example.test.", "A")).toEqual({ name: "example.test.", type: "A", ttl: 300, contents: ["192.0.2.1"] });
    expect(get("example.test.", "AAAA")?.ttl).toBe(3600);
    expect(get("www.example.test.", "CNAME")?.contents).toEqual(["example.test."]);
    expect(get("example.test.", "MX")?.contents).toEqual(["10 mail.example.test."]);
    expect(get("example.test.", "TXT")?.contents).toEqual(['"v=spf1 mx -all"', '"v=DKIM1; k=rsa; p=abc"']);
    expect(get("_sip._tcp.example.test.", "SRV")?.contents).toEqual(["10 5 5060 sip.other.test."]);
    expect(get("sub.example.test.", "NS")?.contents).toEqual(["ns.sub.example.test."]);
    expect(get("example.test.", "CAA")?.contents).toEqual(['0 issue "letsencrypt.org"']);
    expect(get("host.example.test.", "A")?.ttl).toBe(60);
    const reasons = Object.fromEntries(r.skipped.map((s) => [`${s.name} ${s.type}`, s.reason]));
    expect(reasons["example.test. SOA"]).toBe("system_type");
    expect(reasons["example.test. NS"]).toBe("apex_ns");
    expect(reasons["outside.other.test. A"]).toBe("out_of_zone");
    expect(reasons["x.example.test. DNSKEY"]).toBe("system_type");
    expect(reasons["weird.example.test. HINFO"]).toBe("unsupported_type");
    expect(reasons["bad.example.test. A"]).toBe("invalid_value");
    expect(reasons["broken.example.test. "]).toBe("syntax");
  });
});

describe("dns-util: nameserver-hostnamen", () => {
  it("nsHostnameErrors: FQDN, uniek, geen zone-apex", () => {
    expect(nsHostnameErrors(["ns1.panel.test", "NS2.panel.test.", "ns1", "ns_3.panel.test", "*.panel.test", "ns1.panel.test", "klant.test"], ["klant.test"])).toEqual([
      "duplicate", null, "invalid", "invalid", "invalid", "duplicate", "zone_apex",
    ]);
    expect(nsHostnameErrors(["ns1.klant.test"], ["klant.test"])).toEqual([null]);
  });
  it("zoneOfHost: de langste zone, de apex telt mee", () => {
    expect(zoneOfHost("ns1.klant.test", ["test.test", "klant.test", "sub.klant.test"])).toBe("klant.test");
    expect(zoneOfHost("ns1.sub.klant.test", ["klant.test", "sub.klant.test"])).toBe("sub.klant.test");
    expect(zoneOfHost("ns1.anders.test", ["klant.test"])).toBeNull();
    expect(zoneOfHost("nklant.test", ["klant.test"])).toBeNull();
  });
  it("nsHostnamesFor: ns1..nsN", () => {
    expect(nsHostnamesFor("BSSG.test.", 3)).toEqual(["ns1.bssg.test", "ns2.bssg.test", "ns3.bssg.test"]);
  });
});
