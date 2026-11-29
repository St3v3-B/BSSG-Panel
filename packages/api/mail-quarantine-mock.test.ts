import { describe, expect, it } from "vitest";
import { createMock, mockSession } from "./mock";
import { buildRouter, createCallerFactory, type Ctx } from "./trpc-builder";

const ctx = (role: "admin" | "user"): Ctx => ({ session: mockSession(role), ip: "127.0.0.1", userAgent: "test", resHeaders: new Headers() });

describe("quarantaine-, trace- en stats-mock via de echte router (output-validatie)", () => {
  const router = buildRouter(createMock());
  const admin = createCallerFactory(router)(ctx("admin"));
  const user = createCallerFactory(router)(ctx("user"));

  it("admin: lijst, filters, preview, vrijgeven met afzender toestaan, verwijderen, instellingen", async () => {
    const all = await admin.mail.quarantine.list();
    expect(all.total).toBeGreaterThanOrEqual(10);
    expect(all.items.every((i) => i.status === "held")).toBe(true);
    expect((await admin.mail.quarantine.list({ status: "held", reason: "virus", page: 1, pageSize: 25 })).items.every((i) => i.virus)).toBe(true);
    expect((await admin.mail.quarantine.list({ status: "released", page: 1, pageSize: 25 })).total).toBe(1);
    const p = await admin.mail.quarantine.preview({ id: all.items[0]!.id });
    expect(p.text.length).toBeGreaterThan(10);
    const spam = all.items.find((i) => i.reason === "spam" && i.sender)!;
    const r = await admin.mail.quarantine.release({ id: spam.id, allowSender: true });
    expect(r.status).toBe("released");
    expect((await admin.mail.allowlist.list()).some((a) => a.sender === spam.sender)).toBe(true);
    await expect(admin.mail.quarantine.release({ id: spam.id, allowSender: false })).rejects.toMatchObject({ code: "NOT_FOUND" });
    await admin.mail.quarantine.delete({ id: all.items[1]!.id });
    expect((await admin.mail.quarantine.updateSettings({ retentionDays: 7, maxSizeMb: 512 })).retentionDays).toBe(7);
  });

  it("klant: alleen eigen domeinen, gedeelde berichten niet vrij te geven, andermans id NOT_FOUND", async () => {
    const mine = await user.myMail.quarantine.list();
    expect(mine.items.length).toBeGreaterThan(0);
    expect(mine.items.every((i) => i.recipients.every((a) => a.endsWith("@blokgenoot.test") || a.endsWith("@bakkerij.test")))).toBe(true);
    const shared = mine.items.find((i) => i.shared)!;
    await expect(user.myMail.quarantine.release({ id: shared.id, allowSender: false })).rejects.toMatchObject({ code: "PRECONDITION_FAILED", message: "MAIL_QUARANTINE_SHARED" });
    const foreign = (await admin.mail.quarantine.list()).items.find((i) => i.recipients.every((a) => a.endsWith("panel.test")))!;
    await expect(user.myMail.quarantine.get({ id: foreign.id })).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(user.myMail.allowlist.add({ domainId: 1, sender: "x@y.invalid" })).rejects.toMatchObject({ code: "NOT_FOUND" });
    const e = await user.myMail.allowlist.add({ domainId: 4, sender: "@vriend.invalid" });
    await expect(user.myMail.allowlist.add({ domainId: 4, sender: "@vriend.invalid" })).rejects.toMatchObject({ code: "CONFLICT" });
    await user.myMail.allowlist.remove({ id: e.id });
  });

  it("trace: zoeken, paginering, detail met route; klant ziet alleen eigen", async () => {
    const page1 = await admin.mail.trace.search({ page: 1, pageSize: 10 });
    expect(page1.items).toHaveLength(10);
    expect(page1.total).toBeGreaterThan(20);
    const page2 = await admin.mail.trace.search({ page: 2, pageSize: 10 });
    expect(page2.items[0]!.id).not.toBe(page1.items[0]!.id);
    const bounced = await admin.mail.trace.search({ status: "bounced", page: 1, pageSize: 25 });
    expect(bounced.items.every((m) => m.status === "bounced")).toBe(true);
    const d = await admin.mail.trace.get({ id: bounced.items[0]!.id });
    expect(d.events.some((e) => e.kind === "bounced")).toBe(true);
    const qid = d.queueId!;
    expect((await admin.mail.trace.search({ messageId: qid, page: 1, pageSize: 25 })).items[0]!.id).toBe(d.id);
    const u = await user.myMail.trace.search({ page: 1, pageSize: 100 });
    expect(u.items.every((m) => (m.direction === "out" ? m.sender.endsWith("@blokgenoot.test") : m.recipients.every((a) => a.endsWith("@blokgenoot.test"))))).toBe(true);
    const other = page1.items.find((m) => m.recipients.every((a) => a.endsWith("panel.test")) && m.direction === "in")!;
    await expect(user.myMail.trace.get({ id: other.id })).rejects.toMatchObject({ code: "NOT_FOUND" });
  });

  it("stats: 24/28/30 tijdvakken, totals kloppen, klant per domein", async () => {
    for (const [range, n] of [["24h", 24], ["7d", 28], ["30d", 30]] as const) {
      const st = await admin.mail.stats({ range });
      expect(st.buckets).toHaveLength(n);
      expect(st.totals.delivered).toBe(st.buckets.reduce((a, b) => a + b.delivered, 0));
    }
    expect((await user.myMail.stats({ range: "7d", domainId: 4 })).buckets).toHaveLength(28);
    await expect(user.myMail.stats({ range: "7d", domainId: 1 })).rejects.toMatchObject({ code: "NOT_FOUND" });
  });
});
