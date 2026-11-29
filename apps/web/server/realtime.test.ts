import { createDecipheriv, createECDH, createPublicKey, hkdfSync, verify } from "node:crypto";
import type { RealtimeEvent } from "@panel/api";
import { eq } from "drizzle-orm";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { getDb, schema } from "./db";
import { applyServerState, pollAllNow, resetNodeCache } from "./node-cache";
import { delivery, flushNotify, notify, resetNotify } from "./notify";
import { encryptPayload, pushTransport, resetVapidCache } from "./push";
import { deliver, flushRealtime, invalidateAccess, resetRealtime, subscribe, subscriberCount, type Scope } from "./realtime/bus";
import { pumpBackups, pumpStats, resetPump, setPumpFetchers } from "./realtime/pump";
import { eventsResponse, sseConnections } from "./realtime/sse";
import { OWNER, useHarness, type TestUser } from "./test/harness";

const h = useHarness();
let admin: TestUser, owner: TestUser, sub: TestUser, subFiles: TestUser, stranger: TestUser, adminNoTotp: TestUser;
let uuid = "";
let serverId = 0;

/** Verzamelt wat de bus naar een "verbinding" van deze gebruiker stuurt. */
function listen(u: TestUser) {
  const got: RealtimeEvent[] = [];
  const s = subscribe({ ctx: u.ctx, send: (e) => got.push(e) });
  return { got, close: s.unsubscribe };
}

/** Leest SSE-berichten uit een antwoord tot `until` waar is (of timeout). */
const readers = new WeakMap<Response, ReadableStreamDefaultReader<Uint8Array>>();
async function readEvents(res: Response, until: (evs: RealtimeEvent[]) => boolean, ms = 3000) {
  const reader = readers.get(res) ?? res.body!.getReader();
  readers.set(res, reader);
  const dec = new TextDecoder();
  let buf = "";
  const evs: RealtimeEvent[] = [];
  const deadline = Date.now() + ms;
  while (!until(evs) && Date.now() < deadline) {
    const r = await Promise.race([reader.read(), new Promise<{ done: true; value: undefined }>((ok) => setTimeout(() => ok({ done: true, value: undefined }), Math.max(1, deadline - Date.now())))]);
    if (r.done) break;
    buf += dec.decode(r.value, { stream: true });
    let i: number;
    while ((i = buf.indexOf("\n\n")) >= 0) {
      const chunk = buf.slice(0, i);
      buf = buf.slice(i + 2);
      for (const line of chunk.split("\n")) if (line.startsWith("data: ")) evs.push(JSON.parse(line.slice(6)) as RealtimeEvent);
    }
  }
  return { evs, reader };
}

const sse = (cookie: string | null, extra: Record<string, string> = {}, opts: Parameters<typeof eventsResponse>[1] = {}) => {
  const ac = new AbortController();
  return { ac, res: eventsResponse(new Request("http://panel.test/api/events", { headers: { ...(cookie ? { cookie } : {}), "user-agent": "vitest", ...extra }, signal: ac.signal }), opts) };
};

beforeAll(async () => {
  admin = await h.user({ discordId: OWNER, name: "eigenaar", admin: true, totp: true });
  adminNoTotp = await h.user({ discordId: "240000000000000009", name: "halve-admin", admin: true });
  owner = await h.user({ discordId: "240000000000000001", name: "Speler" });
  sub = await h.user({ discordId: "240000000000000002", name: "sub" });
  subFiles = await h.user({ discordId: "240000000000000003", name: "subbestanden" });
  stranger = await h.user({ discordId: "240000000000000004", name: "vreemd" });
  const s = await admin.api.admin.servers.create({
    name: "Live", ownerId: owner.id, nodeId: h.localNodeId, templateId: await h.templateId("testgame"),
    limits: { cpuPct: 200, ramMb: 1024, swapMb: 0, diskMb: 2048 }, allocationIds: [await h.allocation(25701)], variables: {}, startOnInstall: false,
  });
  uuid = s.uuid;
  serverId = (await getDb().select({ id: schema.servers.id }).from(schema.servers).where(eq(schema.servers.uuid, uuid)))[0]!.id;
  await getDb().insert(schema.subusers).values([
    { serverId, userId: sub.id, permissions: ["console.read", "backup.create"] },
    { serverId, userId: subFiles.id, permissions: ["files.read"] },
  ]);
});

