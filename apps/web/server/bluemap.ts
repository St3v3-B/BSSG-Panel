/**
 * BlueMap (3D-kaart in de browser) met één klik op Paper/Folia/Fabric. Procedures: `bluemap.*`.
 *
 * - De jar komt van Modrinth via de gewone plugin/mod-route (installProject: hash-controle, host-allowlist, op
 *   Fabric met Fabric API als verplichte afhankelijkheid) en staat daarna ook in de Plugins/Mods-lijst (updates).
 * - De webserver van BlueMap luistert in de container op BLUEMAP_PORT; die poort wordt nooit gepubliceerd. Caddy
 *   bereikt hem via het eigen netwerk `panel-site-<uuid>` (de daemon koppelt dat bij een game-route).
 * - Bereikbaar via een eigen (sub)domein: een gewoon HTTP-domein van de server (zelfde regels: admin moet domeinen
 *   toestaan, TXT-verificatie, SSL), maar `readOnly`: Caddy laat alleen GET/HEAD door. BlueMap zelf heeft geen
 *   schrijfbare web-endpoints; zo blijft dat ook zo als een latere versie of een add-on er een toevoegt.
 * - `accept-download` (Mojang-clientbestanden voor het renderen) zet het panel alleen met expliciete toestemming.
 */
import { BLUEMAP_PORT, type BlueMapStatus, type Implementation } from "@panel/api";
import { TRPCError } from "@trpc/server";
import { and, eq } from "drizzle-orm";
import { logActivity } from "./activity";
import { DaemonHttpError, call, daemonFor, toTrpcError } from "./daemon";
import { getDb, schema } from "./db";
import { domainsChanged } from "./relay";
import { addDomain, routeFor, routeHost, toDomain } from "./routers/domains";
import { installProject, mcForAccess } from "./routers/content";
import { requireServer, type ServerAccess, type ServerBundle } from "./servers-data";
import type { SslStatus } from "@panel/api";

/** Modrinth-slug van BlueMap (de API accepteert slug of id). */
export const BLUEMAP_PROJECT = "bluemap";
const NAME_RE = /^bluemap\b/i;

type Platform = { kind: "plugin" | "mod"; config: string };
export function bluemapPlatform(slug: string): Platform | null {
  if (slug === "paper" || slug === "folia") return { kind: "plugin", config: "/plugins/BlueMap" };
  if (slug === "fabric") return { kind: "mod", config: "/config/bluemap" };
  return null;
}

/** core.conf: alleen de sleutels die het panel nodig heeft; BlueMap vult de rest bij de eerste start niet aan, maar gebruikt standaardwaarden. */
export const coreConf = () => `# Written by the panel (BlueMap). You can change these; the panel only touches accept-download.
# accept-download: you agreed in the panel that BlueMap downloads the Minecraft client resources (Mojang EULA).
accept-download: true
data: "bluemap"
# One render thread keeps the server responsive; raise it if the server has spare CPU.
render-thread-count: 1
scan-for-mod-resources: true
metrics: false
`;

/** webserver.conf: beheerd door het panel (poort in de container, niet gepubliceerd). */
export const webserverConf = () => `# Written by the panel (BlueMap). Overwritten when BlueMap is switched on again.
# The port is only reachable inside the server's own Docker network; Caddy serves it on the map domain (GET/HEAD only).
enabled: true
webroot: "bluemap/web"
port: ${BLUEMAP_PORT}
log: {
  file: "bluemap/logs/webserver.log"
  format: "%1$s \\"%3$s %4$s %5$s\\" %6$s %7$s"
}
`;

const bad = (message: string, code: "BAD_REQUEST" | "FORBIDDEN" | "CONFLICT" = "BAD_REQUEST") => new TRPCError({ code, message });

function reasonOf(b: ServerBundle): BlueMapStatus["reason"] {
  if (b.server.type !== "game" || !bluemapPlatform(b.template.slug)) return "NOT_SUPPORTED";
  if (!b.node.supportsDomains) return "NODE_HAS_NO_DOMAINS";
  if (!b.server.domainsAllowed) return "DOMAINS_NOT_ALLOWED";
  return null;
}

