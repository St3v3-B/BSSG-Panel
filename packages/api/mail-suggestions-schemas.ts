/**
 * Maildomein uit een domein dat de gebruiker al heeft (docs/mail.md, "Domein uit je eigen DNS"):
 * `myMail.domainSuggestions` en `mail.domainSuggestions` geven de domeinen die nog geen maildomein zijn, met de bron,
 * of het al geverifieerd is (dan geen TXT-stap), of het panel de mailrecords zelf zet (eigen DNS) en botsende records.
 * De lijst is alleen gemak: `domains.create` controleert alles opnieuw.
 */
import { z } from "zod";
import { MailDomainName } from "./mail-schemas";

const Id = z.number().int().positive();

/**
 * Waar het domein vandaan komt: `zone` = eigen zone op de DNS van het panel, `zone_shared` = zone van een ander waarop
 * de gebruiker de rol beheren heeft, `web` = apex van een hostnaam van een website/gameserver, `mail` = subdomein (een
 * hostnaam van een site) onder een eigen geverifieerd maildomein.
 */
export const MailDomainSuggestionSource = z.enum(["zone", "zone_shared", "web", "mail"]);
export type MailDomainSuggestionSource = z.infer<typeof MailDomainSuggestionSource>;

/** Een bestaand record dat met de mail van het panel botst (MX naar een andere provider, eigen SPF of DMARC). */
export const MailDomainSuggestionConflict = z.object({
  kind: z.enum(["mx", "spf", "dmarc"]),
  /** Naam zonder punt (`klant.test`, `_dmarc.klant.test`). */
  name: z.string(),
  found: z.array(z.string()),
});
export type MailDomainSuggestionConflict = z.infer<typeof MailDomainSuggestionConflict>;

export const MailDomainSuggestion = z.object({
  domain: MailDomainName,
  sources: z.array(MailDomainSuggestionSource).min(1),
  /** Eigenaar van het domein (alleen bij `mail.domainSuggestions`, anders null). */
  owner: z.object({ id: Id, name: z.string().nullable() }).nullable(),
  /** Al bewezen (geverifieerde zone, webdomein of maildomein dat het dekt): geen TXT-stap. Bij een admin altijd true. */
  verified: z.boolean(),
  /** Staat op een actieve zone van het panel waar het panel de mailrecords zet. */
  ownDns: z.boolean(),
  zoneId: Id.nullable(),
  conflicts: z.array(MailDomainSuggestionConflict),
});
export type MailDomainSuggestion = z.infer<typeof MailDomainSuggestion>;

export const MailDomainSuggestions = z.object({
  /** Mag er nu een maildomein bij (mailrechten en ruimte in de quota)? Zonder mailrechten is `suggestions` leeg. */
  canAdd: z.boolean(),
  suggestions: z.array(MailDomainSuggestion),
  /** Eigen maildomeinen (voor een link "mail is actief", bv. vanaf de zonepagina); bij de admin alle. */
  mailDomains: z.array(z.object({ id: Id, domain: z.string() })),
});
export type MailDomainSuggestions = z.infer<typeof MailDomainSuggestions>;

/** `userId`: alleen de domeinen van die gebruiker; null = alle zones en webdomeinen in het panel. */
export const MailDomainSuggestionsAdminInput = z.object({ userId: Id.nullable().default(null) }).default({ userId: null });
