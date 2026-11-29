/**
 * CurseForge (API v1, https://api.curseforge.com): zoeken, versies en downloadgegevens van mods, Bukkit-plugins en
 * modpacks, genormaliseerd naar dezelfde vorm als Modrinth/Hangar. De API-sleutel stelt de admin in (versleuteld in
 * de setting `curseforge`); zonder sleutel is CurseForge uit (PRECONDITION_FAILED `CURSEFORGE_DISABLED`).
 * De sleutel gaat alleen naar api.curseforge.com, nooit naar de CDN (zie fetchBytes). Auteurs kunnen downloads via
 * de API uitzetten (`downloadUrl: null`); dat geeft `EXTERNAL_DOWNLOAD_ONLY` met de projectpagina, nooit een stille sprong.
 */
import type { ContentHit } from "@panel/api";
import { TRPCError } from "@trpc/server";
import { decrypt } from "./crypto";
import { ExternalError, fetchJson } from "./http";
import type { FileTarget, Filter, SourceClient } from "./mc-sources";
import { readSetting } from "../setup/store";

export const CURSEFORGE_API = "https://api.curseforge.com/v1";
export const CURSEFORGE_SETTING = "curseforge";
/** Minecraft op CurseForge. */
export const CF_GAME_ID = 432;
export const CF_CLASS = { mod: 6, plugin: 5, modpack: 4471, resourcepack: 12, shader: 6552 } as const;
/** modLoaderType: 1 Forge, 4 Fabric, 5 Quilt, 6 NeoForge. */
export const CF_LOADER = { fabric: 4 } as const;
/** relationType 3 = RequiredDependency. */
const REQUIRED = 3;
const PAGE = 20;

interface Stored {
  api_key_enc?: string | null;
}

/** De ingestelde sleutel, of null (CurseForge uit). Een sleutel die niet te ontsleutelen is telt als geen sleutel. */
export async function getCurseforgeKey(): Promise<string | null> {
  const v = await readSetting<Stored>(CURSEFORGE_SETTING);
  if (!v || typeof v !== "object" || typeof v.api_key_enc !== "string" || !v.api_key_enc) return null;
  try {
    return decrypt(v.api_key_enc);
  } catch {
    return null;
  }
}

async function requireKey(): Promise<string> {
  const k = await getCurseforgeKey();
  if (!k) throw new TRPCError({ code: "PRECONDITION_FAILED", message: "CURSEFORGE_DISABLED" });
  return k;
}

/** Eén API-aanroep; 401/403 betekent een ongeldige sleutel. */
export async function cfApi<T>(path: string, opts: { key?: string; body?: unknown } = {}): Promise<T> {
  const key = opts.key ?? (await requireKey());
  try {
    return await fetchJson<T>(`${CURSEFORGE_API}${path}`, { hosts: ["api.curseforge.com"], headers: { "x-api-key": key, accept: "application/json" }, jsonBody: opts.body });
  } catch (e) {
    if (e instanceof ExternalError && (e.status === 401 || e.status === 403)) throw new TRPCError({ code: "PRECONDITION_FAILED", message: "CURSEFORGE_KEY_INVALID" });
    throw e;
  }
}

export interface CfMod {
  id: number;
  name: string;
  slug: string;
  summary: string;
  downloadCount: number;
  classId?: number | null;
  logo?: { url?: string | null } | null;
  links?: { websiteUrl?: string | null } | null;
  authors?: Array<{ name: string }>;
  allowModDistribution?: boolean | null;
}
export interface CfFile {
  id: number;
  modId: number;
  displayName: string;
  fileName: string;
  releaseType: number; // 1 release, 2 beta, 3 alpha
  fileDate?: string;
  fileLength: number;
  downloadUrl: string | null;
  hashes: Array<{ value: string; algo: number }>; // 1 = sha1, 2 = md5
  gameVersions: string[];
  dependencies?: Array<{ modId: number; relationType: number }>;
  isServerPack?: boolean | null;
  serverPackFileId?: number | null;
}

export const cfPage = (m: Pick<CfMod, "slug" | "links" | "classId">) =>
  m.links?.websiteUrl || `https://www.curseforge.com/minecraft/${m.classId === CF_CLASS.modpack ? "modpacks" : m.classId === CF_CLASS.plugin ? "bukkit-plugins" : "mc-mods"}/${m.slug}`;

const cfHit = (m: CfMod): ContentHit => ({
  source: "curseforge",
  projectId: String(m.id),
  name: m.name,
  description: m.summary ?? "",
  author: m.authors?.[0]?.name ?? "",
  downloads: Math.round(m.downloadCount ?? 0),
  iconUrl: m.logo?.url ?? null,
  url: cfPage(m),
});

const isFabric = (f: Filter) => f.loaders.includes("fabric");
const classFor = (f: Filter, modpacks: boolean) => (modpacks ? CF_CLASS.modpack : f.projectType === "mod" ? CF_CLASS.mod : CF_CLASS.plugin);
const numId = (v: string) => {
  if (!/^\d{1,12}$/.test(v)) throw new ExternalError("EXTERNAL_BAD_RESPONSE", "invalid CurseForge id");
  return v;
};

