/**
 * Uitbreidingen van de mailmodule tegen een echte Postgres (harness) en een nep-daemon: MTA-STS (records, policy,
 * routes), TLS-RPT (ophalen, opslaan, overzicht), lijsten, gedeelde mailboxen, mail importeren, mailbackups met herstel,
 * DAV (beheer, forward_auth, webmail-lezen) en rechten (andermans id → NOT_FOUND).
 */
import { setSetting } from "../test/settings";
import { backupRecipients, ensurePanelBackupKey } from "../backup-security";
import { createHash } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { getDb, schema } from "../db";
import { resetEnv } from "../env";
import { decrypt, encrypt } from "../lib/crypto";
import { setDnsLookup, type DnsLookup } from "../lib/dns";
import type { RecordedRequest } from "../test/fake-daemon";
import { OWNER, useHarness, type TestUser } from "../test/harness";
import { resetAutoconfigSync, syncAutoconfig } from "./autoconfig";
import { mailBackupTick } from "./backups";
import { buildRecords, judge, type RecordContext } from "./core";
import { clearDavCache, davContacts, davEvents, handleDavAuth, parseCollections, parseContacts, parseEvents, parseIcalDate } from "./dav";
import { hashMailPassword } from "./core";
import { importHostForbidden, importsTick } from "./imports";
import { clearMtaStsCache, handleMtaSts, mtaStsId, mtaStsPolicy } from "./mta-sts";
import { mtaStsHostDomain } from "./autoconfig-paths";
import { NextRequest } from "next/server";
import { authProxy } from "../proxy";
import { pushLists } from "./router";
import { createAppPassword } from "./security";
import { fetchTlsReports, resetTlsRptTick } from "./tlsrpt";

const h = useHarness({ env: { MAIL_HOSTNAME: "mail.panel.test", MAIL_PUBLIC_IPV4: "203.0.113.10" } });
let admin: TestUser, klant: TestUser, ander: TestUser;
let dPanel = 0, dKlant = 0, dAnder = 0;
let alice = 0, bob = 0, carol = 0, vreemd = 0;

// ---------- nep-daemon ----------

type Job = { id: number; kind: string; state: string; error?: string; items?: Array<{ address: string; status: string; sha256?: string; size?: number; error?: string }>; progress?: Record<string, number>; log?: string; finished_at?: string };
const fake = {
  tls: new Map<string, unknown>(),
  acked: [] as string[],
  lists: null as unknown,
  acl: new Map<string, unknown>(),
  jobs: new Map<string, Job>(),
  started: [] as Array<{ path: string; body: unknown }>,
  dav: { enabled: false, running: false },
  folders: [{ name: "INBOX", messages: 3 }, { name: "Archief", messages: 1 }],
  removed: [] as string[],
};

function override(r: RecordedRequest): { status: number; body?: unknown } | undefined {
  const path = r.path.split("?")[0]!;
  if (path === "/api/backup-locations/remove") return fake.removed.push((r.body as { key: string }).key), { status: 204 };
  if (!path.startsWith("/api/mail/")) return undefined;
  if (r.method === "GET" && path === "/api/mail/tlsrpt/reports") {
    const all = [...fake.tls.entries()];
    return { status: 200, body: { messages: all.map(([id, rep]) => ({ id, reports: rep ? [rep] : [], ...(rep ? {} : { error: "bad" }) })), remaining: 0 } };
  }
  if (r.method === "POST" && path === "/api/mail/tlsrpt/reports/ack") {
    for (const id of (r.body as { ids: string[] }).ids) (fake.acked.push(id), fake.tls.delete(id));
    return { status: 204 };
  }
  if (r.method === "PUT" && path === "/api/mail/lists") return (fake.lists = r.body), { status: 204 };
  let m = /^\/api\/mail\/mailboxes\/([^/]+)\/acl$/.exec(path);
  if (m && r.method === "PUT") return fake.acl.set(decodeURIComponent(m[1]!), r.body), { status: 204 };
  m = /^\/api\/mail\/mailboxes\/([^/]+)\/folders$/.exec(path);
  if (m) return { status: 200, body: { folders: fake.folders } };
  m = /^\/api\/mail\/(imports|backups|restores)\/(\d+)$/.exec(path);
  if (m) {
    const key = `${m[1]}/${m[2]}`;
    if (r.method === "PUT") {
      fake.started.push({ path: key, body: r.body });
      fake.jobs.set(key, { id: Number(m[2]), kind: m[1]!, state: "running", items: m[1] === "backups" ? (r.body as { items: Array<{ address: string }> }).items.map((i) => ({ address: i.address, status: "pending" })) : undefined, progress: {} });
      return { status: 202 };
    }
    const j = fake.jobs.get(key);
    if (r.method === "GET") return j ? { status: 200, body: j } : { status: 404, body: { error: "not_found", message: "x" } };
    if (r.method === "DELETE") return j ? (fake.jobs.delete(key), { status: 204 }) : { status: 404, body: { error: "not_found", message: "x" } };
  }
  if (path === "/api/mail/dav") {
    if (r.method === "POST") fake.dav = { enabled: (r.body as { enabled: boolean }).enabled, running: (r.body as { enabled: boolean }).enabled };
    return { status: 200, body: fake.dav };
  }
  if (path === "/api/mail/autoconfig") return { status: 204 };
  return undefined;
}

