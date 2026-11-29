/**
 * Domeinbeheerders per maildomein (`myMail.domainAdmins.*`, `mail.domainAdmins.*`): een gewone panelgebruiker die één of
 * meer maildomeinen van een ander mag beheren, zonder admin of eigenaar te worden. Wordt via ./schemas.ts geëxporteerd.
 * Zie docs/mail.md ("Domeinbeheerders").
 *
 * Rechten (MailDomainPermission), per beheerder per domein:
 * - `mailboxes`  mailboxen aanmaken, wijzigen (naam, quota, actief), wachtwoord zetten en verwijderen
 * - `aliases`    aliassen en distributielijsten
 * - `shared`     gedeelde mailboxen aanmaken en hun leden beheren
 * - `security`   beveiliging per mailbox: app-wachtwoorden, webmail-2FA resetten, alleen-webmail
 * - `backups`    backups bekijken en een mailbox of map herstellen
 * - `imports`    mail importeren van een oude provider
 * - `dns`        DNS-records, DKIM en verificatie bekijken/controleren, MTA-STS-modus
 * - `reports`    DMARC- en TLS-rapporten
 * - `quarantine` quarantaine, toegestane afzenders, message trace en statistieken
 * - `admins`     "volledige beheerder": domeinbeheerders beheren en het activiteitenlog zien
 *
 * Alleen eigenaar en admin: domein verwijderen of overdragen (wordt nooit een recht). Mailboxen zien (lijsten, leden)
 * mag elke beheerder van het domein. Alles wat een beheerder aanmaakt telt voor de mailquota van de eigenaar.
 *
 * Fouten (message): NOT_FOUND `MAIL_DOMAIN_NOT_FOUND` (geen toegang tot het domein, zoals andermans id),
 * `MAIL_DOMAIN_ADMIN_NOT_FOUND`, `USER_NOT_FOUND`; FORBIDDEN `MAIL_DOMAIN_PERMISSION` (beheerder zonder dit recht),
 * `MAIL_OWNER_ONLY` (verwijderen als beheerder); BAD_REQUEST `MAIL_DOMAIN_ADMIN_IS_OWNER` (de eigenaar zelf),
 * `MAIL_DOMAIN_ADMIN_NO_OWNER` (domein van de beheerder zonder eigenaar: daar beheert alleen de admin),
 * `MAIL_DOMAIN_ADMIN_SELF` (een beheerder past zijn eigen rechten niet aan); CONFLICT `MAIL_DOMAIN_ADMIN_EXISTS`,
 * `USER_AMBIGUOUS: use the Discord ID`.
 */
import { z } from "zod";

const Id = z.number().int().positive();

export const MAIL_DOMAIN_PERMISSIONS = ["mailboxes", "aliases", "shared", "security", "backups", "imports", "dns", "reports", "quarantine", "admins"] as const;
export const MailDomainPermission = z.enum(MAIL_DOMAIN_PERMISSIONS);
export type MailDomainPermission = z.infer<typeof MailDomainPermission>;
/** Standaard bij uitnodigen: alles behalve `admins`. */
export const DEFAULT_MAIL_DOMAIN_PERMISSIONS: readonly MailDomainPermission[] = MAIL_DOMAIN_PERMISSIONS.filter((p) => p !== "admins");

/** Rol van de aanroeper op een domein. */
export const MailDomainRole = z.enum(["admin", "owner", "manager"]);
export type MailDomainRole = z.infer<typeof MailDomainRole>;

/**
 * Wat de aanroeper op dit domein mag (voor de UI: knoppen verbergen; de server dwingt het zelf af). admin en owner hebben
 * alle rechten en mogen het domein verwijderen; een manager precies zijn `permissions`.
 */
export const MailDomainAccess = z.object({
  role: MailDomainRole,
  permissions: z.array(MailDomainPermission),
  /** Domein verwijderen (alleen eigenaar of admin). */
  canDelete: z.boolean(),
});
export type MailDomainAccess = z.infer<typeof MailDomainAccess>;

const MailAdminUser = z.object({
  id: Id,
  discordId: z.string(),
  /** null zolang de gebruiker nog nooit heeft ingelogd. */
  name: z.string().nullable(),
  avatarUrl: z.string().nullable(),
});

export const MailDomainAdmin = z.object({
  domainId: Id,
  user: MailAdminUser,
  permissions: z.array(MailDomainPermission),
  /** Wie hem toevoegde (null = onbekend of verwijderd). */
  addedBy: z.object({ id: Id, name: z.string().nullable() }).nullable(),
  createdAt: z.date(),
});
export type MailDomainAdmin = z.infer<typeof MailDomainAdmin>;

export const MailDomainAdminInvite = z.object({
  domainId: Id,
  /** Discord-ID (onbekend → leeg account, zoals bij subusers) of de naam van een bestaande gebruiker. */
  who: z.string().trim().min(1).max(64),
  permissions: z.array(MailDomainPermission).default([...DEFAULT_MAIL_DOMAIN_PERMISSIONS]),
});
export const MailDomainAdminUpdate = z.object({ domainId: Id, userId: Id, permissions: z.array(MailDomainPermission) });
export const MailDomainAdminRef = z.object({ domainId: Id, userId: Id });

/** Regel in het activiteitenlog van een domein: wie (eigenaar, beheerder of admin) wat deed. */
export const MailDomainActivityEntry = z.object({
  id: z.number().int(),
  /** Bv. `mail.mailbox.create` (klantkant) of `admin.mail.mailbox.create` (admin). */
  action: z.string(),
  user: z.object({ id: Id, name: z.string().nullable() }).nullable(),
  /** Rol van de handelende gebruiker op het moment van de actie; null = systeem (bv. scheduler). */
  role: MailDomainRole.nullable(),
  metadata: z.record(z.string(), z.unknown()),
  at: z.date(),
});
export type MailDomainActivityEntry = z.infer<typeof MailDomainActivityEntry>;
export const MailDomainActivityInput = z.object({ id: Id, cursor: z.number().int().positive().optional(), limit: z.number().int().min(1).max(100).default(50) });
export const MailDomainActivityPage = z.object({ items: z.array(MailDomainActivityEntry), nextCursor: z.number().int().nullable() });
export type MailDomainActivityPage = z.infer<typeof MailDomainActivityPage>;

/**
 * Toegang tot de pagina Mail (navigatie): `enabled` = MAIL_HOSTNAME gezet én (eigen mailquota met enabled óf
 * domeinbeheerder van minstens één domein). `ownMail` = eigen mailquota (domeinen toevoegen kan alleen dan).
 */
export const MyMailAccess = z.object({
  enabled: z.boolean(),
  ownMail: z.boolean(),
  ownedDomains: z.number().int().nonnegative(),
  managedDomains: z.number().int().nonnegative(),
});
export type MyMailAccess = z.infer<typeof MyMailAccess>;
