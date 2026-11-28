import { describe, expect, it } from "vitest";
import { createWebmailMock, mockAttachmentContent, mockRegisterUpload, mockWebmailSession, MOCK_WEBMAIL_PASSWORD } from "./mock/webmail";
import { buildWebmailRouter, createWebmailCallerFactory, webmailProcedurePaths, type WebmailCtx } from "./webmail-builder";
import { baseSubject, parseAuthResults, parseListUnsubscribe, senderAllowed, threadIdOf } from "./webmail-util";

const ctx = (anon = false): WebmailCtx => ({ session: anon ? null : mockWebmailSession("user"), ip: "127.0.0.1", userAgent: "test", resHeaders: new Headers() });
const make = () => {
  const impl = createWebmailMock();
  return { impl, api: createWebmailCallerFactory(buildWebmailRouter(impl))(ctx()) };
};

describe("webmail-mock via de echte router (output-validatie)", () => {
  it("voorbeelddata: mappen, ~40 berichten, gesprekken, nieuwsbrief, phishing, bijlagen, concepten", async () => {
    const { impl, api } = make();
    const folders = await api.folders.list();
    expect(folders[0]!.role).toBe("inbox");
    expect(folders.map((f) => f.role)).toEqual(expect.arrayContaining(["drafts", "sent", "archive", "junk", "trash"]));
    let total = 0;
    for (const f of folders) total += (await api.messages.list({ folder: f.name, limit: 100 })).items.length;
    expect(total).toBeGreaterThanOrEqual(38);

    const inbox = await api.messages.list({ folder: "INBOX", limit: 100 });
    expect(inbox.threads.some((t) => t.count >= 3)).toBe(true);
    const news = inbox.items.find((m) => m.from?.address.startsWith("nieuwsbrief"))!;
    const n = await api.messages.get({ folder: "INBOX", uid: news.uid });
    expect(n.unsubscribe).toMatchObject({ oneClick: true });
    expect(n.html).toContain("https://images.");
    const phish = await api.messages.get({ folder: "INBOX", uid: inbox.items.find((m) => m.subject.startsWith("Actie vereist"))!.uid });
    expect(phish.auth).toMatchObject({ dkim: "fail", spf: "softfail", dmarc: "fail" });
    const photos = await api.messages.get({ folder: "INBOX", uid: inbox.items.find((m) => m.subject.startsWith("Foto"))!.uid });
    expect(photos.attachments.some((a) => a.contentId)).toBe(true);
    const pdf = mockAttachmentContent(impl, "INBOX", photos.uid, "2")!;
    expect(pdf.contentType).toBe("image/png");
    expect((await api.messages.list({ folder: "Drafts" })).items.every((m) => m.draft)).toBe(true);
    const pr = inbox.items.find((m) => m.from?.address.startsWith("notifications@codehub"))!;
    expect((await api.messages.get({ folder: "INBOX", uid: pr.uid })).externalImagesAllowed).toBe(true);
  });

  it("zoeken en pagineren", async () => {
    const { api } = make();
    const p1 = await api.messages.list({ folder: "INBOX", limit: 10 });
    expect(p1.items).toHaveLength(10);
    const p2 = await api.messages.list({ folder: "INBOX", limit: 10, cursor: p1.nextCursor });
    expect(p2.items[0]!.uid).not.toBe(p1.items[0]!.uid);
    expect((await api.messages.list({ folder: "INBOX", search: "has:attachment from:anna" })).items.length).toBeGreaterThan(0);
    expect((await api.messages.list({ folder: "INBOX", search: "is:unread" })).items.every((m) => !m.seen)).toBe(true);
  });

  it("mutaties", async () => {
    const { impl, api } = make();
    const inbox = await api.messages.list({ folder: "INBOX", limit: 100 });
    const uid = inbox.items[0]!.uid;
    await api.messages.flags({ folder: "INBOX", uids: [uid], add: ["\\Flagged"] });
    expect((await api.messages.get({ folder: "INBOX", uid, markSeen: true })).flagged).toBe(true);
    await api.messages.archive({ folder: "INBOX", uids: [uid] });
    expect((await api.messages.delete({ folder: "INBOX", uids: [inbox.items[1]!.uid] })).permanent).toBe(false);
    const trash = await api.messages.list({ folder: "Trash" });
    expect((await api.messages.delete({ folder: "Trash", uids: [trash.items[0]!.uid] })).permanent).toBe(true);
    await api.messages.markSpam({ folder: "INBOX", uids: [inbox.items[2]!.uid] });
    await api.messages.markHam({ folder: "Junk", uids: [(await api.messages.list({ folder: "Junk" })).items[0]!.uid] });
    await api.folders.create({ name: "Projecten" });
    await api.folders.rename({ from: "Projecten", to: "Projecten 2026" });
    await expect(api.folders.delete({ name: "INBOX" })).rejects.toMatchObject({ message: "WEBMAIL_FOLDER_PROTECTED" });
    await api.folders.delete({ name: "Projecten 2026" });

    mockRegisterUpload(impl, { id: "upload-aaaaaaaaaaaaaaaa", filename: "a.txt", contentType: "text/plain", size: 10, expiresAt: new Date(Date.now() + 60_000) });
    const sent = await api.compose.send({ from: "info@panel.test", to: [{ address: "x@example.com" }], subject: "Hoi", text: "hallo", attachmentIds: ["upload-aaaaaaaaaaaaaaaa"] });
    expect(sent.messageId).toMatch(/^<.*>$/);
    await expect(api.compose.send({ from: "ceo@panel.test", to: [{ address: "x@example.com" }] })).rejects.toMatchObject({ message: "FROM_NOT_ALLOWED" });
    await expect(api.compose.send({ from: "sanne@panel.test", to: [] })).rejects.toMatchObject({ code: "BAD_REQUEST" });
    const d = await api.compose.saveDraft({ from: "sanne@panel.test", subject: "concept" });
    await api.compose.saveDraft({ from: "sanne@panel.test", subject: "concept 2", replaceUid: d.uid });
    await api.identities.setSignature({ address: "info@panel.test", html: "<p>Info</p>" });
    expect((await api.identities.list()).find((i) => i.address === "info@panel.test")!.signatureHtml).toBe("<p>Info</p>");
    await api.vacation.set({ enabled: true, subject: "Weg", body: "Tot later", fromDate: "2026-12-20", toDate: "2027-01-02" });
    expect((await api.vacation.get()).enabled).toBe(true);
    expect((await api.settings.update({ theme: "dark", externalImagesAllowlist: ["example.org"] })).theme).toBe("dark");
    await api.attachments.remove({ id: "upload-aaaaaaaaaaaaaaaa" });
    expect((await api.liveToken()).socketUrl).toMatch(/^wss:\/\//);
    expect((await api.account.changePassword({ currentPassword: MOCK_WEBMAIL_PASSWORD, newPassword: "nieuw-wachtwoord-1" })).ok).toBe(true);
    expect((await api.auth.login({ address: "sanne@panel.test", password: MOCK_WEBMAIL_PASSWORD })).me.address).toBe("sanne@panel.test");
  });

  it("zonder sessie: alleen public", async () => {
    const anon = createWebmailCallerFactory(buildWebmailRouter(createWebmailMock()))(ctx(true));
    expect(await anon.auth.me()).toBeNull();
    for (const p of webmailProcedurePaths().filter((x) => x.def.access === "mailbox")) {
      const fn = p.path.split(".").reduce<unknown>((o, k) => (o as Record<string, unknown>)[k], anon) as (i?: unknown) => Promise<unknown>;
      await expect(fn(undefined)).rejects.toMatchObject({ code: "UNAUTHORIZED" });
    }
  });
});

describe("webmail-util", () => {
  it("gesprekken en onderwerpen", () => {
    expect(baseSubject("Re: RE: Fwd: [Re] Hallo  daar")).toBe("hallo daar");
    const a = threadIdOf({ references: [], inReplyTo: null, messageId: "<a@x>", subject: "Hoi" });
    expect(threadIdOf({ references: ["<a@x>"], inReplyTo: "<b@x>", messageId: "<c@x>", subject: "Re: Hoi" })).toBe(a);
    expect(threadIdOf({ references: [], inReplyTo: null, messageId: null, subject: "Re: Hoi" })).toBe(threadIdOf({ references: [], inReplyTo: null, messageId: null, subject: "hoi" }));
  });
  it("auth-results, list-unsubscribe, allowlist", () => {
    expect(parseAuthResults("mx; dkim=pass header.d=a; dkim=fail header.d=b; spf=pass")).toMatchObject({ dkim: "fail", spf: "pass", dmarc: null });
    expect(parseAuthResults("")).toBeNull();
    expect(parseListUnsubscribe("<mailto:u@x.example>")).toEqual({ http: null, mailto: "mailto:u@x.example", oneClick: false });
    expect(parseListUnsubscribe("garbage")).toBeNull();
    expect(senderAllowed("a@news.example.org", ["example.org"])).toBe(true);
    expect(senderAllowed("a@evil-example.org", ["example.org"])).toBe(false);
    expect(senderAllowed("a@x.org", ["b@x.org"])).toBe(false);
  });
});
