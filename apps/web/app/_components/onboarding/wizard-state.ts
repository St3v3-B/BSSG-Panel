/**
 * Wizard "Nieuwe Minecraft-server": de staat, validatie per stap en het omzetten naar de bestaande procedures
 * (`servers.create` voor gebruikers met quotum, `admin.servers.create` voor admins). Geen eigen aanmaaklogica: de
 * server dwingt quotum, poorten en variabelen af; fouten van de server worden hier aan een stap gekoppeld.
 */
import type { Me, ModpackSearchSource, ModpackSource, QuotaOverview, VersionOptions } from "@panel/api";
import { errorInfo } from "@/app/_lib/errors";
import { formatMb } from "@/app/_lib/format";
import type { Dict } from "@/app/_lib/i18n";

export type WizardKind = "paper" | "fabric" | "folia" | "velocity" | "modpack";
export const KINDS: WizardKind[] = ["paper", "fabric", "folia", "velocity", "modpack"];
export const STEPS = ["type", "version", "name", "resources", "placement", "options", "summary"] as const;
export type StepId = (typeof STEPS)[number];

export interface WizardState {
  step: number;
  kind: WizardKind | null;
  modpack: { source: ModpackSearchSource; projectId: string; name: string } | null;
  version: string;
  build: string;
  loader: string;
  showPre: boolean;
  name: string;
  ramMb: string;
  cpuPct: string;
  diskMb: string;
  nodeId: number | null;
  allocationId: number | null;
  sleep: boolean;
  sleepMinutes: string;
  whitelist: boolean;
  whitelistNames: string;
  eula: boolean;
}

export const initialState = (): WizardState => ({
  step: 0,
  kind: null,
  modpack: null,
  version: "latest",
  build: "latest",
  loader: "latest",
  showPre: false,
  name: "",
  ramMb: "",
  cpuPct: "",
  diskMb: "",
  nodeId: null,
  allocationId: null,
  sleep: false,
  sleepMinutes: "10",
  whitelist: false,
  whitelistNames: "",
  eula: false,
});

/** Volledige admin, of een gebruiker met quotum. */
export const canCreateMinecraft = (me: Pick<Me, "isAdmin" | "totpEnabled" | "totpVerified">, quota: QuotaOverview | null | undefined): boolean => (me.isAdmin && me.totpEnabled && me.totpVerified) || !!quota;

/** Grenzen voor de middelen: admin tot de node, gebruiker tot wat er in het quotum over is. */
export function boundsFor(admin: boolean, quota: QuotaOverview | null | undefined, node: { maxRamMb: number; maxDiskMb: number } | undefined): Bounds {
  const o = quota;
  const left = o ? { ram: Math.max(0, o.quota.maxRamMb - o.usage.ramMb), cpu: Math.max(0, o.quota.maxCpuPct - o.usage.cpuPct), disk: Math.max(0, o.quota.maxDiskMb - o.usage.diskMb) } : null;
  return admin
    ? { ram: { min: 64, max: node?.maxRamMb || 1_048_576 }, cpu: { min: 0, max: 6400 }, disk: { min: 64, max: node?.maxDiskMb || 10_485_760 } }
    : { ram: { min: 64, max: left?.ram ?? 0 }, cpu: { min: 1, max: Math.min(6400, left?.cpu ?? 0) }, disk: { min: 64, max: left?.disk ?? 0 } };
}

/** Template-slug per soort; een modpack draait op Fabric. */
export const slugOf = (k: WizardKind): string => (k === "modpack" ? "fabric" : k);

export const sleepSupported = (k: WizardKind | null) => !!k && k !== "velocity";
/** Whitelist via players.manage: niet op een proxy. */
export const whitelistSupported = (k: WizardKind | null) => !!k && k !== "velocity";

// ---------- opslaan in dit tabblad (blijft na een refresh) ----------

