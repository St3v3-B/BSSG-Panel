import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { getDb, schema } from "./db";
import { CURSEFORGE_SETTING } from "./lib/curseforge";
import { resetVersionCache } from "./lib/mc-versions";
import { mockExternal, type Handler } from "./test/external-fake";
import { OWNER, useHarness, type TestUser } from "./test/harness";
import { buildZip } from "./test/zip-build";

const tpl = (n: string) => readFileSync(join(__dirname, "../../../templates/game", n), "utf8");
const h = useHarness({ templates: { "game/paper.yaml": tpl("paper.yaml"), "game/fabric.yaml": tpl("fabric.yaml") } });
const limits = { cpuPct: 100, ramMb: 1024, swapMb: 0, diskMb: 1024 };
const sha1 = (s: string | Buffer) => createHash("sha1").update(s).digest("hex");
// Nep-sleutel in het formaat van CurseForge (geen echte sleutel).
const KEY = "$2a$10$nepSleutelVoorTestsAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";

// ---- nep-CurseForge ----
const cdn: Record<string, string | Buffer> = {};
const file = (id: number, modId: number, fileName: string, content: string | Buffer, over: Record<string, unknown> = {}) => {
  const url = `https://edge.forgecdn.net/files/${Math.floor(id / 1000)}/${id % 1000}/${fileName}`;
  cdn[new URL(url).pathname] = content;
  return { id, modId, displayName: fileName.replace(/\.(jar|zip)$/, ""), fileName, releaseType: 1, fileDate: `2026-0${(id % 9) + 1}-01T00:00:00Z`, fileLength: content.length, downloadUrl: url, hashes: [{ value: sha1(content), algo: 1 }, { value: "x", algo: 2 }], gameVersions: ["1.21.5", "Fabric", "Server"], dependencies: [], ...over };
};
const mod = (id: number, name: string, classId = 6) => ({ id, name, slug: name.toLowerCase().replace(/\s+/g, "-"), summary: `${name} mod`, downloadCount: 1234.5, classId, logo: { url: "https://media.forgecdn.net/x.png" }, links: { websiteUrl: `https://www.curseforge.com/minecraft/mc-mods/${name.toLowerCase().replace(/\s+/g, "-")}` }, authors: [{ name: "Maker" }], allowModDistribution: true });

const MODS: Record<number, ReturnType<typeof mod>> = {
  100: mod(100, "Sodium Server"),
  101: mod(101, "Lib Core"),
  102: mod(102, "Locked Mod"),
  103: mod(103, "Client Zoom"),
  104: mod(104, "Shiny Textures", 12),
  200: mod(200, "Fabric Pack", 4471),
  201: mod(201, "Server Pack Pack", 4471),
  300: mod(300, "Bukkit Thing", 5),
};
let sodiumFiles: Array<ReturnType<typeof file>> = [];
const FILES: Record<number, ReturnType<typeof file>> = {};
const addFile = (f: ReturnType<typeof file>) => ((FILES[f.id] = f), f);

let extra: Handler = () => undefined;
const world: Handler = (url, init) => {
  const e = extra(url, init);
  if (e) return e;
  if (url.hostname === "edge.forgecdn.net") return cdn[url.pathname] !== undefined ? { body: cdn[url.pathname] as Buffer } : { status: 404 };
  if (url.hostname !== "api.curseforge.com") return undefined;
  const hdrs = new Headers(init?.headers);
  if (hdrs.get("x-api-key") !== KEY) return { status: 403, json: { error: "forbidden" } };
  const p = url.pathname;
  if (p === "/v1/games/432") return { json: { data: { id: 432, name: "Minecraft" } } };
  if (p === "/v1/mods/search") {
    const cls = Number(url.searchParams.get("classId"));
    return { json: { data: Object.values(MODS).filter((m) => m.classId === cls), pagination: { totalCount: 1 } } };
  }
  if (p === "/v1/mods/files" && init?.method === "POST") {
    const ids = (JSON.parse(String(init.body)) as { fileIds: number[] }).fileIds;
    return { json: { data: ids.map((i) => FILES[i]).filter(Boolean) } };
  }
  if (p === "/v1/mods" && init?.method === "POST") {
    const ids = (JSON.parse(String(init.body)) as { modIds: number[] }).modIds;
    return { json: { data: ids.map((i) => MODS[i]).filter(Boolean) } };
  }
  let m = /^\/v1\/mods\/(\d+)$/.exec(p);
  if (m) return MODS[Number(m[1])] ? { json: { data: MODS[Number(m[1])] } } : { status: 404 };
  m = /^\/v1\/mods\/(\d+)\/files$/.exec(p);
  if (m) {
    const id = Number(m[1]);
    if (id === 100) return { json: { data: sodiumFiles } };
    return { json: { data: Object.values(FILES).filter((f) => f.modId === id) } };
  }
  m = /^\/v1\/mods\/(\d+)\/files\/(\d+)$/.exec(p);
  if (m) return FILES[Number(m[2])] ? { json: { data: FILES[Number(m[2])] } } : { status: 404 };
  return undefined;
};

