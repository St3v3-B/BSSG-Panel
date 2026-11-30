/**
 * Uitnodigen per e-mail voor een server (subuser) of een DNS-zone (lid): `invites.*` (contract: ResourceInvite in
 * packages/api/schemas.ts). Zie docs/user-guide.md en docs/dns.md.
 *
 * Ontwerp:
 * - Er ontstaat altijd een open uitnodiging (`resource_invites`), ook als er al een account met dat bevestigde adres is.
 *   Het antwoord van `create` en de lijst zijn daardoor gelijk in beide gevallen: de uitnodiger leert niet of een adres
 *   een account heeft. Het bestaande account krijgt dezelfde mail en accepteert ingelogd met één klik.
 * - Alleen de SHA-256 van het token staat in de database; de link `/invite/r/<token>` komt alleen in de mail. Opnieuw
 *   versturen maakt een nieuw token (de oude link vervalt). Eenmalig: het accepteren claimt de rij atomair.
 * - Wie mag uitnodigen: wie de gebruikers van de server/zone beheert (eigenaar of volledige admin, zoals subusers.invite
 *   en dns.members.add), nooit met een API-sleutel, en nooit meer rechten dan hij zelf heeft. Bij het accepteren moet de
 *   uitnodiger dat recht nog steeds hebben (eigenaar gewisseld → de uitnodiging werkt niet meer).
 * - Rate limits: per uitnodiger, per server/zone (nieuw en opnieuw versturen) en per adres per dag; ongeldige tokens per IP
 *   (zelfde teller als de admin-uitnodigingen in ./accounts.ts); nieuwe accounts per IP.
 * - Een account dat via een uitnodiging ontstaat: loginnaam + wachtwoord (Argon2id), het adres bevestigd (de link bewijst
 *   het), geen quotum (geen user_quotas-rij) en geen eigen DNS (users.max_dns_zones = 0). Alleen toegang tot deze server/zone.
 */
import { RESOURCE_INVITE_PER_EMAIL_DAY, RESOURCE_INVITE_PER_INVITER_HOUR, RESOURCE_INVITE_PER_RESOURCE_HOUR, RESOURCE_INVITE_TTL_HOURS, type Ctx, type DnsZoneMemberRole, type Implementation, type InviteResource, type Permission, type ResourceInvite, type ResourceInviteInfo } from "@panel/api";
import { ALL_PERMISSIONS, InviteToken } from "@panel/api/schemas";
import { TRPCError } from "@trpc/server";
import { and, asc, eq, gt, isNotNull, isNull, sql } from "drizzle-orm";
import { assertInviteIpOk, failInvite, hashPw, userIsAdmin } from "./accounts";
import { logActivity } from "./activity";
import { forbidApiKey } from "./apikey";
import { secureFor } from "./context";
import { getDb, schema, type Db } from "./db";
import { requireZone } from "./dns/access";
import { assertDnsEnabled } from "./dns/state";
import { renderMail } from "./email-render";
import { getEnv } from "./env";
import { randomToken, safeEqual, sha256 } from "./lib/crypto";
import { getLimiter } from "./lib/ratelimit";
import { getSmtpConfig, mailErrorText, sendMail } from "./mailer";
import { invalidateAccess } from "./realtime/bus";
import { requireServer } from "./servers-data";
import { createSession, sessionCookie } from "./session";
import { getSettings } from "./settings";

type InviteRow = typeof schema.resourceInvites.$inferSelect;
type UserRow = typeof schema.users.$inferSelect;
type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

const TTL_MS = RESOURCE_INVITE_TTL_HOURS * 3_600_000;
const HOUR = 3600;
const DAY = 86_400;
/** Nieuwe accounts via een uitnodiging per IP per uur. */
export const INVITE_ACCOUNT_PER_IP_HOUR = 5;

const ok = { ok: true as const };
const invalidInvite = () => new TRPCError({ code: "BAD_REQUEST", message: "INVALID_INVITE" });
const rateLimited = () => new TRPCError({ code: "TOO_MANY_REQUESTS", message: "RATE_LIMITED" });