/** sha1 uit de bestandsgegevens (CurseForge levert geen sha256/sha512). */
export function cfSha1(f: CfFile): string {
  const h = f.hashes?.find((x) => x.algo === 1)?.value;
  if (!h || !/^[0-9a-fA-F]{40}$/.test(h)) throw new ExternalError("EXTERNAL_BAD_RESPONSE", "file has no sha1 hash");
  return h.toLowerCase();
}

/** Past dit bestand bij de server (spelversie en, voor mods, de loader)? */
export function cfCompatible(file: CfFile, f: Filter): boolean {
  const gv = file.gameVersions.map((x) => x.toLowerCase());
  if (f.gameVersion && !gv.includes(f.gameVersion.toLowerCase())) return false;
  if (f.projectType === "mod" && isFabric(f) && !gv.includes("fabric")) return false;
  return true;
}

const byDate = (a: CfFile, b: CfFile) => (b.fileDate ?? "").localeCompare(a.fileDate ?? "") || b.id - a.id;

/** Nieuwste release (anders nieuwste beta/alpha) uit een lijst. */
export const pickFile = (files: CfFile[]) => {
  const s = files.filter((x) => !x.isServerPack).sort(byDate);
  return s.find((x) => x.releaseType === 1) ?? s[0];
};

export function cfTarget(mod: CfMod, file: CfFile): FileTarget {
  if (!file.downloadUrl) throw new ExternalError("EXTERNAL_BAD_RESPONSE", `EXTERNAL_DOWNLOAD_ONLY: ${cfPage(mod)}`);
  return {
    projectId: String(mod.id),
    name: mod.name,
    versionId: String(file.id),
    versionNumber: file.displayName || file.fileName,
    filename: file.fileName,
    size: file.fileLength,
    url: file.downloadUrl,
    hash: { algo: "sha1", hex: cfSha1(file) },
    dependencies: (file.dependencies ?? []).filter((d) => d.relationType === REQUIRED).map((d) => ({ projectId: String(d.modId) })),
  };
}

export async function cfFiles(modId: string, f: Filter | null, extra: { modpack?: boolean } = {}): Promise<CfFile[]> {
  const q = new URLSearchParams({ pageSize: "50" });
  if (f?.gameVersion && !extra.modpack) q.set("gameVersion", f.gameVersion);
  if (f && (extra.modpack || (f.projectType === "mod" && isFabric(f)))) q.set("modLoaderType", String(CF_LOADER.fabric));
  return (await cfApi<{ data: CfFile[] }>(`/mods/${numId(modId)}/files?${q}`)).data;
}

export const cfMod = async (modId: string) => (await cfApi<{ data: CfMod }>(`/mods/${numId(modId)}`)).data;
export const cfFile = async (modId: string, fileId: string) => (await cfApi<{ data: CfFile }>(`/mods/${numId(modId)}/files/${numId(fileId)}`)).data;

/** Bulk (max 1000 per aanroep in de API; wij doen er 200 per keer). */
export async function cfFilesBulk(ids: number[]): Promise<CfFile[]> {
  const out: CfFile[] = [];
  for (let i = 0; i < ids.length; i += 200) out.push(...(await cfApi<{ data: CfFile[] }>("/mods/files", { body: { fileIds: ids.slice(i, i + 200) } })).data);
  return out;
}
export async function cfModsBulk(ids: number[]): Promise<CfMod[]> {
  const out: CfMod[] = [];
  for (let i = 0; i < ids.length; i += 200) out.push(...(await cfApi<{ data: CfMod[] }>("/mods", { body: { modIds: ids.slice(i, i + 200) } })).data);
  return out;
}

export const curseforge: SourceClient = {
  async search(f, query, offset, modpacks = false) {
    const q = new URLSearchParams({ gameId: String(CF_GAME_ID), classId: String(classFor(f, modpacks)), sortField: query ? "1" : "2", sortOrder: "desc", index: String(Math.min(offset, 9980)), pageSize: String(PAGE) });
    if (query) q.set("searchFilter", query);
    if (f.gameVersion && !modpacks) q.set("gameVersion", f.gameVersion);
    if (modpacks || (f.projectType === "mod" && isFabric(f))) q.set("modLoaderType", String(CF_LOADER.fabric));
    const r = await cfApi<{ data: CfMod[]; pagination: { totalCount: number } }>(`/mods/search?${q}`);
    return { hits: r.data.map(cfHit), total: Math.min(r.pagination.totalCount, 10_000) };
  },
  async hit(projectId) {
    return cfHit(await cfMod(projectId));
  },
  async target(projectId, f, versionId) {
    const mod = await cfMod(projectId);
    let file: CfFile | undefined;
    if (versionId) {
      file = await cfFile(projectId, versionId);
      if (file.modId !== mod.id) throw new ExternalError("EXTERNAL_BAD_RESPONSE", "version belongs to another project");
      if (!cfCompatible(file, f)) throw new ExternalError("EXTERNAL_BAD_RESPONSE", "INCOMPATIBLE_VERSION");
    } else {
      file = pickFile((await cfFiles(projectId, f)).filter((x) => cfCompatible(x, f)));
    }
    if (!file) throw new ExternalError("EXTERNAL_BAD_RESPONSE", "NO_COMPATIBLE_VERSION");
    return cfTarget(mod, file);
  },
};
