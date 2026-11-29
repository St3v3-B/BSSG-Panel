/**
 * Schema's voor de webmail (`webmail.*`, eigen router op /api/webmail/trpc). Zie webmail-contract.ts.
 *
 * Het mailbox-adres komt altijd uit de webmail-sessie, nooit uit de invoer. Mappen heten bij hun IMAP-naam
 * (`INBOX`, `Sent`, `Archief/2024`, …); berichten bij `folder` + `uid` (IMAP-UID, alleen geldig binnen die map).
 *
 * Fouten (message):
 * - UNAUTHORIZED: geen of verlopen webmail-sessie; `INVALID_CREDENTIALS` bij een verkeerde login (ook onbekend adres).
 * - FORBIDDEN `MAILBOX_DISABLED` (pas na een juist wachtwoord: mailbox of domein uitgeschakeld), `FROM_NOT_ALLOWED`
 *   (afzender niet in de eigen identiteiten), `INVALID_PASSWORD` (changePassword: huidig wachtwoord fout).
 * - TOO_MANY_REQUESTS `TOO_MANY_ATTEMPTS` (login per IP en per adres; changePassword per mailbox).
 * - PRECONDITION_FAILED `MAIL_NOT_CONFIGURED` (geen MAIL_HOSTNAME), `MAIL_NOT_RUNNING` (mailstack uit).
 * - NOT_FOUND `WEBMAIL_NOT_FOUND` (map, bericht of bijlage bestaat niet), `ATTACHMENT_NOT_FOUND` (upload-id onbekend/verlopen).
 * - BAD_REQUEST `WEBMAIL_FOLDER_PROTECTED` (INBOX of speciale map hernoemen/verwijderen), `WEBMAIL_FOLDER_EXISTS`,
 *   `WEBMAIL_INVALID` (de daemon weigert de invoer).
 * - PAYLOAD_TOO_LARGE `ATTACHMENTS_TOO_LARGE` (samen meer dan 25 MB).
 * - BAD_GATEWAY `IMAP_ERROR` / `SMTP_ERROR: <korte reden>`; INTERNAL_SERVER_ERROR `DAEMON_UNREACHABLE`.
 */
import { z } from "zod";
import { MailAddress, MailPassword } from "./mail-schemas";

export { MailAddress as WebmailAddress };

export const WebmailOk = z.object({ ok: z.literal(true) });
export type WebmailOk = z.infer<typeof WebmailOk>;

/** Max. totale grootte van bijlagen per bericht (uploads + doorgestuurde bijlagen). */
export const WEBMAIL_MAX_ATTACHMENTS_BYTES = 25 * 1024 * 1024;
/** Max. grootte van één bericht-body (html of text). */
export const WEBMAIL_MAX_BODY_CHARS = 2_000_000;

// ---------- invoer ----------

/**
 * IMAP-mapnaam zoals de daemon hem teruggeeft (met scheidingsteken, bv. `Archief/2024` of `INBOX.Werk`).
 * Geen stuurtekens, geen wildcards (`*`, `%`), niet leeg, max. 200 tekens.
 */
