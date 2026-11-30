/**
 * Mock voor webmail.* (in-memory): mailbox sanne@panel.test met aliassen info@ en support@, zeven mappen,
 * ~40 berichten in gesprekken, HTML-mails (nieuwsbrief met List-Unsubscribe en externe afbeeldingen, een
 * phishing-achtige met mislukte DKIM/SPF/DMARC en een link waarvan tekst ≠ doel), bijlagen (pdf/png, ook inline via cid:)
 * en concepten. Login in de mock: elk adres van de mock met wachtwoord `webmail-demo-123`.
 *
 * MOCK_WEBMAIL_ROLE=anonymous toont het inlogscherm (geen sessie).
 */
import { TRPCError } from "@trpc/server";
import type { WebmailImplementation, WebmailSessionCtx } from "../webmail-builder";
import type * as w from "../webmail-schemas";
import { WEBMAIL_MAX_ATTACHMENTS_BYTES } from "../webmail-schemas";
import { folderView, groupThreads, parseAuthResults, parseListUnsubscribe, senderAllowed, sortFolders, threadIdOf } from "../webmail-util";

export const MOCK_WEBMAIL_ADDRESS = "sanne@panel.test";
export const MOCK_WEBMAIL_PASSWORD = "webmail-demo-123";
/** Geldige TOTP-code in de mock (2FA van de webmail). */
export const MOCK_TOTP_CODE = "123456";
const MAIL_HOSTNAME = "mail.panel.test";

export function mockWebmailSession(role: string | undefined = process.env.MOCK_WEBMAIL_ROLE): WebmailSessionCtx | null {
  if (role === "anonymous") return null;
  return { sessionId: "mock-webmail-session", mailboxId: 1, address: MOCK_WEBMAIL_ADDRESS, domainId: 1, expiresAt: new Date(Date.now() + 14 * 86400_000) };
}

// ---------- bijlage-inhoud (ook gebruikt door de download-route in mockmodus) ----------

const PNG_B64 =
  "iVBORw0KGgoAAAANSUhEUgAAAEAAAAAoCAIAAADBrGu+AAAAPUlEQVR42u3PQQkAAAgEsIttDMMY0Aw+hcEKLNXzWgQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQELhb5iVkAbFjCPQAAAABJRU5ErkJggg==";

/** Kleine geldige PDF met één regel tekst. */
export function mockPdf(title: string): Uint8Array<ArrayBuffer> {
  const text = title.replace(/[()\\]/g, "");
  const stream = `BT /F1 18 Tf 72 720 Td (${text}) Tj ET`;
  const objs = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>",
    `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
  ];
  let out = "%PDF-1.4\n";
  const offsets: number[] = [];
  objs.forEach((o, i) => {
    offsets.push(out.length);
    out += `${i + 1} 0 obj\n${o}\nendobj\n`;
  });
  const xref = out.length;
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n${offsets.map((o) => `${String(o).padStart(10, "0")} 00000 n \n`).join("")}`;
  out += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return new Uint8Array(new TextEncoder().encode(out));
}

export function mockPng(): Uint8Array<ArrayBuffer> {
  return Uint8Array.from(atob(PNG_B64), (c) => c.charCodeAt(0));
}

/** Inhoud van een mock-bijlage; null = bestaat niet. */
export function mockAttachmentContent(m: WebmailImplementation, folder: string, uid: number, part: string): { filename: string; contentType: string; data: Uint8Array<ArrayBuffer> } | null {
  const st = (m as unknown as { __state: State }).__state;
  const msg = st?.folders.get(folder)?.find((x) => x.uid === uid);
  const a = msg?.attachments.find((x) => x.part === part);
  if (!a) return null;
  return { filename: a.filename, contentType: a.contentType, data: a.contentType === "application/pdf" ? mockPdf(a.filename) : mockPng() };
}

// ---------- voorbeelddata ----------

const H = 3600_000;
const D = 24 * H;
const ago = (ms: number) => new Date(Date.now() - ms);
const me: w.WebmailAddressOut = { name: "Sanne Visser", address: MOCK_WEBMAIL_ADDRESS };
const P = {
  anna: { name: "Anna Jansen", address: "anna@studio-noord.example" },
  bram: { name: "Bram Visser", address: "bram.visser@example.org" },
  carla: { name: "Carla Bakker", address: "carla@bakkerij-bakker.example" },
  dirk: { name: "Dirk Smit", address: "dirk@panel.test" },
  eva: { name: "Eva de Boer", address: "eva.deboer@example.net" },
  ops: { name: "Monitoring", address: "alerts@monitoring.example" },
  news: { name: "Hostingnieuws", address: "nieuwsbrief@hostingnieuws.example" },
  bank: { name: "Betaalpartner", address: "noreply@betaalpartner.example" },
  code: { name: "CodeHub", address: "notifications@codehub.example" },
  phish: { name: "IT Helpdesk panel.test", address: "helpdesk@panel-test-beveiliging.example" },
  lotto: { name: "Internationale Loterij", address: "winner@lucky-prize.example" },
} satisfies Record<string, w.WebmailAddressOut>;

const AUTH_OK = "mail.panel.test; dkim=pass header.d=example.org header.s=dkim1; spf=pass smtp.mailfrom=example.org; dmarc=pass (p=reject) header.from=example.org";
const AUTH_PHISH =
  "mail.panel.test; dkim=fail (signature verification failed) header.d=panel-test-beveiliging.example; spf=softfail (mail.panel.test: domain of transitioning helpdesk@panel-test-beveiliging.example does not designate 198.51.100.66 as permitted sender) smtp.mailfrom=panel-test-beveiliging.example; dmarc=fail (p=quarantine) header.from=panel-test-beveiliging.example";

