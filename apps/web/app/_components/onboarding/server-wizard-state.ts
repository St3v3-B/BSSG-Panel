/**
 * "Nieuwe server": welke keuzes iemand heeft (keuzescherm) en de staat, validatie en aanroepen van de wizard voor
 * games en websites. Net als de Minecraft-wizard geen eigen aanmaaklogica: `servers.create` (gebruiker met quotum) of
 * `admin.servers.create` (admin), daarna `domains.add` en (op de serverpagina) `apps.install`. De server dwingt
 * quotum, poorten, variabelen en functies af; zijn fouten worden hier aan een stap gekoppeld.
 */
import type { DefaultLimitsByType, FeatureFlags, QuotaOverview, ServerType, TemplatePortInfo } from "@panel/api";
import { withRecommended, type LimitCaps } from "@panel/api/default-limits";
import { Hostname } from "@panel/api/schemas";
import type { TemplatePort } from "@panel/api";
import { minTemplatePorts, recommendedTemplatePorts } from "@panel/api/template-ports";
import { errorInfo } from "@/app/_lib/errors";
import { formatMb } from "@/app/_lib/format";
import type { Dict } from "@/app/_lib/i18n";
import { range, type Bounds, type Errors } from "./wizard-state";

// ---------- keuzes ----------

/** Templates die de Minecraft-wizard afhandelt. */
export const MINECRAFT_SLUGS = ["paper", "fabric", "folia", "velocity"];
const GAME_ORDER = ["valheim", "satisfactory", "palworld", "rust", "cs2", "terraria", "java-generic", "node-generic"];
const WEB_ORDER = ["static", "php", "node", "adminer"];
const PHP = /^php-(\d+)-(\d+)$/;
export const isPhp = (slug: string) => PHP.test(slug);

/** One-click apps (catalogus in server/apps/catalog.ts; installeren via apps.install op een PHP-site). */
export const ONE_CLICK_APPS = [
  { id: "wordpress", name: "WordPress", database: true, admin: true, diskMb: 2048 },
  { id: "grav", name: "Grav", database: false, admin: false, diskMb: 1024 },
  { id: "nextcloud", name: "Nextcloud", database: true, admin: true, diskMb: 8192 },
  { id: "dokuwiki", name: "DokuWiki", database: false, admin: true, diskMb: 1024 },
  { id: "shaarli", name: "Shaarli", database: false, admin: true, diskMb: 1024 },
  { id: "mybb", name: "MyBB", database: true, admin: true, diskMb: 2048 },
  { id: "matomo", name: "Matomo", database: true, admin: true, diskMb: 2048 },
] as const;
export type OneClickApp = (typeof ONE_CLICK_APPS)[number];

export interface TemplateLite {
  id: number;
  slug: string;
  name: string;
  type: ServerType;
  description?: string | null;
}

export type Category = "games" | "web" | "apps";
export interface Choice {
  /** In de URL: `/servers/new/<key>` (template-slug, `php` of `app-<id>`). */
  key: string;
  category: Category;
  /** Toegestane templates voor deze keuze; de eerste is de standaard (PHP: nieuwste versie eerst). */
  slugs: string[];
  app: OneClickApp | null;
  /** Naam en tekst uit de template, voor templates zonder eigen vertaling. */
  name: string;
  description: string | null;
}
export interface Catalog {
  minecraft: boolean;
  games: Choice[];
  web: Choice[];
  apps: Choice[];
}

const byOrder = (order: string[]) => (a: Choice, b: Choice) => {
  const ia = order.indexOf(a.key);
  const ib = order.indexOf(b.key);
  return (ia < 0 ? order.length : ia) - (ib < 0 ? order.length : ib) || a.name.localeCompare(b.name);
};
const phpVersion = (slug: string) => {
  const m = PHP.exec(slug);
  return m ? Number(m[1]) * 100 + Number(m[2]) : 0;
};

