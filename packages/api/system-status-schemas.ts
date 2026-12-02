/**
 * Systeemstatus (Beheer › Systeemstatus): uitslagen van de check-registry (apps/web/server/system-status/) en de
 * checklist na installatie. Eigenaar: orchestrator (gemaakt door agent system-status). Via ./schemas.ts geëxporteerd.
 */
import { z } from "zod";

export const SystemCheckStatus = z.enum(["ok", "warn", "fail", "unknown"]);
export type SystemCheckStatus = z.infer<typeof SystemCheckStatus>;

/** Categorie (filter op de pagina). */
export const SystemCheckCategory = z.enum(["panel", "node", "domain", "mail", "dns", "security"]);
export type SystemCheckCategory = z.infer<typeof SystemCheckCategory>;

/** Waarop een uitslag slaat: het panel als geheel, één node of één domein/zone. */
export const SystemCheckTarget = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("global") }),
  z.object({ kind: z.literal("node"), id: z.number().int().positive(), name: z.string() }),
  z.object({ kind: z.literal("domain"), name: z.string() }),
]);
export type SystemCheckTarget = z.infer<typeof SystemCheckTarget>;

/**
 * "Los dit op": een link naar de pagina waar het kan (`link`), of een veilige, omkeerbare actie die de registry zelf
 * uitvoert (`action`, via admin.systemStatus.fix). Acties met risico (SSH, firewall) zijn er nooit: daar staan de
 * commando's in `commands`.
 */
export const SystemCheckFix = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("link"), href: z.string() }),
  z.object({ kind: z.literal("action"), id: z.string().max(64) }),
]);
export type SystemCheckFix = z.infer<typeof SystemCheckFix>;

/** Teksten: `messageKey`/`fixHintKey` vertaalt de UI (met `params`); ontbreekt de vertaling, dan `message`/`fixHint`. */
export const SystemCheckResult = z.object({
  /** Uniek per check + doel: `<checkId>|global`, `<checkId>|node:<id>`, `<checkId>|domain:<naam>`. */
  key: z.string(),
  checkId: z.string(),
  category: SystemCheckCategory,
  target: SystemCheckTarget,
  status: SystemCheckStatus,
  /** Korte naam van de check (Engels; de UI vertaalt via checkId). */
  title: z.string(),
  message: z.string(),
  messageKey: z.string().nullable(),
  params: z.record(z.string(), z.string()),
  fixHint: z.string().nullable(),
  fixHintKey: z.string().nullable(),
  /** Om te kopiëren (bv. SSH-wachtwoordlogin uitzetten); nooit automatisch uitgevoerd. */
  commands: z.array(z.string()),
  fixAction: SystemCheckFix.nullable(),
  /** Hoort bij de checklist na installatie (host-hardening). */
  checklist: z.boolean(),
  checkedAt: z.date(),
  /** Door een admin genegeerd (telt niet mee voor de banner en staat onderaan). */
  ignored: z.boolean(),
});
export type SystemCheckResult = z.infer<typeof SystemCheckResult>;

export const SystemChecklistState = z.object({
  /** Banner "Doorloop de checklist" tonen: na een verse installatie, tot alles groen of genegeerd is (of verborgen). */
  show: z.boolean(),
  /** Checklist-items die nog niet groen en niet genegeerd zijn. */
  open: z.number().int(),
  total: z.number().int(),
});
export type SystemChecklistState = z.infer<typeof SystemChecklistState>;

export const SystemStatusOverview = z.object({
  results: z.array(SystemCheckResult),
  /** Laatste volledige ronde (null = nog nooit). */
  lastRunAt: z.date().nullable(),
  /** Er loopt nu een ronde. */
  running: z.boolean(),
  checklist: SystemChecklistState,
  /** Geregistreerde checks (id + categorie), ook die nog geen uitslag hebben. */
  checks: z.array(z.object({ id: z.string(), category: SystemCheckCategory, scope: z.enum(["global", "node", "domain"]) })),
});
export type SystemStatusOverview = z.infer<typeof SystemStatusOverview>;

/** "Nu controleren": alles, één check, of één doel. */
export const SystemStatusRunInput = z
  .object({
    checkId: z.string().max(100).optional(),
    target: SystemCheckTarget.optional(),
  })
  .optional();
