/**
 * content.*: plugins en mods (Modrinth/Hangar), modpacks (.mrpack) en de versiekiezer voor Minecraft-servers.
 * Downloads gebeuren hier in het panel (hash-controle, host-allowlist, groottelimiet); het bestand gaat
 * via de daemon-bestands-API naar `plugins/` of `mods/`. Niets wordt uitgevoerd.
 */
import { contentProfile, type VersionOptions, type ContentHit, type ContentInfo, type ContentKind, type ContentProfile, type ContentSource, type Implementation, type InstalledContent, type ModpackResult } from "@panel/api";
import { TRPCError } from "@trpc/server";
import { and, eq } from "drizzle-orm";
import { logActivity } from "../activity";
import { DaemonHttpError, call, daemonFor } from "../daemon";
import { getDb, schema } from "../db";
import { ExternalError, fetchBytes, fetchJson } from "../lib/http";
import { PACK_HOSTS, MrpackError, planPack } from "../lib/mrpack";
import { CF_CLASS, cfFile, cfFiles, cfFilesBulk, cfMod, cfModsBulk, cfPage, cfSha1, getCurseforgeKey, pickFile, type CfFile } from "../lib/curseforge";
import { cfGameVersion, planCfPack, planServerPack } from "../lib/cfpack";
import { DOWNLOAD_HOSTS, MAX_FILE_BYTES, downloadVerified, safeFilename, sourceClient, verifyHash, type FileTarget, type Filter } from "../lib/mc-sources";
import { fabricGameVersions, fabricLoaderVersions, fillBuilds, fillVersions, latestGameVersion } from "../lib/mc-versions";
import { isFullAdmin, requireServer, serverVariables, type ServerAccess } from "../servers-data";
import { setVariables } from "./network";

const ok = { ok: true as const };
type Ctx = Parameters<typeof requireServer>[0];
type Row = typeof schema.serverContent.$inferSelect;

const bad = (message: string, code: "BAD_REQUEST" | "NOT_FOUND" | "PRECONDITION_FAILED" | "CONFLICT" = "BAD_REQUEST") => new TRPCError({ code, message });

/** Fouten van externe bronnen (en het mrpack-lezen) naar tRPC-fouten met een stabiele code in de melding. */
async function ext<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (e) {
    if (e instanceof ExternalError) {
      const tag = ["NO_COMPATIBLE_VERSION", "INCOMPATIBLE_VERSION", "EXTERNAL_DOWNLOAD_ONLY"].find((x) => e.message.includes(x));
      // EXTERNAL_DOWNLOAD_ONLY houdt de projectpagina erachter (`EXTERNAL_DOWNLOAD_ONLY: https://…`).
      if (tag) throw new TRPCError({ code: "BAD_REQUEST", message: tag === "EXTERNAL_DOWNLOAD_ONLY" ? e.message.slice(e.message.indexOf(tag)) : tag });
      throw new TRPCError({ code: e.code === "EXTERNAL_TOO_LARGE" ? "PAYLOAD_TOO_LARGE" : "BAD_GATEWAY", message: e.message });
    }
    if (e instanceof MrpackError) throw new TRPCError({ code: "BAD_REQUEST", message: e.message });
    throw e;
  }
}

export interface Mc {
  a: ServerAccess;
  profile: ContentProfile;
  slug: string;
  filter: Filter;
  gameVersion: string | null;
}

async function mcFor(ctx: Ctx, uuid: string, perm: "files.read" | "files.write"): Promise<Mc> {
  return mcForAccess(await requireServer(ctx, uuid, perm, { mutates: perm === "files.write" }));
}

/** Plugin/mod-gegevens van een server waarvoor de rechten al gecontroleerd zijn. */
export async function mcForAccess(a: ServerAccess): Promise<Mc> {
  const slug = a.bundle.template.slug;
  const profile = contentProfile(slug);
  if (!profile || a.bundle.server.type !== "game") throw bad("CONTENT_NOT_SUPPORTED");
  const vars = await serverVariables(a.bundle.server.id);
  const def = a.bundle.template.variables.find((v) => v.key === profile.versionVar)?.default ?? "latest";
  let gameVersion: string | null = null;
  if (profile.versionVar === "MINECRAFT_VERSION") {
    const v = (vars[profile.versionVar] ?? def).trim();
    gameVersion = v && v !== "latest" ? v : await ext(() => latestGameVersion(slug));
  }
  return { a, profile, slug, gameVersion, filter: { loaders: profile.loaders, gameVersion, projectType: profile.kind, serverSide: profile.kind === "mod" } };
}

