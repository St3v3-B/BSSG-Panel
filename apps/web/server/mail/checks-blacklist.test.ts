import { describe, expect, it } from "vitest";
import { withUnverifiableBlacklists } from "./checks";

const report = (detail: string, ok = false) => ({
  checkedAt: new Date(),
  ok: false,
  checks: [
    { id: "ptr" as const, ok: true, required: true, detail: "ok", hint: null, data: null },
    { id: "blacklists" as const, ok, required: true, detail, hint: null, data: null },
  ],
});

describe("blacklists: niet te controleren is geen vermelding", () => {
  it("mail uit: 'could not verify' blokkeert het aanzetten niet", () => {
    const r = withUnverifiableBlacklists(report("could not verify: Spamhaus ZEN (192.0.2.1): Spamhaus refused the query"), false);
    expect(r.checks[1]).toMatchObject({ required: false });
    expect(r.ok).toBe(true);
  });
  it("mail aan: blijft verplicht (eigen resolver hoort het te kunnen)", () => {
    const r = withUnverifiableBlacklists(report("could not verify: Spamhaus ZEN"), true);
    expect(r.checks[1]).toMatchObject({ required: true });
    expect(r.ok).toBe(false);
  });
  it("een echte vermelding blokkeert altijd", () => {
    const r = withUnverifiableBlacklists(report("listed: 192.0.2.1 on Spamhaus ZEN"), false);
    expect(r.checks[1]).toMatchObject({ required: true });
    expect(r.ok).toBe(false);
  });
});