const zone: Record<string, { txt?: string[]; cname?: string[] }> = {};
const fakeDns: DnsLookup = { a: async () => [], aaaa: async () => [], cname: async (n) => zone[n]?.cname ?? [], ns: async () => [], srv: async () => [], mx: async () => [], txt: async (n) => zone[n]?.txt ?? [], ptr: async () => [] };

beforeAll(async () => {
  // Deze tests dekken onversleutelde backups (zoals van voor de versleuteling); versleuteld: backup-encryption.test.ts.
  await setSetting("backup_encryption_enabled", false);
  h.daemon.override = override;
  setDnsLookup(fakeDns);
  admin = await h.user({ discordId: OWNER, name: "eigenaar", admin: true, totp: true });
  klant = await h.user({ discordId: "290000000000000011", name: "klant" });
  ander = await h.user({ discordId: "290000000000000012", name: "ander" });
  const db = getDb();
  await db.insert(schema.mailUserQuotas).values([
    { userId: klant.id, enabled: true, maxDomains: 3, maxMailboxes: 6, maxAliases: 3, maxStorageMb: 10_000 },
    { userId: ander.id, enabled: true, maxDomains: 3, maxMailboxes: 3, maxAliases: 3, maxStorageMb: 10_000 },
  ]);
  const rows = await db
    .insert(schema.mailDomains)
    .values([
      { domain: "panel.test", verifiedAt: new Date() },
      { domain: "klant.test", verifiedAt: new Date(), ownerUserId: klant.id },
      { domain: "ander.test", verifiedAt: new Date(), ownerUserId: ander.id },
    ])
    .returning();
  [dPanel, dKlant, dAnder] = rows.map((r) => r.id) as [number, number, number];
  const hash = await hashMailPassword("geheim-wachtwoord-123");
  const boxes = await db
    .insert(schema.mailMailboxes)
    .values([
      { domainId: dKlant, localPart: "alice", address: "alice@klant.test", passwordHash: hash, quotaMb: 100 },
      { domainId: dKlant, localPart: "bob", address: "bob@klant.test", passwordHash: hash, quotaMb: 100 },
      { domainId: dPanel, localPart: "carol", address: "carol@panel.test", passwordHash: hash, quotaMb: 100 },
      { domainId: dAnder, localPart: "vreemd", address: "vreemd@ander.test", passwordHash: hash, quotaMb: 100 },
    ])
    .returning();
  [alice, bob, carol, vreemd] = boxes.map((b) => b.id) as [number, number, number, number];
  await db.insert(schema.s3Targets).values({ name: "Backups", kind: "sftp", endpoint: "", bucket: "", accessKeyEnc: encrypt(""), secretKeyEnc: encrypt(""), host: "sftp.backup.test", port: 22, username: "backup", passwordEnc: encrypt("pw"), path: "upload", hostKey: "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIA" });
});

beforeEach(() => {
  fake.started = [];
});

// ---------- MTA-STS ----------