beforeEach(() => {
  resetRealtime();
  resetPump();
});

afterEach(() => {
  resetRealtime();
  resetPump();
});

describe("rechtenfiltering op de bus", () => {
  const who = () => ({ admin, adminNoTotp, owner, sub, subFiles, stranger });
  async function receivers(scope: Scope): Promise<string[]> {
    const ls = Object.entries(who()).map(([name, u]) => ({ name, l: listen(u) }));
    await deliver({ type: "backup.changed", uuid }, scope);
    for (const x of ls) x.l.close();
    return ls.filter((x) => x.l.got.length).map((x) => x.name).sort();
  }

  it("server-status: eigenaar, subusers en volledige admin; nooit een vreemde of admin zonder TOTP", async () => {
    expect(await receivers({ kind: "server", uuid, need: "any" })).toEqual(["admin", "owner", "sub", "subFiles"]);
  });
  it("statistieken alleen met console.read, backups alleen met een backuprecht", async () => {
    expect(await receivers({ kind: "server", uuid, need: "console.read" })).toEqual(["admin", "owner", "sub"]);
    expect(await receivers({ kind: "server", uuid, need: "backup" })).toEqual(["admin", "owner", "sub"]);
  });
  it("meldingen alleen voor de ontvanger, admin-gebeurtenissen alleen voor volledige admins", async () => {
    expect(await receivers({ kind: "user", userId: sub.id })).toEqual(["sub"]);
    expect(await receivers({ kind: "admins" })).toEqual(["admin"]);
  });
  it("onbekende server: niemand behalve... niemand", async () => {
    expect(await receivers({ kind: "server", uuid: "00000000-0000-4000-8000-0000000000aa", need: "any" })).toEqual([]);
  });
  it("ingetrokken subuser ziet na invalidateAccess niets meer", async () => {
    const l = listen(subFiles);
    await deliver({ type: "server.status", uuid, status: "online" }, { kind: "server", uuid, need: "any" });
    expect(l.got).toHaveLength(1);
    await getDb().delete(schema.subusers).where(eq(schema.subusers.userId, subFiles.id));
    invalidateAccess(uuid);
    await deliver({ type: "server.status", uuid, status: "offline" }, { kind: "server", uuid, need: "any" });
    expect(l.got).toHaveLength(1);
    l.close();
    await getDb().insert(schema.subusers).values({ serverId, userId: subFiles.id, permissions: ["files.read"] });
    invalidateAccess(uuid);
  });
});