const toInstalled = (r: Row): InstalledContent => ({ id: r.id, source: r.source as InstalledContent["source"], projectId: r.projectId, name: r.name, versionId: r.versionId, versionNumber: r.versionNumber, filename: r.filename, kind: r.kind as ContentKind, installedAt: r.installedAt });

export async function rows(serverId: number): Promise<Row[]> {
  return getDb().select().from(schema.serverContent).where(eq(schema.serverContent.serverId, serverId)).orderBy(schema.serverContent.name);
}

async function rowFor(serverId: number, id: number): Promise<Row> {
  const [r] = await getDb().select().from(schema.serverContent).where(and(eq(schema.serverContent.serverId, serverId), eq(schema.serverContent.id, id)));
  if (!r) throw bad("CONTENT_NOT_FOUND", "NOT_FOUND");
  return r;
}

const dirOf = (m: Mc) => m.profile.directory;

/** Download, controleer, schrijf; verwijdert daarna een eerder bestand van hetzelfde project met andere naam. */
export async function place(m: Mc, t: FileTarget, source: Row["source"], previous: Row | null): Promise<Row> {
  const filename = safeFilename(t.filename);
  const data = await ext(() => downloadVerified(t));
  const d = daemonFor(m.a.bundle.node);
  const uuid = m.a.bundle.server.uuid;
  await call(() => d.writeFile(uuid, `${dirOf(m)}/${filename}`, data));
  if (previous && previous.filename !== filename) await call(() => d.deleteFiles(uuid, [`${dirOf(m)}/${previous.filename}`])).catch(() => {});
  const values = { serverId: m.a.bundle.server.id, source, projectId: t.projectId, name: t.name, versionId: t.versionId, versionNumber: t.versionNumber, filename, kind: m.profile.kind };
  const [row] = await getDb()
    .insert(schema.serverContent)
    .values(values)
    .onConflictDoUpdate({ target: [schema.serverContent.serverId, schema.serverContent.source, schema.serverContent.projectId], set: { name: values.name, versionId: values.versionId, versionNumber: values.versionNumber, filename, installedAt: new Date() } })
    .returning();
  return row!;
}

const log = (ctx: Ctx, m: Mc, action: string, metadata: Record<string, unknown>) => logActivity({ action, userId: ctx.session!.userId, serverId: m.a.bundle.server.id, metadata, ip: ctx.ip, ctx });