describe("MTA-STS", () => {
  const ctx: RecordContext = { domain: "klant.test", mailHostname: "mail.panel.test", ipv4: "203.0.113.10", ipv6: null, dkim: null };
  it("records per modus; id volgt de policy; judge", () => {
    const testing = buildRecords({ ...ctx, mtaStsMode: "testing" }).filter((r) => r.section === "mta_sts");
    expect(testing.map((r) => r.id)).toEqual(["mta_sts", "mta_sts_host", "tlsrpt"]);
    expect(testing.every((r) => !r.required)).toBe(true);
    const enforce = buildRecords({ ...ctx, mtaStsMode: "enforce" }).find((r) => r.id === "mta_sts")!;
    expect(enforce.value).not.toBe(testing[0]!.value);
    expect(enforce.value).toBe(`v=STSv1; id=${mtaStsId(mtaStsPolicy("enforce", "mail.panel.test"))}`);
    expect(buildRecords({ ...ctx, mtaStsMode: "none" }).filter((r) => r.section === "mta_sts").map((r) => r.id)).toEqual(["tlsrpt"]);
    expect(testing[2]!.value).toBe("v=TLSRPTv1; rua=mailto:tls-reports@mail.panel.test");
    expect(judge(testing[0]!, [testing[0]!.value], ctx).status).toBe("ok");
    expect(judge(testing[0]!, ["v=STSv1; id=oud"], ctx).status).toBe("wrong");
    expect(judge(testing[0]!, [], ctx).status).toBe("missing");
    expect(judge(testing[1]!, ["mail.panel.test"], ctx).status).toBe("ok");
    expect(judge(testing[2]!, ["v=TLSRPTv1; rua=mailto:x@elders.test,mailto:tls-reports@mail.panel.test"], ctx).status).toBe("ok");
    expect(judge(testing[2]!, ["v=TLSRPTv1; rua=mailto:x@elders.test"], ctx).status).toBe("wrong");
    // DAV-SRV alleen als de dienst aan staat.
    expect(buildRecords(ctx).some((r) => r.id === "srv_caldavs")).toBe(false);
    expect(buildRecords({ ...ctx, davEnabled: true }).filter((r) => r.id.startsWith("srv_ca")).map((r) => r.value)).toEqual(["1 443 mail.panel.test", "1 443 mail.panel.test"]);
  });

  it("proxy: op mta-sts.<domein> alleen /.well-known/mta-sts.txt", () => {
    const env = { PANEL_DOMAIN: "panel.test", NODE_DOMAIN: "node1.test", MAIL_HOSTNAME: "mail.panel.test" };
    expect(mtaStsHostDomain("mta-sts.klant.test", env)).toBe("klant.test");
    expect(mtaStsHostDomain("MTA-STS.klant.test:443", env)).toBe("klant.test");
    expect(mtaStsHostDomain("www.klant.test", env)).toBeNull();
    const req = (path: string) => new NextRequest(`https://mta-sts.klant.test${path}`, { headers: { host: "mta-sts.klant.test" } });
    expect(authProxy(req("/.well-known/mta-sts.txt")).headers.get("x-middleware-rewrite")).toContain("/api/mail-autoconfig/mta-sts");
    expect(authProxy(req("/")).status).toBe(404);
    expect(authProxy(req("/api/trpc/auth.me")).status).toBe(404);
  });

  it("setMtaSts (admin en klant), policy op mta-sts.<domein>, route alleen met DNS", async () => {
    const r = await klant.api.myMail.domains.setMtaSts({ id: dKlant, mode: "enforce" });
    expect(r.records.find((x) => x.id === "mta_sts")!.value).toContain(mtaStsId(mtaStsPolicy("enforce", "mail.panel.test")));
    await expect(klant.api.myMail.domains.setMtaSts({ id: dAnder, mode: "none" })).rejects.toThrow(/MAIL_DOMAIN_NOT_FOUND/);
    expect((await admin.api.mail.domains.get({ id: dKlant })).mtaStsMode).toBe("enforce");
    const res = await handleMtaSts(new Request("http://x/api/mail-autoconfig/mta-sts", { headers: { host: "mta-sts.klant.test" } }));
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("version: STSv1\r\nmode: enforce\r\nmx: mail.panel.test\r\nmax_age: 604800\r\n");
    expect((await handleMtaSts(new Request("http://x/", { headers: { host: "mta-sts.onbekend.test" } }))).status).toBe(404);
    expect((await handleMtaSts(new Request("http://x/", { headers: { host: "mail.panel.test" } }))).status).toBe(404);
    await admin.api.mail.domains.setMtaSts({ id: dPanel, mode: "none" });
    clearMtaStsCache();
    expect((await handleMtaSts(new Request("http://x/", { headers: { host: "mta-sts.panel.test" } }))).status).toBe(404);
    // Route: pas als de CNAME bij de DNS-controle klopte.
    resetAutoconfigSync();
    await syncAutoconfig(Date.now(), true);
    const put = () => h.daemon.requests.filter((x) => x.method === "PUT" && x.path === "/api/mail/autoconfig").at(-1)!.body as { mta_sts: string[] };
    expect(put().mta_sts).toEqual([]);
    zone["mta-sts.klant.test"] = { cname: ["mail.panel.test"] };
    await klant.api.myMail.domains.checkDns({ id: dKlant });
    await syncAutoconfig(Date.now(), true);
    expect(put().mta_sts).toEqual(["klant.test"]);
  });
});

// ---------- TLS-RPT ----------

const tlsRep = (id: string, domain: string, failure = 2) => ({
  org_name: "Reporter One",
  report_id: id,
  begin: new Date(Date.now() - 2 * 86_400_000).toISOString(),
  end: new Date(Date.now() - 86_400_000).toISOString(),
  domain,
  contact_info: "tlsrpt@reporter.test",
  policies: [{ type: "sts", domain, mx: ["mail.panel.test"], success: 10, failure, failures: failure ? [{ result_type: "certificate-expired", sending_mta_ip: "198.51.100.7", receiving_mx_hostname: "mail.panel.test", count: failure }] : [] }],
});

describe("TLS-RPT", () => {
  it("ophalen, opslaan (dedup, onbekend), ack na opslaan; overzicht en rechten", async () => {
    fake.tls.set("1.a.eml", tlsRep("r1", "klant.test"));
    fake.tls.set("2.b.eml", tlsRep("r1", "klant.test"));
    fake.tls.set("3.c.eml", tlsRep("r2", "onbekend.test"));
    fake.tls.set("4.d.eml", null);
    resetTlsRptTick();
    const r = await fetchTlsReports();
    expect(r).toMatchObject({ fetched: 4, stored: 1, duplicates: 1, unknownDomain: 1, invalid: 1 });
    expect(fake.acked.sort()).toEqual(["1.a.eml", "2.b.eml", "3.c.eml", "4.d.eml"]);
    const o = await klant.api.myMail.tlsrpt.overview({ domainId: dKlant, days: 30 });
    expect(o.totals).toEqual({ reports: 1, success: 10, failure: 2 });
    expect(o.failureTypes[0]).toMatchObject({ resultType: "certificate-expired", count: 2, mx: ["mail.panel.test"] });
    expect(o.record).toEqual({ name: "_smtp._tls.klant.test", value: "v=TLSRPTv1; rua=mailto:tls-reports@mail.panel.test" });
    expect((await admin.api.mail.tlsrpt.overview({ domainId: null, days: 30 })).totals.reports).toBe(1);
    const page = await klant.api.myMail.tlsrpt.reports({ domainId: dKlant, page: 1, pageSize: 25 });
    expect(page.total).toBe(1);
    expect(page.items[0]!.policies[0]!.failures[0]!.sendingMtaIp).toBe("198.51.100.7");
    await expect(ander.api.myMail.tlsrpt.overview({ domainId: dKlant, days: 30 })).rejects.toThrow(/MAIL_DOMAIN_NOT_FOUND/);
    await expect(klant.api.mail.tlsrpt.fetchNow()).rejects.toThrow(/FORBIDDEN|NOT_ADMIN|UNAUTHORIZED/);
  });
});