type Raw = {
  folder: string;
  from: w.WebmailAddressOut;
  to?: w.WebmailAddressOut[];
  cc?: w.WebmailAddressOut[];
  subject: string;
  at: number;
  text?: string;
  html?: string;
  thread?: string;
  replyToId?: string;
  seen?: boolean;
  flagged?: boolean;
  answered?: boolean;
  forwarded?: boolean;
  draft?: boolean;
  attachments?: Array<{ filename: string; contentType: string; size: number; contentId?: string }>;
  auth?: string;
  unsubscribe?: { header: string; post?: string };
  replyTo?: w.WebmailAddressOut[];
};

const para = (...lines: string[]) => lines.join("\n\n");
const htmlWrap = (body: string) => `<!doctype html><html><body style="font-family:Arial,sans-serif;font-size:14px;color:#222">${body}</body></html>`;

const NEWSLETTER_HTML = htmlWrap(`
<table width="100%" cellpadding="0" cellspacing="0" style="background:#f3f5f8"><tr><td align="center">
  <table width="600" cellpadding="0" cellspacing="0" style="background:#ffffff;margin:24px 0">
    <tr><td><img src="https://images.hostingnieuws.example/header-november.png" width="600" height="160" alt="Hostingnieuws november"></td></tr>
    <tr><td style="padding:24px">
      <h1 style="font-size:22px;margin:0 0 12px">De week in hosting</h1>
      <p>PHP 8.5 is uit, Let's Encrypt stopt met OCSP en we testten vijf back-uptools voor kleine servers.</p>
      <h2 style="font-size:17px">1. PHP 8.5: wat verandert er?</h2>
      <p><img src="https://images.hostingnieuws.example/php85.jpg" width="552" alt=""></p>
      <p>De pipe-operator, betere foutmeldingen en een snellere JIT. <a href="https://hostingnieuws.example/artikel/php-85?utm_source=newsletter">Lees verder →</a></p>
      <h2 style="font-size:17px">2. Back-uptools vergeleken</h2>
      <p>restic, Borg, Kopia, Duplicati en rsnapshot op een VPS van 2 GB. <a href="https://hostingnieuws.example/artikel/backups">Naar de vergelijking</a></p>
      <img src="https://track.hostingnieuws.example/open.gif?u=8f3a2" width="1" height="1" alt="">
    </td></tr>
    <tr><td style="padding:16px 24px;font-size:12px;color:#888">Je ontvangt deze mail omdat je je hebt aangemeld op hostingnieuws.example.
      <a href="https://hostingnieuws.example/afmelden?u=8f3a2">Afmelden</a></td></tr>
  </table>
</td></tr></table>`);

const PHISH_HTML = htmlWrap(`
<div style="border:1px solid #ddd;padding:20px;max-width:520px">
  <img src="https://cdn.panel-test-beveiliging.example/logo.png" alt="panel.test" height="40">
  <h2 style="color:#c00">Uw mailbox is 98% vol</h2>
  <p>Beste gebruiker,</p>
  <p>Uw mailbox <b>sanne@panel.test</b> heeft de opslaglimiet bijna bereikt. Binnenkomende berichten worden binnen
  <b>24 uur</b> geweigerd. Verifieer uw account om 10 GB extra opslag te ontvangen.</p>
  <p style="text-align:center"><a href="http://panel-test-beveiliging.example/verify.php?id=sanne%40panel.test" style="background:#0a66c2;color:#fff;padding:10px 18px;text-decoration:none">https://mail.panel.test/account/verify</a></p>
  <p>Met vriendelijke groet,<br>IT Helpdesk</p>
</div>`);

const INVOICE_HTML = htmlWrap(`
<h2>Factuur 2026-1187</h2>
<p>Beste Sanne,</p>
<p>In de bijlage vind je factuur <b>2026-1187</b> voor de maand november.</p>
<table style="border-collapse:collapse"><tr><td style="padding:4px 12px 4px 0">VPS 4 GB</td><td>€ 12,00</td></tr>
<tr><td style="padding:4px 12px 4px 0">Extra IPv4</td><td>€ 2,50</td></tr><tr><td style="padding:4px 12px 4px 0"><b>Totaal</b></td><td><b>€ 17,55</b> (incl. btw)</td></tr></table>
<p>Het bedrag wordt rond 1 december automatisch afgeschreven.</p>`);

const PHOTO_HTML = htmlWrap(`<p>Hoi Sanne,</p><p>Hier de foto van de stand op de beurs, de rest staat in de bijlage.</p>
<p><img src="cid:stand@studio-noord.example" alt="Stand" width="320"></p><p>Groet,<br>Anna</p>`);