/**
 * Alles wat deze gebruiker mag maken: alleen toegestane templates (`templates` is voor gebruikers al het quotum),
 * zonder uitgeschakelde functies. Apps met een database alleen als databases aan staan en er ruimte in het quotum is.
 */
export function buildCatalog(templates: TemplateLite[], features: FeatureFlags, quota: QuotaOverview | null | undefined, admin: boolean): Catalog {
  const games = features.games ? templates.filter((t) => t.type === "game") : [];
  const web = features.websites ? templates.filter((t) => t.type === "web") : [];
  const php = web.filter((t) => isPhp(t.slug)).sort((a, b) => phpVersion(b.slug) - phpVersion(a.slug));
  const one = (t: TemplateLite, category: Category): Choice => ({ key: t.slug, category, slugs: [t.slug], app: null, name: t.name, description: t.description ?? null });
  const webChoices = web.filter((t) => !isPhp(t.slug)).map((t) => one(t, "web"));
  if (php.length) webChoices.push({ key: "php", category: "web", slugs: php.map((t) => t.slug), app: null, name: "PHP", description: null });
  const dbRoom = admin || (!!quota && quota.quota.maxDatabases - quota.usage.databases > 0);
  const apps = php.length
    ? ONE_CLICK_APPS.filter((a) => !a.database || (features.databases && dbRoom)).map((a): Choice => ({ key: `app-${a.id}`, category: "apps", slugs: php.map((t) => t.slug), app: a, name: a.name, description: null }))
    : [];
  return {
    minecraft: games.some((t) => MINECRAFT_SLUGS.includes(t.slug)),
    games: games.filter((t) => !MINECRAFT_SLUGS.includes(t.slug)).map((t) => one(t, "games")).sort(byOrder(GAME_ORDER)),
    web: webChoices.sort(byOrder(WEB_ORDER)),
    apps,
  };
}

export const findChoice = (c: Catalog, key: string): Choice | null => [...c.games, ...c.web, ...c.apps].find((x) => x.key === key) ?? null;
export const catalogEmpty = (c: Catalog) => !c.minecraft && !c.games.length && !c.web.length && !c.apps.length;

// ---------- wizard ----------

export type StepId = "name" | "settings" | "resources" | "placement" | "domain" | "app" | "summary";

export interface WizardVariable {
  key: string;
  name: string;
  description: string | null;
  default: string;
  pattern: string | null;
}
/** Wat de wizard van een template nodig heeft (gebruiker: uit account.quota, admin: uit admin.templates.get). */
export interface WizardTemplate extends TemplateLite {
  variables: WizardVariable[];
  ports: TemplatePortInfo[];
  recommended: { ramMb: number | null; diskMb: number | null } | null;
}

export interface SrvWizardState {
  step: number;
  /** Gekozen template (bij PHP de versie). */
  slug: string;
  name: string;
  vars: Record<string, string>;
  ramMb: string;
  cpuPct: string;
  diskMb: string;
  nodeId: number | null;
  /** Admin: allocation per poort van de template (null = geen); null = automatisch voorstel. */
  allocationIds: Array<number | null> | null;
  /** Gebruiker: aantal poorten ("" = aanbevolen). */
  ports: string;
  domain: boolean;
  hostname: string;
  www: boolean;
  appAdmin: boolean;
  appUser: string;
  appEmail: string;
}

export const initialSrvState = (slug: string): SrvWizardState => ({
  step: 0,
  slug,
  name: "",
  vars: {},
  ramMb: "",
  cpuPct: "",
  diskMb: "",
  nodeId: null,
  allocationIds: null,
  ports: "",
  domain: false,
  hostname: "",
  www: true,
  appAdmin: true,
  appUser: "admin",
  appEmail: "",
});

export function stepsFor(choice: Choice, tpl: WizardTemplate | undefined): StepId[] {
  const web = choice.category !== "games";
  const steps: StepId[] = ["name"];
  if ((tpl?.variables.length ?? 0) > 0 || choice.slugs.length > 1) steps.push("settings");
  steps.push("resources", "placement");
  if (web) steps.push("domain");
  if (choice.app?.admin) steps.push("app");
  steps.push("summary");
  return steps;
}