export const content: Implementation["content"] = {
  info: async ({ input, ctx }) => {
    const a = await requireServer(ctx, input.uuid, "files.read");
    const profile = a.bundle.server.type === "game" ? contentProfile(a.bundle.template.slug) : null;
    if (!profile) return { supported: false, kind: null, directory: null, loaders: [], sources: [], gameVersion: null, modpacks: false, curseforgeEnabled: false } satisfies ContentInfo;
    let gameVersion: string | null = null;
    if (profile.versionVar === "MINECRAFT_VERSION") {
      const vars = await serverVariables(a.bundle.server.id);
      const v = (vars[profile.versionVar] ?? a.bundle.template.variables.find((x) => x.key === profile.versionVar)?.default ?? "latest").trim();
      gameVersion = v && v !== "latest" ? v : await latestGameVersion(a.bundle.template.slug).catch(() => null);
    }
    const curseforgeEnabled = profile.sources.includes("curseforge") && !!(await getCurseforgeKey());
    return { supported: true, kind: profile.kind, directory: profile.directory, loaders: profile.loaders, sources: profile.sources, gameVersion, modpacks: profile.modpacks, curseforgeEnabled };
  },

  search: async ({ input, ctx }) => {
    const m = await mcFor(ctx, input.uuid, "files.read");
    if (!m.profile.sources.includes(input.source)) throw bad("SOURCE_NOT_SUPPORTED");
    if (input.modpacks && (!m.profile.modpacks || input.source === "hangar")) throw bad("MODPACK_NOT_SUPPORTED");
    return ext(() => sourceClient(input.source).search(m.filter, input.query.trim(), input.offset, input.modpacks));
  },

  resolve: async ({ input, ctx }) => {
    const m = await mcFor(ctx, input.uuid, "files.read");
    if (!m.profile.sources.includes(input.source)) throw bad("SOURCE_NOT_SUPPORTED");
    const client = sourceClient(input.source);
    return ext(async () => {
      const t = await client.target(input.projectId, m.filter, input.versionId);
      const installed = new Set((await rows(m.a.bundle.server.id)).filter((r) => r.source === input.source).map((r) => r.projectId));
      const hit: ContentHit = await client.hit(t.projectId);
      const dependencies = await Promise.all(
        t.dependencies.slice(0, 10).map(async (d) => ({ projectId: d.projectId, name: (await client.hit(d.projectId).catch(() => null))?.name ?? d.projectId, installed: installed.has(d.projectId) })),
      );
      return { hit, versionId: t.versionId, versionNumber: t.versionNumber, filename: t.filename, size: t.size, dependencies };
    });
  },

  install: async ({ input, ctx }) => {
    const m = await mcFor(ctx, input.uuid, "files.write");
    if (!m.profile.sources.includes(input.source)) throw bad("SOURCE_NOT_SUPPORTED");
    const done = await installProject(m, input.source, input.projectId, { versionId: input.versionId, withDependencies: input.withDependencies });
    await log(ctx, m, "server.content.install", { source: input.source, items: done.map((r) => ({ projectId: r.projectId, name: r.name, version: r.versionNumber, filename: r.filename })) });
    return done.map(toInstalled);
  },

  list: async ({ input, ctx }) => {
    const a = await requireServer(ctx, input.uuid, "files.read");
    return (await rows(a.bundle.server.id)).map(toInstalled);
  },

  checkUpdates: async ({ input, ctx }) => {
    const m = await mcFor(ctx, input.uuid, "files.read");
    const out: Array<{ id: number; versionId: string; versionNumber: string }> = [];
    const cfOn = !!(await getCurseforgeKey());
    // Zonder CurseForge-sleutel worden CurseForge-items niet gecontroleerd (geen fout, geen update).
    const all = (await rows(m.a.bundle.server.id)).filter((r) => cfOn || r.source !== "curseforge").slice(0, 60);
    await Promise.all(
      all.map(async (r) => {
        try {
          const t = await sourceClient(r.source as ContentSource).target(r.projectId, m.filter);
          if (t.versionId !== r.versionId) out.push({ id: r.id, versionId: t.versionId, versionNumber: t.versionNumber });
        } catch {
          /* project weg of tijdelijk onbereikbaar: geen update tonen */
        }
      }),
    );
    return out;
  },

  update: async ({ input, ctx }) => {
    const m = await mcFor(ctx, input.uuid, "files.write");
    const r = await rowFor(m.a.bundle.server.id, input.id);
    const t = await ext(() => sourceClient(r.source as ContentSource).target(r.projectId, m.filter));
    if (t.versionId === r.versionId) return toInstalled(r);
    const row = await place(m, t, r.source, r);
    await log(ctx, m, "server.content.update", { source: r.source, projectId: r.projectId, name: row.name, from: r.versionNumber, to: row.versionNumber });
    return toInstalled(row);
  },

  uninstall: async ({ input, ctx }) => {
    const m = await mcFor(ctx, input.uuid, "files.write");
    const r = await rowFor(m.a.bundle.server.id, input.id);
    try {
      await call(() => daemonFor(m.a.bundle.node).deleteFiles(m.a.bundle.server.uuid, [`${dirOf(m)}/${r.filename}`]));
    } catch (e) {
      if (!(e instanceof TRPCError) || e.code !== "NOT_FOUND") throw e;
    }
    await getDb().delete(schema.serverContent).where(eq(schema.serverContent.id, r.id));
    await log(ctx, m, "server.content.uninstall", { source: r.source, projectId: r.projectId, name: r.name, filename: r.filename });
    return ok;
  },

  importModpack: async ({ input, ctx }) => {
    const m = await mcFor(ctx, input.uuid, "files.write");
    if (!m.profile.modpacks) throw bad("MODPACK_NOT_SUPPORTED");
    // Eigenaar of admin: een modpack zet de versies en kan de installatie opnieuw draaien.
    await requireServer(ctx, input.uuid, "owner", { mutates: true });
    const d = daemonFor(m.a.bundle.node);
    const uuid = m.a.bundle.server.uuid;

    if (input.source.type === "curseforge") {
      const r = await importCurseforgePack(m, input.source.projectId, input.source.fileId);
      const vars: Record<string, string> = {};
      const known = new Set(m.a.bundle.template.variables.map((v) => v.key));
      if (known.has("MINECRAFT_VERSION") && r.minecraftVersion) vars.MINECRAFT_VERSION = r.minecraftVersion;
      if (known.has("LOADER_VERSION") && r.loaderVersion) vars.LOADER_VERSION = r.loaderVersion;
      for (const [k, v] of Object.entries(vars)) {
        const pat = m.a.bundle.template.variables.find((x) => x.key === k)?.pattern;
        if (pat && !new RegExp(pat).test(v)) throw bad(`UNSUPPORTED_PACK_VERSION: ${k}=${v}`, "PRECONDITION_FAILED");
      }
      if (Object.keys(vars).length) await setVariables(m.a.bundle, vars);
      let reinstalled = false;
      if (input.reinstall) {
        await call(() => d.reinstall(uuid));
        await getDb().update(schema.servers).set({ status: "installing" }).where(eq(schema.servers.id, m.a.bundle.server.id));
        reinstalled = true;
      }
      await log(ctx, m, "server.content.modpack", { source: "curseforge", name: r.name, minecraft: r.minecraftVersion, loader: r.loaderVersion, files: r.filesInstalled, overrides: r.overridesApplied, serverPack: r.serverPack, notDownloadable: r.notDownloadable.map((x) => x.name), reinstalled });
      return { ...r, minecraftVersion: r.minecraftVersion ?? "", reinstalled } satisfies ModpackResult;
    }

    let pack: Buffer;
    if (input.source.type === "file") {
      if (!/\.mrpack$/i.test(input.source.path)) throw bad("NOT_A_MRPACK");
      const path = input.source.path;
      try {
        pack = await d.readFileBytes(uuid, path);
      } catch (e) {
        if (e instanceof DaemonHttpError && e.status === 404) throw bad("FILE_NOT_FOUND", "NOT_FOUND");
        if (e instanceof DaemonHttpError && e.status === 413) throw new TRPCError({ code: "PAYLOAD_TOO_LARGE", message: "FILE_TOO_LARGE: pick the modpack through Modrinth instead" });
        throw await call(() => Promise.reject(e));
      }
    } else {
      const src = input.source;
      pack = await ext(async () => {
        const q = [`loaders=${encodeURIComponent('["fabric"]')}`].join("&");
        const pid = encodeURIComponent(src.projectId);
        type V = { id: string; project_id: string; files: Array<{ url: string; filename: string; primary: boolean; hashes: { sha512?: string }; size: number }> };
        const v = src.versionId
          ? await fetchJson<V>(`https://api.modrinth.com/v2/version/${encodeURIComponent(src.versionId)}`, { hosts: ["api.modrinth.com"] })
          : (await fetchJson<V[]>(`https://api.modrinth.com/v2/project/${pid}/version?${q}`, { hosts: ["api.modrinth.com"] }))[0];
        if (!v) throw new ExternalError("EXTERNAL_BAD_RESPONSE", "NO_COMPATIBLE_VERSION");
        const f = v.files.find((x) => x.primary) ?? v.files[0];
        if (!f || !f.hashes.sha512 || !/\.mrpack$/i.test(f.filename)) throw new ExternalError("EXTERNAL_BAD_RESPONSE", "NOT_A_MRPACK");
        const buf = await fetchBytes(f.url, { hosts: DOWNLOAD_HOSTS, maxBytes: 250 * 1024 * 1024, timeoutMs: 120_000 });
        verifyHash(buf, { algo: "sha512", hex: f.hashes.sha512 });
        return buf;
      });
    }

    const plan = await ext(async () => planPack(pack));

    // Serverbestanden: eerst alles valideren (hierboven), dan downloaden met hashcontrole.
    let installed = 0;
    const queue = [...plan.files];
    const worker = async () => {
      for (let f = queue.shift(); f; f = queue.shift()) {
        const url = f.urls.find((u) => {
          try {
            const h = new URL(u);
            return h.protocol === "https:" && (PACK_HOSTS as readonly string[]).includes(h.hostname);
          } catch {
            return false;
          }
        });
        if (!url) throw bad(`DOWNLOAD_HOST_NOT_ALLOWED: ${f.path}`);
        const data = await ext(async () => {
          const buf = await fetchBytes(url, { hosts: PACK_HOSTS, maxBytes: Math.min(MAX_FILE_BYTES, f.size + 1) });
          verifyHash(buf, { algo: "sha512", hex: f.sha512 });
          return buf;
        });
        await call(() => d.writeFile(uuid, `/${f.path}`, data));
        installed++;
      }
    };
    await Promise.all(Array.from({ length: 4 }, worker));

    let applied = 0;
    for (const o of plan.overrides) {
      await call(() => d.writeFile(uuid, `/${o.path}`, o.entry.read()));
      applied++;
    }

    // Versies van het pakket overnemen (alleen variabelen die de template kent).
    const known = new Set(m.a.bundle.template.variables.map((v) => v.key));
    const vars: Record<string, string> = {};
    if (known.has("MINECRAFT_VERSION")) vars.MINECRAFT_VERSION = plan.minecraftVersion;
    if (known.has("LOADER_VERSION")) vars.LOADER_VERSION = plan.loaderVersion;
    for (const [k, v] of Object.entries(vars)) {
      const pat = m.a.bundle.template.variables.find((x) => x.key === k)?.pattern;
      if (pat && !new RegExp(pat).test(v)) throw bad(`UNSUPPORTED_PACK_VERSION: ${k}=${v}`, "PRECONDITION_FAILED");
    }
    await setVariables(m.a.bundle, vars);
    let reinstalled = false;
    if (input.reinstall) {
      await call(() => d.reinstall(uuid));
      await getDb().update(schema.servers).set({ status: "installing" }).where(eq(schema.servers.id, m.a.bundle.server.id));
      reinstalled = true;
    }
    await log(ctx, m, "server.content.modpack", { name: plan.name, minecraft: plan.minecraftVersion, loader: plan.loaderVersion, files: installed, overrides: applied, reinstalled });
    return { name: plan.name, minecraftVersion: plan.minecraftVersion, loaderVersion: plan.loaderVersion, filesInstalled: installed, filesSkipped: plan.skipped, overridesApplied: applied, reinstalled, serverPack: false, notDownloadable: [] } satisfies ModpackResult;
  },

  versionOptions: async ({ input, ctx }) => {
    const a = await requireServer(ctx, input.uuid, "owner");
    return versionOptionsFor(a.bundle.template.slug, a.bundle.template.variables.map((v) => v.key), input.minecraftVersion);
  },

  templateVersions: async ({ input, ctx }) => {
    const [t] = await getDb().select().from(schema.templates).where(eq(schema.templates.id, input.templateId));
    if (!t) throw bad("TEMPLATE_NOT_FOUND", "NOT_FOUND");
    if (!isFullAdmin(ctx)) {
      const q = await ownQuota(ctx);
      if (q.templateIds && !q.templateIds.includes(t.id)) throw new TRPCError({ code: "FORBIDDEN", message: "TEMPLATE_NOT_ALLOWED" });
    }
    return versionOptionsFor(t.slug, t.variables.map((v) => v.key), input.minecraftVersion);
  },

  searchModpacks: async ({ input, ctx }) => {
    if (!isFullAdmin(ctx)) await ownQuota(ctx);
    const profile = contentProfile("fabric")!;
    const filter: Filter = { loaders: profile.loaders, gameVersion: null, projectType: profile.kind, serverSide: true };
    return ext(() => sourceClient(input.source).search(filter, input.query.trim(), input.offset, true));
  },
};