const RAW: Raw[] = [
  // --- gesprek: offerte (INBOX + Sent) ---
  { folder: "INBOX", thread: "offerte", from: P.anna, subject: "Offerte herontwerp website", at: 6 * D, seen: true, answered: true,
    text: para("Hoi Sanne,", "Zoals besproken stuur ik je hierbij de offerte voor het herontwerp van de website van Bakkerij Bakker.", "Laat maar weten of je vragen hebt!", "Groet,\nAnna Jansen\nStudio Noord"),
    attachments: [{ filename: "Offerte-2026-042.pdf", contentType: "application/pdf", size: 184_233 }], auth: AUTH_OK },
  { folder: "Sent", thread: "offerte", from: me, to: [P.anna], subject: "Re: Offerte herontwerp website", at: 5 * D + 20 * H, seen: true,
    text: para("Hoi Anna,", "Dank je! Ziet er goed uit. Is de hosting (PHP 8.4 + MariaDB) bij de prijs inbegrepen, of rekenen jullie dat apart?", "Groet,\nSanne") },
  { folder: "INBOX", thread: "offerte", from: P.anna, subject: "Re: Offerte herontwerp website", at: 5 * D + 2 * H, seen: true,
    text: para("Hoi Sanne,", "De hosting rekenen we apart: € 15 per maand. Ik heb de offerte aangepast, zie bijlage.", "Groet,\nAnna"),
    attachments: [{ filename: "Offerte-2026-042-v2.pdf", contentType: "application/pdf", size: 186_901 }], auth: AUTH_OK },
  { folder: "Sent", thread: "offerte", from: me, to: [P.anna], cc: [P.carla], subject: "Re: Offerte herontwerp website", at: 4 * D, seen: true,
    text: para("Top, akkoord. Carla zet ik in de cc voor de facturatie.", "Sanne") },
  { folder: "INBOX", thread: "offerte", from: P.carla, to: [me, P.anna], subject: "Re: Offerte herontwerp website", at: 3 * D + 5 * H, seen: false,
    text: para("Prima! Stuur de factuur maar naar administratie@bakkerij-bakker.example.", "Groetjes,\nCarla"), auth: AUTH_OK },

  // --- gesprek: storing (4 berichten) ---
  { folder: "INBOX", thread: "storing", from: P.ops, subject: "[ALERT] node1.test: schijf 92% vol", at: 30 * H, seen: true, flagged: true,
    text: para("Alert: disk_usage_high", "Host: node1.test\nMount: /var/lib/panel\nGebruik: 92% (184 GB van 200 GB)\nDrempel: 90%"), auth: AUTH_OK },
  { folder: "INBOX", thread: "storing", from: P.dirk, to: [me], subject: "Re: [ALERT] node1.test: schijf 92% vol", at: 29 * H, seen: true,
    text: para("Ik kijk ernaar. Lijkt erop dat de back-ups van de Minecraft-server niet opgeruimd worden.", "Dirk") },
  { folder: "Sent", thread: "storing", from: me, to: [P.dirk], subject: "Re: [ALERT] node1.test: schijf 92% vol", at: 28 * H, seen: true,
    text: para("Klopt, de retentie stond uit. Heb hem op 7 dagen gezet en handmatig opgeruimd.", "Sanne") },
  { folder: "INBOX", thread: "storing", from: P.ops, subject: "[RESOLVED] node1.test: schijf 92% vol", at: 27 * H, seen: false,
    text: para("Resolved: disk_usage_high", "Host: node1.test\nGebruik: 61%"), auth: AUTH_OK },

  // --- nieuwsbrief ---
  { folder: "INBOX", from: P.news, subject: "De week in hosting: PHP 8.5, OCSP stopt, back-uptools getest", at: 9 * H, seen: false, html: NEWSLETTER_HTML,
    text: "De week in hosting\n\nPHP 8.5 is uit, Let's Encrypt stopt met OCSP en we testten vijf back-uptools.",
    unsubscribe: { header: "<https://hostingnieuws.example/afmelden/one-click?u=8f3a2>, <mailto:afmelden@hostingnieuws.example?subject=unsubscribe>", post: "List-Unsubscribe=One-Click" },
    auth: "mail.panel.test; dkim=pass header.d=hostingnieuws.example; spf=pass smtp.mailfrom=bounce.hostingnieuws.example; dmarc=pass header.from=hostingnieuws.example" },
  { folder: "INBOX", from: P.news, subject: "De week in hosting: IPv6-only VPS'en en nieuwe Caddy-release", at: 7 * D + 9 * H, seen: true, html: NEWSLETTER_HTML.replace("november", "oktober"),
    unsubscribe: { header: "<https://hostingnieuws.example/afmelden/one-click?u=8f3a2>", post: "List-Unsubscribe=One-Click" }, auth: AUTH_OK },

  // --- phishing ---
  { folder: "INBOX", from: P.phish, subject: "Actie vereist: uw mailbox is bijna vol", at: 3 * H, seen: false, html: PHISH_HTML,
    text: "Uw mailbox is 98% vol. Verifieer uw account: https://mail.panel.test/account/verify", auth: AUTH_PHISH,
    replyTo: [{ name: null, address: "support-desk@mailbox-verify.example" }] },

  // --- bijlagen: foto's (png + inline) ---
  { folder: "INBOX", from: P.anna, subject: "Foto's van de beursstand", at: 2 * D + 3 * H, seen: true, html: PHOTO_HTML, text: "Hier de foto van de stand.",
    attachments: [
      { filename: "stand.png", contentType: "image/png", size: 118, contentId: "stand@studio-noord.example" },
      { filename: "beurs-overzicht.png", contentType: "image/png", size: 118 },
      { filename: "beurs-zaal-2.png", contentType: "image/png", size: 118 },
    ], auth: AUTH_OK },

  // --- facturen en meldingen ---
  { folder: "INBOX", from: P.bank, subject: "Factuur 2026-1187 van november", at: 20 * H, seen: true, html: INVOICE_HTML, attachments: [{ filename: "Factuur-2026-1187.pdf", contentType: "application/pdf", size: 52_118 }], auth: AUTH_OK },
  { folder: "INBOX", from: P.bank, subject: "Betaling ontvangen: factuur 2026-1102", at: 31 * D, seen: true, text: "We hebben je betaling van € 17,55 ontvangen. Bedankt!", auth: AUTH_OK },
  { folder: "INBOX", thread: "pr", from: P.code, subject: "[harbor/panel] webmail: eerste versie (PR #412)", at: 50 * 60_000, seen: false,
    html: htmlWrap(`<p><b>sanne</b> opende een pull request: <a href="https://codehub.example/harbor/panel/pull/412">#412 webmail: eerste versie</a></p><p>+2.341 −87 in 38 bestanden</p>`), auth: AUTH_OK },
  { folder: "INBOX", thread: "pr", from: P.code, subject: "Re: [harbor/panel] webmail: eerste versie (PR #412)", at: 20 * 60_000, seen: false,
    html: htmlWrap(`<p><b>dirk</b> gaf een review: <i>Approved</i></p><blockquote>Ziet er netjes uit, alleen de image-proxy nog even naar SSRF kijken.</blockquote>`), auth: AUTH_OK },
  { folder: "INBOX", thread: "lunch", from: P.eva, subject: "Lunch vrijdag?", at: 26 * H, seen: true, answered: true, text: "Zin om vrijdag te lunchen bij het nieuwe café op de hoek? 12:30?" },
  { folder: "Sent", thread: "lunch", from: me, to: [P.eva], subject: "Re: Lunch vrijdag?", at: 25 * H, seen: true, text: "Goed plan, 12:30 is prima!" },
  { folder: "INBOX", thread: "lunch", from: P.eva, subject: "Re: Lunch vrijdag?", at: 24 * H, seen: true, text: "Top, ik reserveer een tafel 👍" },
  { folder: "INBOX", from: P.bram, to: [{ name: null, address: "info@panel.test" }], subject: "Vraag over Minecraft-hosting", at: 12 * H, seen: false,
    text: para("Goedendag,", "Ik wil een Minecraft-server voor ~20 spelers met mods (Fabric). Hoeveel geheugen raden jullie aan, en kan ik zelf mods uploaden via SFTP?", "Met vriendelijke groet,\nBram Visser"), auth: AUTH_OK },
  { folder: "INBOX", from: P.dirk, subject: "Sleutels serverruimte", at: 4 * D, seen: true, flagged: true, text: "Ik heb de reservesleutel van de serverruimte in de kluis gelegd, code is het bekende nummer." },
  { folder: "INBOX", from: P.ops, subject: "Wekelijks rapport: uptime 99,98%", at: 8 * D, seen: true, text: "Uptime afgelopen 7 dagen: 99,98%\nGemiddelde responstijd: 182 ms\nIncidenten: 1 (schijf vol, opgelost)", auth: AUTH_OK },
  { folder: "INBOX", from: P.eva, subject: "Verjaardag Dirk 🎂", at: 10 * D, seen: true, text: "Volgende week dinsdag is Dirk jarig. Ik haal taart, wie doet er mee voor een cadeau?" },
  { folder: "INBOX", from: P.code, subject: "[harbor/panel] Release v2.14.0", at: 14 * D, seen: true, html: htmlWrap("<h3>v2.14.0</h3><ul><li>Mailmodule: domeinen, mailboxen, DKIM</li><li>Systeemcheck voor poort 25 en PTR</li></ul>"), auth: AUTH_OK },
  { folder: "INBOX", from: { name: "Support", address: "support@panel.test" }, to: [{ name: null, address: "support@panel.test" }], subject: "Nieuw ticket #1042: website laadt traag", at: 16 * H, seen: false,
    text: "Klant: Carla Bakker\nOnderwerp: website laadt traag sinds vanochtend\nPrioriteit: normaal" },

  // --- Archive ---
  { folder: "Archive", from: P.bank, subject: "Jaaroverzicht 2025", at: 300 * D, seen: true, attachments: [{ filename: "Jaaroverzicht-2025.pdf", contentType: "application/pdf", size: 98_442 }], text: "In de bijlage vind je het jaaroverzicht van 2025.", auth: AUTH_OK },
  { folder: "Archive", thread: "contract", from: P.anna, subject: "Contract onderhoud 2026", at: 60 * D, seen: true, attachments: [{ filename: "Onderhoudscontract-2026.pdf", contentType: "application/pdf", size: 240_100 }], text: "Hierbij het ondertekende contract.", auth: AUTH_OK },
  { folder: "Archive", thread: "contract", from: me, to: [P.anna], subject: "Re: Contract onderhoud 2026", at: 59 * D, seen: true, text: "Ontvangen, dank je!" },
  { folder: "Archive", from: P.eva, subject: "Foto's teamuitje", at: 120 * D, seen: true, attachments: [{ filename: "teamuitje.png", contentType: "image/png", size: 118 }], text: "Leuke dag was het!" },

  // --- Klanten (eigen map) ---
  { folder: "Klanten", from: P.carla, subject: "Nieuwe openingstijden op de site", at: 9 * D, seen: true, text: "Kun je de openingstijden aanpassen? Zondag zijn we voortaan dicht." },
  { folder: "Klanten", from: P.bram, subject: "Bedankt voor de snelle hulp", at: 18 * D, seen: true, text: "De server draait als een zonnetje, dank!" },

  // --- Junk ---
  { folder: "Junk", from: P.lotto, subject: "GEFELICITEERD!!! U heeft € 1.500.000 gewonnen", at: 2 * D, seen: false, html: htmlWrap(`<h1 style="color:green">U HEEFT GEWONNEN</h1><p>Klik <a href="http://lucky-prize.example/claim">hier</a> om uw prijs te claimen.</p><img src="http://lucky-prize.example/banner.jpg">`),
    auth: "mail.panel.test; dkim=none; spf=fail smtp.mailfrom=lucky-prize.example; dmarc=fail header.from=lucky-prize.example" },
  { folder: "Junk", from: { name: "Crypto Kansen", address: "info@crypto-kansen.example" }, subject: "Verdubbel uw inleg in 7 dagen", at: 5 * D, seen: true, text: "Exclusieve kans, alleen vandaag.", auth: "mail.panel.test; spf=softfail; dkim=none; dmarc=none" },

  // --- Trash ---
  { folder: "Trash", from: P.news, subject: "Webinar: Kubernetes voor beginners", at: 20 * D, seen: true, text: "Schrijf je in voor ons gratis webinar." },
  { folder: "Trash", from: P.ops, subject: "[ALERT] node1.test: hoge CPU", at: 22 * D, seen: true, text: "CPU 97% gedurende 10 minuten." },

  // --- Drafts ---
  { folder: "Drafts", from: me, to: [P.bram], subject: "Re: Vraag over Minecraft-hosting", at: 10 * H, seen: true, draft: true,
    html: htmlWrap("<p>Hoi Bram,</p><p>Voor 20 spelers met Fabric-mods raden we 6 GB aan. Mods kun je zelf uploaden via SFTP of de bestandsbeheerder.</p><p>"), text: "Hoi Bram,\n\nVoor 20 spelers met Fabric-mods raden we 6 GB aan." },
  { folder: "Drafts", from: me, to: [], subject: "Ideeën kerstborrel", at: 3 * D, seen: true, draft: true, text: "- locatie?\n- datum: 19 of 20 december\n- budget p.p." },

  // --- Sent extra ---
  { folder: "Sent", from: me, to: [P.carla], subject: "Inloggegevens nieuwe website", at: 2 * D + 6 * H, seen: true, text: "Hoi Carla, de inloggegevens stuur ik je apart via sms. Groet, Sanne" },
  { folder: "Sent", from: { name: "Sanne Visser", address: "support@panel.test" }, to: [P.bram], subject: "Re: Bedankt voor de snelle hulp", at: 17 * D, seen: true, text: "Graag gedaan!" },
];

