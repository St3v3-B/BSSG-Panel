/**
 * Mock voor de uitbreidingen van de mailmodule: MTA-STS/TLS-RPT, distributielijsten, gedeelde mailboxen, mail
 * importeren, mailboxen in de backups en de DAV-dienst. Hoort bij ./mail.ts (gebruikt diens domeinen en mailboxen).
 */
import { TRPCError } from "@trpc/server";
import type * as s from "../schemas";
import type { Implementation } from "../trpc-builder";

const ok = { ok: true as const };
const H = 3600_000;
const D = 24 * H;
const ago = (ms: number) => new Date(Date.now() - ms);
const fail = (code: TRPCError["code"], message: string): never => {
  throw new TRPCError({ code, message });
};

type Ctx = { session: { userId: number } | null };
type DomainRef = { id: number; domain: string; ownerUserId: number | null; verifiedAt: Date | null };
type MailboxRef = Omit<s.MailMailbox, "usedBytes" | "shared" | "memberCount"> & { usedBytes: number | null; shared?: boolean };
type Room = (uid: number | null, g: { mailboxes?: number; aliases?: number; storageMb?: number }) => void;

/** Kort id zoals het panel het berekent (hash van de policy); in de mock alleen afhankelijk van modus en host. */
function mockStsId(mode: string, host: string): string {
  let h = 2166136261;
  for (const c of `${mode}|${host}`) h = Math.imul(h ^ c.charCodeAt(0), 16777619) >>> 0;
  return `p${h.toString(16)}`;
}

/** MTA-STS/TLS-RPT- en DAV-records zoals de server ze toont (status: goed bij een domein waarvan de DNS klopt). */
export function featureRecords(domain: string, host: string, mode: s.MailMtaStsMode, good: boolean, unchecked: boolean): s.MailDnsRecord[] {
  const st = (isGood: boolean, value: string) => (unchecked ? { status: "unchecked" as const, actual: [] } : isGood ? { status: "ok" as const, actual: [value] } : { status: "missing" as const, actual: [] });
  const out: s.MailDnsRecord[] = [
    { id: "srv_caldavs", type: "SRV", name: `_caldavs._tcp.${domain}`, value: `1 443 ${host}`, priority: 0, required: false, where: "dns", section: "autoconfig", ...st(good, `0 1 443 ${host}`) },
    { id: "srv_carddavs", type: "SRV", name: `_carddavs._tcp.${domain}`, value: `1 443 ${host}`, priority: 0, required: false, where: "dns", section: "autoconfig", ...st(false, "") },
  ];
  if (mode !== "none") {
    const txt = `v=STSv1; id=${mockStsId(mode, host)}`;
    out.push(
      { id: "mta_sts", type: "TXT", name: `_mta-sts.${domain}`, value: txt, priority: null, required: false, where: "dns", section: "mta_sts", ...st(good, txt) },
      { id: "mta_sts_host", type: "CNAME", name: `mta-sts.${domain}`, value: host, priority: null, required: false, where: "dns", section: "mta_sts", ...st(good, host) },
    );
  }
  const rpt = `v=TLSRPTv1; rua=mailto:tls-reports@${host}`;
  out.push({ id: "tlsrpt", type: "TXT", name: `_smtp._tls.${domain}`, value: rpt, priority: null, required: false, where: "dns", section: "mta_sts", ...st(good, rpt) });
  return out;
}

interface MockImport extends s.MailImportDetail {
  domainId: number;
  ticks: number;
}

