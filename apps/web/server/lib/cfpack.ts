/**
 * CurseForge-modpacks: `manifest.json` uit het (client-)pakket lezen, of een server-pack uitpakken. Paden worden
 * gecontroleerd zoals bij .mrpack (safeRelPath); niets wordt uitgevoerd. Uit een server-pack slaan we launchers,
 * scripts en wat de template zelf installeert over (jars en scripts in de root, `libraries/`, `versions/`, `.fabric/`),
 * zodat de start van de template niet verandert.
 */
import { z } from "zod";
import { MrpackError, PACK_LIMITS, safeRelPath } from "./mrpack";
import { readZip, ZipError, type ZipEntry } from "./zip";

const Manifest = z.object({
  manifestType: z.literal("minecraftModpack"),
  name: z.string().max(200).default("CurseForge modpack"),
  minecraft: z.object({ version: z.string().max(40), modLoaders: z.array(z.object({ id: z.string().max(80), primary: z.boolean().optional() })).default([]) }),
  files: z.array(z.object({ projectID: z.number().int().positive(), fileID: z.number().int().positive(), required: z.boolean().default(true) })).max(PACK_LIMITS.maxFiles),
  overrides: z.string().max(100).default("overrides"),
});

export interface CfPackPlan {
  name: string;
  minecraftVersion: string;
  loaderVersion: string;
  files: Array<{ projectId: number; fileId: number }>;
  overrides: Array<{ path: string; entry: ZipEntry }>;
}

function zip(buf: Buffer): ZipEntry[] {
  try {
    return readZip(buf, PACK_LIMITS);
  } catch (e) {
    if (e instanceof ZipError) throw new MrpackError("BAD_MODPACK", e.message);
    throw e;
  }
}

/** Client-pakket: manifest.json + overrides. Alleen Fabric. */
export function planCfPack(buf: Buffer): CfPackPlan {
  const entries = zip(buf);
  const idx = entries.find((e) => e.name === "manifest.json");
  if (!idx) throw new MrpackError("BAD_MODPACK", "manifest.json not found");
  if (idx.size > PACK_LIMITS.maxIndexBytes) throw new MrpackError("BAD_MODPACK", "manifest too large");
  let m: z.infer<typeof Manifest>;
  try {
    m = Manifest.parse(JSON.parse(idx.read().toString("utf8")));
  } catch (e) {
    throw new MrpackError("BAD_MODPACK", `invalid manifest.json: ${e instanceof Error ? e.message.slice(0, 200) : "error"}`);
  }
  const loader = m.minecraft.modLoaders.find((l) => l.primary) ?? m.minecraft.modLoaders[0];
  const fab = loader && /^fabric-(.+)$/.exec(loader.id);
  if (!fab) throw new MrpackError("UNSUPPORTED_LOADER", `only Fabric packs can be imported (pack needs: ${loader?.id ?? "unknown"})`);
  const dir = `${safeRelPath(m.overrides)}/`;
  const overrides: CfPackPlan["overrides"] = [];
  for (const e of entries) {
    if (e.isDirectory) continue;
    if (e.name.startsWith(dir)) overrides.push({ path: safeRelPath(e.name.slice(dir.length)), entry: e });
    else if (e.name !== "manifest.json" && (e.name.split("/").includes("..") || e.name.startsWith("/") || e.name.includes("\\"))) throw new MrpackError("PATH_ESCAPES", `invalid entry name: ${JSON.stringify(e.name.slice(0, 120))}`);
  }
  const seen = new Set<number>();
  const files = m.files.filter((f) => f.required && !seen.has(f.fileID) && seen.add(f.fileID)).map((f) => ({ projectId: f.projectID, fileId: f.fileID }));
  return { name: m.name, minecraftVersion: m.minecraft.version, loaderVersion: fab[1]!, files, overrides };
}

const SKIP_ROOT = /\.(jar|sh|bat|cmd|ps1|command|exe)$/i;
const SKIP_DIRS = ["libraries/", "versions/", ".fabric/"];
const SKIP_FILES = new Set(["eula.txt", "user_jvm_args.txt", "fabric-server-launcher.properties"]);

/** Server-pack: alle bestanden (één gemeenschappelijke bovenmap wordt weggehaald), behalve launchers en scripts. */
export function planServerPack(buf: Buffer): { files: Array<{ path: string; entry: ZipEntry }>; skipped: number } {
  const entries = zip(buf).filter((e) => !e.isDirectory);
  for (const e of entries) safeRelPath(e.name.replace(/\/$/, "")); // alles controleren vóór het uitpakken
  const tops = new Set(entries.map((e) => (e.name.includes("/") ? e.name.split("/")[0] : "")));
  const strip = tops.size === 1 && !tops.has("") ? `${[...tops][0]}/` : "";
  const files: Array<{ path: string; entry: ZipEntry }> = [];
  let skipped = 0;
  for (const e of entries) {
    const rel = e.name.slice(strip.length);
    const root = !rel.includes("/");
    if ((root && (SKIP_ROOT.test(rel) || SKIP_FILES.has(rel))) || SKIP_DIRS.some((d) => rel.startsWith(d))) {
      skipped++;
      continue;
    }
    files.push({ path: safeRelPath(rel), entry: e });
  }
  return { files, skipped };
}

/** Minecraft-versie uit de gameVersions van een CurseForge-bestand (bv. ["1.20.1", "Fabric"]). */
export const cfGameVersion = (gameVersions: string[]) => gameVersions.find((v) => /^\d+\.\d+(\.\d+)?$/.test(v)) ?? null;