type State = {
  folders: Map<string, w.WebmailMessage[]>;
  delimiter: string;
  nextUid: Map<string, number>;
  vacation: w.WebmailVacation;
  settings: w.WebmailSettings;
  uploads: Map<string, w.WebmailUpload>;
};

const FOLDER_ROLES: Record<string, string | null> = { INBOX: null, Drafts: "\\Drafts", Sent: "\\Sent", Archive: "\\Archive", Junk: "\\Junk", Trash: "\\Trash", Klanten: null };
const PROTECTED = new Set(["INBOX", "Drafts", "Sent", "Archive", "Junk", "Trash"]);

function messageId(i: number, from: string): string {
  return `<mock-${i}.${Date.now().toString(36)}@${from.split("@")[1]}>`;
}

function buildState(): State {
  const folders = new Map<string, w.WebmailMessage[]>(Object.keys(FOLDER_ROLES).map((f) => [f, []]));
  const nextUid = new Map<string, number>([...folders.keys()].map((f) => [f, 1]));
  const threadRoots = new Map<string, string[]>();
  const sorted = RAW.map((r, i) => ({ r, i })).sort((a, b) => b.r.at - a.r.at); // oudste eerst
  for (const { r, i } of sorted) {
    const mid = messageId(i, r.from.address);
    const chain = r.thread ? (threadRoots.get(r.thread) ?? []) : [];
    const uid = nextUid.get(r.folder)!;
    nextUid.set(r.folder, uid + 1);
    const flags = [r.seen ? "\\Seen" : null, r.flagged ? "\\Flagged" : null, r.answered ? "\\Answered" : null, r.forwarded ? "$Forwarded" : null, r.draft ? "\\Draft" : null].filter((x): x is string => !!x);
    const text = r.text ?? null;
    const preview = (text ?? (r.html ?? "").replace(/<style[\s\S]*?<\/style>/gi, "").replace(/<[^>]+>/g, " ").replace(/&[a-z]+;/g, " "))
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 200);
    const summary = {
      uid,
      folder: r.folder,
      messageId: mid,
      inReplyTo: chain.length ? chain[chain.length - 1]! : null,
      references: [...chain],
      subject: r.subject,
      from: r.from,
      to: r.to ?? [me],
      cc: r.cc ?? [],
      date: ago(r.at),
      size: (text?.length ?? 0) + (r.html?.length ?? 0) + (r.attachments ?? []).reduce((n, a) => n + a.size, 0) + 800,
      flags,
      seen: !!r.seen,
      flagged: !!r.flagged,
      answered: !!r.answered,
      forwarded: !!r.forwarded,
      draft: !!r.draft,
      hasAttachments: (r.attachments ?? []).some((a) => !a.contentId),
      preview,
    };
    const msg: w.WebmailMessage = {
      ...summary,
      threadId: threadIdOf(summary),
      html: r.html ?? null,
      text,
      attachments: (r.attachments ?? []).map((a, j) => ({
        part: String(j + 2),
        filename: a.filename,
        contentType: a.contentType,
        size: a.size,
        contentId: a.contentId ?? null,
        downloadUrl: downloadUrl(r.folder, uid, String(j + 2)),
      })),
      replyTo: r.replyTo ?? [],
      auth: parseAuthResults(r.auth),
      unsubscribe: parseListUnsubscribe(r.unsubscribe?.header, r.unsubscribe?.post),
      externalImagesAllowed: false,
    };
    folders.get(r.folder)!.push(msg);
    if (r.thread) threadRoots.set(r.thread, [...chain, mid]);
  }
  for (const list of folders.values()) list.sort((a, b) => b.date.getTime() - a.date.getTime());
  return {
    folders,
    delimiter: "/",
    nextUid,
    vacation: { enabled: false, subject: "Afwezig", body: "Ik ben tot en met 2 januari afwezig en lees mijn mail niet. Voor dringende zaken: support@panel.test.", fromDate: null, toDate: null },
    settings: {
      theme: "system",
      density: "comfortable",
      locale: null,
      conversationView: true,
      defaultIdentity: null,
      externalImagesAllowlist: ["codehub.example"],
      signatures: { [MOCK_WEBMAIL_ADDRESS]: "<p>Met vriendelijke groet,<br><b>Sanne Visser</b><br>Harbor Hosting</p>", "support@panel.test": "<p>— Team Support, Harbor Hosting</p>" },
    },
    uploads: new Map(),
  };
}

