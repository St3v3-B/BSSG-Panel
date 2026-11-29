import { describe, expect, it } from "vitest";
import { isMailRecord } from "./access";
import { planManaged, userWriteConflict, type Desired, type ManagedRow } from "./plan";

const d = (name: string, type: string, content: string, source: Desired["source"] = "site"): Desired => ({ name, type, content, source, ref: null, ttl: 60 });
const row = (name: string, type: string, content: string, adopted = false): ManagedRow => ({ name, type, content, source: "site", ref: null, ttl: 60, adopted });

describe("planManaged", () => {
  it("nieuw: schrijven en rijen", () => {
    const p = planManaged([d("a.z.", "A", "192.0.2.1")], [], []);
    expect(p.writes).toEqual([{ name: "a.z.", type: "A", ttl: 60, contents: ["192.0.2.1"] }]);
    expect(p.rows).toEqual([row("a.z.", "A", "192.0.2.1")]);
    expect(p.conflicts).toEqual([]);
  });

  it("niets veranderd: geen schrijfactie", () => {
    expect(planManaged([d("a.z.", "A", "192.0.2.1")], [{ name: "a.z.", type: "A", ttl: 60, contents: ["192.0.2.1"] }], [row("a.z.", "A", "192.0.2.1")]).writes).toEqual([]);
  });

  it("IP gewijzigd: oude waarde weg, nieuwe erin", () => {
    const p = planManaged([d("a.z.", "A", "192.0.2.2")], [{ name: "a.z.", type: "A", ttl: 60, contents: ["192.0.2.1"] }], [row("a.z.", "A", "192.0.2.1")]);
    expect(p.writes).toEqual([{ name: "a.z.", type: "A", ttl: 60, contents: ["192.0.2.2"] }]);
  });

  it("niet meer nodig: RRset weg; overgenomen waarde blijft", () => {
    expect(planManaged([], [{ name: "a.z.", type: "A", ttl: 60, contents: ["192.0.2.1"] }], [row("a.z.", "A", "192.0.2.1")]).writes).toEqual([{ name: "a.z.", type: "A", ttl: 60, contents: [] }]);
    const p = planManaged([], [{ name: "a.z.", type: "A", ttl: 300, contents: ["192.0.2.1"] }], [row("a.z.", "A", "192.0.2.1", true)]);
    expect(p.writes).toEqual([]);
    expect(p.rows).toEqual([]);
  });

  it("conflicten: eigen A, eigen CNAME (en andersom), tweede SPF; samenvoegen bij TXT/CAA", () => {
    expect(planManaged([d("a.z.", "A", "192.0.2.1")], [{ name: "a.z.", type: "A", ttl: 60, contents: ["192.0.2.9"] }], []).conflicts).toHaveLength(1);
    expect(planManaged([d("a.z.", "A", "192.0.2.1")], [{ name: "a.z.", type: "CNAME", ttl: 60, contents: ["x.y."] }], []).conflicts).toHaveLength(1);
    expect(planManaged([d("a.z.", "CNAME", "m.y.", "mail")], [{ name: "a.z.", type: "TXT", ttl: 60, contents: ['"x"'] }], []).conflicts).toHaveLength(1);
    expect(planManaged([d("z.", "TXT", '"v=spf1 mx -all"', "mail")], [{ name: "z.", type: "TXT", ttl: 60, contents: ['"v=spf1 include:x -all"'] }], []).conflicts).toHaveLength(1);
    const m = planManaged([d("z.", "TXT", '"v=spf1 mx -all"', "mail"), d("z.", "CAA", '0 issue "letsencrypt.org"', "caa")], [{ name: "z.", type: "TXT", ttl: 300, contents: ['"google=1"'] }, { name: "z.", type: "CAA", ttl: 300, contents: ['0 issue "sectigo.com"'] }], []);
    expect(m.conflicts).toEqual([]);
    expect(m.writes.find((w) => w.type === "TXT")!.contents).toEqual(['"google=1"', '"v=spf1 mx -all"']);
    expect(m.writes.find((w) => w.type === "TXT")!.ttl).toBe(300);
  });

  it("userWriteConflict", () => {
    expect(userWriteConflict("A", "a.z.", ["192.0.2.2"], [{ type: "A", content: "192.0.2.1" }])).toBe("managed_single");
    expect(userWriteConflict("A", "a.z.", ["192.0.2.1"], [{ type: "A", content: "192.0.2.1" }])).toBeNull();
    expect(userWriteConflict("CNAME", "a.z.", ["x."], [{ type: "TXT", content: '"x"' }])).toBe("managed_cname");
    expect(userWriteConflict("TXT", "z.", ['"v=spf1 -all"'], [{ type: "TXT", content: '"v=spf1 mx -all"' }])).toBe("managed_txt");
    expect(userWriteConflict("TXT", "z.", ['"hello"'], [{ type: "TXT", content: '"v=spf1 mx -all"' }])).toBeNull();
    expect(userWriteConflict("A", "a.z.", ["192.0.2.2"], [])).toBeNull();
  });
});

describe("isMailRecord", () => {
  it("mailnamen en -typen", () => {
    expect(isMailRecord("z.test", "z.test.", "MX")).toBe(true);
    expect(isMailRecord("z.test", "z.test.", "A")).toBe(false);
    expect(isMailRecord("z.test", "_dmarc.z.test.", "TXT")).toBe(true);
    expect(isMailRecord("z.test", "dkim1._domainkey.z.test.", "TXT")).toBe(true);
    expect(isMailRecord("z.test", "_imaps._tcp.z.test.", "SRV")).toBe(true);
    expect(isMailRecord("z.test", "www.z.test.", "A")).toBe(false);
  });
});