// ---------- opslaan in dit tabblad ----------

const KEY = (userId: number, choice: string) => `panel.srvwizard.${userId}.${choice}`;
export function loadSrvState(userId: number, choice: string): SrvWizardState | null {
  try {
    const raw = sessionStorage.getItem(KEY(userId, choice));
    if (!raw) return null;
    const v = JSON.parse(raw) as Partial<SrvWizardState>;
    if (typeof v.slug !== "string") return null;
    return { ...initialSrvState(v.slug), ...v, step: Math.max(0, Number(v.step) || 0) };
  } catch {
    return null;
  }
}
export function saveSrvState(userId: number, choice: string, s: SrvWizardState): void {
  try {
    sessionStorage.setItem(KEY(userId, choice), JSON.stringify(s));
  } catch {}
}
export function clearSrvState(userId: number, choice: string): void {
  try {
    sessionStorage.removeItem(KEY(userId, choice));
  } catch {}
}

// ---------- variabelen ----------

/** Vaste keuzes uit een patroon als `^(true|false)$` of `^[0-3]$` (dan een keuzelijst), anders null. */
export function patternOptions(pattern: string | null): string[] | null {
  if (!pattern) return null;
  const alt = /^\^\(([A-Za-z0-9_.|-]+)\)\$$/.exec(pattern);
  if (alt) return alt[1]!.split("|");
  const cls = /^\^\[([0-9-]+)\]\$$/.exec(pattern);
  if (cls) {
    const out: string[] = [];
    const body = cls[1]!;
    for (let i = 0; i < body.length; i++) {
      if (body[i + 1] === "-" && body[i + 2]) {
        for (let c = body.charCodeAt(i); c <= body.charCodeAt(i + 2); c++) out.push(String.fromCharCode(c));
        i += 2;
      } else out.push(body[i]!);
    }
    return out.length <= 12 ? out : null;
  }
  return null;
}

export function variableValue(s: SrvWizardState, v: WizardVariable): string {
  return s.vars[v.key] ?? v.default;
}
function patternError(value: string, pattern: string | null, t: Dict): string | undefined {
  if (!pattern) return undefined;
  try {
    return new RegExp(pattern).test(value) ? undefined : t.settings.pattern(pattern);
  } catch {
    return undefined; // ongeldig patroon in de template: niet blokkeren
  }
}
export function buildSrvVariables(s: SrvWizardState, tpl: WizardTemplate): Record<string, string> {
  return Object.fromEntries(tpl.variables.map((v) => [v.key, variableValue(s, v)]));
}

// ---------- poorten ----------

/** Poortplaatsen: de poorten van de template, of één primaire poort als de template ze niet beschrijft. */
export const portSlots = (tpl: WizardTemplate | undefined): TemplatePortInfo[] =>
  tpl?.ports.length ? tpl.ports : [{ env: "SERVER_PORT", name: null, protocol: "both", offset: null, exact: false, required: true }];

export interface FreeAlloc {
  id: number;
  ip: string;
  port: number;
}

/** Voorstel voor een admin: een primaire poort waarbij de vaste (+N) poorten vrij zijn, dan primair + offset of de volgende vrije. */
export function autoAllocations(slots: TemplatePortInfo[], free: FreeAlloc[]): Array<number | null> {
  const fill = (primary: FreeAlloc): Array<number | null> | null => {
    const used = new Set([primary.id]);
    const out: Array<number | null> = [primary.id];
    for (const p of slots.slice(1)) {
      const want = p.offset != null ? free.find((a) => !used.has(a.id) && a.ip === primary.ip && a.port === primary.port + p.offset!) : undefined;
      if (p.exact && !want) {
        if (p.required) return null;
        out.push(null);
        continue;
      }
      const pick = want ?? (p.required ? free.find((a) => !used.has(a.id)) : undefined);
      if (pick) used.add(pick.id);
      else if (p.required) return null;
      out.push(pick?.id ?? null);
    }
    return out;
  };
  let fallback: Array<number | null> | null = null;
  for (const a of free) {
    const r = fill(a);
    if (!r) continue;
    // Liefst een primaire poort waarbij alle poorten met een offset precies passen.
    if (slots.slice(1).every((p, i) => p.offset == null || r[i + 1] != null)) return r;
    fallback ??= r;
  }
  return fallback ?? [free[0]?.id ?? null, ...slots.slice(1).map(() => null)];
}