/** Wie geen volledige admin is moet een quotum hebben om de wizard te gebruiken. */
async function ownQuota(ctx: Ctx) {
  const [q] = await getDb().select().from(schema.userQuotas).where(eq(schema.userQuotas.userId, ctx.session!.userId));
  if (!q) throw new TRPCError({ code: "FORBIDDEN", message: "NO_QUOTA" });
  return q;
}

/** Versiekiezer voor een template (slug + bekende variabelen); gedeeld door `versionOptions` en `templateVersions`. */
export async function versionOptionsFor(slug: string, keys: string[], minecraftVersion: string | undefined): Promise<VersionOptions> {
  const has = (k: string) => keys.includes(k);
  const none = { variables: { version: null, build: null, loader: null }, versions: [], builds: [], loaderVersions: [] };
  if (slug === "paper" || slug === "folia" || slug === "velocity") {
    const versionVar = slug === "velocity" ? "VELOCITY_VERSION" : "MINECRAFT_VERSION";
    const versions = await ext(() => fillVersions(slug));
    const builds = minecraftVersion && minecraftVersion !== "latest" ? await ext(() => fillBuilds(slug, minecraftVersion)) : [];
    return { variables: { version: has(versionVar) ? versionVar : null, build: has("BUILD") ? "BUILD" : null, loader: null }, versions, builds, loaderVersions: [] };
  }
  if (slug === "fabric") {
    const [versions, loaderVersions] = await ext(() => Promise.all([fabricGameVersions(), fabricLoaderVersions()]));
    return { variables: { version: has("MINECRAFT_VERSION") ? "MINECRAFT_VERSION" : null, build: null, loader: has("LOADER_VERSION") ? "LOADER_VERSION" : null }, versions, builds: [], loaderVersions };
  }
  return none;
}