const KEY = (userId: number) => `panel.mcwizard.${userId}`;
export function loadState(userId: number): WizardState | null {
  try {
    const raw = sessionStorage.getItem(KEY(userId));
    if (!raw) return null;
    const v = JSON.parse(raw) as Partial<WizardState>;
    const s = { ...initialState(), ...v };
    if (s.kind && !KINDS.includes(s.kind)) return null;
    s.step = Math.max(0, Math.min(STEPS.length - 1, Number(s.step) || 0));
    return s;
  } catch {
    return null;
  }
}
export function saveState(userId: number, s: WizardState): void {
  try {
    sessionStorage.setItem(KEY(userId), JSON.stringify(s));
  } catch {}
}
export function clearState(userId: number): void {
  try {
    sessionStorage.removeItem(KEY(userId));
  } catch {}
}

// ---------- validatie ----------

export const PLAYER_NAME = /^[A-Za-z0-9_]{3,16}$/;
export const parseNames = (raw: string): string[] => [...new Set(raw.split(/[\s,;]+/).map((x) => x.trim()).filter(Boolean))];

export interface Bounds {
  ram: { min: number; max: number };
  cpu: { min: number; max: number };
  disk: { min: number; max: number };
}

export interface StepContext {
  /** Er is een template voor de gekozen soort. */
  templateAvailable: boolean;
  bounds: Bounds;
  /** Gebruiker: het aantal servers in het quotum is op. */
  quotaFull: boolean;
  nodeAvailable: boolean;
  /** Admin: er is een vrije poort op de gekozen node (gebruikers: automatisch, altijd true). */
  portAvailable: boolean;
  admin: boolean;
}

export type Errors = Partial<Record<string, string>>;

export const num = (v: string) => (v.trim() === "" ? NaN : Number(v));
/** Fout als `v` geen geheel getal binnen `b` is (ook gebruikt door de wizard "Nieuwe server"). */
export function range(v: string, b: { min: number; max: number }, w: Dict["onb"]["wizard"], fmt: (n: number) => string | number = (n) => n): string | undefined {
  const n = num(v);
  if (!Number.isInteger(n) || n < b.min || n > b.max) return b.max >= b.min ? w.errRange(fmt(b.min), fmt(b.max)) : w.quotaNoRoom;
  return undefined;
}

/** Fouten van één stap (leeg = in orde). */
export function validateStep(step: StepId, s: WizardState, c: StepContext, w: Dict["onb"]["wizard"]): Errors {
  const e: Errors = {};
  switch (step) {
    case "type":
      if (!s.kind) e.kind = w.typeHint;
      else if (!c.templateAvailable) e.kind = w.typeUnavailable;
      else if (s.kind === "modpack" && !s.modpack) e.modpack = w.modpackPick;
      if (c.quotaFull) e.quota = w.quotaFull;
      break;
    case "name":
      if (!s.name.trim()) e.name = w.errName;
      else if (s.name.trim().length > 100) e.name = w.errNameLong;
      break;
    case "resources": {
      if (c.quotaFull) e.quota = w.quotaFull;
      const r = range(s.ramMb, c.bounds.ram, w, formatMb);
      const p = range(s.cpuPct, c.bounds.cpu, w);
      const d = range(s.diskMb, c.bounds.disk, w, formatMb);
      if (r) e.ramMb = r;
      if (p) e.cpuPct = p;
      if (d) e.diskMb = d;
      break;
    }
    case "placement":
      if (!c.nodeAvailable || s.nodeId == null) e.nodeId = w.noNodes;
      else if (c.admin && (!c.portAvailable || s.allocationId == null)) e.allocationId = w.noFreePort;
      break;
    case "options": {
      if (s.sleep && sleepSupported(s.kind)) {
        const m = num(s.sleepMinutes);
        if (!Number.isInteger(m) || m < 1 || m > 1440) e.sleepMinutes = w.errRange(1, 1440);
      }
      if (s.whitelist && whitelistSupported(s.kind)) {
        const names = parseNames(s.whitelistNames);
        const bad = names.find((n) => !PLAYER_NAME.test(n));
        if (!names.length) e.whitelistNames = w.errWhitelistEmpty;
        else if (bad) e.whitelistNames = w.errWhitelist(bad);
      }
      if (!s.eula && s.kind !== "velocity") e.eula = w.errEula;
      break;
    }
    case "version":
    case "summary":
      break;
  }
  return e;
}

/** Eerste stap met fouten (voor "aanmaken" vanuit de samenvatting), of -1. */
export function firstInvalidStep(s: WizardState, c: StepContext, w: Dict["onb"]["wizard"]): number {
  return STEPS.findIndex((id) => Object.keys(validateStep(id, s, c, w)).length > 0);
}

