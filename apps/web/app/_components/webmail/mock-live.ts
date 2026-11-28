"use client";
/**
 * Mock-modus: af en toe een "nieuw bericht" in de inbox, alleen in de cache van deze browser (de mock-server
 * heeft geen haak om mail te laten binnenkomen). uid ≥ 900000 zodat het niet botst met de mock-data.
 */
import { wm } from "./trpc";
import type { LiveEvent } from "./live";
import { PAGE_SIZE } from "./store";
import type { WebmailMe, WebmailMessage } from "./types";

type Utils = ReturnType<typeof wm.useUtils>;

const SAMPLES = [
  { name: "Anna Jansen", address: "anna@studio-noord.example", subject: "Nieuwe schetsen voor de homepage", body: "Hoi! Ik heb de nieuwe schetsen klaar. Zullen we morgen even bellen om ze door te lopen?" },
  { name: "Monitoring", address: "alerts@monitoring.example", subject: "Opgelost: hoge CPU op node1", body: "Het CPU-gebruik op node1.test is weer normaal (12%). Duur van het incident: 4 minuten." },
  { name: "Bram Visser", address: "bram.visser@example.org", subject: "Re: Offerte webhosting", body: "Dank voor de snelle reactie. We gaan akkoord met het voorstel, kun je de factuur sturen?" },
  { name: "Eva de Boer", address: "eva.deboer@example.net", subject: "Lunch vrijdag?", body: "Zin om vrijdag te lunchen bij het nieuwe café op de hoek? Ik trakteer ☕" },
];
let n = 0;

export async function mockIncoming(utils: Utils, me: WebmailMe, currentFolder: string): Promise<LiveEvent | null> {
  const folders = utils.folders.list.getData();
  const inbox = folders?.find((f) => f.role === "inbox")?.name ?? "INBOX";
  const s = SAMPLES[n % SAMPLES.length]!;
  const uid = 900_000 + ++n;
  const date = new Date();
  const msg: WebmailMessage = {
    uid,
    folder: inbox,
    messageId: `<mock-${uid}@panel.test>`,
    inReplyTo: null,
    references: [],
    threadId: `mock-${uid}`,
    subject: s.subject,
    from: { name: s.name, address: s.address },
    to: [{ name: me.name || null, address: me.address }],
    cc: [],
    date,
    size: s.body.length,
    flags: [],
    seen: false,
    flagged: false,
    answered: false,
    forwarded: false,
    draft: false,
    hasAttachments: false,
    preview: s.body.slice(0, 200),
    html: null,
    text: s.body,
    attachments: [],
    replyTo: [],
    auth: { spf: "pass", dkim: "pass", dmarc: "pass", raw: "" },
    unsubscribe: null,
    externalImagesAllowed: false,
  };
  const { html: _h, text: _t, attachments: _a, replyTo: _r, auth: _au, unsubscribe: _u, externalImagesAllowed: _e, ...summary } = msg;
  utils.messages.get.setData({ folder: inbox, uid, markSeen: false }, msg);
  utils.messages.list.setInfiniteData({ folder: inbox, search: null, limit: PAGE_SIZE }, (d) =>
    d && d.pages.length ? { ...d, pages: [{ ...d.pages[0]!, items: [summary, ...d.pages[0]!.items] }, ...d.pages.slice(1)] } : d,
  );
  utils.folders.list.setData(undefined, (fs) => fs?.map((f) => (f.name === inbox ? { ...f, unseen: f.unseen + 1, total: f.total + 1 } : f)));
  void currentFolder;
  return { event: "new_mail", folder: inbox, uid };
}