/**
 * Installeert een project (en met `withDependencies` de verplichte afhankelijkheden, tot 3 niveaus diep en 10 per
 * niveau) via de bron. Geeft de nieuw geplaatste of bijgewerkte rijen terug. Rechten zijn al gecontroleerd.
 */
export async function installProject(m: Mc, source: ContentSource, projectId: string, o: { versionId?: string; withDependencies?: boolean } = {}): Promise<Row[]> {
  const client = sourceClient(source);
  const have = new Map((await rows(m.a.bundle.server.id)).filter((r) => r.source === source).map((r) => [r.projectId, r]));
  const done: Row[] = [];
  const visit = async (pid: string, versionId: string | undefined, depth: number) => {
    const t = await ext(() => client.target(pid, m.filter, versionId));
    const existing = have.get(t.projectId) ?? null;
    if (existing && depth > 0) return; // afhankelijkheid staat er al
    if (o.withDependencies && depth < 3) {
      for (const d of t.dependencies.slice(0, 10)) if (!have.has(d.projectId) && !done.some((r) => r.projectId === d.projectId)) await visit(d.projectId, undefined, depth + 1);
    }
    const row = await place(m, t, source, existing);
    have.set(row.projectId, row);
    done.push(row);
  };
  await visit(projectId, o.versionId, 0);
  return done;
}

