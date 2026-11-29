/**
 * search.global (commandopalet): zoeken op de server, zodat grote lijsten niet naar de browser hoeven.
 * Alleen wat de gebruiker ook via de gewone procedures ziet: servers als eigenaar/subuser (volledige admin: alle),
 * databases/domeinen van die servers, mailboxen van eigen maildomeinen (admin: alle), gebruikers alleen voor admins.
 * Elke server-hit draagt de rechten van de gebruiker (accessFor), zodat het palet alleen toegestane acties toont.
 */
import type { Ctx, Implementation, SearchHit } from "@panel/api";
import { and, asc, eq, ilike, inArray, or, sql, type SQL } from "drizzle-orm";
import { getDb, schema } from "../db";
import { visibleDomains } from "../mail/access";
import { effectiveQuota } from "../mail/quota";
import { accessFor, fetchServers, isFullAdmin, liveViews, type ServerBundle } from "../servers-data";
import { keyAllowsServer } from "../apikey";
import { getFeatures } from "../setup/features";

/** ILIKE-patroon met ge-escapete jokers. */
export const likePattern = (q: string) => `%${q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;

/** Servers waar de gebruiker bij mag (zonder admin-overzicht). */
function accessibleServers(ctx: Ctx): SQL | undefined {
  if (isFullAdmin(ctx)) return undefined;
  const uid = ctx.session!.userId;
  const subOf = getDb().select({ id: schema.subusers.serverId }).from(schema.subusers).where(eq(schema.subusers.userId, uid));
  return or(eq(schema.servers.ownerId, uid), inArray(schema.servers.id, subOf));
}

export const search: Implementation["search"] = {
  global: async ({ input, ctx }) => {
    const db = getDb();
    const like = likePattern(input.q);
    const scope = accessibleServers(ctx);
    const features = await getFeatures();
    const hits: SearchHit[] = [];

    // Servers en websites: naam, uuid (prefix) of domein.
    const uuidPrefix = /^[0-9a-f-]{4,36}$/i.test(input.q) ? sql`${schema.servers.uuid}::text LIKE ${`${input.q.toLowerCase()}%`}` : undefined;
    const nameMatch = or(ilike(schema.servers.name, like), uuidPrefix, inArray(schema.servers.id, db.select({ id: schema.domains.serverId }).from(schema.domains).where(ilike(schema.domains.hostname, like))));
    const [games, webs] = await Promise.all(
      (["game", "web"] as const).map((type) => fetchServers(and(scope, eq(schema.servers.type, type), nameMatch), { limit: input.limit * 2 })),
    );
    const perms = new Map<number, Awaited<ReturnType<typeof accessFor>>>();
    const allowed = async (b: ServerBundle) => {
      if (!keyAllowsServer(ctx, b.server.id)) return null;
      const a = perms.get(b.server.id) ?? (await accessFor(ctx, b));
      perms.set(b.server.id, a);
      return a.canManage || a.isSubuser ? a : null;
    };
    const visible = async (list: ServerBundle[]) => {
      const out: { b: ServerBundle; a: NonNullable<Awaited<ReturnType<typeof allowed>>> }[] = [];
      for (const b of list) {
        const a = await allowed(b);
        if (a) out.push({ b, a });
        if (out.length >= input.limit) break;
      }
      return out;
    };
    const [g, w] = await Promise.all([visible(games!), visible(webs!)]);
    const live = await liveViews([...g, ...w].map((x) => x.b));
    for (const [kind, list] of [["server", g], ["website", w]] as const) {
      for (const { b, a } of list) {
        const addr = b.server.type === "web" ? (b.domains[0] ?? null) : (() => {
          const p = b.allocations[0];
          return p ? `${p.ip}:${p.port}` : null;
        })();
        hits.push({ kind, id: b.server.uuid, title: b.server.name, subtitle: addr ?? b.template.name, href: `/servers/${b.server.uuid}`, serverUuid: b.server.uuid, status: live.get(b.server.uuid)?.status ?? b.server.status, permissions: a.permissions });
      }
    }

    // Databases en domeinen: alleen van servers waar de gebruiker bij mag.
    const scoped = (extra: SQL | undefined) => and(scope, extra);
    const [dbRows, domRows] = await Promise.all([
      features.databases
        ? db
            .select({ id: schema.databases.id, name: schema.databases.name, uuid: schema.servers.uuid, serverName: schema.servers.name, serverId: schema.servers.id })
            .from(schema.databases)
            .innerJoin(schema.servers, eq(schema.servers.id, schema.databases.serverId))
            .where(scoped(or(ilike(schema.databases.name, like), ilike(schema.databases.username, like))))
            .orderBy(asc(schema.databases.name))
            .limit(input.limit * 2)
        : Promise.resolve([]),
      db
        .select({ id: schema.domains.id, hostname: schema.domains.hostname, uuid: schema.servers.uuid, serverName: schema.servers.name, serverId: schema.servers.id })
        .from(schema.domains)
        .innerJoin(schema.servers, eq(schema.servers.id, schema.domains.serverId))
        .where(scoped(ilike(schema.domains.hostname, like)))
        .orderBy(asc(schema.domains.hostname))
        .limit(input.limit * 2),
    ]);
    const bundleCache = new Map<string, ServerBundle | null>();
    const permsOf = async (uuid: string) => {
      if (!bundleCache.has(uuid)) bundleCache.set(uuid, (await fetchServers(eq(schema.servers.uuid, uuid)))[0] ?? null);
      const b = bundleCache.get(uuid);
      return b ? await allowed(b) : null;
    };
    let n = 0;
    for (const r of dbRows) {
      if (n >= input.limit) break;
      const a = await permsOf(r.uuid);
      if (!a) continue;
      hits.push({ kind: "database", id: String(r.id), title: r.name, subtitle: r.serverName, href: `/servers/${r.uuid}/databases`, serverUuid: r.uuid, status: null, permissions: a.permissions });
      n++;
    }
    n = 0;
    for (const r of domRows) {
      if (n >= input.limit) break;
      const a = await permsOf(r.uuid);
      if (!a) continue;
      hits.push({ kind: "domain", id: String(r.id), title: r.hostname, subtitle: r.serverName, href: `/servers/${r.uuid}/domains`, serverUuid: r.uuid, status: null, permissions: a.permissions });
      n++;
    }

    // Mailboxen: eigen maildomeinen; een volledige admin ziet alle (link naar het admin-scherm).
    if (features.mail) {
      const admin = isFullAdmin(ctx);
      const uid = ctx.session!.userId;
      // Zonder eigen mailpakket ziet een eigenaar zijn domeinen niet (zelfde regel als myMail, zie mail/access.ts).
      const ownMail = admin ? true : !!(await effectiveQuota(db, uid)).limits;
      const rows = await db
        .select({ id: schema.mailMailboxes.id, address: schema.mailMailboxes.address, name: schema.mailMailboxes.name, domainId: schema.mailMailboxes.domainId, ownerId: schema.mailDomains.ownerUserId })
        .from(schema.mailMailboxes)
        .innerJoin(schema.mailDomains, eq(schema.mailDomains.id, schema.mailMailboxes.domainId))
        // Eigen domeinen en domeinen waarvan de gebruiker domeinbeheerder is (zie mail/access.ts).
        .where(and(admin ? undefined : visibleDomains({ userId: uid, ownMail }, "view"), or(ilike(schema.mailMailboxes.address, like), ilike(schema.mailMailboxes.name, like))))
        .orderBy(asc(schema.mailMailboxes.address))
        .limit(input.limit)
        .catch(() => []);
      for (const r of rows)
        hits.push({ kind: "mailbox", id: String(r.id), title: r.address, subtitle: r.name || null, href: admin && r.ownerId !== uid ? `/admin/mail/domains/${r.domainId}` : `/mail/domains/${r.domainId}`, serverUuid: null, status: null, permissions: [] });
    }

    // Gebruikers: alleen volledige admins.
    if (isFullAdmin(ctx)) {
      const rows = await db
        .select({ id: schema.users.id, name: schema.users.name, discordId: schema.users.discordId })
        .from(schema.users)
        .where(or(ilike(schema.users.name, like), ilike(schema.users.discordId, like)))
        .orderBy(asc(schema.users.name), asc(schema.users.id))
        .limit(input.limit);
      for (const r of rows) hits.push({ kind: "user", id: String(r.id), title: r.name ?? r.discordId ?? `#${r.id}`, subtitle: r.discordId, href: `/admin/users/${r.id}`, serverUuid: null, status: null, permissions: [] });
    }
    return { hits };
  },
};