// ---------- naar de procedures ----------

/** Variabelen voor de template uit de versiekiezer (alleen variabelen die de template kent). */
export function buildVariables(s: WizardState, opts: VersionOptions["variables"] | undefined): Record<string, string> {
  if (!opts || s.kind === "modpack") return {}; // het modpack zet MINECRAFT_VERSION/LOADER_VERSION bij het importeren
  const out: Record<string, string> = {};
  if (opts.version) out[opts.version] = s.version || "latest";
  if (opts.build) out[opts.build] = s.version === "latest" ? "latest" : s.build || "latest";
  if (opts.loader) out[opts.loader] = s.loader || "latest";
  return out;
}

export const limitsOf = (s: WizardState) => ({ ramMb: Number(s.ramMb), cpuPct: Number(s.cpuPct), diskMb: Number(s.diskMb) });

export const modpackSourceOf = (m: NonNullable<WizardState["modpack"]>): ModpackSource =>
  m.source === "curseforge" ? { type: "curseforge", projectId: m.projectId } : { type: "modrinth", projectId: m.projectId };

/** Welke stap een fout van de server oplost. */
export function stepForError(err: unknown): StepId | null {
  const m = errorInfo(err).message;
  if (/^(NO_QUOTA|TEMPLATE_NOT_ALLOWED|TEMPLATE_NOT_FOUND|CURSEFORGE_DISABLED)/.test(m)) return "type";
  if (/^INVALID_VARIABLES/.test(m)) return "version";
  if (/^NAME_/.test(m)) return "name";
  if (/^QUOTA_EXCEEDED: ports/.test(m)) return "placement";
  if (/^QUOTA_EXCEEDED: servers/.test(m)) return "type";
  if (/^QUOTA_EXCEEDED/.test(m)) return "resources";
  if (/^(NO_FREE_ALLOCATIONS|NODE_NOT_ALLOWED|NODE_NOT_FOUND|NODE_IN_MAINTENANCE|ALLOCATION)/.test(m)) return "placement";
  return null;
}

// ---------- vervolgstappen op de serverpagina ----------

/** Wat na het aanmaken nog moet gebeuren (modpack, whitelist, starten, app); de serverpagina voert het uit. */
export interface FollowUp {
  modpack?: { source: ModpackSource; name: string };
  whitelist?: string[];
  /** Na het modpack opnieuw installeren: daarna starten (admin maakte de server aan zonder start). */
  start?: boolean;
  /** Fout bij het zetten van de slaapstand direct na het aanmaken. */
  sleepError?: string;
  /** Wizard "Nieuwe server" (games en websites): de installatie volgen, ook zonder verdere stappen. */
  generic?: boolean;
  /** One-click app die na de installatie via apps.install op de site komt (admin-gegevens worden na het starten gewist). */
  app?: { id: string; name: string; admin: { username: string; email: string } | null; jobId?: number };
  /** Domein dat de wizard direct na het aanmaken toevoegde (of de fout daarbij). */
  domain?: { hostname: string; error?: string };
  /** Voortgang: wat al klaar is. */
  done?: Partial<Record<"modpack" | "whitelist" | "start" | "app", true>>;
  notDownloadable?: Array<{ name: string; path: string; url: string | null }>;
  createdAt: number;
}

const FKEY = (uuid: string) => `panel.mcwizard.followup.${uuid}`;
export function loadFollowUp(uuid: string): FollowUp | null {
  try {
    const raw = localStorage.getItem(FKEY(uuid));
    if (!raw) return null;
    const f = JSON.parse(raw) as FollowUp;
    // Na een dag niet meer: dan is er iets misgegaan en hoort het niet meer bij het aanmaken.
    return Date.now() - (f.createdAt ?? 0) < 24 * 3600_000 ? f : (localStorage.removeItem(FKEY(uuid)), null);
  } catch {
    return null;
  }
}
export function saveFollowUp(uuid: string, f: FollowUp | null): void {
  try {
    if (f) localStorage.setItem(FKEY(uuid), JSON.stringify(f));
    else localStorage.removeItem(FKEY(uuid));
  } catch {}
}