const CF_PACK_MAX = 250 * 1024 * 1024;

async function cfDownload(f: CfFile, maxBytes: number): Promise<Buffer> {
  const buf = await fetchBytes(f.downloadUrl!, { hosts: DOWNLOAD_HOSTS, maxBytes, timeoutMs: 120_000 });
  verifyHash(buf, { algo: "sha1", hex: cfSha1(f) });
  return buf;
}

/**
 * CurseForge-modpack (Fabric) op de server zetten. Met een server-pack: dat uitpakken (zonder launchers/scripts).
 * Anders: mods uit manifest.json (sha1-gecontroleerd, client-only overgeslagen) plus overrides. Mods die de auteur
 * niet via de API vrijgeeft komen in `notDownloadable` (met pad en pagina), nooit stil overgeslagen.
 * Geïnstalleerde mods worden als CurseForge-items geregistreerd, zodat de update-controle ze ziet.
 */
async function importCurseforgePack(m: Mc, projectId: string, fileId: string | undefined): Promise<Omit<ModpackResult, "reinstalled" | "minecraftVersion"> & { minecraftVersion: string | null }> {
  const d = daemonFor(m.a.bundle.node);
  const uuid = m.a.bundle.server.uuid;
  return ext(async () => {
    const mod = await cfMod(projectId);
    if (mod.classId != null && mod.classId !== CF_CLASS.modpack) throw new MrpackError("BAD_MODPACK", "this CurseForge project is not a modpack");
    const file = fileId ? await cfFile(projectId, fileId) : pickFile(await cfFiles(projectId, m.filter, { modpack: true }));
    if (!file || file.modId !== mod.id) throw new ExternalError("EXTERNAL_BAD_RESPONSE", "NO_COMPATIBLE_VERSION");
    if (!file.gameVersions.some((v) => v.toLowerCase() === "fabric")) throw new MrpackError("UNSUPPORTED_LOADER", `only Fabric packs can be imported (pack: ${file.gameVersions.join(", ").slice(0, 100)})`);

    // 1. Server-pack van de auteur, als die er is en te downloaden valt.
    const server = file.serverPackFileId ? await cfFile(projectId, String(file.serverPackFileId)).catch(() => null) : null;
    if (server?.downloadUrl) {
      const plan = planServerPack(await cfDownload(server, CF_PACK_MAX));
      for (const f of plan.files) await call(() => d.writeFile(uuid, `/${f.path}`, f.entry.read()));
      return { name: mod.name, minecraftVersion: cfGameVersion(file.gameVersions), loaderVersion: null, filesInstalled: plan.files.length, filesSkipped: plan.skipped, overridesApplied: 0, serverPack: true, notDownloadable: [] };
    }

    // 2. Het pakket zelf: manifest + overrides.
    if (!file.downloadUrl) throw new ExternalError("EXTERNAL_BAD_RESPONSE", `EXTERNAL_DOWNLOAD_ONLY: ${cfPage(mod)}`);
    const plan = planCfPack(await cfDownload(file, CF_PACK_MAX));
    const infos = plan.files.length ? await cfFilesBulk(plan.files.map((f) => f.fileId)) : [];
    const mods = new Map((infos.length ? await cfModsBulk([...new Set(infos.map((f) => f.modId))]) : []).map((x) => [x.id, x]));
    const byId = new Map(infos.map((f) => [f.id, f]));
    const notDownloadable: ModpackResult["notDownloadable"] = [];
    const todo: CfFile[] = [];
    let skipped = 0;
    for (const want of plan.files) {
      const f = byId.get(want.fileId);
      const p = mods.get(want.projectId);
      if (!f) {
        notDownloadable.push({ name: p?.name ?? `project ${want.projectId}`, filename: null, path: "mods/", url: p ? cfPage(p) : null });
        continue;
      }
      // Alleen mods; resource packs, shaders en mods die alleen "Client" melden zijn voor de client.
      const cls = p?.classId ?? CF_CLASS.mod;
      const gv = f.gameVersions.map((x) => x.toLowerCase());
      if (cls !== CF_CLASS.mod || (gv.includes("client") && !gv.includes("server"))) {
        skipped++;
        continue;
      }
      if (!f.downloadUrl) {
        notDownloadable.push({ name: p?.name ?? f.displayName, filename: f.fileName, path: `mods/${f.fileName}`, url: p ? `${cfPage(p)}/files/${f.id}` : null });
        continue;
      }
      todo.push(f);
    }
    let installed = 0;
    const queue = [...todo];
    const worker = async () => {
      for (let f = queue.shift(); f; f = queue.shift()) {
        const name = safeFilename(f.fileName);
        const data = await cfDownload(f, Math.min(MAX_FILE_BYTES, f.fileLength + 1));
        await call(() => d.writeFile(uuid, `/mods/${name}`, data));
        const p = mods.get(f.modId);
        const version = f.displayName || name;
        await getDb()
          .insert(schema.serverContent)
          .values({ serverId: m.a.bundle.server.id, source: "curseforge", projectId: String(f.modId), name: p?.name ?? f.displayName, versionId: String(f.id), versionNumber: version, filename: name, kind: "mod" })
          .onConflictDoUpdate({ target: [schema.serverContent.serverId, schema.serverContent.source, schema.serverContent.projectId], set: { versionId: String(f.id), versionNumber: version, filename: name, installedAt: new Date() } });
        installed++;
      }
    };
    await Promise.all(Array.from({ length: 4 }, worker));
    let applied = 0;
    for (const o of plan.overrides) {
      await call(() => d.writeFile(uuid, `/${o.path}`, o.entry.read()));
      applied++;
    }
    return { name: plan.name, minecraftVersion: plan.minecraftVersion, loaderVersion: plan.loaderVersion, filesInstalled: installed, filesSkipped: skipped, overridesApplied: applied, serverPack: false, notDownloadable };
  });
}