describe("bronnen", () => {
  it("node-monitor: statuswijziging (push van de daemon) → server.status", async () => {
    resetNodeCache();
    await pollAllNow();
    const l = listen(owner);
    const x = listen(stranger);
    await applyServerState(h.localNodeId, uuid, "starting");
    await applyServerState(h.localNodeId, uuid, "starting"); // geen wijziging: niets
    await flushRealtime();
    expect(l.got).toEqual([{ type: "server.status", uuid, status: "starting" }]);
    expect(x.got).toEqual([]);
    l.close();
    x.close();
  });

  it("melding in de inbox → notification naar precies die gebruiker", async () => {
    delivery.inline = true;
    resetNotify();
    const l = listen(owner);
    const x = listen(sub);
    await notify({ kind: "install_failed", error: "boom" }, { server: { uuid, name: "Live" }, hooks: [], admin: false, users: [owner.id] });
    await flushRealtime();
    expect(l.got).toHaveLength(1);
    expect(l.got[0]).toMatchObject({ type: "notification", level: "error", title: "Installation failed", link: `/servers/${uuid}` });
    expect(x.got).toEqual([]);
    l.close();
    x.close();
  });

  it("pomp: stats alleen naar console.read; backup.changed bij begin en einde, plus voortgang", async () => {
    setPumpFetchers({
      stats: async () => [{ uuid, cpu_pct: 12, memory_bytes: 100, memory_limit_bytes: 1000, network_rx_bytes: 1, network_tx_bytes: 2, disk_bytes: 5, disk_limit_bytes: 50, uptime_ms: 1000 }],
      progress: async () => ({ backupId: 1, operation: "backup", phase: "archiving", bytes: 10, totalBytes: 100, percent: 10, etaSeconds: 9, startedAt: new Date().toISOString(), cancellable: true }),
    });
    const o = listen(owner);
    const f = listen(subFiles);
    expect(await pumpStats()).toBe(1);
    await flushRealtime();
    expect(o.got.map((e) => e.type)).toEqual(["server.stats"]);
    expect(f.got).toEqual([]);
    o.got.length = 0;
    const [b] = await getDb().insert(schema.backups).values({ serverId, name: "x", s3Key: "k", status: "running" }).returning();
    expect(await pumpBackups()).toBe(1);
    await flushRealtime();
    expect(o.got.map((e) => e.type).sort()).toEqual(["backup.changed", "backup.progress"]);
    o.got.length = 0;
    await pumpBackups(); // niets veranderd: alleen voortgang
    await flushRealtime();
    expect(o.got.map((e) => e.type)).toEqual(["backup.progress"]);
    o.got.length = 0;
    await getDb().update(schema.backups).set({ status: "completed" }).where(eq(schema.backups.id, b!.id));
    expect(await pumpBackups()).toBe(0);
    await flushRealtime();
    expect(o.got).toEqual([{ type: "backup.changed", uuid }]);
    expect(f.got).toEqual([]);
    await getDb().delete(schema.backups).where(eq(schema.backups.id, b!.id));
    o.close();
    f.close();
  });
});

describe("SSE-eindpunt", () => {
  it("zonder sessie 401; API-sleutel niet toegestaan; TOTP open → 403", async () => {
    expect((await sse(null).res).status).toBe(401);
    const { key } = await owner.api.account.createApiKey({ name: "k", permissions: ["console.read"], expiresAt: null });
    expect((await sse("panel_session=ongeldig", { authorization: `Bearer ${key}` }).res).status).toBe(401);
    const pending = await h.user({ discordId: "240000000000000005", totp: true, verified: false });
    expect((await sse(pending.cookie).res).status).toBe(403);
  });

  it("hello, gefilterde gebeurtenissen en afmelden bij sluiten", async () => {
    const a = sse(owner.cookie);
    const res = await a.res;
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toMatch(/text\/event-stream/);
    expect(res.headers.get("cache-control")).toMatch(/no-transform/);
    const first = await readEvents(res, (e) => e.some((x) => x.type === "hello"));
    expect(first.evs[0]).toMatchObject({ type: "hello", userId: owner.id });
    expect(subscriberCount()).toBe(1);
    await deliver({ type: "notification", id: 1, level: "info", title: "voor sub", link: null }, { kind: "user", userId: sub.id });
    await deliver({ type: "notification", id: 2, level: "info", title: "voor mij", link: null }, { kind: "user", userId: owner.id });
    const more = await readEvents(res, (e) => e.length > 0);
    expect(more.evs).toEqual([{ type: "notification", id: 2, level: "info", title: "voor mij", link: null }]);
    a.ac.abort();
    await new Promise((r) => setTimeout(r, 20));
    expect(subscriberCount()).toBe(0);
    expect(sseConnections(owner.id)).toBe(0);
  });

  it("sessie ingetrokken → de stroom sluit bij de hercontrole (de client verbindt opnieuw en krijgt 401)", async () => {
    const u = await h.user({ discordId: "240000000000000006", name: "weg" });
    const res = await sse(u.cookie, {}, { revalidateMs: 50 }).res;
    const r1 = await readEvents(res, (e) => e.length > 0);
    expect(r1.evs[0]?.type).toBe("hello");
    await getDb().delete(schema.sessions).where(eq(schema.sessions.userId, u.id));
    const end = await Promise.race([r1.reader.read(), new Promise((ok) => setTimeout(() => ok("timeout"), 2000))]);
    expect(end).toMatchObject({ done: true });
    expect(subscriberCount()).toBe(0);
    expect((await sse(u.cookie).res).status).toBe(401);
  });
});