/** Gebruiker: grenzen voor het aantal poorten (minimaal de verplichte, maximaal quotum of het aantal template-poorten). */
export function portRange(tpl: WizardTemplate | undefined, quota: QuotaOverview | null | undefined) {
  const ports = tpl?.ports ?? [];
  // Zelfde regels als het panel bij servers.create (minstens primair + verplichte extra's).
  const asSpec = ports.map((p) => ({ ...p, name: p.name ?? undefined, offset: p.offset ?? undefined })) satisfies TemplatePort[];
  const min = minTemplatePorts(asSpec);
  const cap = quota?.quota.maxPortsPerServer ?? 100;
  const max = Math.min(cap, Math.max(min, ports.length || 1));
  const def = Math.max(min, Math.min(recommendedTemplatePorts(asSpec), max));
  return { min, max, def, cap };
}

// ---------- validatie ----------

export interface SrvStepContext {
  admin: boolean;
  web: boolean;
  tpl: WizardTemplate | undefined;
  bounds: Bounds;
  quotaFull: boolean;
  nodeAvailable: boolean;
  /** Admin, game: gekozen allocation per poortplaats. */
  allocations: Array<FreeAlloc | null>;
  /** Gebruiker, game: grenzen voor het aantal poorten. */
  portRange: { min: number; max: number; def: number; cap: number };
}