export function createMailFeaturesMock(d: {
  id: () => number;
  domains: () => DomainRef[];
  mailboxes: () => MailboxRef[];
  addressTaken: (address: string) => boolean;
  userName: (id: number) => string | null;
  aliasCount: (uid: number) => number;
}) {
  const dom = (id: number, owner: number | null) => d.domains().find((x) => x.id === id && (owner === null || x.ownerUserId === owner)) ?? fail("NOT_FOUND", "MAIL_DOMAIN_NOT_FOUND");
  const boxOf = (id: number, owner: number | null) => {
    const m = d.mailboxes().find((x) => x.id === id) ?? fail("NOT_FOUND", "MAIL_MAILBOX_NOT_FOUND");
    dom(m.domainId, owner);
    return m;
  };

  // ---------- gedeelde mailboxen ----------
  const members = new Map<number, s.MailMailboxMember[]>();
  const support = d.mailboxes().find((m) => m.address === "support@panel.test");
  if (support) {
    support.shared = true;
    members.set(support.id, [
      { memberId: 1, address: "sanne@panel.test", rights: "write", sendAs: true },
      { memberId: 6, address: "anna@panel.test", rights: "read", sendAs: false },
    ]);
  }
  const mailboxOut = (m: MailboxRef): s.MailMailbox => ({ ...m, usedBytes: m.usedBytes, shared: !!m.shared, memberCount: members.get(m.id)?.length ?? 0 });

  // ---------- lijsten ----------
  const lists: s.MailList[] = [
    { id: 9001, domainId: 1, address: "team@panel.test", name: "Team", membersOnly: true, active: true, members: ["anna@panel.test", "kees@panel.test", "sanne@panel.test"], createdAt: ago(20 * D) },
    { id: 9002, domainId: 1, address: "nieuwsbrief@panel.test", name: "Nieuwsbrief", membersOnly: false, active: true, members: ["lezer@example.com", "info@panel.test"], createdAt: ago(5 * D) },
    { id: 9003, domainId: 4, address: "familie-lijst@blokgenoot.test", name: "Familie", membersOnly: true, active: true, members: ["jij@blokgenoot.test", "familie@blokgenoot.test"], createdAt: ago(9 * D) },
  ];
  const listOf = (id: number, owner: number | null) => {
    const l = lists.find((x) => x.id === id) ?? fail("NOT_FOUND", "MAIL_LIST_NOT_FOUND");
    dom(l.domainId, owner);
    return l;
  };

  // ---------- import ----------
  const imports: MockImport[] = [
    { id: 9101, domainId: 1, mailboxId: 5, address: "kees@panel.test", host: "imap.oldprovider.test", port: 993, security: "ssl", username: "kees@oldprovider.test", hasPassword: false, status: "completed", messagesTotal: 1840, messagesTransferred: 1832, messagesSkipped: 8, bytesTransferred: 412_000_000, foldersTotal: 9, foldersDone: 9, error: null, runs: 1, createdAt: ago(3 * D), startedAt: ago(3 * D), finishedAt: ago(3 * D - 40 * 60_000), log: "Host1: imap.oldprovider.test says it has CAPABILITY for AUTHENTICATE PLAIN\nFolders synced: 9/9\nMessages transferred : 1832\nMessages skipped : 8\n", ticks: 99 },
    { id: 9102, domainId: 1, mailboxId: 6, address: "anna@panel.test", host: "mail.example.test", port: 993, security: "ssl", username: "anna", hasPassword: true, status: "running", messagesTotal: 5200, messagesTransferred: 1300, messagesSkipped: 0, bytesTransferred: 210_000_000, foldersTotal: 14, foldersDone: 3, error: null, runs: 1, createdAt: ago(20 * 60_000), startedAt: ago(19 * 60_000), finishedAt: null, log: "Host1 folders list: INBOX Sent Archive …\nmsg INBOX/1300 {18234} copied to INBOX/1300\n", ticks: 0 },
  ];
  const advance = (i: MockImport) => {
    if (i.status !== "running") return;
    i.ticks++;
    i.messagesTransferred = Math.min(i.messagesTotal ?? 0, i.messagesTransferred + 350);
    i.bytesTransferred += 40_000_000;
    i.foldersDone = Math.min(i.foldersTotal ?? 0, i.foldersDone + 1);
    i.log += `msg INBOX/${i.messagesTransferred} copied\n`;
    if (i.messagesTransferred >= (i.messagesTotal ?? 0)) {
      i.status = "completed";
      i.finishedAt = new Date();
      i.hasPassword = false;
      i.log += `Messages transferred : ${i.messagesTransferred}\n`;
    }
  };
  const importOut = (i: MockImport): s.MailImport => {
    const { log: _l, ticks: _t, domainId: _d, ...rest } = i;
    return rest;
  };
  const importOf = (id: number, owner: number | null) => {
    const i = imports.find((x) => x.id === id) ?? fail("NOT_FOUND", "MAIL_IMPORT_NOT_FOUND");
    dom(i.domainId, owner);
    return i;
  };

  // ---------- backups ----------
  const policies: s.MailBackupPolicy[] = [
    { id: 9201, name: "Elke nacht", domainId: 1, domain: "panel.test", ownerUserId: null, ownerName: null, s3TargetId: 1, s3TargetName: "Backups", cron: "30 2 * * *", keep: 7, active: true, lastRunAt: ago(8 * H), nextRunAt: new Date(Date.now() + 16 * H), lastResult: "completed", createdAt: ago(40 * D) },
    { id: 9202, name: "Klant wekelijks", domainId: null, domain: null, ownerUserId: 2, ownerName: d.userName(2), s3TargetId: 1, s3TargetName: "Backups", cron: "0 4 * * 0", keep: 4, active: true, lastRunAt: ago(3 * D), nextRunAt: new Date(Date.now() + 4 * D), lastResult: "partial", createdAt: ago(30 * D) },
  ];
  type MockBackup = s.MailBackupDetail;
  const item = (address: string, mailboxId: number | null, size: number, status: s.MailBackupItem["status"] = "completed"): s.MailBackupItem => ({
    id: d.id(), address, mailboxId, sizeBytes: status === "completed" ? size : null, sha256: status === "completed" ? "ab".repeat(32) : null, md5: status === "completed" ? "cd".repeat(16) : null, status, error: status === "failed" ? "mailbox busy" : null, restoreStatus: null, restoreFolder: null, restoreError: null, restoredAt: null, verification: status === "completed" ? { status: "ok", at: new Date(Date.now() - 2 * 86_400_000), error: null, folders: 4, messages: 120, bytes: size * 3, empty: false, md5Checked: true, durationMs: 2100 } : null,
  });
  const backups: MockBackup[] = [];
  for (let i = 0; i < 4; i++) {
    const items = d.mailboxes().filter((m) => m.domainId === 1).slice(0, 6).map((m) => item(m.address, m.id, 20_000_000 + m.id * 1_000_000));
    backups.push({ id: 9300 + i, policyId: 9201, name: `Elke nacht ${ago((i + 1) * D).toISOString().slice(0, 10)}`, domainId: 1, domain: "panel.test", ownerUserId: null, s3TargetName: "Backups", status: "completed", sizeBytes: items.reduce((n, x) => n + (x.sizeBytes ?? 0), 0), mailboxCount: items.length, error: null, createdAt: ago((i + 1) * D), completedAt: ago((i + 1) * D - 10 * 60_000), items });
  }
  {
    const items = d.mailboxes().filter((m) => m.domainId === 4).map((m, i) => item(m.address, m.id, 5_000_000, i === 1 ? "failed" : "completed"));
    backups.push({ id: 9310, policyId: 9202, name: "Klant wekelijks", domainId: null, domain: null, ownerUserId: 2, s3TargetName: "Backups", status: "partial", sizeBytes: 5_000_000, mailboxCount: items.length, error: "1 mailbox failed", createdAt: ago(3 * D), completedAt: ago(3 * D - 5 * 60_000), items });
  }
  const backupDomains = (b: MockBackup) => (b.domainId !== null ? [b.domainId] : d.domains().filter((x) => x.ownerUserId === b.ownerUserId).map((x) => x.id));
  const visible = (b: MockBackup, domainId: number) => backupDomains(b).includes(domainId) && b.items.some((it) => d.mailboxes().find((m) => m.address === it.address)?.domainId === domainId);
  const summary = (b: MockBackup): s.MailBackup => {
    const { items: _i, ...rest } = b;
    return rest;
  };
  const backupOf = (id: number, owner: number | null) => {
    const b = backups.find((x) => x.id === id) ?? fail("NOT_FOUND", "MAIL_BACKUP_NOT_FOUND");
    if (owner !== null) {
      const own = d.domains().filter((x) => x.ownerUserId === owner).map((x) => x.id);
      if (!own.some((id2) => visible(b, id2))) fail("NOT_FOUND", "MAIL_BACKUP_NOT_FOUND");
      return { ...b, items: b.items.filter((it) => own.includes(d.mailboxes().find((m) => m.address === it.address)?.domainId ?? -1)) };
    }
    return b;
  };
  const restore = (owner: number | null) => ({ input }: { input: { itemId: number; folder: string | null } }) => {
    const b = backups.find((x) => x.items.some((it) => it.id === input.itemId)) ?? fail("NOT_FOUND", "MAIL_BACKUP_ITEM_NOT_FOUND");
    const it = backupOf(b.id, owner).items.find((x) => x.id === input.itemId) ?? fail("NOT_FOUND", "MAIL_BACKUP_ITEM_NOT_FOUND");
    if (it.status !== "completed") fail("PRECONDITION_FAILED", "MAIL_BACKUP_INCOMPLETE");
    const real = b.items.find((x) => x.id === it.id)!;
    real.restoreStatus = "running";
    real.restoreFolder = input.folder;
    setTimeout(() => {
      real.restoreStatus = "completed";
      real.restoredAt = new Date();
    }, 3000);
    return { ...real };
  };
  const folders = (owner: number | null) => ({ input }: { input: { mailboxId: number } }) => {
    boxOf(input.mailboxId, owner);
    return { folders: [{ name: "INBOX", messages: 1204 }, { name: "Sent", messages: 310 }, { name: "Archive", messages: 2040 }, { name: "Archive/2024", messages: 880 }, { name: "Drafts", messages: 2 }, { name: "Junk", messages: 14 }, { name: "Trash", messages: 9 }] };
  };

  // ---------- TLS-RPT ----------
  const tlsReports: s.TlsRptReport[] = [];
  for (let i = 0; i < 30; i++) {
    for (const [domainId, domain] of [[1, "panel.test"], [4, "blokgenoot.test"]] as const) {
      const begin = new Date(Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth(), new Date().getUTCDate()) - (i + 1) * D);
      const failure = i % 7 === 3 ? 12 : 0;
      tlsReports.push({
        id: d.id(), domainId, domain, orgName: i % 2 ? "Reporter One" : "Mailbox Test Inc.", contactInfo: "tlsrpt@reporter.test", reportId: `${domain}-${i}`, beginAt: begin, endAt: new Date(begin.getTime() + D - 1000),
        success: 40 + ((i * 7) % 30), failure,
        policies: [{ type: "sts", domain, mx: ["mail.panel.test"], success: 40 + ((i * 7) % 30), failure, failures: failure ? [{ resultType: "certificate-expired", sendingMtaIp: "198.51.100.7", receivingMxHostname: "mail.panel.test", count: failure, reason: null }] : [] }],
        receivedAt: new Date(begin.getTime() + D + H),
      });
    }
  }
  const tlsOverview = (domain: DomainRef | null, days: s.TlsRptOverview["days"]): s.TlsRptOverview => {
    const since = Date.now() - days * D;
    const reps = tlsReports.filter((r) => r.beginAt.getTime() >= since && (!domain || r.domainId === domain.id));
    const perDay = new Map<string, { success: number; failure: number }>();
    for (let i = days - 1; i >= 0; i--) perDay.set(new Date(Date.now() - i * D).toISOString().slice(0, 10), { success: 0, failure: 0 });
    const types = new Map<string, s.TlsRptOverview["failureTypes"][number]>();
    const reporters = new Map<string, s.TlsRptOverview["reporters"][number]>();
    for (const r of reps) {
      const k = r.beginAt.toISOString().slice(0, 10);
      const p = perDay.get(k);
      if (p) {
        p.success += r.success;
        p.failure += r.failure;
      }
      const rep = reporters.get(r.orgName) ?? { orgName: r.orgName, reports: 0, success: 0, failure: 0 };
      rep.reports++;
      rep.success += r.success;
      rep.failure += r.failure;
      reporters.set(r.orgName, rep);
      for (const pol of r.policies)
        for (const f of pol.failures) {
          const t = types.get(f.resultType) ?? { resultType: f.resultType, count: 0, mx: [], sendingIps: [] };
          t.count += f.count;
          if (f.receivingMxHostname && !t.mx.includes(f.receivingMxHostname)) t.mx.push(f.receivingMxHostname);
          if (f.sendingMtaIp && !t.sendingIps.includes(f.sendingMtaIp)) t.sendingIps.push(f.sendingMtaIp);
          types.set(f.resultType, t);
        }
    }
    return {
      domain: domain ? { id: domain.id, domain: domain.domain } : null,
      days,
      reportAddress: "tls-reports@mail.panel.test",
      totals: { reports: reps.length, success: reps.reduce((n, r) => n + r.success, 0), failure: reps.reduce((n, r) => n + r.failure, 0) },
      perDay: [...perDay].map(([date, v]) => ({ date, ...v })),
      failureTypes: [...types.values()],
      reporters: [...reporters.values()],
      record: domain ? { name: `_smtp._tls.${domain.domain}`, value: "v=TLSRPTv1; rua=mailto:tls-reports@mail.panel.test" } : null,
    };
  };
  const tlsPage = (domainId: number | null, page: number, pageSize: number): s.TlsRptReportPage => {
    const all = tlsReports.filter((r) => domainId === null || r.domainId === domainId).sort((a, b) => b.beginAt.getTime() - a.beginAt.getTime());
    return { items: all.slice((page - 1) * pageSize, page * pageSize), total: all.length, page, pageSize };
  };

  // ---------- procedures ----------
  const listProcs = (owner: (ctx: Ctx) => number | null, room: Room): Implementation["mail"]["lists"] => ({
    list: ({ input, ctx }) => {
      dom(input.domainId, owner(ctx));
      return lists.filter((l) => l.domainId === input.domainId).map((l) => ({ ...l, members: [...l.members] }));
    },
    create: ({ input, ctx }) => {
      const x = dom(input.domainId, owner(ctx));
      if (!x.verifiedAt) fail("PRECONDITION_FAILED", "MAIL_DOMAIN_UNVERIFIED");
      const address = `${input.localPart}@${x.domain}`;
      if (d.addressTaken(address)) fail("CONFLICT", "MAIL_ADDRESS_EXISTS");
      if (input.members.includes(address)) fail("BAD_REQUEST", "MAIL_INVALID_MEMBER");
      room(x.ownerUserId, { aliases: 1 });
      const l: s.MailList = { id: d.id(), domainId: x.id, address, name: input.name, membersOnly: input.membersOnly, active: input.active, members: [...new Set(input.members)].sort(), createdAt: new Date() };
      lists.push(l);
      return { ...l };
    },
    update: ({ input, ctx }) => {
      const l = listOf(input.id, owner(ctx));
      if (input.members?.includes(l.address)) fail("BAD_REQUEST", "MAIL_INVALID_MEMBER");
      if (input.name !== undefined) l.name = input.name;
      if (input.membersOnly !== undefined) l.membersOnly = input.membersOnly;
      if (input.active !== undefined) l.active = input.active;
      if (input.members) l.members = [...new Set(input.members)].sort();
      return { ...l, members: [...l.members] };
    },
    delete: ({ input, ctx }) => {
      const l = listOf(input.id, owner(ctx));
      lists.splice(lists.indexOf(l), 1);
      return ok;
    },
  });

  const importProcs = (owner: (ctx: Ctx) => number | null): Implementation["mail"]["imports"] => ({
    list: ({ input, ctx }) => {
      dom(input.domainId, owner(ctx));
      return imports.filter((i) => i.domainId === input.domainId).map((i) => (advance(i), importOut(i)));
    },
    get: ({ input, ctx }) => {
      const i = importOf(input.id, owner(ctx));
      advance(i);
      const { ticks: _t, domainId: _d, ...rest } = i;
      return rest;
    },
    create: ({ input, ctx }) => {
      const m = boxOf(input.mailboxId, owner(ctx));
      if (imports.some((i) => i.mailboxId === m.id && i.status === "running")) fail("CONFLICT", "MAIL_IMPORT_RUNNING");
      if (/^(localhost|127\.|10\.|192\.168\.)/.test(input.host)) fail("BAD_REQUEST", "MAIL_IMPORT_HOST_FORBIDDEN");
      const i: MockImport = { id: d.id(), domainId: m.domainId, mailboxId: m.id, address: m.address, host: input.host, port: input.port, security: input.security, username: input.username, hasPassword: true, status: "running", messagesTotal: 1200, messagesTransferred: 0, messagesSkipped: 0, bytesTransferred: 0, foldersTotal: 6, foldersDone: 0, error: null, runs: 1, createdAt: new Date(), startedAt: new Date(), finishedAt: null, log: `Host1: ${input.host}:${input.port} connecting…\n`, ticks: 0 };
      imports.push(i);
      return importOut(i);
    },
    rerun: ({ input, ctx }) => {
      const i = importOf(input.id, owner(ctx));
      if (i.status === "running" || i.status === "pending") fail("CONFLICT", "MAIL_IMPORT_RUNNING");
      if (!i.hasPassword && !input.password) fail("PRECONDITION_FAILED", "MAIL_IMPORT_PASSWORD_REQUIRED");
      Object.assign(i, { status: "running", runs: i.runs + 1, hasPassword: true, startedAt: new Date(), finishedAt: null, error: null, messagesTransferred: 0, messagesSkipped: i.messagesTransferred, foldersDone: 0 });
      return importOut(i);
    },
    cancel: ({ input, ctx }) => {
      const i = importOf(input.id, owner(ctx));
      if (i.status === "running" || i.status === "pending") Object.assign(i, { status: "cancelled", finishedAt: new Date(), hasPassword: false });
      return importOut(i);
    },
    delete: ({ input, ctx }) => {
      const i = importOf(input.id, owner(ctx));
      if (i.status === "running" || i.status === "pending") fail("CONFLICT", "MAIL_IMPORT_RUNNING");
      imports.splice(imports.indexOf(i), 1);
      return ok;
    },
  });

  let davEnabled = true;
  const davStatus = (): s.MailDavStatus => ({ configured: true, enabled: davEnabled, running: davEnabled, url: "https://mail.panel.test/dav/" });

  return {
    mailboxOut,
    listTaken: (address: string) => lists.some((l) => l.address === address),
    listCount: (domainIds: number[]) => lists.filter((l) => domainIds.includes(l.domainId)).length,
    sharedMailboxes: (
      owner: (ctx: Ctx) => number | null,
      box: (id: number, owner: number | null) => MailboxRef,
      domain: (id: number, owner: number | null) => DomainRef,
      unverified: (x: never) => void,
      room: Room,
    ): Pick<Implementation["mail"]["mailboxes"], "createShared" | "members" | "setMembers"> => ({
      createShared: ({ input, ctx }) => {
        const x = domain(input.domainId, owner(ctx));
        (unverified as (x: DomainRef) => void)(x);
        const address = `${input.localPart}@${x.domain}`;
        if (d.addressTaken(address)) fail("CONFLICT", "MAIL_ADDRESS_EXISTS");
        room(x.ownerUserId, { mailboxes: 1, storageMb: input.quotaMb });
        const m: MailboxRef = { id: d.id(), domainId: x.id, localPart: input.localPart, address, name: input.name, quotaMb: input.quotaMb, usedBytes: null, lastLogin: null, active: true, createdAt: new Date(), shared: true, sendBlockedAt: null };
        d.mailboxes().push(m);
        return mailboxOut(m);
      },
      members: ({ input, ctx }) => {
        box(input.mailboxId, owner(ctx));
        return (members.get(input.mailboxId) ?? []).map((m) => ({ ...m }));
      },
      setMembers: ({ input, ctx }) => {
        const m = box(input.mailboxId, owner(ctx));
        if (!m.shared) fail("PRECONDITION_FAILED", "MAIL_NOT_SHARED");
        const ownerId = d.domains().find((x) => x.id === m.domainId)?.ownerUserId ?? null;
        const out: s.MailMailboxMember[] = [];
        for (const want of input.members) {
          const mem = d.mailboxes().find((x) => x.id === want.memberId);
          const memDom = mem ? d.domains().find((x) => x.id === mem.domainId) : undefined;
          if (!mem || mem.id === m.id || mem.shared || !memDom || memDom.ownerUserId !== ownerId) fail("BAD_REQUEST", "MAIL_INVALID_MEMBER");
          out.push({ memberId: mem!.id, address: mem!.address, rights: want.rights, sendAs: want.sendAs });
        }
        members.set(m.id, out);
        return out.map((x) => ({ ...x }));
      },
    }),
    admin: (room: Room) => ({
      lists: listProcs(() => null, room),
      imports: importProcs(() => null),
      backups: {
        policies: () => policies.map((p) => ({ ...p })),
        createPolicy: ({ input }) => {
          const x = input.domainId !== null ? dom(input.domainId, null) : null;
          const p: s.MailBackupPolicy = { id: d.id(), name: input.name, domainId: input.domainId, domain: x?.domain ?? null, ownerUserId: input.ownerUserId, ownerName: input.ownerUserId ? d.userName(input.ownerUserId) : null, s3TargetId: input.s3TargetId ?? 1, s3TargetName: "Backups", cron: input.cron, keep: input.keep, active: input.active, lastRunAt: null, nextRunAt: new Date(Date.now() + 6 * H), lastResult: null, createdAt: new Date() };
          policies.push(p);
          return { ...p };
        },
        updatePolicy: ({ input }) => {
          const p = policies.find((x) => x.id === input.id) ?? fail("NOT_FOUND", "MAIL_BACKUP_POLICY_NOT_FOUND");
          const { id: _id, ...rest } = input;
          for (const [k, v] of Object.entries(rest)) if (v !== undefined) (p as Record<string, unknown>)[k] = v;
          return { ...p };
        },
        deletePolicy: ({ input }) => {
          const p = policies.find((x) => x.id === input.id) ?? fail("NOT_FOUND", "MAIL_BACKUP_POLICY_NOT_FOUND");
          policies.splice(policies.indexOf(p), 1);
          return ok;
        },
        list: ({ input }) => backups.filter((b) => (input.domainId === null || b.domainId === input.domainId) && (input.ownerUserId === null || b.ownerUserId === input.ownerUserId)).map(summary),
        get: ({ input }) => backupOf(input.id, null),
        create: ({ input }) => {
          if (backups.some((b) => b.status === "running" && b.domainId === input.domainId && b.ownerUserId === input.ownerUserId)) fail("CONFLICT", "MAIL_BACKUP_RUNNING");
          const ids = input.domainId !== null ? [dom(input.domainId, null).id] : d.domains().filter((x) => x.ownerUserId === input.ownerUserId).map((x) => x.id);
          const items = d.mailboxes().filter((m) => ids.includes(m.domainId)).map((m) => item(m.address, m.id, 10_000_000, "pending"));
          const b: MockBackup = { id: d.id(), policyId: null, name: input.name ?? `Backup ${new Date().toISOString().slice(0, 16).replace("T", " ")}`, domainId: input.domainId, domain: input.domainId ? dom(input.domainId, null).domain : null, ownerUserId: input.ownerUserId, s3TargetName: "Backups", status: "running", sizeBytes: null, mailboxCount: items.length, error: null, createdAt: new Date(), completedAt: null, items };
          backups.unshift(b);
          setTimeout(() => {
            b.status = "completed";
            b.completedAt = new Date();
            for (const it of b.items) Object.assign(it, { status: "completed", sizeBytes: 10_000_000, sha256: "cd".repeat(32) });
            b.sizeBytes = b.items.length * 10_000_000;
          }, 4000);
          return summary(b);
        },
        delete: ({ input }) => {
          const b = backups.find((x) => x.id === input.id) ?? fail("NOT_FOUND", "MAIL_BACKUP_NOT_FOUND");
          if (b.status === "running") fail("CONFLICT", "MAIL_BACKUP_RUNNING");
          backups.splice(backups.indexOf(b), 1);
          return ok;
        },
        restore: restore(null),
        folders: folders(null),
      } satisfies Implementation["mail"]["backups"],
      dav: {
        status: () => davStatus(),
        enable: () => ((davEnabled = true), davStatus()),
        disable: () => ((davEnabled = false), davStatus()),
      } satisfies Implementation["mail"]["dav"],
    }),
    customer: (owner: (ctx: Ctx) => number, room: Room) => ({
      lists: listProcs(owner, room),
      imports: importProcs(owner),
      backups: {
        list: ({ input, ctx }) => {
          dom(input.domainId, owner(ctx));
          return backups.filter((b) => visible(b, input.domainId)).map((b) => summary(backupOf(b.id, owner(ctx))));
        },
        get: ({ input, ctx }) => backupOf(input.id, owner(ctx)),
        restore: ({ input, ctx }) => restore(owner(ctx))({ input }),
        folders: ({ input, ctx }) => folders(owner(ctx))({ input }),
      } satisfies Implementation["myMail"]["backups"],
    }),
    tlsrpt: {
      mail: {
        overview: ({ input }) => tlsOverview(input.domainId === null ? null : dom(input.domainId, null), input.days),
        reports: ({ input }) => tlsPage(input.domainId, input.page, input.pageSize),
        fetchNow: () => ({ fetched: 2, stored: 2, duplicates: 0, unknownDomain: 0, invalid: 0, remaining: 0 }),
      } satisfies Implementation["mail"]["tlsrpt"],
      myMail: {
        overview: ({ input, ctx }) => tlsOverview(dom(input.domainId, ctx.session!.userId), input.days),
        reports: ({ input, ctx }) => {
          dom(input.domainId, ctx.session!.userId);
          return tlsPage(input.domainId, input.page, input.pageSize);
        },
      } satisfies Implementation["myMail"]["tlsrpt"],
    },
  };
}
