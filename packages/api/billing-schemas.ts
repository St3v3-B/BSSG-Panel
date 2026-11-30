/**
 * Schema's voor pakketten (plans), abonnementen, facturen en facturatie-instellingen.
 * Eigenaar: orchestrator (gemaakt door agent billing). Wordt via ./schemas.ts geëxporteerd.
 */
import { z } from "zod";

const Id = z.number().int().positive();
const ServerType = z.enum(["game", "web"]);
const UserRef = z.object({ id: Id, discordId: z.string(), name: z.string().nullable(), avatarUrl: z.string().nullable() });

/** ISO 4217, hoofdletters (EUR, USD, ...). */
export const Currency = z.string().regex(/^[A-Z]{3}$/, "INVALID_CURRENCY");

/** Maximaal zoveel servers (som van de aantallen) per pakket. */
export const MAX_PLAN_SERVERS = 20;

/**
 * Onderdeel van een pakket: `quantity` servers van één type met vaste limieten. Regels die zod niet uitdrukt
 * (templates van het juiste type, game ≥ 1 poort, web 0 poorten, nodes bestaan) controleert de server:
 * BAD_REQUEST `PLAN_INVALID: items.<index>.<veld>`.
 */
export const PlanItemInput = z.object({
  /** Bestaand onderdeel (bij bewerken); weglaten = nieuw onderdeel. */
  id: Id.optional(),
  type: ServerType,
  /** Optionele naam ("Lobby", "Webshop"); leeg = het type. */
  label: z.string().trim().max(60).default(""),
  templateIds: z.array(Id).min(1).max(100),
  /** null = node automatisch kiezen uit alle nodes met voldoende capaciteit. */
  nodeIds: z.array(Id).min(1).max(100).nullable().default(null),
  ramMb: z.number().int().min(64).max(1_048_576),
  /** 100 = één core. */
  cpuPct: z.number().int().min(1).max(6400),
  diskMb: z.number().int().min(64).max(10_485_760),
  maxDatabases: z.number().int().min(0).max(100),
  maxBackups: z.number().int().min(0).max(1000),
  /** Poorten per game-server (≥ 1); 0 voor websites. */
  allocations: z.number().int().min(0).max(100),
  /** Zoveel servers van dit onderdeel per abonnement. */
  quantity: z.number().int().min(1).max(MAX_PLAN_SERVERS).default(1),
});
export type PlanItemInput = z.infer<typeof PlanItemInput>;

export const PlanItem = PlanItemInput.extend({
  id: Id,
  templates: z.array(z.object({ id: Id, name: z.string() })),
});
export type PlanItem = z.infer<typeof PlanItem>;

/**
 * Pakket zoals de admin het invoert: onderdelen (servers) plus wat voor het hele pakket geldt (mail, DNS, prijs).
 * Een pakket zonder onderdelen (alleen mail/DNS) mag. Som van de aantallen ≤ MAX_PLAN_SERVERS (`PLAN_INVALID: items`).
 * Een onderdeel met lopende abonnementen verwijderen of van type veranderen → CONFLICT `PLAN_ITEM_IN_USE`.
 */
export const PlanInput = z.object({
  name: z.string().trim().min(1).max(100),
  description: z.string().max(2000).default(""),
  items: z.array(PlanItemInput).max(MAX_PLAN_SERVERS).default([]),
  /** Mailhosting bij het pakket (0 = geen); telt op over alle lopende abonnementen, tenzij de admin de gebruiker een eigen mailquota gaf. */
  mailDomains: z.number().int().min(0).max(1000).default(0),
  mailMailboxes: z.number().int().min(0).max(100_000).default(0),
  mailAliases: z.number().int().min(0).max(100_000).default(0),
  mailStorageMb: z.number().int().min(0).max(10_485_760).default(0),
  /** Zones op de eigen DNS (0 = geen); telt op over alle lopende abonnementen, tenzij de admin de gebruiker een eigen limiet gaf. */
  maxDnsZones: z.number().int().min(0).max(10_000).default(0),
  /**
   * Uitgaande limiet per mailbox (ontvangers per uur/dag) voor de klanten van dit pakket; null = de standaard van de
   * mailserver, 0 = geen limiet. Een limiet van de klant of van de mailbox zelf gaat voor (mailbox > klant > pakket > standaard).
   */
  mailSendLimitHour: z.number().int().min(0).max(1_000_000).nullable().default(null),
  mailSendLimitDay: z.number().int().min(0).max(1_000_000).nullable().default(null),
  /** Prijs per maand in centen; 0 = gratis. */
  priceCents: z.number().int().min(0).max(100_000_000),
  currency: Currency.default("EUR"),
  visible: z.boolean().default(true),
  sortOrder: z.number().int().min(-10_000).max(10_000).default(0),
});
export type PlanInput = z.infer<typeof PlanInput>;

export const Plan = PlanInput.omit({ items: true }).extend({
  id: Id,
  /** Op volgorde. */
  items: z.array(PlanItem),
  /** Abonnementen die niet opgezegd/beëindigd zijn. */
  activeSubscriptions: z.number().int(),
});
export type Plan = z.infer<typeof Plan>;