const isUniqueViolation = (e: unknown): boolean => {
  const x = e as { code?: string; cause?: { code?: string } } | null;
  return x?.code === "23505" || x?.cause?.code === "23505";
};

export const resourceInviteUrl = (token: string) => `${getEnv().PANEL_PUBLIC_URL}/invite/r/${token}`;
const nameOf = (u: Pick<UserRow, "name" | "loginUsername" | "id"> | null | undefined) => (u ? (u.name ?? u.loginUsername ?? `user ${u.id}`) : null);
const uniq = (p: Permission[]) => [...new Set(p)].filter((x) => (ALL_PERMISSIONS as readonly string[]).includes(x));

// ---------- resource: rechten van de uitnodiger ----------

interface Resolved {
  kind: "server" | "dns_zone";
  serverId: number | null;
  zoneId: number | null;
  name: string;
  serverType: "game" | "web" | null;
  ownerId: number;
  /** Wat de aanroeper zelf heeft (voor de controle op rechten-escalatie). */
  callerPermissions: Permission[];
}

/** Server of zone, met de controle dat de aanroeper er de gebruikers van mag beheren. */
async function resolveForManage(ctx: Ctx, r: InviteResource, opts: { mutates: boolean }): Promise<Resolved> {
  forbidApiKey(ctx);
  if (r.kind === "server") {
    const a = await requireServer(ctx, r.uuid, "owner", { mutates: opts.mutates });
    const s = a.bundle.server;
    return { kind: "server", serverId: s.id, zoneId: null, name: s.name, serverType: s.type as "game" | "web", ownerId: s.ownerId, callerPermissions: a.permissions };
  }
  await assertDnsEnabled();
  // Delen kan alleen de eigenaar (of een admin); op een alleen-lezen zone niet (write), intrekken wel.
  const { z } = await requireZone(ctx, r.zoneId, "manage", { write: opts.mutates });
  return { kind: "dns_zone", serverId: null, zoneId: z.id, name: z.name, serverType: null, ownerId: z.ownerUserId, callerPermissions: [...ALL_PERMISSIONS] };
}

function resourceOfRow(row: InviteRow, server: { uuid: string } | null): InviteResource {
  return row.kind === "server" ? { kind: "server", uuid: server!.uuid } : { kind: "dns_zone", zoneId: row.dnsZoneId! };
}

/** Uitnodiging op id, met de controle dat de aanroeper die resource beheert (anders NOT_FOUND: geen ids raden). */
async function inviteForManage(ctx: Ctx, id: number, opts: { mutates: boolean }): Promise<{ row: InviteRow; res: Resolved }> {
  forbidApiKey(ctx);
  const [r] = await getDb()
    .select({ row: schema.resourceInvites, uuid: schema.servers.uuid })
    .from(schema.resourceInvites)
    .leftJoin(schema.servers, eq(schema.servers.id, schema.resourceInvites.serverId))
    .where(and(eq(schema.resourceInvites.id, id), isNull(schema.resourceInvites.acceptedAt), isNull(schema.resourceInvites.revokedAt)));
  if (!r) throw new TRPCError({ code: "NOT_FOUND", message: "INVITE_NOT_FOUND" });
  let res: Resolved;
  try {
    res = await resolveForManage(ctx, resourceOfRow(r.row, r.uuid ? { uuid: r.uuid } : null), opts);
  } catch (e) {
    // Geen beheerrecht op die resource: alsof de uitnodiging niet bestaat (geen ids raden).
    if (e instanceof TRPCError && (e.code === "NOT_FOUND" || ["OWNER_ONLY", "NO_ACCESS"].includes(e.message))) {
      throw new TRPCError({ code: "NOT_FOUND", message: "INVITE_NOT_FOUND" });
    }
    throw e;
  }
  return { row: r.row, res };
}