// ---------- lijsten ----------

describe("lijsten", () => {
  it("aanmaken (quota als alias, adres uniek), alleen leden naar de daemon, bewerken, verwijderen, rechten", async () => {
    const l = await klant.api.myMail.lists.create({ domainId: dKlant, localPart: "team", name: "Team", membersOnly: true, members: ["alice@klant.test", "extern@elders.test"], active: true });
    expect(l.members).toEqual(["alice@klant.test", "extern@elders.test"]);
    expect(fake.lists).toEqual({ lists: [{ address: "team@klant.test", members: ["alice@klant.test", "extern@elders.test"] }] });
    await expect(klant.api.myMail.lists.create({ domainId: dKlant, localPart: "alice", name: "", membersOnly: false, members: ["bob@klant.test"], active: true })).rejects.toThrow(/MAIL_ADDRESS_EXISTS/);
    await expect(klant.api.myMail.mailboxes.create({ domainId: dKlant, localPart: "team", name: "", password: "geheim-wachtwoord-123", quotaMb: 10, active: true })).rejects.toThrow(/MAIL_ADDRESS_EXISTS/);
    await expect(klant.api.myMail.lists.create({ domainId: dKlant, localPart: "x", name: "", membersOnly: false, members: ["bestaatniet@klant.test"], active: true })).rejects.toThrow(/MAIL_INVALID_MEMBER/);
    // Telt als alias (max 3).
    expect((await klant.api.myMail.quota())!.usage.aliases).toBe(1);
    // In mail.v_aliases (zoals Postfix het ziet).
    const v = await getDb().select().from(schema.mailVAliases).where(eq(schema.mailVAliases.address, "team@klant.test"));
    expect(v[0]!.goto).toBe("alice@klant.test,extern@elders.test");
    const u = await klant.api.myMail.lists.update({ id: l.id, membersOnly: false, members: ["bob@klant.test"] });
    expect(u.members).toEqual(["bob@klant.test"]);
    expect(fake.lists).toEqual({ lists: [] });
    expect(await ander.api.myMail.lists.list({ domainId: dKlant }).catch((e) => String(e))).toMatch(/MAIL_DOMAIN_NOT_FOUND/);
    await expect(ander.api.myMail.lists.delete({ id: l.id })).rejects.toThrow(/MAIL_LIST_NOT_FOUND/);
    expect((await admin.api.mail.lists.list({ domainId: dKlant })).length).toBe(1);
    await klant.api.myMail.lists.delete({ id: l.id });
    expect(await pushLists()).toBe(true);
    expect((await klant.api.myMail.lists.list({ domainId: dKlant })).length).toBe(0);
  });
});

// ---------- gedeelde mailboxen ----------

describe("gedeelde mailboxen", () => {
  it("aanmaken, leden (ACL naar de daemon, v_senders), geen wachtwoord, geen vreemde leden", async () => {
    const s = await klant.api.myMail.mailboxes.createShared({ domainId: dKlant, localPart: "info", name: "Info", quotaMb: 100 });
    expect(s).toMatchObject({ shared: true, memberCount: 0, address: "info@klant.test" });
    const m = await klant.api.myMail.mailboxes.setMembers({ mailboxId: s.id, members: [{ memberId: alice, rights: "write", sendAs: true }, { memberId: bob, rights: "read", sendAs: false }] });
    expect(m.map((x) => `${x.address}:${x.rights}:${x.sendAs}`)).toEqual(["alice@klant.test:write:true", "bob@klant.test:read:false"]);
    expect(fake.acl.get("info@klant.test")).toEqual({ members: [{ address: "alice@klant.test", rights: "write" }, { address: "bob@klant.test", rights: "read" }] });
    const senders = await getDb().select().from(schema.mailVSenders).where(eq(schema.mailVSenders.sender, "info@klant.test"));
    expect(senders.map((x) => x.login).sort()).toEqual(["alice@klant.test", "info@klant.test"]);
    const list = await klant.api.myMail.mailboxes.list({ domainId: dKlant });
    expect(list.find((x) => x.id === s.id)!.memberCount).toBe(2);
    await expect(klant.api.myMail.mailboxes.setMembers({ mailboxId: s.id, members: [{ memberId: vreemd, rights: "read", sendAs: false }] })).rejects.toThrow(/MAIL_INVALID_MEMBER/);
    await expect(klant.api.myMail.mailboxes.setMembers({ mailboxId: alice, members: [] })).rejects.toThrow(/MAIL_NOT_SHARED/);
    await expect(klant.api.myMail.mailboxes.setPassword({ id: s.id, password: "nieuw-wachtwoord-123" })).rejects.toThrow(/MAIL_SHARED_NO_LOGIN/);
    await expect(ander.api.myMail.mailboxes.members({ mailboxId: s.id })).rejects.toThrow(/MAIL_MAILBOX_NOT_FOUND/);
    expect((await admin.api.mail.mailboxes.members({ mailboxId: s.id })).length).toBe(2);
    // Geen leden meer: ACL leeg.
    await klant.api.myMail.mailboxes.setMembers({ mailboxId: s.id, members: [] });
    expect(fake.acl.get("info@klant.test")).toEqual({ members: [] });
  });
});

