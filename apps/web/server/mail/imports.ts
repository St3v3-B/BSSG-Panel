/**
 * Mail importeren van een oude provider (docs/mail.md, "Mail importeren"): per mailbox een taak met de IMAP-gegevens
 * van de bron. Het wachtwoord staat versleuteld in mail.imports.password_enc zolang de taak loopt en wordt gewist zodra
 * hij klaar is (geslaagd, mislukt of geannuleerd). De daemon draait imapsync in een tijdelijke container
 * (PUT /api/mail/imports/{id}); de container logt bij de eigen Dovecot in met een tijdelijk token (alleen de SHA-256
 * staat in de database, view mail.v_import_logins). Het panel vraagt de voortgang op bij het openen van de pagina en elke
 * scheduler-tik. Opnieuw uitvoeren is veilig: imapsync kopieert alleen berichten die er nog niet zijn.
 */
import { createHash, randomBytes } from "node:crypto";
import { isIP } from "node:net";
import type { DaemonMailJobStatus, Implementation, MailImport, MailImportDetail } from "@panel/api";
import { TRPCError } from "@trpc/server";
import { and, desc, eq, inArray } from "drizzle-orm";
import { logActivity } from "../activity";
import { DaemonHttpError } from "../daemon";
import { getDb, schema } from "../db";
import { getEnv } from "../env";
import { decrypt, encrypt } from "../lib/crypto";
import { mailDaemon } from "./daemon";
import { ADMIN, customerScope, daemonCall, domainRow, log, mailboxRow, type Scope, type ScopeOf } from "./router";
import { reportError } from "../observability/errors";

type ImportRow = typeof schema.mailImports.$inferSelect;
type MailboxRow = typeof schema.mailMailboxes.$inferSelect;

const err = (code: TRPCError["code"], message: string): never => {
  throw new TRPCError({ code, message });
};

/** Geldigheid van het token voor de eigen Dovecot (een import duurt hoogstens 24 uur bij de daemon). */
export const IMPORT_TOKEN_TTL_MS = 25 * 3_600_000;

const LOG_MAX = 64 * 1024;

function newToken(): { token: string; hash: string } {
  const token = randomBytes(32).toString("base64url");
  return { token, hash: createHash("sha256").update(token).digest("hex") };
}

/** Privé-, loopback- en link-local-adressen (IPv4 en IPv6) en eigen hostnamen zijn als bron niet toegestaan. */
export function importHostForbidden(host: string): boolean {
  const h = host.toLowerCase();
  const env = getEnv();
  if (h === "localhost" || h.endsWith(".localhost") || h.endsWith(".local") || h.endsWith(".internal")) return true;
  if ([env.MAIL_HOSTNAME, env.PANEL_DOMAIN, env.NODE_DOMAIN].some((x) => x && x.toLowerCase() === h)) return true;
  if (isIP(h) === 4) {
    const [a, b] = h.split(".").map(Number) as [number, number];
    return a === 0 || a === 10 || a === 127 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) || a >= 224;
  }
  return false;
}

function toImport(r: ImportRow, address: string): MailImport {
  return {
    id: r.id,
    mailboxId: r.mailboxId,
    address,
    host: r.host,
    port: r.port,
    security: r.security === "starttls" ? "starttls" : "ssl",
    username: r.username,
    hasPassword: !!r.passwordEnc,
    status: (["pending", "running", "completed", "failed", "cancelled"] as const).find((s) => s === r.status) ?? "failed",
    messagesTotal: r.messagesTotal,
    messagesTransferred: r.messagesTransferred,
    messagesSkipped: r.messagesSkipped,
    bytesTransferred: r.bytesTransferred,
    foldersTotal: r.foldersTotal,
    foldersDone: r.foldersDone,
    error: r.error,
    runs: r.runs,
    createdAt: r.createdAt,
    startedAt: r.startedAt,
    finishedAt: r.finishedAt,
  };
}

const finalStatus = (s: DaemonMailJobStatus["state"]) => (s === "completed" ? "completed" : s === "cancelled" ? "cancelled" : "failed");

/**
 * Status van een lopende import bij de daemon ophalen en bewaren. Afgelopen → eindstatus, wachtwoord en token weg, de
 * daemon vergeet de taak. Onbekend bij de daemon (herstart) → mislukt. Best effort: onbereikbaar = niets veranderen.
 */