function checkGrant(res: Resolved, permissions: Permission[], dnsRole: DnsZoneMemberRole | null): { permissions: Permission[]; dnsRole: DnsZoneMemberRole | null } {
  if (res.kind === "dns_zone") {
    if (!dnsRole) throw new TRPCError({ code: "BAD_REQUEST", message: "DNS_ROLE_REQUIRED" });
    return { permissions: [], dnsRole };
  }
  const perms = uniq(permissions);
  // Nooit meer rechten geven dan je zelf hebt.
  if (perms.some((p) => !res.callerPermissions.includes(p))) throw new TRPCError({ code: "FORBIDDEN", message: "PERMISSION_ESCALATION" });
  return { permissions: perms, dnsRole: null };
}

// ---------- rate limits ----------

async function limitSend(ctx: Ctx, res: Resolved, email: string): Promise<void> {
  const l = getLimiter();
  const checks: Array<[string, number, number]> = [
    [`rinvite:inviter:${ctx.session!.userId}`, RESOURCE_INVITE_PER_INVITER_HOUR, HOUR],
    [`rinvite:res:${res.kind}:${res.serverId ?? res.zoneId}`, RESOURCE_INVITE_PER_RESOURCE_HOUR, HOUR],
    [`rinvite:email:${sha256(email)}`, RESOURCE_INVITE_PER_EMAIL_DAY, DAY],
  ];
  for (const [key, max, win] of checks) {
    if ((await l.get(key)) >= max) {
      ctx.resHeaders.set("retry-after", String(win));
      await logActivity({ action: res.kind === "server" ? "server.subuser.invite_limited" : "dns.member.invite_limited", userId: ctx.session!.userId, serverId: res.serverId, dnsZoneId: res.zoneId, ip: ctx.ip, ctx, metadata: { bucket: key.split(":")[1] } });
      throw rateLimited();
    }
  }
  for (const [key, , win] of checks) await l.hit(key, win);
}

// ---------- mail ----------

const ROLE_TEXT: Record<DnsZoneMemberRole, string> = { manage: "manage the records", read: "view (read-only)", mail: "manage the mail records" };

async function mailInvite(to: string, token: string, res: Resolved, row: Pick<InviteRow, "permissions" | "dnsRole" | "expiresAt">, by: string): Promise<void> {
  const cfg = await getSmtpConfig().catch(() => null);
  if (!cfg) throw new TRPCError({ code: "PRECONDITION_FAILED", message: "SMTP_NOT_CONFIGURED" });
  const s = await getSettings();
  const b = { panelName: s.panelName, logoUrl: s.logoUrl, accentColor: s.accentColor };
  const what = res.kind === "dns_zone" ? `the DNS zone ${res.name}` : `the ${res.serverType === "web" ? "website" : "game server"} ${res.name}`;
  const access = res.kind === "dns_zone" ? `You will be able to ${ROLE_TEXT[row.dnsRole as DnsZoneMemberRole] ?? "view"}.` : row.permissions.length ? `Your rights: ${row.permissions.join(", ")}.` : "You will be able to see it, without further rights.";
  const mail = renderMail(
    {
      subject: `${by} invited you to ${what} on ${b.panelName}`,
      title: "You have been invited",
      level: "info",
      paragraphs: [
        `${by} invited you to ${what} on ${b.panelName}. ${access}`,
        `Already have an account? Sign in and accept. No account yet? You can create one with the same link (username and password).`,
        `The link works once and expires on ${row.expiresAt.toUTCString()}.`,
        "Did you not expect this? Then you can ignore this e-mail.",
      ],
      button: { label: "View invitation", url: resourceInviteUrl(token) },
    },
    b,
    getEnv().PANEL_PUBLIC_URL,
  );
  try {
    await sendMail({ to, ...mail }, cfg);
  } catch (e) {
    console.warn("[sharing] invite mail failed:", mailErrorText(e));
    throw new TRPCError({ code: "BAD_REQUEST", message: "EMAIL_FAILED" });
  }
}