async function jarRow(serverId: number) {
  const rows = await getDb().select().from(schema.serverContent).where(and(eq(schema.serverContent.serverId, serverId), eq(schema.serverContent.source, "modrinth")));
  return rows.find((r) => NAME_RE.test(r.name) || NAME_RE.test(r.filename)) ?? null;
}

export async function bluemapStatus(b: ServerBundle): Promise<BlueMapStatus> {
  const reason = reasonOf(b);
  const [row] = await getDb().select().from(schema.serverBluemap).where(eq(schema.serverBluemap.serverId, b.server.id));
  const [d] = row?.domainId ? await getDb().select().from(schema.domains).where(eq(schema.domains.id, row.domainId)) : [];
  const jar = row ? await jarRow(b.server.id) : null;
  return {
    supported: reason === null,
    reason,
    enabled: !!row,
    version: jar?.versionNumber ?? null,
    domain: d ? toDomain(d, b.server.uuid, b.server.ownerId) : null,
    url: d?.verifiedAt ? `https://${d.hostname}/` : null,
    port: BLUEMAP_PORT,
  };
}

async function exists(b: ServerBundle, path: string): Promise<string | null> {
  try {
    return await daemonFor(b.node).readFile(b.server.uuid, path);
  } catch (e) {
    if (e instanceof DaemonHttpError && e.status === 404) return null;
    throw toTrpcError(e);
  }
}

async function writeConfigs(b: ServerBundle, p: Platform) {
  const d = daemonFor(b.node);
  const core = await exists(b, `${p.config}/core.conf`);
  const next = core === null ? coreConf() : /^\s*accept-download\s*:/m.test(core) ? core.replace(/^(\s*accept-download\s*:\s*)\S+/m, "$1true") : `accept-download: true\n${core}`;
  if (next !== core) await call(() => d.writeFile(b.server.uuid, `${p.config}/core.conf`, Buffer.from(next)));
  await call(() => d.writeFile(b.server.uuid, `${p.config}/webserver.conf`, Buffer.from(webserverConf())));
}

/** Haalt een domein weg (route bij de daemon als hij geverifieerd was, dan de rij). */
async function dropDomain(b: ServerBundle, id: number) {
  const [d] = await getDb().select().from(schema.domains).where(and(eq(schema.domains.id, id), eq(schema.domains.serverId, b.server.id)));
  if (!d) return;
  if (d.verifiedAt) {
    try {
      await daemonFor(b.node).deleteRoute(routeHost(d));
    } catch (e) {
      if (!(e instanceof DaemonHttpError && e.status === 404)) throw toTrpcError(e);
    }
  }
  await getDb().delete(schema.domains).where(eq(schema.domains.id, d.id));
  if (d.verifiedAt) await domainsChanged(b.node);
}

/** Bestaand HTTP-domein van deze server op dezelfde naam: omzetten naar de kaart (poort + alleen-lezen). */
async function adoptDomain(a: ServerAccess, hostname: string) {
  const b = a.bundle;
  const [d] = await getDb().select().from(schema.domains).where(and(eq(schema.domains.serverId, b.server.id), eq(schema.domains.hostname, hostname)));
  if (!d) return null;
  if (d.protocol === "minecraft" || d.wildcard || d.redirectTo) throw bad("DOMAIN_TAKEN", "CONFLICT");
  const next = { ...d, targetPort: BLUEMAP_PORT, readOnly: true };
  const res = d.verifiedAt ? await call(async () => daemonFor(b.node).putRoute(await routeFor(next, b.server.uuid))) : null;
  const [row] = await getDb()
    .update(schema.domains)
    .set({ targetPort: BLUEMAP_PORT, readOnly: true, ...(res?.ssl_status ? { sslStatus: res.ssl_status as SslStatus } : {}) })
    .where(eq(schema.domains.id, d.id))
    .returning();
  return row!;
}

async function isRunning(b: ServerBundle): Promise<boolean> {
  try {
    const st = await daemonFor(b.node).getServer(b.server.uuid, 2000);
    return st.state === "online" || st.state === "starting";
  } catch {
    return false;
  }
}