export async function syncImport(r: ImportRow): Promise<ImportRow> {
  if (r.status !== "running" && r.status !== "pending") return r;
  let st: DaemonMailJobStatus | null = null;
  const d = await mailDaemon();
  try {
    st = await d.mailJob("imports", r.id);
  } catch (e) {
    if (!(e instanceof DaemonHttpError && e.status === 404)) return r;
  }
  const db = getDb();
  if (!st) {
    const [u] = await db
      .update(schema.mailImports)
      .set({ status: "failed", error: "the node lost this import (daemon restarted); run it again", passwordEnc: null, destTokenHash: null, destTokenExpiresAt: null, finishedAt: new Date() })
      .where(and(eq(schema.mailImports.id, r.id), inArray(schema.mailImports.status, ["pending", "running"])))
      .returning();
    return u ?? r;
  }
  const p = st.progress ?? {};
  const set: Partial<ImportRow> = {
    messagesTotal: p.messages_total ?? r.messagesTotal,
    messagesTransferred: p.messages_transferred ?? 0,
    messagesSkipped: p.messages_skipped ?? 0,
    bytesTransferred: p.bytes_transferred ?? 0,
    foldersTotal: p.folders_total ?? r.foldersTotal,
    foldersDone: p.folders_done ?? 0,
    log: (st.log ?? "").slice(-LOG_MAX),
  };
  const done = st.state !== "running";
  if (done) Object.assign(set, { status: finalStatus(st.state), error: st.state === "completed" ? null : (st.error ?? "import failed").slice(0, 1000), passwordEnc: null, destTokenHash: null, destTokenExpiresAt: null, finishedAt: st.finished_at ? new Date(st.finished_at) : new Date() });
  const [u] = await db
    .update(schema.mailImports)
    .set(set)
    .where(and(eq(schema.mailImports.id, r.id), inArray(schema.mailImports.status, ["pending", "running"])))
    .returning();
  if (done && u) {
    await d.cancelMailJob("imports", r.id).catch(() => undefined);
    await logActivity({ action: `mail.import.${u.status}`, userId: u.createdBy, metadata: { id: u.id, mailboxId: u.mailboxId, transferred: u.messagesTransferred, skipped: u.messagesSkipped, error: u.error } }).catch(() => undefined);
  }
  return u ?? r;
}

/** Elke scheduler-tik: alle lopende imports bijwerken. */
export async function importsTick(): Promise<void> {
  if (!getEnv().MAIL_HOSTNAME) return;
  const rows = await getDb().select().from(schema.mailImports).where(inArray(schema.mailImports.status, ["pending", "running"])).limit(50);
  for (const r of rows) await syncImport(r).catch((e) => console.warn(`[mail] import ${r.id}: ${(e as Error).message}`));
}

async function importRow(id: number, scope: Scope): Promise<{ r: ImportRow; m: MailboxRow }> {
  const [x] = await getDb().select({ r: schema.mailImports, m: schema.mailMailboxes }).from(schema.mailImports).innerJoin(schema.mailMailboxes, eq(schema.mailMailboxes.id, schema.mailImports.mailboxId)).where(eq(schema.mailImports.id, id));
  if (!x) err("NOT_FOUND", "MAIL_IMPORT_NOT_FOUND");
  // Eigendom via de mailbox (andermans id → NOT_FOUND).
  // Toegang via de mailbox (andermans id → NOT_FOUND; beheerder zonder het recht `imports` → FORBIDDEN).
  await mailboxRow(x!.m.id, scope, "imports").catch((e) => (e instanceof TRPCError && e.code === "FORBIDDEN" ? Promise.reject(e) : err("NOT_FOUND", "MAIL_IMPORT_NOT_FOUND")));
  return x!;
}

/** Start (of herstart) de taak bij de daemon; een fout zet hem op mislukt en wist het wachtwoord. */
async function start(r: ImportRow, m: MailboxRow, password: string): Promise<ImportRow> {
  const { token, hash } = newToken();
  const db = getDb();
  const [running] = await db
    .update(schema.mailImports)
    .set({ status: "running", destTokenHash: hash, destTokenExpiresAt: new Date(Date.now() + IMPORT_TOKEN_TTL_MS), startedAt: new Date(), finishedAt: null, error: null, runs: r.runs + 1, messagesTransferred: 0, messagesSkipped: 0, bytesTransferred: 0, foldersDone: 0, log: "" })
    .where(eq(schema.mailImports.id, r.id))
    .returning();
  try {
    const d = await mailDaemon();
    await daemonCall(() => d.startImport(r.id, { address: m.address, host: r.host, port: r.port, security: r.security === "starttls" ? "starttls" : "ssl", username: r.username, password, dest_password: token }));
  } catch (e) {
    const msg = e instanceof TRPCError ? e.message : (e as Error).message;
    await db.update(schema.mailImports).set({ status: "failed", error: msg.slice(0, 1000), passwordEnc: null, destTokenHash: null, destTokenExpiresAt: null, finishedAt: new Date() }).where(eq(schema.mailImports.id, r.id));
    await reportError({ source: "import", kind: "mail_import", message: msg, link: "/admin/mail" });
    if (e instanceof DaemonHttpError && e.code === "import_host_forbidden") err("BAD_REQUEST", "MAIL_IMPORT_HOST_FORBIDDEN");
    throw e;
  }
  return running!;
}

