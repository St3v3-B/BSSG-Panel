/**
 * tRPC-contract van de webmail (eigen router op /api/webmail/trpc, cookie `webmail_session`), los van het panel.
 * Schema's en foutcodes: ./webmail-schemas.ts. Bouwen + toegang: ./webmail-builder.ts. Mock: ./mock/webmail.ts.
 *
 * Toegangsniveaus (centraal afgedwongen):
 * - public:  geen sessie nodig (login, me)
 * - mailbox: geldige webmail-sessie (anders UNAUTHORIZED). Het mailbox-adres komt uit de sessie, nooit uit invoer.
 */
import { z } from "zod";
import * as sec from "./mail-security-schemas";
import * as w from "./webmail-schemas";

export type WebmailAccess = "public" | "mailbox";

export interface WebmailProcDef<
  K extends "query" | "mutation" = "query" | "mutation",
  I extends z.ZodType = z.ZodType,
  O extends z.ZodType = z.ZodType,
> {
  readonly kind: K;
  readonly access: WebmailAccess;
  readonly input: I;
  readonly output: O;
}

const query = <I extends z.ZodType, O extends z.ZodType>(access: WebmailAccess, input: I, output: O) =>
  ({ kind: "query", access, input, output }) as const satisfies WebmailProcDef<"query", I, O>;
const mutation = <I extends z.ZodType, O extends z.ZodType>(access: WebmailAccess, input: I, output: O) =>
  ({ kind: "mutation", access, input, output }) as const satisfies WebmailProcDef<"mutation", I, O>;

const none = z.void();
const folderUids = z.object({ folder: w.WebmailFolderName, uids: w.WebmailUids });