// ---------- importeren ----------

describe("mail importeren", () => {
  it("bron gecontroleerd", () => {
    for (const bad of ["localhost", "10.1.2.3", "192.168.1.1", "127.0.0.1", "mail.panel.test", "x.local"]) expect(importHostForbidden(bad), bad).toBe(true);
    expect(importHostForbidden("imap.oldprovider.test")).toBe(false);
    expect(importHostForbidden("198.51.100.20")).toBe(false);
  });

  it("starten (token, versleuteld wachtwoord), voortgang, klaar → wachtwoord en token weg, opnieuw, annuleren", async () => {
    await expect(klant.api.myMail.imports.create({ mailboxId: alice, host: "10.0.0.5", port: 993, security: "ssl", username: "a", password: "pw" })).rejects.toThrow(/MAIL_IMPORT_HOST_FORBIDDEN/);
    await expect(klant.api.myMail.imports.create({ mailboxId: vreemd, host: "imap.oud.test", port: 993, security: "ssl", username: "a", password: "pw" })).rejects.toThrow(/MAIL_MAILBOX_NOT_FOUND/);
    const i = await klant.api.myMail.imports.create({ mailboxId: alice, host: "imap.oud.test", port: 993, security: "ssl", username: "alice@oud.test", password: "oud-wachtwoord" });
    expect(i).toMatchObject({ status: "running", hasPassword: true, runs: 1 });
    const body = fake.started.find((s) => s.path === `imports/${i.id}`)!.body as { address: string; password: string; dest_password: string };
    expect(body.address).toBe("alice@klant.test");
    expect(body.password).toBe("oud-wachtwoord");
    const [row] = await getDb().select().from(schema.mailImports).where(eq(schema.mailImports.id, i.id));
    expect(decrypt(row!.passwordEnc!)).toBe("oud-wachtwoord");
    expect(row!.destTokenHash).toBe(createHash("sha256").update(body.dest_password).digest("hex"));
    const login = await getDb().select().from(schema.mailVImportLogins).where(eq(schema.mailVImportLogins.address, "alice@klant.test"));
    expect(login[0]!.password).toBe(`{SHA256.HEX}${row!.destTokenHash}`);
    // Tweede tegelijk: CONFLICT.
    await expect(klant.api.myMail.imports.create({ mailboxId: alice, host: "imap.oud.test", port: 993, security: "ssl", username: "x", password: "y" })).rejects.toThrow(/MAIL_IMPORT_RUNNING/);
    // Voortgang.
    fake.jobs.get(`imports/${i.id}`)!.progress = { messages_total: 10, messages_transferred: 4, messages_skipped: 1, bytes_transferred: 4096, folders_total: 3, folders_done: 1 };
    fake.jobs.get(`imports/${i.id}`)!.log = "msg INBOX/1 copied\n";
    const g = await klant.api.myMail.imports.get({ id: i.id });
    expect(g).toMatchObject({ status: "running", messagesTotal: 10, messagesTransferred: 4, messagesSkipped: 1, foldersDone: 1, log: "msg INBOX/1 copied\n" });
    await expect(ander.api.myMail.imports.get({ id: i.id })).rejects.toThrow(/MAIL_IMPORT_NOT_FOUND/);
    // Klaar.
    Object.assign(fake.jobs.get(`imports/${i.id}`)!, { state: "completed", progress: { messages_transferred: 9, messages_skipped: 1 }, finished_at: new Date().toISOString() });
    await importsTick();
    const [done] = await getDb().select().from(schema.mailImports).where(eq(schema.mailImports.id, i.id));
    expect(done).toMatchObject({ status: "completed", passwordEnc: null, destTokenHash: null, messagesTransferred: 9 });
    expect(fake.jobs.has(`imports/${i.id}`)).toBe(false);
    expect((await getDb().select().from(schema.mailVImportLogins)).length).toBe(0);
    // Opnieuw zonder wachtwoord: niet; met: wel (incrementeel bij de daemon).
    await expect(klant.api.myMail.imports.rerun({ id: i.id })).rejects.toThrow(/MAIL_IMPORT_PASSWORD_REQUIRED/);
    const again = await klant.api.myMail.imports.rerun({ id: i.id, password: "oud-wachtwoord" });
    expect(again).toMatchObject({ status: "running", runs: 2 });
    // Annuleren.
    const c = await klant.api.myMail.imports.cancel({ id: i.id });
    expect(c).toMatchObject({ status: "cancelled", hasPassword: false });
    expect((await klant.api.myMail.imports.list({ domainId: dKlant })).map((x) => x.id)).toEqual([i.id]);
    await klant.api.myMail.imports.delete({ id: i.id });
    expect((await klant.api.myMail.imports.list({ domainId: dKlant })).length).toBe(0);
  });

  it("onbekend bij de daemon (herstart) → mislukt, wachtwoord weg", async () => {
    const i = await admin.api.mail.imports.create({ mailboxId: carol, host: "imap.oud.test", port: 143, security: "starttls", username: "c", password: "pw" });
    fake.jobs.delete(`imports/${i.id}`);
    const g = await admin.api.mail.imports.get({ id: i.id });
    expect(g).toMatchObject({ status: "failed", hasPassword: false });
    expect(g.error).toMatch(/restarted/);
  });
});