function procedures(scopeOf: ScopeOf): Implementation["mail"]["imports"] {
  return {
    list: async ({ input, ctx }) => {
      const scope = await scopeOf(ctx);
      await domainRow(input.domainId, getDb(), false, scope, "imports");
      const rows = await getDb()
        .select({ r: schema.mailImports, a: schema.mailMailboxes.address })
        .from(schema.mailImports)
        .innerJoin(schema.mailMailboxes, eq(schema.mailMailboxes.id, schema.mailImports.mailboxId))
        .where(eq(schema.mailMailboxes.domainId, input.domainId))
        .orderBy(desc(schema.mailImports.id))
        .limit(200);
      const out: MailImport[] = [];
      for (const x of rows) out.push(toImport(await syncImport(x.r).catch(() => x.r), x.a));
      return out;
    },

    get: async ({ input, ctx }) => {
      const { r, m } = await importRow(input.id, await scopeOf(ctx));
      const cur = await syncImport(r).catch(() => r);
      return { ...toImport(cur, m.address), log: cur.log } satisfies MailImportDetail;
    },

    create: async ({ input, ctx }) => {
      const scope = await scopeOf(ctx);
      if (!getEnv().MAIL_HOSTNAME) err("PRECONDITION_FAILED", "MAIL_NOT_CONFIGURED");
      const m = await mailboxRow(input.mailboxId, scope, "imports");
      const d = await domainRow(m.domainId, getDb(), false, scope, "imports");
      if (!d.verifiedAt) err("PRECONDITION_FAILED", "MAIL_DOMAIN_UNVERIFIED");
      if (importHostForbidden(input.host)) err("BAD_REQUEST", "MAIL_IMPORT_HOST_FORBIDDEN");
      let r: ImportRow;
      try {
        [r] = (await getDb()
          .insert(schema.mailImports)
          .values({ mailboxId: m.id, host: input.host, port: input.port, security: input.security, username: input.username, passwordEnc: encrypt(input.password), status: "pending", createdBy: ctx.session?.userId ?? null })
          .returning()) as [ImportRow];
      } catch (e) {
        const code = (e as { code?: string; cause?: { code?: string } }).code ?? (e as { cause?: { code?: string } }).cause?.code;
        if (code === "23505") err("CONFLICT", "MAIL_IMPORT_RUNNING");
        throw e;
      }
      const started = await start(r, m, input.password);
      await log(ctx, "import.create", { id: r.id, mailbox: m.address, host: input.host, port: input.port, security: input.security }, scope, m.domainId);
      return toImport(started, m.address);
    },

    rerun: async ({ input, ctx }) => {
      const scope = await scopeOf(ctx);
      const { r, m } = await importRow(input.id, scope);
      const cur = await syncImport(r).catch(() => r);
      if (cur.status === "running" || cur.status === "pending") err("CONFLICT", "MAIL_IMPORT_RUNNING");
      const password = input.password ?? (cur.passwordEnc ? decrypt(cur.passwordEnc) : null);
      if (!password) err("PRECONDITION_FAILED", "MAIL_IMPORT_PASSWORD_REQUIRED");
      const busy = await getDb()
        .select({ id: schema.mailImports.id })
        .from(schema.mailImports)
        .where(and(eq(schema.mailImports.mailboxId, m.id), inArray(schema.mailImports.status, ["pending", "running"])));
      if (busy.length) err("CONFLICT", "MAIL_IMPORT_RUNNING");
      await getDb().update(schema.mailImports).set({ passwordEnc: encrypt(password!) }).where(eq(schema.mailImports.id, cur.id));
      const started = await start(cur, m, password!);
      await log(ctx, "import.rerun", { id: cur.id, mailbox: m.address, run: started.runs }, scope, m.domainId);
      return toImport(started, m.address);
    },

    cancel: async ({ input, ctx }) => {
      const scope = await scopeOf(ctx);
      const { r, m } = await importRow(input.id, scope);
      if (r.status !== "running" && r.status !== "pending") return toImport(r, m.address);
      const d = await mailDaemon();
      await d.cancelMailJob("imports", r.id).catch(() => undefined);
      const [u] = await getDb()
        .update(schema.mailImports)
        .set({ status: "cancelled", passwordEnc: null, destTokenHash: null, destTokenExpiresAt: null, finishedAt: new Date() })
        .where(eq(schema.mailImports.id, r.id))
        .returning();
      await log(ctx, "import.cancel", { id: r.id, mailbox: m.address }, scope, m.domainId);
      return toImport(u ?? r, m.address);
    },

    delete: async ({ input, ctx }) => {
      const scope = await scopeOf(ctx);
      const { r, m } = await importRow(input.id, scope);
      if (r.status === "running" || r.status === "pending") err("CONFLICT", "MAIL_IMPORT_RUNNING");
      await getDb().delete(schema.mailImports).where(eq(schema.mailImports.id, r.id));
      await (await mailDaemon()).cancelMailJob("imports", r.id).catch(() => undefined);
      await log(ctx, "import.delete", { id: r.id, mailbox: m.address }, scope, m.domainId);
      return { ok: true as const };
    },
  };
}

export const mailImports = procedures(async () => ADMIN);
export const myMailImports = procedures(customerScope);