export const webmailContract = {
  auth: {
    /** null zonder (geldige) sessie. */
    me: query("public", none, w.WebmailMe.nullable()),
    /**
     * E-mailadres + mailboxwachtwoord → cookie `webmail_session`. UNAUTHORIZED `INVALID_CREDENTIALS`, FORBIDDEN
     * `MAILBOX_DISABLED` (na een juist wachtwoord), TOO_MANY_REQUESTS `TOO_MANY_ATTEMPTS` (ook: het IP is geblokkeerd na
     * te veel mislukte logins), PRECONDITION_FAILED `MAIL_NOT_CONFIGURED`. Met 2FA: zonder `totp` UNAUTHORIZED
     * `TOTP_REQUIRED` (wachtwoord klopte), met een foute code UNAUTHORIZED `INVALID_TOTP` (telt als mislukte login).
     */
    login: mutation(
      "public",
      z.object({ address: z.string().trim().toLowerCase().min(3).max(254), password: z.string().min(1).max(200), totp: sec.TotpCode.optional() }),
      w.WebmailLoginResult,
    ),
    logout: mutation("mailbox", none, w.WebmailOk),
  },
  account: {
    /** Nieuw wachtwoord min. 12 tekens; alle andere webmail-sessies van deze mailbox worden beëindigd. FORBIDDEN `INVALID_PASSWORD`. */
    changePassword: mutation(
      "mailbox",
      z.object({ currentPassword: z.string().min(1).max(200), newPassword: w.WebmailPassword }),
      z.object({ ok: z.literal(true), otherSessionsRevoked: z.number().int() }),
    ),
    /** 2FA, webmail-only en app-wachtwoorden van deze mailbox. */
    security: query("mailbox", none, sec.WebmailSecurity),
    /** Nieuw TOTP-geheim (nog niet actief tot `totpEnable`). FORBIDDEN `INVALID_PASSWORD`. */
    totpSetup: mutation("mailbox", z.object({ currentPassword: z.string().min(1).max(200) }), sec.WebmailTotpSetup),
    /** Code van de app → 2FA aan. UNAUTHORIZED `INVALID_TOTP`, PRECONDITION_FAILED `TOTP_NOT_SET_UP`. */
    totpEnable: mutation("mailbox", z.object({ code: sec.TotpCode }), sec.WebmailSecurity),
    /** Wachtwoord + code → 2FA uit. FORBIDDEN `INVALID_PASSWORD`, UNAUTHORIZED `INVALID_TOTP`. */
    totpDisable: mutation("mailbox", z.object({ currentPassword: z.string().min(1).max(200), code: sec.TotpCode }), sec.WebmailSecurity),
    /** Hoofdwachtwoord alleen voor de webmail (mailprogramma's dan met een app-wachtwoord). FORBIDDEN `INVALID_PASSWORD`. */
    setWebmailOnly: mutation("mailbox", z.object({ enabled: z.boolean(), currentPassword: z.string().min(1).max(200) }), sec.WebmailSecurity),
    /** Het wachtwoord staat alleen in dit antwoord. FORBIDDEN `INVALID_PASSWORD`, PRECONDITION_FAILED `MAIL_APP_PASSWORD_LIMIT`. */
    createAppPassword: mutation("mailbox", z.object({ name: sec.MailAppPasswordName, currentPassword: z.string().min(1).max(200) }), sec.MailAppPasswordCreated),
    revokeAppPassword: mutation("mailbox", z.object({ id: z.number().int().positive() }), w.WebmailOk),
  },
  identities: {
    /** Eigen adres (eerst) + aliassen die naar deze mailbox wijzen (mail.v_senders), met handtekening. */
    list: query("mailbox", none, z.array(w.WebmailIdentity)),
    /** Handtekening (HTML, max. 20.000 tekens) voor één identiteit; null of "" = weg. FORBIDDEN `FROM_NOT_ALLOWED`. */
    setSignature: mutation("mailbox", z.object({ address: w.WebmailAddress, html: z.string().max(20_000).nullable() }), w.WebmailOk),
  },
  folders: {
    /** Alle mappen met tellers; INBOX eerst, dan de speciale mappen, dan de rest alfabetisch. */
    list: query("mailbox", none, z.array(w.WebmailFolder)),
    create: mutation("mailbox", z.object({ name: w.WebmailNewFolderName }), w.WebmailOk),
    /** INBOX en speciale mappen zijn beschermd (BAD_REQUEST `WEBMAIL_FOLDER_PROTECTED`). */
    rename: mutation("mailbox", z.object({ from: w.WebmailFolderName, to: w.WebmailNewFolderName }), w.WebmailOk),
    delete: mutation("mailbox", z.object({ name: w.WebmailFolderName }), w.WebmailOk),
  },
  messages: {
    /** Nieuwste eerst. `search` = zoeken (zie WebmailSearch); `cursor` uit nextCursor. */
    list: query(
      "mailbox",
      z.object({ folder: w.WebmailFolderName, cursor: z.string().max(200).nullable().default(null), limit: z.number().int().min(1).max(100).default(50), search: w.WebmailSearch.nullable().default(null) }),
      w.WebmailMessagePage,
    ),
    /** Volledig bericht. `markSeen` zet daarna \Seen (de daemon doet dat niet vanzelf). */
    get: query("mailbox", z.object({ folder: w.WebmailFolderName, uid: w.WebmailUid, markSeen: z.boolean().default(false) }), w.WebmailMessage),
    /** Gelezen/ster/beantwoord: vlaggen toevoegen en/of weghalen. */
    flags: mutation("mailbox", folderUids.extend({ add: z.array(w.WebmailFlag).max(5).default([]), remove: z.array(w.WebmailFlag).max(5).default([]) }), w.WebmailOk),
    move: mutation("mailbox", folderUids.extend({ to: w.WebmailFolderName }), w.WebmailOk),
    /** Naar de prullenbak; in de prullenbak (of Junk) definitief (`permanent: true`). */
    delete: mutation("mailbox", folderUids, z.object({ ok: z.literal(true), permanent: z.boolean() })),
    /** Naar de \Archive-map (wordt aangemaakt als `Archive` als die ontbreekt). */
    archive: mutation("mailbox", folderUids, w.WebmailOk),
    /** Rspamd leert spam, daarna naar \Junk. */
    markSpam: mutation("mailbox", folderUids, w.WebmailOk),
    /** Rspamd leert ham, daarna naar INBOX. */
    markHam: mutation("mailbox", folderUids, w.WebmailOk),
  },
  compose: {
    /** Versturen via SMTP-submission (DKIM door Rspamd), kopie in Sent. FORBIDDEN `FROM_NOT_ALLOWED`, PAYLOAD_TOO_LARGE `ATTACHMENTS_TOO_LARGE`. */
    send: mutation("mailbox", w.WebmailSendInput, z.object({ ok: z.literal(true), messageId: z.string() })),
    /** Concept in Drafts (vervangt `replaceUid`). Geeft de nieuwe uid. */
    saveDraft: mutation("mailbox", w.WebmailDraftInput, z.object({ ok: z.literal(true), uid: z.number().int() })),
  },
  attachments: {
    /** Uploaden gaat via POST /api/webmail/attachments/upload (multipart); dit haalt een upload weer weg. */
    remove: mutation("mailbox", z.object({ id: w.WebmailUploadId }), w.WebmailOk),
  },
  vacation: {
    get: query("mailbox", none, w.WebmailVacation),
    set: mutation("mailbox", w.WebmailVacation, w.WebmailOk),
  },
  settings: {
    get: query("mailbox", none, w.WebmailSettings),
    update: mutation("mailbox", w.WebmailSettingsUpdate, w.WebmailSettings),
  },
  /** JWT (10 min) voor de live-websocket van de daemon; vernieuwen vóór expiresAt. */
  liveToken: mutation("mailbox", none, w.WebmailLiveToken),
  /**
   * Agenda en contacten (Radicale, via het panel gelezen; bewerken doe je in een CalDAV/CardDAV-programma).
   * `events`/`contacts` geven een lege lijst als de DAV-dienst uit staat of niet antwoordt.
   */
  dav: {
    info: query("mailbox", none, w.WebmailDavInfo),
    events: query("mailbox", z.object({ days: z.number().int().min(1).max(366).default(30) }).default({ days: 30 }), z.array(w.WebmailDavEvent)),
    contacts: query("mailbox", z.object({ search: z.string().trim().max(100).optional() }).default({}), z.array(w.WebmailDavContact)),
  },
} as const;

export type WebmailContract = typeof webmailContract;