let ext: ReturnType<typeof mockExternal>;
let admin: TestUser, alice: TestUser, bob: TestUser;
let fab = "", paper = "";
const files = (uuid: string) => h.daemon.fs(uuid).files;
const create = async (name: string, owner: TestUser, slug: string, port: number) => {
  const a = await h.allocation(port);
  return (await admin.api.admin.servers.create({ name, ownerId: owner.id, nodeId: h.localNodeId, templateId: await h.templateId(slug), limits, allocationIds: [a], variables: { MINECRAFT_VERSION: "1.21.5" }, startOnInstall: false })).uuid;
};

beforeAll(async () => {
  ext = mockExternal(world);
  admin = await h.user({ discordId: OWNER, name: "eigenaar", admin: true, totp: true });
  alice = await h.user({ discordId: "290000000000000031", name: "alice" });
  bob = await h.user({ discordId: "290000000000000032", name: "bob" });
  fab = await create("Fab", alice, "fabric", 34400);
  paper = await create("Paper", alice, "paper", 34401);
}, 180_000);
afterAll(() => ext?.restore());
beforeEach(() => {
  resetVersionCache();
  extra = () => undefined;
  sodiumFiles = [addFile(file(5002, 100, "sodium-server-2.0.jar", "jar-sodium-2", { dependencies: [{ modId: 101, relationType: 3 }, { modId: 999, relationType: 2 }] })), addFile(file(5001, 100, "sodium-server-1.0.jar", "jar-sodium-1"))];
  addFile(file(6001, 101, "libcore-1.0.jar", "jar-lib"));
});

describe("CurseForge zonder sleutel", () => {
  it("staat uit: info zegt het, zoeken geeft CURSEFORGE_DISABLED", async () => {
    expect(await alice.api.content.info({ uuid: fab })).toMatchObject({ sources: ["modrinth", "curseforge"], curseforgeEnabled: false });
    await expect(alice.api.content.search({ uuid: fab, source: "curseforge", query: "x" })).rejects.toMatchObject({ code: "PRECONDITION_FAILED", message: "CURSEFORGE_DISABLED" });
    expect(await admin.api.admin.settings.curseforge()).toEqual({ keySet: false });
  });
});

describe("admin: sleutel instellen", () => {
  it("weigert een sleutel die CurseForge afwijst; alleen admins", async () => {
    await expect(admin.api.admin.settings.setCurseforge({ apiKey: "verkeerde-sleutel-1234567890" })).rejects.toMatchObject({ code: "BAD_REQUEST", message: "CURSEFORGE_KEY_INVALID" });
    await expect(alice.api.admin.settings.setCurseforge({ apiKey: KEY })).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(await admin.api.admin.settings.curseforge()).toEqual({ keySet: false });
  });

  it("slaat een geldige sleutel versleuteld op en geeft hem nooit terug", async () => {
    expect(await admin.api.admin.settings.setCurseforge({ apiKey: KEY })).toEqual({ keySet: true });
    const [row] = await getDb().select().from(schema.settings).where(eq(schema.settings.key, CURSEFORGE_SETTING));
    expect(JSON.stringify(row!.value)).not.toContain(KEY);
    expect(JSON.stringify(row!.value)).toContain("api_key_enc");
    expect(JSON.stringify(await admin.api.admin.settings.curseforge())).not.toContain(KEY);
    expect(await alice.api.content.info({ uuid: fab })).toMatchObject({ curseforgeEnabled: true });
  });
});

