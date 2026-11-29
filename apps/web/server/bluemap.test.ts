import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { BLUEMAP_PORT } from "@panel/api";
import { getDb, schema } from "./db";
import { resetVersionCache } from "./lib/mc-versions";
import { mockExternal, type Handler } from "./test/external-fake";
import { OWNER, useHarness, type TestUser } from "./test/harness";

const tpl = (n: string) => readFileSync(join(__dirname, "../../../templates/game", n), "utf8");
const h = useHarness({ templates: { "game/paper.yaml": tpl("paper.yaml"), "game/fabric.yaml": tpl("fabric.yaml"), "game/velocity.yaml": tpl("velocity.yaml") } });
const limits = { cpuPct: 100, ramMb: 1024, swapMb: 0, diskMb: 1024 };
const sha512 = (s: string) => createHash("sha512").update(s).digest("hex");

const ver = (id: string, project: string, loaders: string[], filename: string, content: string, deps: string[] = []) => ({
  id, project_id: project, version_number: "5.4", version_type: "release", loaders, game_versions: ["1.21.5"],
  files: [{ primary: true, filename, size: content.length, url: `https://cdn.modrinth.com/data/${project}/versions/${id}/${filename}`, hashes: { sha512: sha512(content) } }],
  dependencies: deps.map((d) => ({ project_id: d, version_id: null, dependency_type: "required" })),
});
const jars: Record<string, string> = { "BMAP/bm-p/BlueMap-5.4-paper.jar": "jar-bm-paper", "BMAP/bm-f/BlueMap-5.4-fabric.jar": "jar-bm-fabric", "FAPI/fa1/fabric-api-0.120.jar": "jar-fapi" };
const world: Handler = (url) => {
  const p = url.pathname;
  if (url.hostname === "cdn.modrinth.com") {
    const k = p.replace("/data/", "").replace("/versions/", "/");
    return jars[k] ? { body: jars[k] } : { status: 404 };
  }
  if (url.hostname === "api.modrinth.com") {
    if (p === "/v2/project/bluemap" || p === "/v2/project/BMAP") return { json: { id: "BMAP", slug: "bluemap", title: "BlueMap", description: "3D map", downloads: 1, icon_url: null } };
    if (p === "/v2/project/FAPI") return { json: { id: "FAPI", slug: "fabric-api", title: "Fabric API", description: "api", downloads: 1, icon_url: null } };
    if (p === "/v2/project/bluemap/version") {
      const loaders = JSON.parse(url.searchParams.get("loaders") ?? "[]") as string[];
      return { json: loaders.includes("fabric") ? [ver("bm-f", "BMAP", ["fabric"], "BlueMap-5.4-fabric.jar", "jar-bm-fabric", ["FAPI"])] : [ver("bm-p", "BMAP", ["paper", "spigot"], "BlueMap-5.4-paper.jar", "jar-bm-paper")] };
    }
    if (p === "/v2/project/FAPI/version") return { json: [ver("fa1", "FAPI", ["fabric"], "fabric-api-0.120.jar", "jar-fapi")] };
  }
  if (url.hostname === "fill.papermc.io") return { json: { versions: [{ version: { id: "1.21.5" } }] } };
  if (url.hostname === "meta.fabricmc.net") return { json: [{ version: "1.21.5", stable: true }] };
  return undefined;
};

let ext: ReturnType<typeof mockExternal>;
let admin: TestUser, alice: TestUser, bob: TestUser, sub: TestUser;
let paper = "", fab = "", vel = "";
const files = (uuid: string) => h.daemon.fs(uuid).files;
const create = async (name: string, owner: TestUser, slug: string, port: number) => {
  const a = await h.allocation(port);
  return (await admin.api.admin.servers.create({ name, ownerId: owner.id, nodeId: h.localNodeId, templateId: await h.templateId(slug), limits, allocationIds: [a], variables: slug === "velocity" ? {} : { MINECRAFT_VERSION: "1.21.5" }, startOnInstall: false })).uuid;
};