export const downloadUrl = (folder: string, uid: number, part: string) => `/api/webmail/attachments/download?folder=${encodeURIComponent(folder)}&uid=${uid}&part=${encodeURIComponent(part)}`;

const ok = { ok: true as const };
const err = (code: TRPCError["code"], message: string): never => {
  throw new TRPCError({ code, message });
};

function matches(m: w.WebmailMessage, search: string): boolean {
  const tokens = search.match(/(\w+:"[^"]*"|\w+:\S+|"[^"]*"|\S+)/g) ?? [];
  const lc = (s: string | null | undefined) => (s ?? "").toLowerCase();
  const addr = (a: w.WebmailAddressOut | null) => `${lc(a?.name)} ${lc(a?.address)}`;
  return tokens.every((tok) => {
    const t = tok.replace(/"/g, "").toLowerCase();
    const [k, ...rest] = t.split(":");
    const v = rest.join(":");
    if (rest.length) {
      if (k === "from") return addr(m.from).includes(v);
      if (k === "to") return [...m.to, ...m.cc].some((a) => addr(a).includes(v));
      if (k === "subject") return lc(m.subject).includes(v);
      if (k === "has" && v === "attachment") return m.hasAttachments;
      if (k === "is" && v === "unread") return !m.seen;
      if (k === "is" && v === "starred") return m.flagged;
      if (k === "before") return m.date < new Date(v);
      if (k === "after") return m.date >= new Date(v);
    }
    return [m.subject, m.preview, m.text, m.from?.address, m.from?.name].some((x) => lc(x).includes(t));
  });
}

/** Maakt een verse webmail-mock met eigen state. */
export function createWebmailMock(): WebmailImplementation {
  const st = buildState();
  const identities = (): w.WebmailIdentity[] =>
    [MOCK_WEBMAIL_ADDRESS, "info@panel.test", "support@panel.test"].map((address) => ({
      address,
      name: me.name!,
      primary: address === MOCK_WEBMAIL_ADDRESS,
      isDefault: address === (st.settings.defaultIdentity ?? MOCK_WEBMAIL_ADDRESS),
      signatureHtml: st.settings.signatures[address] ?? null,
    }));
  const folder = (name: string) => st.folders.get(name) ?? err("NOT_FOUND", "WEBMAIL_NOT_FOUND");
  const byRole = (role: string) => [...st.folders.keys()].find((f) => FOLDER_ROLES[f] === role)!;
  const meOut = (): w.WebmailMe => ({ address: MOCK_WEBMAIL_ADDRESS, name: me.name!, domain: "panel.test", quotaMb: 2048, usedBytes: 312_000_000, mailHostname: MAIL_HOSTNAME, sessionExpiresAt: new Date(Date.now() + 14 * D) });
  const moveTo = (from: string, uids: number[], to: string) => {
    const src = folder(from);
    const dst = folder(to);
    if (from === to) return;
    for (const uid of uids) {
      const i = src.findIndex((m) => m.uid === uid);
      if (i < 0) continue;
      const [m] = src.splice(i, 1);
      const nu = st.nextUid.get(to) ?? 1;
      st.nextUid.set(to, nu + 1);
      dst.push({ ...m!, uid: nu, folder: to, attachments: m!.attachments.map((a) => ({ ...a, downloadUrl: downloadUrl(to, nu, a.part) })) });
    }
    dst.sort((a, b) => b.date.getTime() - a.date.getTime());
  };
  const setFlags = (m: w.WebmailMessage, add: string[], remove: string[]) => {
    m.flags = [...new Set([...m.flags.filter((f) => !remove.includes(f)), ...add])];
    m.seen = m.flags.includes("\\Seen");
    m.flagged = m.flags.includes("\\Flagged");
    m.answered = m.flags.includes("\\Answered");
    m.forwarded = m.flags.includes("$Forwarded");
    m.draft = m.flags.includes("\\Draft");
  };
  const uploadsSize = (ids: string[]) =>
    ids.reduce((n, id) => {
      const u = st.uploads.get(id) ?? err("BAD_REQUEST", "ATTACHMENT_NOT_FOUND");
      return n + u.size;
    }, 0);
  const compose = (input: w.WebmailDraftInput | w.WebmailSendInput, target: string, draft: boolean): w.WebmailMessage => {
    const ids = identities();
    const from = ids.find((i) => i.address === input.from) ?? err("FORBIDDEN", "FROM_NOT_ALLOWED");
    const fwd = (input.forwardAttachments ?? []).map((r) => folder(r.folder).find((m) => m.uid === r.uid)?.attachments.find((a) => a.part === r.part) ?? err("NOT_FOUND", "WEBMAIL_NOT_FOUND"));
    if (uploadsSize(input.attachmentIds ?? []) + fwd.reduce((n, a) => n + a.size, 0) > WEBMAIL_MAX_ATTACHMENTS_BYTES) err("PAYLOAD_TOO_LARGE", "ATTACHMENTS_TOO_LARGE");
    const uid = st.nextUid.get(target)!;
    st.nextUid.set(target, uid + 1);
    const atts = [...(input.attachmentIds ?? []).map((id) => st.uploads.get(id)!), ...fwd];
    const summary = {
      uid,
      folder: target,
      messageId: messageId(uid * 1000 + Math.floor(Math.random() * 999), from.address),
      inReplyTo: input.inReplyTo ?? null,
      references: input.references ?? [],
      subject: input.subject ?? "",
      from: { name: from.name, address: from.address },
      to: (input.to ?? []).map((r) => ({ name: r.name ?? null, address: r.address })),
      cc: (input.cc ?? []).map((r) => ({ name: r.name ?? null, address: r.address })),
      date: new Date(),
      size: (input.html ?? "").length + (input.text ?? "").length + atts.reduce((n, a) => n + a.size, 0),
      flags: draft ? ["\\Seen", "\\Draft"] : ["\\Seen"],
      seen: true,
      flagged: false,
      answered: false,
      forwarded: false,
      draft,
      hasAttachments: atts.length > 0,
      preview: (input.text ?? "").replace(/\s+/g, " ").trim().slice(0, 200),
    };
    const msg: w.WebmailMessage = {
      ...summary,
      threadId: threadIdOf(summary),
      html: input.html || null,
      text: input.text || null,
      attachments: atts.map((a, j) => ({ part: String(j + 2), filename: a.filename, contentType: a.contentType, size: a.size, contentId: null, downloadUrl: downloadUrl(target, uid, String(j + 2)) })),
      replyTo: [],
      auth: null,
      unsubscribe: null,
      externalImagesAllowed: false,
    };
    folder(target).unshift(msg);
    for (const id of input.attachmentIds ?? []) st.uploads.delete(id);
    return msg;
  };

  const sec = {
    webmailOnly: false,
    totpEnabled: false,
    pendingTotp: false,
    nextId: 3,
    appPasswords: [
      { id: 1, name: "Thunderbird (laptop)", createdAt: new Date(Date.now() - 40 * 86_400_000), lastUsedAt: new Date(Date.now() - 600_000), lastUsedIp: "198.51.100.23" },
      { id: 2, name: "Telefoon", createdAt: new Date(Date.now() - 5 * 86_400_000), lastUsedAt: null, lastUsedIp: null },
    ] as Array<{ id: number; name: string; createdAt: Date; lastUsedAt: Date | null; lastUsedIp: string | null }>,
  };
  const securityOut = () => ({ webmailOnly: sec.webmailOnly, totpEnabled: sec.totpEnabled, appPasswords: sec.appPasswords.map((a) => ({ ...a })) });

  const impl: WebmailImplementation = {
    auth: {
      me: ({ ctx }) => (ctx.session ? meOut() : null),
      login: ({ input }) => {
        if (!identities().some((i) => i.primary && i.address === input.address) || input.password !== MOCK_WEBMAIL_PASSWORD) err("UNAUTHORIZED", "INVALID_CREDENTIALS");
        if (sec.totpEnabled && !input.totp) err("UNAUTHORIZED", "TOTP_REQUIRED");
        if (sec.totpEnabled && input.totp !== MOCK_TOTP_CODE) err("UNAUTHORIZED", "INVALID_TOTP");
        return { ok: true as const, me: meOut() };
      },
      logout: () => ok,
    },
    account: {
      changePassword: ({ input }) => {
        if (input.currentPassword !== MOCK_WEBMAIL_PASSWORD) err("FORBIDDEN", "INVALID_PASSWORD");
        return { ok: true as const, otherSessionsRevoked: 2 };
      },
      security: () => securityOut(),
      totpSetup: ({ input }) => {
        if (input.currentPassword !== MOCK_WEBMAIL_PASSWORD) err("FORBIDDEN", "INVALID_PASSWORD");
        sec.pendingTotp = true;
        return { secret: "JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP", otpauthUrl: "otpauth://totp/Webmail:sanne%40panel.test?secret=JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP&issuer=Webmail" };
      },
      totpEnable: ({ input }) => {
        if (!sec.pendingTotp) err("PRECONDITION_FAILED", "TOTP_NOT_SET_UP");
        if (input.code !== MOCK_TOTP_CODE) err("UNAUTHORIZED", "INVALID_TOTP");
        sec.totpEnabled = true;
        sec.pendingTotp = false;
        return securityOut();
      },
      totpDisable: ({ input }) => {
        if (input.currentPassword !== MOCK_WEBMAIL_PASSWORD) err("FORBIDDEN", "INVALID_PASSWORD");
        if (input.code !== MOCK_TOTP_CODE) err("UNAUTHORIZED", "INVALID_TOTP");
        sec.totpEnabled = false;
        return securityOut();
      },
      setWebmailOnly: ({ input }) => {
        if (input.currentPassword !== MOCK_WEBMAIL_PASSWORD) err("FORBIDDEN", "INVALID_PASSWORD");
        sec.webmailOnly = input.enabled;
        return securityOut();
      },
      createAppPassword: ({ input }) => {
        if (input.currentPassword !== MOCK_WEBMAIL_PASSWORD) err("FORBIDDEN", "INVALID_PASSWORD");
        if (sec.appPasswords.length >= 20) err("PRECONDITION_FAILED", "MAIL_APP_PASSWORD_LIMIT");
        const appPassword = { id: sec.nextId++, name: input.name, createdAt: new Date(), lastUsedAt: null, lastUsedIp: null };
        sec.appPasswords.push(appPassword);
        return { appPassword, password: "abcd-efgh-jkmn-pqrs" };
      },
      revokeAppPassword: ({ input }) => {
        const i = sec.appPasswords.findIndex((a) => a.id === input.id);
        if (i < 0) err("NOT_FOUND", "MAIL_APP_PASSWORD_NOT_FOUND");
        sec.appPasswords.splice(i, 1);
        return ok;
      },
    },
    identities: {
      list: () => identities(),
      setSignature: ({ input }) => {
        if (!identities().some((i) => i.address === input.address)) err("FORBIDDEN", "FROM_NOT_ALLOWED");
        if (input.html) st.settings.signatures[input.address] = input.html;
        else delete st.settings.signatures[input.address];
        return ok;
      },
    },
    folders: {
      list: () => sortFolders([...st.folders].map(([name, list]) => folderView(name, st.delimiter, FOLDER_ROLES[name] ?? null, list.filter((m) => !m.seen).length, list.length))),
      create: ({ input }) => {
        if (st.folders.has(input.name)) err("BAD_REQUEST", "WEBMAIL_FOLDER_EXISTS");
        st.folders.set(input.name, []);
        st.nextUid.set(input.name, 1);
        return ok;
      },
      rename: ({ input }) => {
        const list = folder(input.from);
        if (PROTECTED.has(input.from)) err("BAD_REQUEST", "WEBMAIL_FOLDER_PROTECTED");
        if (st.folders.has(input.to)) err("BAD_REQUEST", "WEBMAIL_FOLDER_EXISTS");
        st.folders.delete(input.from);
        st.folders.set(input.to, list.map((m) => ({ ...m, folder: input.to })));
        st.nextUid.set(input.to, st.nextUid.get(input.from) ?? 1);
        return ok;
      },
      delete: ({ input }) => {
        folder(input.name);
        if (PROTECTED.has(input.name)) err("BAD_REQUEST", "WEBMAIL_FOLDER_PROTECTED");
        st.folders.delete(input.name);
        return ok;
      },
    },
    messages: {
      list: ({ input }) => {
        const all = folder(input.folder).filter((m) => !input.search || matches(m, input.search));
        const start = input.cursor ? Number(input.cursor) || 0 : 0;
        const items = all.slice(start, start + input.limit).map((m) => {
          const { html: _h, text: _t, attachments: _a, replyTo: _r, auth: _au, unsubscribe: _u, externalImagesAllowed: _e, ...s } = m;
          return s;
        });
        return { items, threads: groupThreads(items), nextCursor: start + input.limit < all.length ? String(start + input.limit) : null };
      },
      get: ({ input }) => {
        const m = folder(input.folder).find((x) => x.uid === input.uid) ?? err("NOT_FOUND", "WEBMAIL_NOT_FOUND");
        if (input.markSeen) setFlags(m, ["\\Seen"], []);
        return { ...m, externalImagesAllowed: senderAllowed(m.from?.address, st.settings.externalImagesAllowlist) };
      },
      flags: ({ input }) => {
        for (const m of folder(input.folder)) if (input.uids.includes(m.uid)) setFlags(m, input.add, input.remove);
        return ok;
      },
      move: ({ input }) => (moveTo(input.folder, input.uids, input.to), ok),
      delete: ({ input }) => {
        const role = FOLDER_ROLES[input.folder];
        if (role === "\\Trash" || role === "\\Junk") {
          st.folders.set(input.folder, folder(input.folder).filter((m) => !input.uids.includes(m.uid)));
          return { ok: true as const, permanent: true };
        }
        moveTo(input.folder, input.uids, byRole("\\Trash"));
        return { ok: true as const, permanent: false };
      },
      archive: ({ input }) => (moveTo(input.folder, input.uids, byRole("\\Archive")), ok),
      markSpam: ({ input }) => (moveTo(input.folder, input.uids, byRole("\\Junk")), ok),
      markHam: ({ input }) => (moveTo(input.folder, input.uids, "INBOX"), ok),
    },
    compose: {
      send: ({ input }) => {
        const m = compose(input, byRole("\\Sent"), false);
        if (input.draftUid) st.folders.set(byRole("\\Drafts"), folder(byRole("\\Drafts")).filter((d) => d.uid !== input.draftUid));
        if (input.replyTo) {
          const orig = st.folders.get(input.replyTo.folder)?.find((x) => x.uid === input.replyTo!.uid);
          if (orig) setFlags(orig, [input.replyTo.kind === "reply" ? "\\Answered" : "$Forwarded"], []);
        }
        return { ok: true as const, messageId: m.messageId! };
      },
      saveDraft: ({ input }) => {
        const drafts = byRole("\\Drafts");
        if (input.replaceUid) st.folders.set(drafts, folder(drafts).filter((d) => d.uid !== input.replaceUid));
        return { ok: true as const, uid: compose(input, drafts, true).uid };
      },
    },
    attachments: {
      remove: ({ input }) => (st.uploads.delete(input.id), ok),
    },
    vacation: {
      get: () => st.vacation,
      set: ({ input }) => ((st.vacation = input), ok),
    },
    settings: {
      get: () => st.settings,
      update: ({ input }) => {
        if (input.defaultIdentity && !identities().some((i) => i.address === input.defaultIdentity)) err("FORBIDDEN", "FROM_NOT_ALLOWED");
        st.settings = { ...st.settings, ...Object.fromEntries(Object.entries(input).filter(([, v]) => v !== undefined)) };
        return st.settings;
      },
    },
    liveToken: () => ({ token: "mock.webmail.token", socketUrl: "wss://node1.test/api/webmail/ws", expiresAt: new Date(Date.now() + 600_000) }),
    dav: {
      info: () => ({ enabled: true, serverUrl: "https://mail.panel.test/dav/", principalUrl: `https://mail.panel.test/dav/${MOCK_WEBMAIL_ADDRESS}/`, username: MOCK_WEBMAIL_ADDRESS }),
      events: ({ input }) => {
        const day = 86400_000;
        const base = new Date();
        base.setHours(0, 0, 0, 0);
        const all = [
          { uid: "ev-1", calendar: "Werk", summary: "Teamoverleg", location: "Kantoor", start: new Date(base.getTime() + day + 9.5 * 3600_000), end: new Date(base.getTime() + day + 10.5 * 3600_000), allDay: false },
          { uid: "ev-2", calendar: "Werk", summary: "Klantgesprek bakkerij", location: null, start: new Date(base.getTime() + 3 * day + 14 * 3600_000), end: new Date(base.getTime() + 3 * day + 15 * 3600_000), allDay: false },
          { uid: "ev-3", calendar: "Privé", summary: "Verjaardag Anna", location: null, start: new Date(base.getTime() + 9 * day), end: null, allDay: true },
          { uid: "ev-4", calendar: "Privé", summary: "Tandarts", location: "Centrum", start: new Date(base.getTime() + 40 * day + 8 * 3600_000), end: null, allDay: false },
        ];
        return all.filter((e) => e.start.getTime() < Date.now() + input.days * day);
      },
      contacts: ({ input }) => {
        const all = [
          { uid: "c-1", addressBook: "Contacten", name: "Anna Jansen", emails: ["anna@studio-noord.example"], phones: ["+31 20 123 4567"], organization: "Studio Noord" },
          { uid: "c-2", addressBook: "Contacten", name: "Bram Visser", emails: ["bram.visser@example.org"], phones: [], organization: null },
          { uid: "c-3", addressBook: "Contacten", name: "Carla Bakker", emails: ["carla@bakkerij-bakker.example"], phones: ["+31 6 1234 5678"], organization: "Bakkerij Bakker" },
        ];
        const q = input.search?.toLowerCase();
        return q ? all.filter((c) => c.name.toLowerCase().includes(q) || c.emails.some((e) => e.includes(q))) : all;
      },
    },
  };
  Object.defineProperty(impl, "__state", { value: st, enumerable: false });
  return impl;
}

/** Registreert een upload in de mock-state (de upload-route in mockmodus). */
export function mockRegisterUpload(m: WebmailImplementation, u: w.WebmailUpload): void {
  (m as unknown as { __state: State }).__state.uploads.set(u.id, u);
}