// ---------- backups ----------

describe("mailbackups", () => {
  it("nu maken, status per mailbox, herstel van een map, klant ziet alleen eigen mailboxen", async () => {
    const b = await admin.api.mail.backups.create({ domainId: dKlant, ownerUserId: null, s3TargetId: null, name: null });
    expect(b).toMatchObject({ status: "running", domainId: dKlant, domain: "klant.test" });
    const body = fake.started.find((s) => s.path === `backups/${b.id}`)!.body as { s3: { host: string; kind: string }; items: Array<{ address: string; key: string }> };
    expect(body.s3).toMatchObject({ kind: "sftp", host: "sftp.backup.test" });
    expect(body.items.map((x) => x.key)).toContain(`mail/klant.test/${b.id}/alice_at_klant.test.tar.zst`);
    await expect(admin.api.mail.backups.create({ domainId: dKlant, ownerUserId: null, s3TargetId: null, name: null })).rejects.toThrow(/MAIL_BACKUP_RUNNING/);
    Object.assign(fake.jobs.get(`backups/${b.id}`)!, {
      state: "completed",
      finished_at: new Date().toISOString(),
      items: body.items.map((x, i) => (i === 0 ? { address: x.address, status: "failed", error: "busy" } : { address: x.address, status: "completed", sha256: "ab".repeat(32), size: 1000 })),
    });
    const d = await admin.api.mail.backups.get({ id: b.id });
    expect(d.status).toBe("partial");
    expect(d.items.find((x) => x.address === "bob@klant.test")).toMatchObject({ status: "completed", sizeBytes: 1000 });
    // Klant: lijst/get via eigen domein; herstel van één map.
    const mine = await klant.api.myMail.backups.list({ domainId: dKlant });
    expect(mine.map((x) => x.id)).toContain(b.id);
    await expect(ander.api.myMail.backups.get({ id: b.id })).rejects.toThrow(/MAIL_BACKUP_NOT_FOUND/);
    const item = (await klant.api.myMail.backups.get({ id: b.id })).items.find((x) => x.address === "bob@klant.test")!;
    const failed = d.items.find((x) => x.status === "failed")!;
    await expect(klant.api.myMail.backups.restore({ itemId: failed.id, folder: null })).rejects.toThrow(/MAIL_BACKUP_INCOMPLETE/);
    expect((await klant.api.myMail.backups.folders({ mailboxId: bob })).folders.map((f) => f.name)).toEqual(["INBOX", "Archief"]);
    const r = await klant.api.myMail.backups.restore({ itemId: item.id, folder: "Archief" });
    expect(r).toMatchObject({ restoreStatus: "running", restoreFolder: "Archief" });
    const rb = fake.started.find((s) => s.path === `restores/${item.id}`)!.body as { sha256: string; size: number; folder: string; address: string };
    expect(rb).toMatchObject({ sha256: "ab".repeat(32), size: 1000, folder: "Archief", address: "bob@klant.test" });
    await expect(ander.api.myMail.backups.restore({ itemId: item.id, folder: null })).rejects.toThrow(/NOT_FOUND/);
    Object.assign(fake.jobs.get(`restores/${item.id}`)!, { state: "completed" });
    await mailBackupTick();
    const after = (await admin.api.mail.backups.get({ id: b.id })).items.find((x) => x.id === item.id)!;
    expect(after.restoreStatus).toBe("completed");
  });

  it("schema's: aanmaken (cron), tik start een run, bewaren (keep)", async () => {
    await expect(admin.api.mail.backups.createPolicy({ name: "x", domainId: dPanel, ownerUserId: null, s3TargetId: null, cron: "geen cron hier", keep: 1, active: true })).rejects.toThrow(/INVALID_CRON/);
    const p = await admin.api.mail.backups.createPolicy({ name: "Klant", domainId: null, ownerUserId: klant.id, s3TargetId: null, cron: "*/5 * * * *", keep: 1, active: true });
    expect(p).toMatchObject({ ownerName: "klant", keep: 1 });
    expect(p.nextRunAt).not.toBeNull();
    await expect(klant.api.mail.backups.policies()).rejects.toThrow();
    // Vervallen maken en tikken: twee runs na elkaar, de oudste verdwijnt (keep 1).
    for (let k = 0; k < 2; k++) {
      await getDb().update(schema.mailBackupPolicies).set({ nextRunAt: new Date(Date.now() - 1000) }).where(eq(schema.mailBackupPolicies.id, p.id));
      await mailBackupTick();
      const [run] = await getDb().select().from(schema.mailBackups).where(eq(schema.mailBackups.policyId, p.id)).orderBy(schema.mailBackups.id);
      const runs = await getDb().select().from(schema.mailBackups).where(eq(schema.mailBackups.policyId, p.id));
      const last = runs.sort((a, z) => z.id - a.id)[0]!;
      expect(run).toBeTruthy();
      const job = fake.jobs.get(`backups/${last.id}`)!;
      Object.assign(job, { state: "completed", items: job.items!.map((x) => ({ ...x, status: "completed", sha256: "cd".repeat(32), size: 10 })) });
      await mailBackupTick();
    }
    const runs = await getDb().select().from(schema.mailBackups).where(eq(schema.mailBackups.policyId, p.id));
    expect(runs.length).toBe(1);
    // De objecten van de oudste run zijn van de locatie gehaald.
    expect(fake.removed.some((k) => k.startsWith("mail/owner-"))).toBe(true);
    expect((await admin.api.mail.backups.policies()).find((x) => x.id === p.id)!.lastResult).toBe("completed");
    await admin.api.mail.backups.deletePolicy({ id: p.id });
  });

  it("versleuteld (standaard aan): recipients naar de daemon, .tar.zst.age, herstel met de sleutel", async () => {
    await setSetting("backup_encryption_enabled", true);
    try {
      const b = await admin.api.mail.backups.create({ domainId: dKlant, ownerUserId: null, s3TargetId: null, name: null });
      const body = fake.started.find((s) => s.path === `backups/${b.id}`)!.body as { recipients?: string[]; items: Array<{ address: string; key: string }> };
      expect(body.recipients).toEqual((await backupRecipients())!.recipients);
      expect(JSON.stringify(body)).not.toContain("AGE-SECRET-KEY");
      expect(body.items.every((x) => x.key.endsWith(".tar.zst.age"))).toBe(true);
      Object.assign(fake.jobs.get(`backups/${b.id}`)!, { state: "completed", finished_at: new Date().toISOString(), items: body.items.map((x) => ({ address: x.address, status: "completed", sha256: "ef".repeat(32), size: 50 })) });
      const d = await admin.api.mail.backups.get({ id: b.id });
      const item = d.items.find((x) => x.address === "bob@klant.test")!;
      const [row] = await getDb().select().from(schema.mailBackupItems).where(eq(schema.mailBackupItems.id, item.id));
      expect(row!.encryption).toBe("age");
      await klant.api.myMail.backups.restore({ itemId: item.id, folder: null });
      const rb = fake.started.find((s) => s.path === `restores/${item.id}`)!.body as { encrypted?: boolean; identity?: string };
      expect(rb).toMatchObject({ encrypted: true, identity: (await ensurePanelBackupKey()).identity });
      Object.assign(fake.jobs.get(`restores/${item.id}`)!, { state: "completed" });
      await mailBackupTick();
      // Per mailbox staat welke panelsleutel hij gebruikt; na een rotatie herstelt hij met die (oude) sleutel, en die
      // sleutel kan niet weg zolang de mailbackup er is.
      const before = await ensurePanelBackupKey();
      expect(row!.encryptionKeyId).toBe(before.id);
      await admin.api.admin.backupSecurity.rotateKey();
      expect((await ensurePanelBackupKey()).id).not.toBe(before.id);
      await expect(admin.api.admin.backupSecurity.deleteKey({ id: before.id })).rejects.toMatchObject({ code: "CONFLICT", message: "KEY_IN_USE" });
      expect((await admin.api.admin.backupSecurity.get()).keys.find((k) => k.id === before.id)!.mailBackups).toBeGreaterThan(0);
      await klant.api.myMail.backups.restore({ itemId: item.id, folder: null });
      const rb2 = fake.started.filter((s) => s.path === `restores/${item.id}`).at(-1)!.body as { identity?: string };
      expect(rb2.identity).toBe(before.identity);
      Object.assign(fake.jobs.get(`restores/${item.id}`)!, { state: "completed" });
      await mailBackupTick();
    } finally {
      await setSetting("backup_encryption_enabled", false);
    }
  });
});