export const bluemap: Implementation["bluemap"] = {
  status: async ({ input, ctx }) => bluemapStatus((await requireServer(ctx, input.uuid, "any")).bundle),

  enable: async ({ input, ctx }) => {
    const a = await requireServer(ctx, input.uuid, "owner", { mutates: true });
    const b = a.bundle;
    const reason = reasonOf(b);
    if (reason === "NOT_SUPPORTED") throw bad("BLUEMAP_NOT_SUPPORTED");
    if (reason) throw bad(reason, "FORBIDDEN");
    const p = bluemapPlatform(b.template.slug)!;
    const hostname = input.hostname.toLowerCase();
    if (hostname.startsWith("*.")) throw bad("BLUEMAP_NO_WILDCARD");
    const db = getDb();
    const [prev] = await db.select().from(schema.serverBluemap).where(eq(schema.serverBluemap.serverId, b.server.id));

    // 1. Domein (valideert verificatie en bezette namen vóór er iets gedownload wordt).
    const adopted = await adoptDomain(a, hostname);
    const domain = adopted ?? (await getDb().select().from(schema.domains).where(eq(schema.domains.id, (await addDomain(ctx, a, { uuid: b.server.uuid, hostname, protocol: "http", targetPort: BLUEMAP_PORT, redirectTo: null, wildcard: false, dnsProviderId: null }, { readOnly: true })).id)))[0]!;
    const created = !adopted;

    // 2. BlueMap (+ Fabric API op Fabric) en de configuratie.
    let version: string;
    try {
      const m = await mcForAccess(a);
      const placed = await installProject(m, "modrinth", BLUEMAP_PROJECT, { withDependencies: true });
      version = placed.find((r) => NAME_RE.test(r.name))?.versionNumber ?? placed.at(-1)?.versionNumber ?? "";
      await writeConfigs(b, p);
    } catch (e) {
      if (created) await dropDomain(b, domain.id).catch(() => {});
      throw e;
    }

    // 3. Vastleggen; een ander eerder kaartdomein gaat weg.
    if (prev?.domainId && prev.domainId !== domain.id) await dropDomain(b, prev.domainId).catch(() => {});
    await db.insert(schema.serverBluemap).values({ serverId: b.server.id, domainId: domain.id }).onConflictDoUpdate({ target: schema.serverBluemap.serverId, set: { domainId: domain.id } });
    if (input.restart && (await isRunning(b))) await call(() => daemonFor(b.node).power(b.server.uuid, "restart")).catch(() => {});
    await logActivity({ action: "server.bluemap.enable", userId: ctx.session!.userId, serverId: b.server.id, metadata: { hostname, version, verified: !!domain.verifiedAt, restart: input.restart }, ip: ctx.ip, ctx });
    return bluemapStatus(b);
  },

  disable: async ({ input, ctx }) => {
    const a = await requireServer(ctx, input.uuid, "owner", { mutates: true });
    const b = a.bundle;
    const p = bluemapPlatform(b.template.slug);
    const [row] = await getDb().select().from(schema.serverBluemap).where(eq(schema.serverBluemap.serverId, b.server.id));
    if (!row) return bluemapStatus(b);
    const d = daemonFor(b.node);
    const jar = await jarRow(b.server.id);
    const paths: string[] = [];
    if (jar && p) paths.push(`${p.kind === "plugin" ? "/plugins" : "/mods"}/${jar.filename}`);
    if (input.removeData && p) paths.push("/bluemap", p.config);
    for (const path of paths) {
      await call(() => d.deleteFiles(b.server.uuid, [path])).catch((e) => {
        if (!(e instanceof TRPCError && e.code === "NOT_FOUND")) throw e;
      });
    }
    if (jar) await getDb().delete(schema.serverContent).where(eq(schema.serverContent.id, jar.id));
    if (row.domainId) await dropDomain(b, row.domainId);
    await getDb().delete(schema.serverBluemap).where(eq(schema.serverBluemap.serverId, b.server.id));
    await logActivity({ action: "server.bluemap.disable", userId: ctx.session!.userId, serverId: b.server.id, metadata: { removeData: input.removeData, version: jar?.versionNumber ?? null }, ip: ctx.ip, ctx });
    return bluemapStatus(b);
  },
};