/**
 * - pending: wacht op de eerste betaling (servers bestaan, opgeschort met `BILLING_UNPAID`)
 * - active: betaald of gratis
 * - past_due: factuur achterstallig, servers draaien nog
 * - suspended: te lang achterstallig, servers opgeschort (`BILLING_OVERDUE`)
 * - canceled: beëindigd (opgezegd na afloop periode, nooit betaald, of alle servers weg)
 */
export const SubscriptionStatus = z.enum(["pending", "active", "past_due", "suspended", "canceled"]);
export type SubscriptionStatus = z.infer<typeof SubscriptionStatus>;

/**
 * Een server van een abonnement (één per onderdeel en per aantal):
 * - delivered: de server bestaat;
 * - failed: (nog) niet geleverd, bv. geen capaciteit (`error`); een admin kan het opnieuw proberen;
 * - removed: de server is verwijderd (door de eigenaar, een admin of na het einde van het abonnement).
 */
export const SubscriptionServerState = z.enum(["delivered", "failed", "removed"]);
export type SubscriptionServerState = z.infer<typeof SubscriptionServerState>;

export const SubscriptionServer = z.object({
  id: Id,
  /** Onderdeel van het pakket; null als het onderdeel later verwijderd is. */
  itemId: Id.nullable(),
  type: ServerType,
  /** Naam van het onderdeel (leeg = het type). */
  label: z.string(),
  /** Gekozen naam (bij bestellen). */
  name: z.string(),
  templateName: z.string().nullable(),
  state: SubscriptionServerState,
  /** De server zelf (alleen bij `delivered`); `status` = laatst bekende status uit de database, `suspended` = opgeschort. */
  server: z.object({ uuid: z.string().uuid(), name: z.string(), status: z.string(), suspended: z.boolean() }).nullable(),
  /** Waarom het leveren mislukte (`NO_CAPACITY`, daemonfout, …). */
  error: z.string().nullable(),
});
export type SubscriptionServer = z.infer<typeof SubscriptionServer>;

/** `partial` = minstens één server kon (nog) niet geleverd worden ("deels geleverd"). */
export const SubscriptionDelivery = z.enum(["complete", "partial"]);
export type SubscriptionDelivery = z.infer<typeof SubscriptionDelivery>;

export const Subscription = z.object({
  id: Id,
  user: UserRef,
  plan: z.object({ id: Id, name: z.string() }),
  /** Eerste bestaande server (handig bij pakketten met één server); null als er geen is. */
  server: z.object({ uuid: z.string().uuid(), name: z.string() }).nullable(),
  /** Alle servers van het abonnement, in de volgorde van de onderdelen. Leeg bij een pakket met alleen mail/DNS. */
  servers: z.array(SubscriptionServer),
  delivery: SubscriptionDelivery,
  status: SubscriptionStatus,
  /** Geen facturen (door een admin toegekend of gratis pakket). */
  free: z.boolean(),
  priceCents: z.number().int(),
  currency: z.string(),
  cancelAtPeriodEnd: z.boolean(),
  currentPeriodStart: z.date().nullable(),
  currentPeriodEnd: z.date().nullable(),
  pastDueSince: z.date().nullable(),
  canceledAt: z.date().nullable(),
  createdAt: z.date(),
});
export type Subscription = z.infer<typeof Subscription>;

/**
 * Keuze per server bij bestellen: per onderdeel (`itemId`) zoveel keer als het aantal, op volgorde. Ontbreekt een keuze,
 * dan kiest de server de eerste template en een naam op basis van de pakketnaam. Te veel keuzes of een onbekend onderdeel
 * → BAD_REQUEST `SERVER_CHOICES_INVALID`; een template die het onderdeel niet toestaat → FORBIDDEN `TEMPLATE_NOT_ALLOWED`.
 */
export const ServerChoice = z.object({
  itemId: Id,
  name: z.string().trim().min(1).max(100).optional(),
  templateId: Id.optional(),
  variables: z.record(z.string(), z.string()).default({}),
});
export type ServerChoice = z.infer<typeof ServerChoice>;

/**
 * Invoer van bestellen/toekennen. `name`/`templateId`/`variables` zijn de korte vorm voor de eerste server
 * (pakketten met één server); `servers` geeft per server een keuze.
 */
export const OrderInput = z.object({
  planId: Id,
  name: z.string().trim().min(1).max(100).optional(),
  templateId: Id.optional(),
  variables: z.record(z.string(), z.string()).default({}),
  servers: z.array(ServerChoice).max(MAX_PLAN_SERVERS).default([]),
});
export type OrderInput = z.infer<typeof OrderInput>;

/** `overdue` = open en de vervaldatum is voorbij. */
export const InvoiceStatus = z.enum(["open", "paid", "overdue", "void"]);
export type InvoiceStatus = z.infer<typeof InvoiceStatus>;