beforeAll(async () => {
  ext = mockExternal(world);
  resetVersionCache();
  admin = await h.user({ discordId: OWNER, name: "eigenaar", admin: true, totp: true });
  alice = await h.user({ discordId: "290000000000000051", name: "alice" });
  bob = await h.user({ discordId: "290000000000000052", name: "bob" });
  sub = await h.user({ discordId: "290000000000000053", name: "sub" });
  paper = await create("Paper", alice, "paper", 34600);
  fab = await create("Fab", alice, "fabric", 34601);
  vel = await create("Vel", alice, "velocity", 34602);
  await alice.api.subusers.invite({ uuid: paper, who: sub.discordId, permissions: ["files.read", "files.write", "domain.manage"] });
}, 180_000);
afterAll(() => ext?.restore());

describe("bluemap.*", () => {
  it("zonder toestemming voor domeinen: niet beschikbaar; andere templates: niet ondersteund", async () => {
    expect(await alice.api.bluemap.status({ uuid: paper })).toMatchObject({ supported: false, reason: "DOMAINS_NOT_ALLOWED", enabled: false, port: BLUEMAP_PORT });
    await expect(alice.api.bluemap.enable({ uuid: paper, hostname: "map.alice.test", acceptDownload: true })).rejects.toMatchObject({ code: "FORBIDDEN", message: "DOMAINS_NOT_ALLOWED" });
    expect(await alice.api.bluemap.status({ uuid: vel })).toMatchObject({ supported: false, reason: "NOT_SUPPORTED" });
    await expect(alice.api.bluemap.enable({ uuid: vel, hostname: "map.vel.test", acceptDownload: true })).rejects.toMatchObject({ message: "BLUEMAP_NOT_SUPPORTED" });
  });

  it("rechten: alleen eigenaar of admin, en toestemming voor de download is verplicht", async () => {
    await admin.api.admin.servers.setDomainsAllowed({ uuid: paper, allowed: true });
    await admin.api.admin.servers.setDomainsAllowed({ uuid: fab, allowed: true });
    await expect(bob.api.bluemap.enable({ uuid: paper, hostname: "map.bob.test", acceptDownload: true })).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(sub.api.bluemap.enable({ uuid: paper, hostname: "map.sub.test", acceptDownload: true })).rejects.toMatchObject({ code: "FORBIDDEN", message: "OWNER_ONLY" });
    await expect(bob.api.bluemap.status({ uuid: paper })).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(alice.api.bluemap.enable({ uuid: paper, hostname: "map.alice.test", acceptDownload: false as true })).rejects.toMatchObject({ code: "BAD_REQUEST" });
  });

  it("Paper: plugin, config en een alleen-lezen route naar de interne poort", async () => {
    const st = await admin.api.bluemap.enable({ uuid: paper, hostname: "map.alice.test", acceptDownload: true });
    expect(st).toMatchObject({ supported: true, enabled: true, version: "5.4", url: "https://map.alice.test/", domain: { hostname: "map.alice.test", protocol: "http", targetPort: BLUEMAP_PORT, readOnly: true } });
    expect(files(paper).get("/plugins/BlueMap-5.4-paper.jar")).toBe("jar-bm-paper");
    expect(files(paper).get("/plugins/BlueMap/core.conf")).toMatch(/^accept-download: true$/m);
    expect(files(paper).get("/plugins/BlueMap/webserver.conf")).toContain(`port: ${BLUEMAP_PORT}`);
    expect(h.daemon.routes.get("map.alice.test")).toMatchObject({ server_uuid: paper, port: BLUEMAP_PORT, read_only: true, redirect_to: null });
    // Zichtbaar in Plugins en Domeinen; geen extra allocation/poort gepubliceerd.
    expect((await alice.api.content.list({ uuid: paper })).map((x) => x.name)).toContain("BlueMap");
    expect((await alice.api.domains.list({ uuid: paper })).find((d) => d.hostname === "map.alice.test")).toMatchObject({ readOnly: true });
    expect(h.daemon.servers.get(paper)!.spec.allocations.map((a) => a.port)).not.toContain(BLUEMAP_PORT);
    expect(await sub.api.bluemap.status({ uuid: paper })).toMatchObject({ enabled: true });
  });

  it("opnieuw aanzetten houdt eigen core.conf maar zet accept-download aan; een ander domein vervangt het oude", async () => {
    h.daemon.fs(paper).files.set("/plugins/BlueMap/core.conf", "accept-download: false\nrender-thread-count: 4\n");
    const st = await admin.api.bluemap.enable({ uuid: paper, hostname: "kaart.alice.test", acceptDownload: true });
    expect(files(paper).get("/plugins/BlueMap/core.conf")).toBe("accept-download: true\nrender-thread-count: 4\n");
    expect(st.domain?.hostname).toBe("kaart.alice.test");
    expect(h.daemon.routes.has("map.alice.test")).toBe(false);
    expect(h.daemon.routes.get("kaart.alice.test")).toMatchObject({ read_only: true });
    expect((await alice.api.domains.list({ uuid: paper })).map((d) => d.hostname)).toEqual(["kaart.alice.test"]);
  });

  it("bezet domein: CONFLICT en niets geïnstalleerd", async () => {
    await expect(admin.api.bluemap.enable({ uuid: fab, hostname: "kaart.alice.test", acceptDownload: true })).rejects.toMatchObject({ code: "CONFLICT", message: "DOMAIN_TAKEN" });
    expect([...files(fab).keys()].some((k) => k.includes("BlueMap"))).toBe(false);
  });

  it("Fabric: mod plus Fabric API, config onder config/bluemap", async () => {
    const st = await admin.api.bluemap.enable({ uuid: fab, hostname: "map.fab.test", acceptDownload: true, restart: true });
    expect(st).toMatchObject({ enabled: true, version: "5.4" });
    expect(files(fab).get("/mods/BlueMap-5.4-fabric.jar")).toBe("jar-bm-fabric");
    expect(files(fab).get("/mods/fabric-api-0.120.jar")).toBe("jar-fapi");
    expect(files(fab).get("/config/bluemap/webserver.conf")).toContain(`port: ${BLUEMAP_PORT}`);
  });

  it("uitzetten: jar, domein, route en (optioneel) data weg", async () => {
    const st = await alice.api.bluemap.disable({ uuid: paper, removeData: true });
    expect(st).toMatchObject({ enabled: false, domain: null, url: null, version: null });
    expect(files(paper).has("/plugins/BlueMap-5.4-paper.jar")).toBe(false);
    // De nep-daemon verwijdert niet recursief: controleer de gevraagde paden.
    const deleted = h.daemon.requests.filter((r) => r.method === "POST" && r.path === `/api/servers/${paper}/files/delete`).flatMap((r) => (r.body as { paths: string[] }).paths);
    expect(deleted).toEqual(expect.arrayContaining(["/plugins/BlueMap-5.4-paper.jar", "/bluemap", "/plugins/BlueMap"]));
    expect(h.daemon.routes.has("kaart.alice.test")).toBe(false);
    expect(await alice.api.domains.list({ uuid: paper })).toEqual([]);
    expect((await alice.api.content.list({ uuid: paper })).map((x) => x.name)).not.toContain("BlueMap");
    expect(await getDb().select().from(schema.serverBluemap)).toHaveLength(1); // alleen Fabric nog
    // Fabric zonder removeData: config blijft, Fabric API blijft.
    await alice.api.bluemap.disable({ uuid: fab });
    expect(files(fab).has("/config/bluemap/webserver.conf")).toBe(true);
    expect(files(fab).has("/mods/fabric-api-0.120.jar")).toBe(true);
    expect(files(fab).has("/mods/BlueMap-5.4-fabric.jar")).toBe(false);
  });
});