export const WebmailFolderName = z
  .string()
  .min(1)
  .max(200)
  .refine((v) => !/[\u0000-\u001f\u007f*%"\\]/.test(v), "invalid folder name")
  .refine((v) => v.trim() === v, "invalid folder name");

/** IMAP-UID (1 … 2^32-1). */
export const WebmailUid = z.number().int().min(1).max(4_294_967_295);
export const WebmailUids = z.array(WebmailUid).min(1).max(500);

/** Vlaggen die de webmail mag zetten of weghalen. */
export const WebmailFlag = z.enum(["\\Seen", "\\Flagged", "\\Answered", "\\Draft", "$Forwarded"]);
export type WebmailFlag = z.infer<typeof WebmailFlag>;

/** Ontvanger: weergavenaam optioneel. */
export const WebmailRecipient = z.object({
  name: z.string().trim().max(200).nullable().default(null),
  address: z.string().trim().toLowerCase().max(254).pipe(z.email()),
});
export type WebmailRecipient = z.infer<typeof WebmailRecipient>;

/** Id van een geüploade bijlage (antwoord van POST /api/webmail/attachments/upload). */
export const WebmailUploadId = z.string().regex(/^[A-Za-z0-9_-]{16,64}$/);

/** Een bijlage van een bestaand bericht meesturen (doorsturen of concept opnieuw openen). */
export const WebmailAttachmentRef = z.object({ folder: WebmailFolderName, uid: WebmailUid, part: z.string().regex(/^[0-9]+(\.[0-9]+)*$/).max(40) });
export type WebmailAttachmentRef = z.infer<typeof WebmailAttachmentRef>;

const MessageIdHeader = z.string().max(998);

/** Gemeenschappelijke velden van versturen en concept opslaan. */
const ComposeBase = z.object({
  /** Afzenderadres: moet in `identities.list` staan, anders FORBIDDEN `FROM_NOT_ALLOWED`. De server zet From als "<naam van de identiteit>" <adres> (de daemon codeert de header); een naam kan de client niet meegeven. */
  from: MailAddress,
  cc: z.array(WebmailRecipient).max(100).default([]),
  bcc: z.array(WebmailRecipient).max(100).default([]),
  subject: z.string().max(998).default(""),
  /** Ruwe HTML uit de editor (de daemon maakt er een multipart/alternative van). */
  html: z.string().max(WEBMAIL_MAX_BODY_CHARS).default(""),
  /** Platte-tekstversie. */
  text: z.string().max(WEBMAIL_MAX_BODY_CHARS).default(""),
  /** Bij antwoorden: Message-ID van het origineel; references = References van het origineel + dat Message-ID. */
  inReplyTo: MessageIdHeader.nullable().default(null),
  references: z.array(MessageIdHeader).max(100).default([]),
  /** Upload-id's (eigendom van deze sessie). */
  attachmentIds: z.array(WebmailUploadId).max(50).default([]),
  /** Bijlagen uit bestaande berichten van deze mailbox (doorsturen). */
  forwardAttachments: z.array(WebmailAttachmentRef).max(50).default([]),
});

export const WebmailSendInput = ComposeBase.extend({
  to: z.array(WebmailRecipient).max(100).default([]),
  /** Concept dat na het versturen weg moet (uit de Drafts-map). */
  draftUid: WebmailUid.nullable().default(null),
  /** Bij antwoorden/doorsturen: origineel dat \Answered of $Forwarded krijgt. */
  replyTo: z.object({ folder: WebmailFolderName, uid: WebmailUid, kind: z.enum(["reply", "forward"]) }).nullable().default(null),
}).refine((v) => v.to.length + v.cc.length + v.bcc.length > 0, { message: "at least one recipient", path: ["to"] });
export type WebmailSendInput = z.input<typeof WebmailSendInput>;

export const WebmailDraftInput = ComposeBase.extend({
  to: z.array(WebmailRecipient).max(100).default([]),
  /** Bestaand concept dat vervangen wordt (de daemon zet een nieuwe en verwijdert de oude). */
  replaceUid: WebmailUid.nullable().default(null),
});
export type WebmailDraftInput = z.input<typeof WebmailDraftInput>;

/** Mapnaam voor create/rename: zelfde regels; het scheidingsteken van de server maakt een submap (bv. `Werk/Klanten`). */
export const WebmailNewFolderName = WebmailFolderName.refine((v) => v.toUpperCase() !== "INBOX", "reserved");

/**
 * Zoekopdracht (IMAP SEARCH in de daemon). Ondersteund: `from:`, `to:`, `subject:`, `has:attachment`, `is:unread`,
 * `is:starred`, `before:YYYY-MM-DD`, `after:YYYY-MM-DD` en vrije tekst; waarden met spaties tussen "…".
 */
export const WebmailSearch = z.string().trim().max(500);

// ---------- uitvoer ----------

export const WebmailMe = z.object({
  address: z.string(),
  /** Weergavenaam uit mail.mailboxes.name ("" als die leeg is). */
  name: z.string(),
  domain: z.string(),
  quotaMb: z.number().int(),
  /** Gebruik in bytes volgens Dovecot; null als de daemon niet antwoordt. */
  usedBytes: z.number().int().nullable(),
  /** MAIL_HOSTNAME (voor IMAP/SMTP-instellingen in de UI). */
  mailHostname: z.string(),
  sessionExpiresAt: z.date(),
});
export type WebmailMe = z.infer<typeof WebmailMe>;

export const WebmailLoginResult = z.object({ ok: z.literal(true), me: WebmailMe });
export type WebmailLoginResult = z.infer<typeof WebmailLoginResult>;

export const WebmailIdentity = z.object({
  address: z.string(),
  /** Afzendernaam = de naam van de mailbox uit het panel (mail.mailboxes.name), ook voor aliassen; "" als die leeg is. Alleen een admin wijzigt hem (v1: geen eigen override). */
  name: z.string(),
  /** Het eigen mailboxadres (true) of een alias die naar deze mailbox wijst (false). */
  primary: z.boolean(),
  /** Standaard-afzender (settings.defaultIdentity, anders het eigen adres). */
  isDefault: z.boolean(),
  /** HTML-handtekening; null = geen. */
  signatureHtml: z.string().nullable(),
});
export type WebmailIdentity = z.infer<typeof WebmailIdentity>;

/** Afgeleid uit IMAP SPECIAL-USE (en INBOX). */
export const WebmailFolderRole = z.enum(["inbox", "drafts", "sent", "junk", "trash", "archive", "flagged", "all"]);
export type WebmailFolderRole = z.infer<typeof WebmailFolderRole>;

export const WebmailFolder = z.object({
  /** Volledige IMAP-naam (gebruik deze in alle andere procedures). */
  name: z.string(),
  /** Laatste deel van de naam, voor weergave. */
  displayName: z.string(),
  /** Bovenliggende map of null. */
  parent: z.string().nullable(),
  delimiter: z.string().nullable(),
  role: WebmailFolderRole.nullable(),
  unseen: z.number().int(),
  total: z.number().int(),
});
export type WebmailFolder = z.infer<typeof WebmailFolder>;

export const WebmailAddressOut = z.object({ name: z.string().nullable(), address: z.string() });
export type WebmailAddressOut = z.infer<typeof WebmailAddressOut>;

export const WebmailMessageSummary = z.object({
  uid: z.number().int(),
  folder: z.string(),
  messageId: z.string().nullable(),
  inReplyTo: z.string().nullable(),
  references: z.array(z.string()),
  /**
   * Gesprek binnen de map: van de eerste References-id, anders In-Reply-To, anders de eigen Message-ID, anders het
   * onderwerp zonder Re:/Fwd:. Gelijke threadId = zelfde gesprek (ook over pagina's heen).
   */
  threadId: z.string(),
  subject: z.string(),
  from: WebmailAddressOut.nullable(),
  to: z.array(WebmailAddressOut),
  cc: z.array(WebmailAddressOut),
  date: z.date(),
  size: z.number().int(),
  /** Ruwe IMAP-vlaggen. */
  flags: z.array(z.string()),
  seen: z.boolean(),
  flagged: z.boolean(),
  answered: z.boolean(),
  forwarded: z.boolean(),
  draft: z.boolean(),
  hasAttachments: z.boolean(),
  /** ≤ 200 tekens platte tekst. */
  preview: z.string(),
});
export type WebmailMessageSummary = z.infer<typeof WebmailMessageSummary>;

/** Samenvatting van een gesprek op de huidige pagina (berichten nieuwste eerst). */
export const WebmailThread = z.object({
  threadId: z.string(),
  uids: z.array(z.number().int()),
  count: z.number().int(),
  subject: z.string(),
  /** Unieke afzenders (oudste eerst). */
  participants: z.array(WebmailAddressOut),
  latestDate: z.date(),
  unseen: z.number().int(),
  flagged: z.boolean(),
  hasAttachments: z.boolean(),
});
export type WebmailThread = z.infer<typeof WebmailThread>;

export const WebmailMessagePage = z.object({
  items: z.array(WebmailMessageSummary),
  /** Gesprekken in de volgorde van het nieuwste bericht. */
  threads: z.array(WebmailThread),
  /** Volgende pagina (ouder); null = einde. */
  nextCursor: z.string().nullable(),
});
export type WebmailMessagePage = z.infer<typeof WebmailMessagePage>;

export const WebmailAttachment = z.object({
  /** MIME-partnummer (bv. "2" of "1.2"). */
  part: z.string(),
  filename: z.string(),
  contentType: z.string(),
  size: z.number().int(),
  /** Voor cid:-afbeeldingen in de HTML. */
  contentId: z.string().nullable(),
  /** Relatieve URL: /api/webmail/attachments/download?folder=…&uid=…&part=… (voeg &inline=1 toe voor een voorbeeld). */
  downloadUrl: z.string(),
});
export type WebmailAttachment = z.infer<typeof WebmailAttachment>;

export const WebmailAuthResult = z.enum(["pass", "fail", "softfail", "neutral", "none", "temperror", "permerror"]);
export type WebmailAuthResult = z.infer<typeof WebmailAuthResult>;

export const WebmailMessage = WebmailMessageSummary.extend({
  /** Ruwe HTML (de browser schoont op met DOMPurify, in een sandbox-iframe). */
  html: z.string().nullable(),
  text: z.string().nullable(),
  attachments: z.array(WebmailAttachment),
  replyTo: z.array(WebmailAddressOut),
  /** Uit Authentication-Results (Rspamd/Postfix); null = header ontbreekt. */
  auth: z.object({ spf: WebmailAuthResult.nullable(), dkim: WebmailAuthResult.nullable(), dmarc: WebmailAuthResult.nullable(), raw: z.string() }).nullable(),
  /** Uit List-Unsubscribe (+ List-Unsubscribe-Post: One-Click); null = geen. */
  unsubscribe: z.object({ http: z.string().nullable(), mailto: z.string().nullable(), oneClick: z.boolean() }).nullable(),
  /** Afzender (adres of domein) staat in settings.externalImagesAllowlist. */
  externalImagesAllowed: z.boolean(),
});
export type WebmailMessage = z.infer<typeof WebmailMessage>;

/** Antwoord van POST /api/webmail/attachments/upload (multipart, veld `file`, meerdere toegestaan). */
export const WebmailUpload = z.object({
  id: z.string(),
  filename: z.string(),
  contentType: z.string(),
  size: z.number().int(),
  expiresAt: z.date(),
});
export type WebmailUpload = z.infer<typeof WebmailUpload>;

/**
 * JSON-antwoord van de upload-route: `{uploads: [...]}` (expiresAt als ISO-tekst; `WebmailUploadResponse.parse`
 * maakt er weer een Date van). Fouten: 401 UNAUTHORIZED, 413 `{error:"ATTACHMENTS_TOO_LARGE"}` (samen > 25 MB per
 * sessie), 415 MULTIPART_REQUIRED, 400 NO_FILE / INVALID_MULTIPART, 403 bij een andere Origin.
 */
export const WebmailUploadResponse = z.object({ uploads: z.array(WebmailUpload.extend({ expiresAt: z.coerce.date() })) });
export type WebmailUploadResponse = z.infer<typeof WebmailUploadResponse>;

export const WebmailVacation = z
  .object({
    enabled: z.boolean(),
    subject: z.string().trim().max(200),
    body: z.string().max(10_000),
    /** YYYY-MM-DD (Europe/Amsterdam), null = vanaf nu / geen einde. */
    fromDate: z.iso.date().nullable(),
    toDate: z.iso.date().nullable(),
  })
  .refine((v) => !v.fromDate || !v.toDate || v.fromDate <= v.toDate, { message: "fromDate after toDate", path: ["toDate"] });
export type WebmailVacation = z.infer<typeof WebmailVacation>;

export const WebmailTheme = z.enum(["system", "light", "dark"]);
export const WebmailDensity = z.enum(["comfortable", "compact"]);

export const WebmailSettings = z.object({
  theme: WebmailTheme,
  density: WebmailDensity,
  /** null = browsertaal. */
  locale: z.enum(["nl", "en"]).nullable(),
  /** Berichten als gesprek groeperen. */
  conversationView: z.boolean(),
  /** Standaard-afzender (een van de identiteiten); null = eigen adres. */
  defaultIdentity: z.string().nullable(),
  /** Afzenders (adres) of domeinen waarvan externe afbeeldingen altijd geladen worden. */
  externalImagesAllowlist: z.array(z.string()),
  /** Handtekening (HTML) per identiteitsadres. */
  signatures: z.record(z.string(), z.string()),
});
export type WebmailSettings = z.infer<typeof WebmailSettings>;

/** Allowlist-regel: e-mailadres of domein (kleine letters). */
export const WebmailAllowlistEntry = z
  .string()
  .trim()
  .toLowerCase()
  .max(254)
  .regex(/^([a-z0-9_+.-]+@)?([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/, "address or domain");

export const WebmailSettingsUpdate = z.object({
  theme: WebmailTheme.optional(),
  density: WebmailDensity.optional(),
  locale: z.enum(["nl", "en"]).nullable().optional(),
  conversationView: z.boolean().optional(),
  /** Moet een identiteit zijn (anders FORBIDDEN `FROM_NOT_ALLOWED`). */
  defaultIdentity: MailAddress.nullable().optional(),
  externalImagesAllowlist: z.array(WebmailAllowlistEntry).max(500).optional(),
});
export type WebmailSettingsUpdate = z.input<typeof WebmailSettingsUpdate>;

export const WebmailLiveToken = z.object({
  token: z.string(),
  /** wss://<node fqdn>/api/webmail/ws; eerste bericht {"event":"auth","token":…}. */
  socketUrl: z.string(),
  expiresAt: z.date(),
});
export type WebmailLiveToken = z.infer<typeof WebmailLiveToken>;

/**
 * Websocket-berichten van de daemon (wss://<node>/api/webmail/ws), plat zoals de console-socket.
 * Na `auth` stuurt de daemon deze gebeurtenissen; bij een verlopen token sluit hij met `{"event":"token_expired"}`.
 */
export const WebmailLiveEvent = z.discriminatedUnion("event", [
  z.object({ event: z.literal("new_mail"), folder: z.string(), uid: z.number().int() }),
  z.object({ event: z.literal("flags"), folder: z.string(), uid: z.number().int(), flags: z.array(z.string()) }),
  z.object({ event: z.literal("expunge"), folder: z.string(), uid: z.number().int() }),
  z.object({ event: z.literal("folder_counts"), folder: z.string(), unseen: z.number().int(), total: z.number().int() }),
  z.object({ event: z.literal("token_expired") }),
]);
export type WebmailLiveEvent = z.infer<typeof WebmailLiveEvent>;

export { MailPassword as WebmailPassword };

// ---------- agenda en contacten (DAV, alleen lezen in de webmail) ----------

/** Verbindingsgegevens voor agenda- en contactprogramma's; `enabled: false` = de DAV-dienst staat uit. */
export const WebmailDavInfo = z.object({
  enabled: z.boolean(),
  /** `https://<MAIL_HOSTNAME>/dav/` (ook voor autodiscovery via /.well-known/caldav en /.well-known/carddav). */
  serverUrl: z.string().nullable(),
  /** Persoonlijke map: `https://<MAIL_HOSTNAME>/dav/<adres>/`. */
  principalUrl: z.string().nullable(),
  username: z.string(),
});
export type WebmailDavInfo = z.infer<typeof WebmailDavInfo>;

export const WebmailDavEvent = z.object({
  /** UID uit de iCalendar (met de agenda erbij uniek). */
  uid: z.string(),
  calendar: z.string(),
  summary: z.string(),
  location: z.string().nullable(),
  start: z.date(),
  end: z.date().nullable(),
  allDay: z.boolean(),
});
export type WebmailDavEvent = z.infer<typeof WebmailDavEvent>;

export const WebmailDavContact = z.object({
  uid: z.string(),
  addressBook: z.string(),
  name: z.string(),
  emails: z.array(z.string()),
  phones: z.array(z.string()),
  organization: z.string().nullable(),
});
export type WebmailDavContact = z.infer<typeof WebmailDavContact>;