describe("CurseForge-mods", () => {
  it("zoeken filtert op klasse, versie en loader; sleutel alleen naar de API", async () => {
    const r = await alice.api.content.search({ uuid: fab, source: "curseforge", query: "sodium" });
    expect(r.hits[0]).toMatchObject({ source: "curseforge", projectId: "100", name: "Sodium Server", author: "Maker", downloads: 1235 });
    const call = ext.calls.filter((c) => c.url.includes("/v1/mods/search")).at(-1)!;
    const u = new URL(call.url);
    expect(u.searchParams.get("classId")).toBe("6");
    expect(u.searchParams.get("modLoaderType")).toBe("4");
    expect(u.searchParams.get("gameVersion")).toBe("1.21.5");
    expect(call.headers["x-api-key"]).toBe(KEY);
    const pl = await alice.api.content.search({ uuid: paper, source: "curseforge", query: "" });
    expect(pl.hits.map((x) => x.name)).toEqual(["Bukkit Thing"]);
    expect(new URL(ext.calls.filter((c) => c.url.includes("/v1/mods/search")).at(-1)!.url).searchParams.get("modLoaderType")).toBeNull();
  });

  it("installeert met verplichte afhankelijkheden (sha1-controle), zonder sleutel naar de CDN", async () => {
    const done = await alice.api.content.install({ uuid: fab, source: "curseforge", projectId: "100", withDependencies: true });
    expect(done.map((x) => x.filename).sort()).toEqual(["libcore-1.0.jar", "sodium-server-2.0.jar"]);
    expect(files(fab).get("/mods/sodium-server-2.0.jar")).toBe("jar-sodium-2");
    expect(files(fab).get("/mods/libcore-1.0.jar")).toBe("jar-lib");
    const cdnCalls = ext.calls.filter((c) => c.url.includes("forgecdn"));
    expect(cdnCalls.length).toBeGreaterThan(0);
    expect(cdnCalls.every((c) => !c.headers["x-api-key"])).toBe(true);
  });

  it("updatedetectie: nieuwere compatibele versie wordt gevonden en geïnstalleerd", async () => {
    const list = await alice.api.content.list({ uuid: fab });
    const row = list.find((x) => x.projectId === "100")!;
    expect(await alice.api.content.checkUpdates({ uuid: fab })).toEqual([]);
    sodiumFiles = [addFile(file(5003, 100, "sodium-server-3.0.jar", "jar-sodium-3")), ...sodiumFiles, addFile(file(5009, 100, "sodium-server-old-mc.jar", "jar-old", { gameVersions: ["1.20.1", "Fabric"], fileDate: "2027-01-01T00:00:00Z" }))];
    expect(await alice.api.content.checkUpdates({ uuid: fab })).toEqual([{ id: row.id, versionId: "5003", versionNumber: "sodium-server-3.0" }]);
    const upd = await alice.api.content.update({ uuid: fab, id: row.id });
    expect(upd).toMatchObject({ versionId: "5003", filename: "sodium-server-3.0.jar" });
    expect(files(fab).has("/mods/sodium-server-2.0.jar")).toBe(false);
  });

  it("hash klopt niet: niets geschreven", async () => {
    sodiumFiles = [addFile(file(5004, 100, "sodium-bad.jar", "jar-bad", { hashes: [{ value: sha1("iets anders"), algo: 1 }] }))];
    const r = await alice.api.content.list({ uuid: fab });
    await expect(alice.api.content.update({ uuid: fab, id: r.find((x) => x.projectId === "100")!.id })).rejects.toMatchObject({ code: "BAD_GATEWAY", message: expect.stringContaining("HASH_MISMATCH") });
    expect(files(fab).has("/mods/sodium-bad.jar")).toBe(false);
  });

  it("mod zonder API-download: EXTERNAL_DOWNLOAD_ONLY met de projectpagina", async () => {
    addFile(file(7001, 102, "locked-1.0.jar", "jar-locked", { downloadUrl: null }));
    await expect(alice.api.content.install({ uuid: fab, source: "curseforge", projectId: "102", withDependencies: false })).rejects.toMatchObject({
      code: "BAD_REQUEST",
      message: "EXTERNAL_DOWNLOAD_ONLY: https://www.curseforge.com/minecraft/mc-mods/locked-mod",
    });
  });

  it("andere gebruiker: FORBIDDEN", async () => {
    await expect(bob.api.content.search({ uuid: fab, source: "curseforge", query: "" })).rejects.toMatchObject({ code: "FORBIDDEN" });
  });
});