// ---------- Web Push ----------

/** Ontvangerskant van RFC 8291, om te controleren wat het panel verstuurt. */
function decryptPush(body: Buffer, uaPrivate: ReturnType<typeof createECDH>, auth: Buffer): string {
  const salt = body.subarray(0, 16);
  const idlen = body[20]!;
  const asPublic = body.subarray(21, 21 + idlen);
  const ct = body.subarray(21 + idlen);
  const shared = uaPrivate.computeSecret(asPublic);
  const keyInfo = Buffer.concat([Buffer.from("WebPush: info\0"), uaPrivate.getPublicKey(), asPublic]);
  const ikm = Buffer.from(hkdfSync("sha256", shared, auth, keyInfo, 32));
  const cek = Buffer.from(hkdfSync("sha256", ikm, salt, Buffer.from("Content-Encoding: aes128gcm\0"), 16));
  const nonce = Buffer.from(hkdfSync("sha256", ikm, salt, Buffer.from("Content-Encoding: nonce\0"), 12));
  const d = createDecipheriv("aes-128-gcm", cek, nonce);
  d.setAuthTag(ct.subarray(ct.length - 16));
  const plain = Buffer.concat([d.update(ct.subarray(0, ct.length - 16)), d.final()]);
  expect(plain[plain.length - 1]).toBe(2);
  return plain.subarray(0, plain.length - 1).toString();
}

function browserKeys() {
  const ecdh = createECDH("prime256v1");
  ecdh.generateKeys();
  const auth = Buffer.from("0123456789abcdef");
  return { ecdh, auth, keys: { p256dh: ecdh.getPublicKey().toString("base64url"), auth: auth.toString("base64url") } };
}