async function actor(ctx: Ctx): Promise<string> {
  const [u] = await getDb().select().from(schema.users).where(eq(schema.users.id, ctx.session!.userId));
  return nameOf(u) ?? "Someone";
}

function toInvite(row: InviteRow, by: string | null, now = Date.now()): ResourceInvite {
  return {
    id: row.id,
    email: row.email,
    permissions: uniq(row.permissions as Permission[]),
    dnsRole: (row.dnsRole as DnsZoneMemberRole | null) ?? null,
    invitedBy: by,
    expiresAt: row.expiresAt,
    sentAt: row.sentAt,
    expired: row.expiresAt.getTime() <= now,
    createdAt: row.createdAt,
  };
}

const logAction = (res: Pick<Resolved, "kind">, what: string) => (res.kind === "server" ? `server.subuser.${what}` : `dns.member.${what}`);

// ---------- accepteren ----------

interface OpenResourceInvite {
  row: InviteRow;
  server: typeof schema.servers.$inferSelect | null;
  zone: typeof schema.dnsZones.$inferSelect | null;
  inviter: UserRow | null;
}

/** De uitnodiging bij dit token, of null (oorzaak alleen voor het log). Controleert ook dat de uitnodiger het recht nog heeft. */
async function findOpen(token: string): Promise<{ open: OpenResourceInvite | null; reason: string }> {
  if (!InviteToken.safeParse(token).success) return { open: null, reason: "format" };
  const h = sha256(token);
  const db = getDb();
  const [row] = await db.select().from(schema.resourceInvites).where(eq(schema.resourceInvites.tokenHash, h));
  if (!row || !safeEqual(row.tokenHash, h)) return { open: null, reason: "unknown" };
  if (row.acceptedAt) return { open: null, reason: "used" };
  if (row.revokedAt) return { open: null, reason: "revoked" };
  if (row.expiresAt.getTime() <= Date.now()) return { open: null, reason: "expired" };
  const [server] = row.serverId ? await db.select().from(schema.servers).where(eq(schema.servers.id, row.serverId)) : [null];
  const [zone] = row.dnsZoneId ? await db.select().from(schema.dnsZones).where(eq(schema.dnsZones.id, row.dnsZoneId)) : [null];
  if (!server && !zone) return { open: null, reason: "resource" };
  const [inviter] = row.invitedBy ? await db.select().from(schema.users).where(eq(schema.users.id, row.invitedBy)) : [null];
  const ownerId = server?.ownerId ?? zone!.ownerUserId;
  // De uitnodiger moet de gebruikers nog steeds beheren (eigenaar of admin), en niet geblokkeerd zijn.
  if (!inviter || inviter.blocked || (inviter.id !== ownerId && !(await userIsAdmin(inviter)))) return { open: null, reason: "inviter" };
  return { open: { row, server: server ?? null, zone: zone ?? null, inviter }, reason: "" };
}

async function openOrFail(ctx: Ctx, token: string): Promise<OpenResourceInvite> {
  await assertInviteIpOk(ctx);
  const { open, reason } = await findOpen(token);
  if (!open) return failInvite(ctx, `resource:${reason}`);
  return open;
}

const hrefOf = (o: OpenResourceInvite) => (o.server ? `/servers/${o.server.uuid}` : `/dns/${o.zone!.id}`);

/**
 * Geeft de gebruiker de toegang uit de uitnodiging en verbruikt hem (in de transactie). Heeft hij al toegang, dan
 * verandert er niets (de uitnodiging is wel verbruikt). Eigenaar → BAD_REQUEST `IS_OWNER`.
 */