describe("CurseForge-modpacks", () => {
  const manifest = (files: Array<{ projectID: number; fileID: number; required?: boolean }>, loader = "fabric-0.16.14") =>
    JSON.stringify({ manifestType: "minecraftModpack", manifestVersion: 1, name: "Fabric Pack", version: "1.0", minecraft: { version: "1.21.5", modLoaders: [{ id: loader, primary: true }] }, files: files.map((f) => ({ required: true, ...f })), overrides: "overrides" });

  it("manifest: mods geïnstalleerd en geregistreerd, client-only en resource packs overgeslagen, niet-downloadbare gemeld", async () => {
    addFile(file(8001, 100, "sodium-pack.jar", "jar-sp"));
    addFile(file(8002, 102, "locked-2.0.jar", "jar-locked2", { downloadUrl: null }));
    addFile(file(8003, 103, "zoom.jar", "jar-zoom", { gameVersions: ["1.21.5", "Fabric", "Client"] }));
    addFile(file(8004, 104, "shiny.zip", "zip-shiny"));
    const zip = buildZip({ "manifest.json": manifest([{ projectID: 100, fileID: 8001 }, { projectID: 102, fileID: 8002 }, { projectID: 103, fileID: 8003 }, { projectID: 104, fileID: 8004 }, { projectID: 105, fileID: 8099 }]), "overrides/config/pack.toml": "x=1", "modlist.html": "<ul></ul>" });
    addFile(file(9001, 200, "fabric-pack-1.0.zip", zip));
    const r = await alice.api.content.importModpack({ uuid: fab, source: { type: "curseforge", projectId: "200" }, reinstall: false });
    expect(r).toMatchObject({ name: "Fabric Pack", minecraftVersion: "1.21.5", loaderVersion: "0.16.14", filesInstalled: 1, filesSkipped: 2, overridesApplied: 1, serverPack: false, reinstalled: false });
    expect(r.notDownloadable).toEqual([
      { name: "Locked Mod", filename: "locked-2.0.jar", path: "mods/locked-2.0.jar", url: "https://www.curseforge.com/minecraft/mc-mods/locked-mod/files/8002" },
      { name: "project 105", filename: null, path: "mods/", url: null },
    ]);
    expect(files(fab).get("/mods/sodium-pack.jar")).toBe("jar-sp");
    expect(files(fab).has("/mods/zoom.jar")).toBe(false);
    expect(files(fab).get("/config/pack.toml")).toBe("x=1");
    const [row] = await getDb().select().from(schema.serverContent).where(and(eq(schema.serverContent.source, "curseforge"), eq(schema.serverContent.filename, "sodium-pack.jar")));
    expect(row).toMatchObject({ projectId: "100", versionId: "8001" });
    const vars = await getDb().select().from(schema.serverVariables);
    expect(vars.some((v) => v.key === "LOADER_VERSION" && v.value === "0.16.14")).toBe(true);
  });

  it("server-pack heeft voorrang; launchers en scripts blijven weg", async () => {
    const serverZip = buildZip({ "SP/mods/a.jar": "jar-a", "SP/config/c.json": "{}", "SP/start.sh": "#!/bin/sh", "SP/fabric-server-launch.jar": "launcher", "SP/libraries/x.jar": "lib", "SP/server.properties": "motd=x" });
    addFile(file(9102, 201, "server-pack-1.0.zip", serverZip, { isServerPack: true }));
    addFile(file(9101, 201, "pack-1.0.zip", "unused", { serverPackFileId: 9102 }));
    const r = await alice.api.content.importModpack({ uuid: fab, source: { type: "curseforge", projectId: "201", fileId: "9101" }, reinstall: false });
    expect(r).toMatchObject({ serverPack: true, filesInstalled: 3, filesSkipped: 3, minecraftVersion: "1.21.5", notDownloadable: [] });
    expect(files(fab).get("/mods/a.jar")).toBe("jar-a");
    expect(files(fab).get("/server.properties")).toBe("motd=x");
    expect(files(fab).has("/start.sh")).toBe(false);
    expect(files(fab).has("/fabric-server-launch.jar")).toBe(false);
    expect(files(fab).has("/libraries/x.jar")).toBe(false);
  });

  it("weigert Forge-packs, paden buiten de server en niet-modpacks", async () => {
    addFile(file(9201, 200, "forge-pack.zip", buildZip({ "manifest.json": manifest([], "forge-47.1.0") }), { gameVersions: ["1.21.5", "Fabric"] }));
    await expect(alice.api.content.importModpack({ uuid: fab, source: { type: "curseforge", projectId: "200", fileId: "9201" }, reinstall: false })).rejects.toMatchObject({ message: expect.stringContaining("UNSUPPORTED_LOADER") });
    addFile(file(9202, 200, "evil.zip", buildZip({ "manifest.json": manifest([]), "overrides/../../etc/x": "boom" })));
    await expect(alice.api.content.importModpack({ uuid: fab, source: { type: "curseforge", projectId: "200", fileId: "9202" }, reinstall: false })).rejects.toMatchObject({ message: expect.stringContaining("PATH_ESCAPES") });
    await expect(alice.api.content.importModpack({ uuid: fab, source: { type: "curseforge", projectId: "100" }, reinstall: false })).rejects.toMatchObject({ message: expect.stringContaining("BAD_MODPACK") });
    await expect(alice.api.content.importModpack({ uuid: paper, source: { type: "curseforge", projectId: "200" }, reinstall: false })).rejects.toMatchObject({ message: "MODPACK_NOT_SUPPORTED" });
  });

  it("sleutel weg: CurseForge uit, updatecontrole slaat CurseForge-items over", async () => {
    expect(await admin.api.admin.settings.setCurseforge({ apiKey: null })).toEqual({ keySet: false });
    expect(await alice.api.content.checkUpdates({ uuid: fab })).toEqual([]);
    await expect(alice.api.content.importModpack({ uuid: fab, source: { type: "curseforge", projectId: "200" }, reinstall: false })).rejects.toMatchObject({ message: "CURSEFORGE_DISABLED" });
  });
});