export const Invoice = z.object({
  id: Id,
  number: z.string(),
  user: UserRef,
  subscriptionId: Id.nullable(),
  description: z.string(),
  amountCents: z.number().int(),
  currency: z.string(),
  status: InvoiceStatus,
  periodStart: z.date().nullable(),
  periodEnd: z.date().nullable(),
  issuedAt: z.date(),
  dueAt: z.date(),
  paidAt: z.date().nullable(),
  provider: z.string().nullable(),
});
export type Invoice = z.infer<typeof Invoice>;

/** Afzender op de factuur (Admin → Instellingen → Facturatie). */
export const BillingIssuer = z.object({
  name: z.string().max(200),
  /** Meerdere regels toegestaan. */
  address: z.string().max(1000),
  email: z.string().max(200),
  vatId: z.string().max(50),
  footer: z.string().max(1000),
});
export type BillingIssuer = z.infer<typeof BillingIssuer>;

/** Printbare factuur. */
export const InvoiceDetail = Invoice.extend({
  issuer: BillingIssuer,
  customer: z.object({ name: z.string().nullable(), discordId: z.string().nullable() }),
  lines: z.array(z.object({ description: z.string(), quantity: z.number().int(), unitCents: z.number().int(), totalCents: z.number().int() })),
  /** Mag de kijker nu betalen (eigen open/achterstallige factuur en facturatie aan). */
  canPay: z.boolean(),
});
export type InvoiceDetail = z.infer<typeof InvoiceDetail>;

export const BillingProviderName = z.enum(["stripe", "mollie"]);
export type BillingProviderName = z.infer<typeof BillingProviderName>;

/** Wat de gebruiker te zien krijgt (menu-items, knoppen). */
export const BillingStatus = z.object({
  /** Pakketten staan aan (Admin → Instellingen → Facturatie). */
  plansEnabled: z.boolean(),
  /** De gebruiker kan nu zelf een pakket kiezen (facturatie aan, of gratis zelf kiezen aan). */
  canSubscribe: z.boolean(),
  billingEnabled: z.boolean(),
  /** Heeft (of had) abonnementen of facturen: dan is de pagina Facturatie zichtbaar. */
  hasSubscriptions: z.boolean(),
});
export type BillingStatus = z.infer<typeof BillingStatus>;

export const SubscribeResult = z.object({
  subscription: Subscription,
  /** Eerste aangemaakte server; null bij een pakket zonder servers (alleen mail/DNS). */
  serverUuid: z.string().uuid().nullable(),
  /** Alle aangemaakte servers (bij "deels geleverd" minder dan het pakket belooft). */
  serverUuids: z.array(z.string().uuid()),
  /** URL van de betaalpagina; null bij gratis (of als de provider even niet bereikbaar was: betaal dan via Facturatie). */
  checkoutUrl: z.string().nullable(),
});
export type SubscribeResult = z.infer<typeof SubscribeResult>;

const SecretStatus = z.object({ set: z.boolean(), hint: z.string().nullable() });

export const BillingSettings = z.object({
  plansEnabled: z.boolean(),
  /** Zonder facturatie: gebruikers mogen zelf (gratis) een pakket kiezen. */
  freeSelfService: z.boolean(),
  billingEnabled: z.boolean(),
  provider: BillingProviderName.nullable(),
  /** Na zoveel dagen achterstand wordt de server opgeschort (0 = meteen). */
  suspendAfterDays: z.number().int().min(0).max(365),
  /** Na zoveel dagen achterstand (of na het einde van een opgezegd abonnement) de server verwijderen; null = nooit. */
  deleteAfterDays: z.number().int().min(1).max(3650).nullable(),
  /** Voorvoegsel van factuurnummers, bv. "INV-" → INV-2026-0001. */
  invoicePrefix: z.string().regex(/^[A-Za-z0-9-]{0,12}$/),
  issuer: BillingIssuer,
  stripe: z.object({ secretKey: SecretStatus, webhookSecret: SecretStatus }),
  mollie: z.object({ apiKey: SecretStatus }),
  /** In te stellen bij de provider. */
  webhookUrls: z.object({ stripe: z.string(), mollie: z.string() }),
});
export type BillingSettings = z.infer<typeof BillingSettings>;

/** Geheimen: weggelaten = ongewijzigd, null = wissen. Facturatie aanzetten zonder ingestelde provider → PRECONDITION_FAILED `BILLING_PROVIDER_NOT_CONFIGURED`. */
export const BillingSettingsInput = BillingSettings.pick({
  plansEnabled: true,
  freeSelfService: true,
  billingEnabled: true,
  provider: true,
  suspendAfterDays: true,
  deleteAfterDays: true,
  invoicePrefix: true,
  issuer: true,
})
  .partial()
  .extend({
    stripeSecretKey: z.string().trim().min(10).max(300).nullable().optional(),
    stripeWebhookSecret: z.string().trim().min(10).max(300).nullable().optional(),
    mollieApiKey: z.string().trim().min(10).max(300).nullable().optional(),
  });
export type BillingSettingsInput = z.infer<typeof BillingSettingsInput>;