async function grant(tx: Tx, o: OpenResourceInvite, userId: number): Promise<{ added: boolean }> {
  const now = new Date();
  const ownerId = o.server?.ownerId ?? o.zone!.ownerUserId;
  if (userId === ownerId) throw new TRPCError({ code: "BAD_REQUEST", message: "IS_OWNER" });
  const claimed = await tx
    .update(schema.resourceInvites)
    .set({ acceptedAt: now, acceptedBy: userId })
    .where(and(eq(schema.resourceInvites.id, o.row.id), isNull(schema.resourceInvites.acceptedAt), isNull(schema.resourceInvites.revokedAt), gt(schema.resourceInvites.expiresAt, now)))
    .returning({ id: schema.resourceInvites.id });
  if (!claimed.length) throw invalidInvite();
  if (o.server) {
    const r = await tx.insert(schema.subusers).values({ serverId: o.server.id, userId, permissions: uniq(o.row.permissions as Permission[]) }).onConflictDoNothing().returning();
    return { added: r.length > 0 };
  }
  const r = await tx.insert(schema.dnsZoneMembers).values({ zoneId: o.zone!.id, userId, role: o.row.dnsRole!, addedBy: o.row.invitedBy }).onConflictDoNothing().returning();
  return { added: r.length > 0 };
}

async function logAccepted(ctx: Ctx, o: OpenResourceInvite, userId: number, added: boolean, newAccount: boolean): Promise<void> {
  const meta = { inviteId: o.row.id, acceptedBy: userId, invitedBy: o.row.invitedBy, newAccount, added, ...(o.server ? { permissions: o.row.permissions } : { role: o.row.dnsRole, zone: o.zone!.name }) };
  if (o.server) await logActivity({ action: "server.subuser.invite_accepted", userId, serverId: o.server.id, metadata: meta, ip: ctx.ip, ctx });
  else await logActivity({ action: "dns.member.invite_accepted", userId, dnsZoneId: o.zone!.id, metadata: meta, ip: ctx.ip, ctx });
  invalidateAccess();
}

// ---------- procedures ----------