const USER_RE = /^[A-Za-z0-9_.-]{3,32}$/;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
export const normalizeHost = (h: string) => h.trim().toLowerCase().replace(/^https?:\/\//, "").replace(/\/.*$/, "");

export function validateSrvStep(step: StepId, s: SrvWizardState, c: SrvStepContext, t: Dict): Errors {
  const w = t.onb.wizard;
  const x = t.swz;
  const e: Errors = {};
  switch (step) {
    case "name":
      if (!s.name.trim()) e.name = w.errName;
      else if (s.name.trim().length > 100) e.name = w.errNameLong;
      if (c.quotaFull) e.quota = x.quotaFull;
      break;
    case "settings":
      for (const v of c.tpl?.variables ?? []) {
        const err = patternError(variableValue(s, v), v.pattern, t);
        if (err) e[`var-${v.key}`] = err;
      }
      break;
    case "resources": {
      if (c.quotaFull) e.quota = x.quotaFull;
      // groottes met eenheid: de invoer kan in GB staan
      const r = range(s.ramMb, c.bounds.ram, w, formatMb);
      const p = range(s.cpuPct, c.bounds.cpu, w);
      const d = range(s.diskMb, c.bounds.disk, w, formatMb);
      if (r) e.ramMb = r;
      if (p) e.cpuPct = p;
      if (d) e.diskMb = d;
      break;
    }
    case "placement": {
      if (!c.nodeAvailable || s.nodeId == null) {
        e.nodeId = c.web ? x.noWebNode : w.noNodes;
        break;
      }
      if (c.web) break;
      if (c.admin) {
        const slots = portSlots(c.tpl);
        const primary = c.allocations[0];
        if (!primary) e["port-0"] = c.allocations.length || slots.length ? x.errPortPrimary : w.noFreePort;
        const seen = new Set<number>();
        slots.forEach((p, i) => {
          const a = c.allocations[i];
          if (!a) {
            if (i > 0 && p.required) e[`port-${i}`] = x.errPortRequired;
            return;
          }
          if (seen.has(a.id)) e[`port-${i}`] = x.errPortDuplicate;
          else if (i > 0 && p.exact && p.offset != null && primary && (a.ip !== primary.ip || a.port !== primary.port + p.offset)) e[`port-${i}`] = x.errPortExact(p.offset);
          seen.add(a.id);
        });
      } else {
        const r = c.portRange;
        if (r.min > r.cap) e.ports = x.errPortsQuota(r.min, r.cap);
        else {
          const n = s.ports.trim() === "" ? r.def : Number(s.ports);
          if (!Number.isInteger(n) || n < r.min || n > r.max) e.ports = w.errRange(r.min, r.max);
        }
      }
      break;
    }
    case "domain":
      if (s.domain && !Hostname.safeParse(normalizeHost(s.hostname)).success) e.hostname = x.errDomain;
      break;
    case "app":
      if (s.appAdmin) {
        if (!USER_RE.test(s.appUser)) e.appUser = x.errAppUser;
        if (!EMAIL_RE.test(s.appEmail.trim())) e.appEmail = x.errAppEmail;
      }
      break;
    case "summary":
      break;
  }
  return e;
}

export function firstInvalidSrvStep(steps: StepId[], s: SrvWizardState, c: SrvStepContext, t: Dict): number {
  return steps.findIndex((id) => Object.keys(validateSrvStep(id, s, c, t)).length > 0);
}

/** Aantal poorten dat een gebruiker vraagt. */
export const portsWanted = (s: SrvWizardState, r: { def: number }) => (s.ports.trim() === "" ? r.def : Number(s.ports));

/** Welke stap een fout van de server oplost (null = geen, dan op de samenvatting). */
export function srvStepForError(err: unknown, steps: StepId[]): StepId | null {
  const m = errorInfo(err).message;
  const pick = (id: StepId): StepId | null => (steps.includes(id) ? id : null);
  if (/^INVALID_VARIABLES/.test(m)) return pick("settings");
  if (/^(NAME_|NO_QUOTA|TEMPLATE_NOT_ALLOWED|TEMPLATE_NOT_FOUND|FEATURE_DISABLED)/.test(m)) return "name";
  if (/^QUOTA_EXCEEDED: ports/.test(m)) return "placement";
  if (/^QUOTA_EXCEEDED: servers/.test(m)) return "name";
  if (/^QUOTA_EXCEEDED/.test(m)) return "resources";
  if (/^(NO_FREE_ALLOCATIONS|NODE_NOT_ALLOWED|NODE_NOT_FOUND|NODE_IN_MAINTENANCE|NODE_HAS_NO_DOMAINS|ALLOCATION|DUPLICATE_ALLOCATION|PORTS_REQUIRED|TOO_MANY_PORTS)/.test(m)) return "placement";
  return null;
}

/** Standaard voor gebruikers (zij zien de instellingen niet); het quotum begrenst daarna. */
const USER_DEFAULTS: Record<ServerType, { ramMb: number; cpuPct: number; diskMb: number }> = { web: { ramMb: 512, cpuPct: 100, diskMb: 2048 }, game: { ramMb: 2048, cpuPct: 100, diskMb: 4096 } };

/**
 * Standaardlimieten: de standaard van het template-type (admin: Beheer › Instellingen, gebruiker: een bescheiden
 * standaard), `recommended` uit de template als die hoger is en binnen `caps` valt, en de schijf die een app vraagt.
 */
export function defaultLimits(tpl: WizardTemplate | undefined, choice: Choice, admin: boolean, defaults: DefaultLimitsByType | undefined, caps?: LimitCaps) {
  const type: ServerType = tpl?.type ?? (choice.category !== "games" ? "web" : "game");
  const base = admin && defaults ? defaults[type] : { ...USER_DEFAULTS[type], swapMb: 0 };
  const d = withRecommended(base, tpl?.recommended, caps);
  return { ramMb: d.ramMb, cpuPct: d.cpuPct, diskMb: Math.max(d.diskMb, choice.app?.diskMb ?? 0) };
}
