import { describe, expect, it } from "vitest";
import { dnssecStage } from "./check";

const ours = ["12345 13 2 " + "AB".repeat(32)];

describe("dnssecStage", () => {
  it("geen DS → missing", () => expect(dnssecStage(ours, [], false)).toBe("missing"));
  it("andere keytag → keytag_mismatch", () => expect(dnssecStage(ours, ["11111 13 2 " + "AB".repeat(32)], false)).toBe("keytag_mismatch"));
  it("keytag klopt, digest niet → digest_mismatch", () => expect(dnssecStage(ours, ["12345 13 2 " + "CD".repeat(32)], false)).toBe("digest_mismatch"));
  it("klopt, nog geen AD → published", () => expect(dnssecStage(ours, ours, false)).toBe("published"));
  it("klopt en AD → validating", () => expect(dnssecStage(ours, [...ours, "99 8 2 FF"], true)).toBe("validating"));
  it("klopt maar SERVFAIL → bogus", () => expect(dnssecStage(ours, ours, "bogus")).toBe("bogus"));
});