export const invites: Implementation["invites"] = {
  info: async ({ input, ctx }) => {
    const o = await openOrFail(ctx, input.token);
    const info: ResourceInviteInfo = {
      kind: o.server ? "server" : "dns_zone",
      resourceName: o.server?.name ?? o.zone!.name,
      serverType: o.server ? (o.server.type as "game" | "web") : null,
      invitedBy: nameOf(o.inviter),
      email: o.row.email,
      permissions: uniq(o.row.permissions as Permission[]),
      dnsRole: (o.row.dnsRole as DnsZoneMemberRole | null) ?? null,
      expiresAt: o.row.expiresAt,
    };
    return info;
  },

  accept: async ({ input, ctx }) => {
    forbidApiKey(ctx);
    const o = await openOrFail(ctx, input.token);
    const uid = ctx.session!.userId;
    const { added } = await getDb().transaction((tx) => grant(tx, o, uid));
    await logAccepted(ctx, o, uid, added, false);
    return { ok: true as const, kind: o.server ? ("server" as const) : ("dns_zone" as const), href: hrefOf(o) };
  },

  acceptNew: async ({ input, ctx }) => {
    const o = await openOrFail(ctx, input.token);
    const l = getLimiter();
    const ipKey = `rinvite:account:ip:${ctx.ip ?? "unknown"}`;
    if ((await l.get(ipKey)) >= INVITE_ACCOUNT_PER_IP_HOUR) throw rateLimited();
    const db = getDb();
    const [taken] = await db.select({ id: schema.users.id }).from(schema.users).where(eq(schema.users.loginUsername, input.username));
    if (taken) throw new TRPCError({ code: "CONFLICT", message: "USERNAME_TAKEN" });
    const passwordHash = await hashPw(input.password);
    const now = new Date();
    let userId = 0;
    try {
      await db.transaction(async (tx) => {
        // Het adres is bewezen (de link kwam per mail), maar alleen bevestigen als geen ander account het al bevestigd heeft.
        const [other] = await tx.select({ id: schema.users.id }).from(schema.users).where(and(sql`lower(${schema.users.email}) = ${o.row.email}`, isNotNull(schema.users.emailVerifiedAt)));
        const [u] = await tx
          .insert(schema.users)
          .values({
            name: input.username,
            loginUsername: input.username,
            passwordHash,
            passwordSetAt: now,
            lastLoginAt: now,
            email: other ? null : o.row.email,
            emailVerifiedAt: other ? null : now,
            // Geen eigen DNS (ook niet als iedereen standaard toegang heeft); geen quotum (geen user_quotas-rij).
            maxDnsZones: 0,
          })
          .returning({ id: schema.users.id });
        userId = u!.id;
        await grant(tx, o, userId);
      });
    } catch (e) {
      if (isUniqueViolation(e)) throw new TRPCError({ code: "CONFLICT", message: "USERNAME_TAKEN" });
      throw e;
    }
    await l.hit(ipKey, HOUR);
    const { token } = await createSession(userId, { ip: ctx.ip, userAgent: ctx.userAgent, totpVerified: false });
    ctx.resHeaders.append("set-cookie", sessionCookie(token, secureFor(ctx)));
    await logActivity({ action: "auth.account.created_via_invite", userId, ip: ctx.ip, metadata: { inviteId: o.row.id, kind: o.row.kind } });
    await logActivity({ action: "auth.login", userId, ip: ctx.ip, metadata: { via: "resource_invite" } });
    await logAccepted(ctx, o, userId, true, true);
    return { ok: true as const, kind: o.server ? ("server" as const) : ("dns_zone" as const), href: hrefOf(o) };
  },

  list: async ({ input, ctx }) => {
    const res = await resolveForManage(ctx, input.resource, { mutates: false });
    const db = getDb();
    const rows = await db
      .select({ row: schema.resourceInvites, by: schema.users })
      .from(schema.resourceInvites)
      .leftJoin(schema.users, eq(schema.users.id, schema.resourceInvites.invitedBy))
      .where(and(res.serverId ? eq(schema.resourceInvites.serverId, res.serverId) : eq(schema.resourceInvites.dnsZoneId, res.zoneId!), isNull(schema.resourceInvites.acceptedAt), isNull(schema.resourceInvites.revokedAt)))
      .orderBy(asc(schema.resourceInvites.createdAt), asc(schema.resourceInvites.id));
    const now = Date.now();
    return rows.map((r) => toInvite(r.row, nameOf(r.by), now));
  },

  create: async ({ input, ctx }) => {
    const res = await resolveForManage(ctx, input.resource, { mutates: true });
    const g = checkGrant(res, input.permissions, input.dnsRole);
    const email = input.email;
    const db = getDb();
    const scope = res.serverId ? eq(schema.resourceInvites.serverId, res.serverId) : eq(schema.resourceInvites.dnsZoneId, res.zoneId!);
    const now = new Date();
    const [existing] = await db.select().from(schema.resourceInvites).where(and(scope, eq(schema.resourceInvites.email, email), isNull(schema.resourceInvites.acceptedAt), isNull(schema.resourceInvites.revokedAt)));
    if (existing && existing.expiresAt > now) throw new TRPCError({ code: "CONFLICT", message: "ALREADY_INVITED" });
    if (!(await getSmtpConfig().catch(() => null))) throw new TRPCError({ code: "PRECONDITION_FAILED", message: "SMTP_NOT_CONFIGURED" });
    await limitSend(ctx, res, email);
    const token = randomToken(32);
    const expiresAt = new Date(now.getTime() + TTL_MS);
    let row: InviteRow;
    try {
      row = await db.transaction(async (tx) => {
        // Een verlopen open uitnodiging voor hetzelfde adres maakt plaats.
        if (existing) await tx.update(schema.resourceInvites).set({ revokedAt: now }).where(eq(schema.resourceInvites.id, existing.id));
        const [r] = await tx
          .insert(schema.resourceInvites)
          .values({ kind: res.kind, serverId: res.serverId, dnsZoneId: res.zoneId, email, permissions: g.permissions, dnsRole: g.dnsRole, tokenHash: sha256(token), invitedBy: ctx.session!.userId, expiresAt, sentAt: now })
          .returning();
        return r!;
      });
    } catch (e) {
      if (isUniqueViolation(e)) throw new TRPCError({ code: "CONFLICT", message: "ALREADY_INVITED" });
      throw e;
    }
    try {
      await mailInvite(email, token, res, row, await actor(ctx));
    } catch (e) {
      // Mail mislukt: de uitnodiging zou niemand bereiken; weg ermee zodat opnieuw proberen kan.
      await db.delete(schema.resourceInvites).where(eq(schema.resourceInvites.id, row.id));
      throw e;
    }
    await logActivity({ action: logAction(res, "invite_email"), userId: ctx.session!.userId, serverId: res.serverId, dnsZoneId: res.zoneId, ip: ctx.ip, ctx, metadata: { inviteId: row.id, email, ...(res.kind === "server" ? { permissions: g.permissions } : { role: g.dnsRole, zone: res.name }) } });
    return { ok: true as const, email, expiresAt };
  },

  resend: async ({ input, ctx }) => {
    const { row, res } = await inviteForManage(ctx, input.id, { mutates: true });
    await limitSend(ctx, res, row.email);
    const token = randomToken(32);
    const now = new Date();
    const expiresAt = new Date(now.getTime() + TTL_MS);
    // Nieuw token: de vorige link werkt niet meer.
    const [upd] = await getDb()
      .update(schema.resourceInvites)
      .set({ tokenHash: sha256(token), expiresAt, sentAt: now })
      .where(and(eq(schema.resourceInvites.id, row.id), isNull(schema.resourceInvites.acceptedAt), isNull(schema.resourceInvites.revokedAt)))
      .returning();
    if (!upd) throw new TRPCError({ code: "NOT_FOUND", message: "INVITE_NOT_FOUND" });
    await mailInvite(row.email, token, res, upd, await actor(ctx));
    await logActivity({ action: logAction(res, "invite_resend"), userId: ctx.session!.userId, serverId: res.serverId, dnsZoneId: res.zoneId, ip: ctx.ip, ctx, metadata: { inviteId: row.id, email: row.email } });
    return { ok: true as const, email: row.email, expiresAt };
  },

  update: async ({ input, ctx }) => {
    const { row, res } = await inviteForManage(ctx, input.id, { mutates: true });
    const g = checkGrant(res, input.permissions ?? (row.permissions as Permission[]), input.dnsRole ?? (row.dnsRole as DnsZoneMemberRole | null));
    const [upd] = await getDb()
      .update(schema.resourceInvites)
      .set({ permissions: g.permissions, dnsRole: g.dnsRole })
      .where(and(eq(schema.resourceInvites.id, row.id), isNull(schema.resourceInvites.acceptedAt), isNull(schema.resourceInvites.revokedAt)))
      .returning();
    if (!upd) throw new TRPCError({ code: "NOT_FOUND", message: "INVITE_NOT_FOUND" });
    await logActivity({ action: logAction(res, "invite_update"), userId: ctx.session!.userId, serverId: res.serverId, dnsZoneId: res.zoneId, ip: ctx.ip, ctx, metadata: { inviteId: row.id, email: row.email, ...(res.kind === "server" ? { permissions: g.permissions } : { role: g.dnsRole }) } });
    const [by] = upd.invitedBy ? await getDb().select().from(schema.users).where(eq(schema.users.id, upd.invitedBy)) : [null];
    return toInvite(upd, nameOf(by));
  },

  revoke: async ({ input, ctx }) => {
    const { row, res } = await inviteForManage(ctx, input.id, { mutates: false });
    await getDb().update(schema.resourceInvites).set({ revokedAt: new Date() }).where(and(eq(schema.resourceInvites.id, row.id), isNull(schema.resourceInvites.acceptedAt)));
    await logActivity({ action: logAction(res, "invite_revoke"), userId: ctx.session!.userId, serverId: res.serverId, dnsZoneId: res.zoneId, ip: ctx.ip, ctx, metadata: { inviteId: row.id, email: row.email } });
    return ok;
  },
};
