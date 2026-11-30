/**
 * Automatische activering van een domein (webdomein, maildomein of zone op de eigen DNS): zolang het eigendom niet
 * bewezen is controleert het panel het TXT-record `_bssg-verify.*` vanzelf, met dezelfde regels als de knop
 * "Nu controleren". Zie apps/web/server/auto-verify.ts en docs/websites.md ("Verificatie gaat vanzelf").
 *
 * - pending: wacht op DNS. Controles: de eerste 15 minuten na `since` elke minuut, daarna elke 5 minuten tot 24 uur,
 *   daarna elk uur. `nextCheckAt` = de volgende geplande controle.
 * - active: geverifieerd (`verifiedAt` gezet); geen controles meer. Verdwijnt het record later, dan blijft hij actief.
 * - expired: 14 dagen na `since` nog niet gelukt; de taak stopt (`nextCheckAt` null). "Nu controleren" start een nieuw
 *   venster van 14 dagen.
 *
 * `lastResult` = uitslag van de laatste controle (`unchecked` = nog niet gecontroleerd), `lastCheckAt` = wanneer.
 */
import { z } from "zod";

export const ActivationState = z.enum(["pending", "active", "expired"]);
export type ActivationState = z.infer<typeof ActivationState>;

export const DomainActivation = z.object({
  state: ActivationState,
  /** Begin van het huidige controlevenster (toevoegen, of de laatste handmatige herstart na verlopen). */
  since: z.date().nullable(),
  lastCheckAt: z.date().nullable(),
  /** null bij active en expired. */
  nextCheckAt: z.date().nullable(),
  lastResult: z.enum(["ok", "missing", "wrong", "unchecked"]),
  /** Wanneer de automatische controle stopt (since + 14 dagen); null bij active. */
  expiresAt: z.date().nullable(),
});
export type DomainActivation = z.infer<typeof DomainActivation>;