// ---------- DAV ----------

describe("DAV", () => {
  let radicale: Server;
  const seen: Array<{ method: string; url: string; user: string | undefined }> = [];
  beforeAll(async () => {
    radicale = createServer((req, res) => {
      seen.push({ method: req.method!, url: req.url!, user: req.headers["x-remote-user"] as string | undefined });
      if (req.method === "PROPFIND") {
        res.writeHead(207, { "content-type": "application/xml" });
        res.end(`<?xml version="1.0"?><multistatus xmlns="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav" xmlns:CR="urn:ietf:params:xml:ns:carddav"><response><href>/alice%40klant.test/</href><propstat><prop><resourcetype><collection/></resourcetype></prop></propstat></response><response><href>/alice%40klant.test/werk/</href><propstat><prop><resourcetype><collection/><C:calendar/></resourcetype><displayname>Werk &amp; zo</displayname></prop></propstat></response><response><href>/alice%40klant.test/contacten/</href><propstat><prop><resourcetype><collection/><CR:addressbook/></resourcetype></prop></propstat></response></multistatus>`);
        return;
      }
      if (req.url!.endsWith("/werk/")) {
        const start = new Date(Date.now() + 86_400_000).toISOString().replace(/[-:]/g, "").slice(0, 15) + "Z";
        res.end(`BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\nUID:e1\r\nDTSTART:${start}\r\nSUMMARY:Overleg\\, team\r\nLOCATION:Kantoor\r\nEND:VEVENT\r\nBEGIN:VEVENT\r\nUID:e2\r\nDTSTART;VALUE=DATE:20200101\r\nSUMMARY:Oud\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n`);
        return;
      }
      res.end("BEGIN:VCARD\r\nVERSION:3.0\r\nUID:c1\r\nFN:Anna Jansen\r\nEMAIL;TYPE=work:anna@elders.test\r\nTEL:+31 20 123\r\nORG:Studio;Noord\r\nEND:VCARD\r\n");
    });
    await new Promise<void>((r) => radicale.listen(0, "127.0.0.1", r));
    process.env.MAIL_DAV_URL = `http://127.0.0.1:${(radicale.address() as AddressInfo).port}`;
    resetEnv();
  });
  afterAll(() => radicale.close());

  it("beheer: aan/uit via de daemon, setting voor de SRV-records", async () => {
    expect(await admin.api.mail.dav.status()).toMatchObject({ configured: true, enabled: false, url: "https://mail.panel.test/dav/" });
    expect(await admin.api.mail.dav.enable()).toMatchObject({ enabled: true, running: true });
    const recs = await admin.api.mail.domains.dnsRecords({ id: dPanel });
    expect(recs.records.some((r) => r.id === "srv_caldavs")).toBe(true);
    await expect(klant.api.mail.dav.enable()).rejects.toThrow();
  });

  it("forward_auth: alleen met X-Panel-Site: dav; 401/200; gedeelde mailbox kan niet", async () => {
    clearDavCache();
    const basic = (u: string, p: string) => `Basic ${Buffer.from(`${u}:${p}`).toString("base64")}`;
    const req = (auth?: string, site = "dav") => new Request("http://panel.test/api/dav/auth", { headers: { ...(site ? { "x-panel-site": site } : {}), ...(auth ? { authorization: auth } : {}) } });
    expect((await handleDavAuth(req(basic("alice@klant.test", "geheim-wachtwoord-123"), ""))).status).toBe(404);
    expect((await handleDavAuth(req())).status).toBe(401);
    expect((await handleDavAuth(req(basic("alice@klant.test", "fout")))).status).toBe(401);
    const ok = await handleDavAuth(req(basic("Alice@Klant.test", "geheim-wachtwoord-123")));
    expect(ok.status).toBe(200);
    expect(ok.headers.get("x-remote-user")).toBe("alice@klant.test");
    expect((await handleDavAuth(req(basic("info@klant.test", "x")))).status).toBe(401);
    // webmail_only: hoofdwachtwoord niet meer, wel een app-wachtwoord.
    clearDavCache();
    await getDb().update(schema.mailMailboxes).set({ webmailOnly: true }).where(eq(schema.mailMailboxes.id, bob));
    expect((await handleDavAuth(req(basic("bob@klant.test", "geheim-wachtwoord-123")))).status).toBe(401);
    const app = await createAppPassword(bob, "telefoon");
    expect((await handleDavAuth(req(basic("bob@klant.test", app.password)))).status).toBe(200);
    await getDb().update(schema.mailMailboxes).set({ webmailOnly: false }).where(eq(schema.mailMailboxes.id, bob));
  });

  it("webmail: agenda's en contacten van de eigen mailbox (X-Remote-User), alleen-lezen", async () => {
    const ev = await davEvents("alice@klant.test", 30);
    expect(ev.map((e) => [e.uid, e.summary, e.location, e.calendar])).toEqual([["e1", "Overleg, team", "Kantoor", "Werk & zo"]]);
    const c = await davContacts("alice@klant.test");
    expect(c).toEqual([{ uid: "c1", addressBook: "contacten", name: "Anna Jansen", emails: ["anna@elders.test"], phones: ["+31 20 123"], organization: "Studio" }]);
    expect(seen.every((s) => s.user === "alice@klant.test")).toBe(true);
    expect(await davContacts("alice@klant.test", "niemand")).toEqual([]);
  });

  it("parsers", () => {
    expect(parseIcalDate("20261201T100000", { TZID: "Europe/Amsterdam" })!.date.toISOString()).toBe("2026-12-01T09:00:00.000Z");
    expect(parseIcalDate("20260701T100000", {})!.date.toISOString()).toBe("2026-07-01T08:00:00.000Z");
    expect(parseIcalDate("20261201", {})).toMatchObject({ allDay: true });
    expect(parseEvents("BEGIN:VEVENT\r\nUID:x\r\nSUMMARY:lang\r\n  e regel\r\nDTSTART:20261201T100000Z\r\nEND:VEVENT", "c")[0]!.summary).toBe("lang e regel");
    expect(parseContacts("BEGIN:VCARD\r\nN:Jansen;Anna;;;\r\nEND:VCARD", "a")[0]!.name).toBe("Anna Jansen");
    expect(parseCollections("<multistatus/>")).toEqual([]);
  });
});