describe("Web Push", () => {
  const sent: { url: string; headers: Record<string, string>; body: Buffer }[] = [];
  let status = 201;
  beforeAll(() => {
    pushTransport.extraHosts = ["push.example.test"];
    pushTransport.fetch = async (url, init) => {
      const hdrs = Object.fromEntries(Object.entries((init?.headers ?? {}) as Record<string, string>).map(([k, v]) => [k.toLowerCase(), v]));
      sent.push({ url: String(url), headers: hdrs, body: Buffer.from(init!.body as Uint8Array) });
      return new Response(null, { status });
    };
  });
  beforeEach(() => {
    sent.length = 0;
    status = 201;
    resetVapidCache();
  });

  it("versleuteling volgens RFC 8291 is te ontsleutelen door de browser", () => {
    const b = browserKeys();
    const body = encryptPayload(Buffer.from("hallo"), b.keys.p256dh, b.keys.auth);
    expect(body.readUInt32BE(16)).toBe(4096);
    expect(decryptPush(body, b.ecdh, b.auth)).toBe("hallo");
  });

  it("alleen bekende pushdiensten (geen SSRF); max per gebruiker; afmelden", async () => {
    const b = browserKeys();
    await expect(owner.api.account.push.subscribe({ endpoint: "https://127.0.0.1/x", keys: b.keys })).rejects.toThrow(/PUSH_ENDPOINT_NOT_ALLOWED/);
    await expect(owner.api.account.push.subscribe({ endpoint: "https://evil.test/fcm.googleapis.com", keys: b.keys })).rejects.toThrow(/PUSH_ENDPOINT_NOT_ALLOWED/);
    await expect(owner.api.account.push.subscribe({ endpoint: "https://fcm.googleapis.com.evil.test/x", keys: b.keys })).rejects.toThrow(/PUSH_ENDPOINT_NOT_ALLOWED/);
    const d = await owner.api.account.push.subscribe({ endpoint: "https://fcm.googleapis.com/fcm/send/abc", keys: b.keys });
    expect(d.service).toBe("fcm.googleapis.com");
    const cfg = await owner.api.account.push.config();
    expect(cfg.publicKey).toMatch(/^[A-Za-z0-9_-]{87}$/);
    expect(cfg.devices.map((x) => x.id)).toEqual([d.id]);
    // Een ander ziet hem niet en kan hem niet verwijderen.
    expect((await stranger.api.account.push.config()).devices).toEqual([]);
    await stranger.api.account.push.unsubscribe({ id: d.id });
    expect((await owner.api.account.push.config()).devices).toHaveLength(1);
    await owner.api.account.push.unsubscribe({ endpoint: "https://fcm.googleapis.com/fcm/send/abc" });
    expect((await owner.api.account.push.config()).devices).toEqual([]);
  });

  it("testmelding: versleuteld, VAPID-handtekening klopt; 410 ruimt het apparaat op", async () => {
    await expect(sub.api.account.push.test()).rejects.toThrow(/NO_PUSH_DEVICES/);
    const b = browserKeys();
    await sub.api.account.push.subscribe({ endpoint: "https://push.example.test/sub/1", keys: b.keys, name: "Telefoon" });
    expect(await sub.api.account.push.test()).toEqual({ sent: 1, failed: 0 });
    expect(sent).toHaveLength(1);
    const req = sent[0]!;
    expect(req.headers["content-encoding"]).toBe("aes128gcm");
    expect(JSON.parse(decryptPush(req.body, b.ecdh, b.auth))).toMatchObject({ title: "Test notification", link: "/account" });
    const m = /^vapid t=([^,]+), k=(.+)$/.exec(req.headers.authorization!)!;
    const [hd, cl, sig] = m[1]!.split(".");
    const claims = JSON.parse(Buffer.from(cl!, "base64url").toString());
    expect(claims.aud).toBe("https://push.example.test");
    const raw = Buffer.from(m[2]!, "base64url");
    const pub = createPublicKey({ key: { kty: "EC", crv: "P-256", x: raw.subarray(1, 33).toString("base64url"), y: raw.subarray(33).toString("base64url") }, format: "jwk" });
    expect(verify("sha256", Buffer.from(`${hd}.${cl}`), { key: pub, dsaEncoding: "ieee-p1363" }, Buffer.from(sig!, "base64url"))).toBe(true);
    expect((await sub.api.account.push.config()).devices[0]!.lastUsedAt).not.toBeNull();
    status = 410;
    expect(await sub.api.account.push.test()).toEqual({ sent: 0, failed: 1 });
    expect((await sub.api.account.push.config()).devices).toEqual([]);
  });

  it("meldingssysteem: kanaal push per soort aan/uit", async () => {
    delivery.inline = true;
    resetNotify();
    const b = browserKeys();
    await owner.api.account.push.subscribe({ endpoint: "https://push.example.test/owner/1", keys: b.keys });
    await notify({ kind: "backup_failed", name: "nacht", error: "s3 weg" }, { server: { uuid, name: "Live" }, hooks: [], admin: false, users: [owner.id] });
    await flushNotify();
    expect(sent).toHaveLength(1);
    expect(JSON.parse(decryptPush(sent[0]!.body, b.ecdh, b.auth))).toMatchObject({ title: "Backup failed: Live", link: `/servers/${uuid}/backups`, level: "error" });
    sent.length = 0;
    const st = await owner.api.account.setNotificationPrefs({ prefs: { backup_failed: { panel: true, discord: false, email: false, push: false } } });
    expect(st.prefs.backup_failed.push).toBe(false);
    resetNotify();
    await notify({ kind: "backup_failed", name: "nacht", error: "s3 weg" }, { server: { uuid, name: "Live" }, hooks: [], admin: false, users: [owner.id] });
    await flushNotify();
    expect(sent).toHaveLength(0);
    // Standaard staat push aan voor crashes, uit voor geslaagde deploys.
    const prefs = (await owner.api.account.notificationSettings()).prefs;
    expect(prefs.server_crashed.push).toBe(true);
    expect(prefs.deploy_succeeded.push).toBe(false);
    expect(prefs.panel_update).toEqual({ panel: false, discord: false, email: false, push: false }); // admin-soort
  });
});
