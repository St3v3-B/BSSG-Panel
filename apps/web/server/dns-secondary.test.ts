/**
 * Nodes als secundaire nameserver (panelkant): rechten, aan/uit per node met TSIG (versleuteld, roteren), de lijst
 * voor de primaire (onNameserversChanged: NS-set, sleutels), de configuratie voor de daemon (alleen met het
 * node-token), aanmelden via --dns-secondary, statusmeldingen met achterstand per zone, meldingen bij uitval en
 * achterstand, poortcontrole, glue-records en waarschuwingen.
 */
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { GET as dnsConfig } from "@/app/api/remote/dns/route";
import { POST as dnsEnroll } from "@/app/api/remote/dns/enroll/route";
import { POST as dnsReport } from "@/app/api/remote/dns/status/route";
import { getDb, schema } from "./db";
import { daemonUrlOverrides } from "./daemon";
import { listNameservers, onNameserversChanged, registerDnsPrimary, upsertNameserver, type Nameserver } from "./dns-nameservers";
import { checkNameservers, resetDnsMonitor, setPortProbe, setWarnings } from "./dns-secondary";
import { decrypt } from "./lib/crypto";
import { delivery, flushNotify, resetNotify } from "./notify";
import { FakeDaemon } from "./test/fake-daemon";
import { OWNER, useHarness, type TestUser } from "./test/harness";

const h = useHarness();
let admin: TestUser, player: TestUser;
let nodeB = 0, tokenB = "", nodeC = 0, tokenC = "";
let d2: FakeDaemon;
const calls: Nameserver[][] = [];
let unsubscribe: () => void = () => {};
const primary = new Map<string, number>();

const req = (path: string, token: string, body?: unknown) =>
  new Request(`http://panel.test${path}`, {
    method: body === undefined ? "GET" : "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
const params = { params: Promise.resolve({}) } as never;
const refreshes = (d: FakeDaemon) => d.requests.filter((r) => r.method === "POST" && r.path === "/api/dns/refresh").length;
const row = async (nodeId: number) => (await getDb().select().from(schema.dnsNameservers).where(eq(schema.dnsNameservers.nodeId, nodeId)))[0]!;
const waitFor = async (f: () => boolean, ms = 3000) => {
  const end = Date.now() + ms;
  while (!f() && Date.now() < end) await new Promise((r) => setTimeout(r, 20));
};

beforeAll(async () => {
  admin = await h.user({ discordId: OWNER, name: "eigenaar", admin: true, totp: true });
  player = await h.user({ discordId: "290000000000000003", name: "speler" });
  const b = await admin.api.admin.nodes.create({ name: "node2", fqdn: "node2.test", daemonPort: 8080, sftpPort: 2023, maxRamMb: 0, maxDiskMb: 0, s3TargetId: null });
  nodeB = b.node.id;
  tokenB = b.token;
  d2 = new FakeDaemon(b.token);
  daemonUrlOverrides.set(nodeB, await d2.start());
  const c = await admin.api.admin.nodes.create({ name: "node3", fqdn: "node3.test", daemonPort: 8080, sftpPort: 2023, maxRamMb: 0, maxDiskMb: 0, s3TargetId: null });
  nodeC = c.node.id;
  tokenC = c.token;
  await getDb().update(schema.nodes).set({ publicIp: "203.0.113.30" }).where(eq(schema.nodes.id, nodeC));
  unsubscribe = onNameserversChanged((list) => {
    calls.push(list);
  });
  registerDnsPrimary({ zoneSerials: async (names) => new Map(names.filter((n) => primary.has(n)).map((n) => [n, primary.get(n)!])), hasZone: async (z) => z === "panel.test" });
  delivery.inline = true;
  resetNotify();
}, 180_000);
afterAll(async () => {
  unsubscribe();
  registerDnsPrimary({});
  setPortProbe(null);
  daemonUrlOverrides.clear();
  await d2?.stop();
});

describe("secundaire nameservers op nodes", () => {
  it("alleen admins (met TOTP)", async () => {
    await expect(player.api.admin.nodes.dnsStatus({ id: nodeB })).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(player.api.admin.nodes.setDns({ id: nodeB, enabled: true, hostname: "ns2.panel.test", ipv4: "198.51.100.20", ipv6: null })).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(player.api.admin.nodes.rotateDnsTsig({ id: nodeB })).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(player.api.admin.nodes.checkDnsPort({ id: nodeB })).rejects.toMatchObject({ code: "FORBIDDEN" });
  });

  it("begin: alleen de primaire (ns1.<domein>), waarschuwing één nameserver; config voor de node: onbekend", async () => {
    const st = await admin.api.admin.nodes.dnsStatus({ id: nodeB });
    expect(st).toMatchObject({ available: true, enabled: false, hostname: null, suggestedHostname: "ns2.panel.test", tsig: null, health: "disabled", nsDomain: "panel.test", catalog: "catalog.invalid." });
    expect(st.nameservers.map((n) => [n.hostname, n.role])).toEqual([["ns1.panel.test", "primary"]]);
    expect(st.warnings.map((w) => w.kind)).toContain("single_nameserver");
    expect(await (await dnsConfig(req("/api/remote/dns", tokenB), params)).json()).toEqual({ enabled: false, known: false });
    // De lokale node is de primaire.
    expect((await admin.api.admin.nodes.dnsStatus({ id: h.localNodeId })).available).toBe(false);
    await expect(admin.api.admin.nodes.setDns({ id: h.localNodeId, enabled: true, hostname: "ns9.panel.test", ipv4: "192.0.2.9", ipv6: null })).rejects.toMatchObject({ message: expect.stringMatching(/^DNS_LOCAL_IS_PRIMARY/) });
    await expect(admin.api.admin.nodes.setDns({ id: nodeB, enabled: true, hostname: "ns2.panel.test", ipv4: null, ipv6: null })).rejects.toMatchObject({ message: expect.stringMatching(/^DNS_IP_REQUIRED/) });
    await expect(admin.api.admin.nodes.setDns({ id: nodeB, enabled: true, hostname: "ns1.panel.test", ipv4: "198.51.100.20", ipv6: null })).rejects.toMatchObject({ code: "CONFLICT", message: "DNS_HOSTNAME_TAKEN" });
    await expect(admin.api.admin.nodes.rotateDnsTsig({ id: nodeB })).rejects.toMatchObject({ message: "DNS_NOT_CONFIGURED" });
  });

  it("aanzetten: TSIG versleuteld, lijst naar de primaire, daemon gepord; geheim nooit naar de browser", async () => {
    // Zonder adres van de primaire kan de node nog niets: config blijft uit.
    await upsertNameserver({ nodeId: h.localNodeId, role: "primary", hostname: "ns1.panel.test", ipv4: "192.0.2.1", ipv6: "2001:db8::1" });
    const before = refreshes(d2);
    calls.length = 0;
    const st = await admin.api.admin.nodes.setDns({ id: nodeB, enabled: true, hostname: "ns2.panel.test", ipv4: "198.51.100.20", ipv6: "2001:db8:2::20" });
    expect(st).toMatchObject({ enabled: true, hostname: "ns2.panel.test", ipv4: "198.51.100.20", tsig: { name: `panel-ns-node${nodeB}-g1.`, algorithm: "hmac-sha256" } });
    const r = await row(nodeB);
    const secret = decrypt(r.tsigKeyEnc!);
    expect(Buffer.from(secret, "base64")).toHaveLength(32);
    expect(JSON.stringify(st)).not.toContain(secret);
    expect(st.warnings.map((w) => w.kind)).not.toContain("single_nameserver");
    // De primaire kreeg de NS-set met de sleutel.
    expect(calls).toHaveLength(1);
    expect(calls[0]!.map((n) => n.hostname)).toEqual(["ns1.panel.test", "ns2.panel.test"]);
    expect(calls[0]!.find((n) => n.role === "secondary")).toMatchObject({ tsigKeyName: `panel-ns-node${nodeB}-g1.`, tsigSecret: secret, ipv4: "198.51.100.20" });
    await waitFor(() => refreshes(d2) > before);
    expect(refreshes(d2)).toBeGreaterThan(before);
    // Glue voor de NS-hostnamen; het NS-domein staat op de eigen DNS, dus automatisch.
    expect(st.glue).toEqual([
      { hostname: "ns1.panel.test", type: "A", value: "192.0.2.1", auto: true },
      { hostname: "ns1.panel.test", type: "AAAA", value: "2001:db8::1", auto: true },
      { hostname: "ns2.panel.test", type: "A", value: "198.51.100.20", auto: true },
      { hostname: "ns2.panel.test", type: "AAAA", value: "2001:db8:2::20", auto: true },
    ]);
    // De daemon krijgt alles, alleen met zijn eigen token.
    const cfg = await (await dnsConfig(req("/api/remote/dns", tokenB), params)).json();
    expect(cfg).toEqual({ enabled: true, known: true, hostname: "ns2.panel.test", catalog: "catalog.invalid.", primaries: ["192.0.2.1", "2001:db8::1"], tsig: { name: `panel-ns-node${nodeB}-g1.`, algorithm: "hmac-sha256", secret } });
    expect((await dnsConfig(req("/api/remote/dns", "wrong-token"), params)).status).toBe(401);
    expect(await (await dnsConfig(req("/api/remote/dns", tokenC), params)).json()).toEqual({ enabled: false, known: false });
    const act = await getDb().select().from(schema.activityLog).where(eq(schema.activityLog.action, "admin.node.dns"));
    expect(act.length).toBeGreaterThan(0);
    expect(JSON.stringify(act)).not.toContain(secret);
  });

  it("sleutel roteren: nieuwe naam en geheim, primaire en node bijgewerkt", async () => {
    const old = decrypt((await row(nodeB)).tsigKeyEnc!);
    calls.length = 0;
    const st = await admin.api.admin.nodes.rotateDnsTsig({ id: nodeB });
    expect(st.tsig!.name).toBe(`panel-ns-node${nodeB}-g2.`);
    const now = decrypt((await row(nodeB)).tsigKeyEnc!);
    expect(now).not.toBe(old);
    expect(calls[0]!.find((n) => n.role === "secondary")).toMatchObject({ tsigKeyName: `panel-ns-node${nodeB}-g2.`, tsigSecret: now });
    expect((await (await dnsConfig(req("/api/remote/dns", tokenB), params)).json()).tsig.secret).toBe(now);
  });

  it("melding van de node: serial per zone naast de primaire, achterstand, melding na N minuten, en weer in sync", async () => {
    primary.set("example.test.", 10).set("two.test.", 5);
    const t0 = new Date();
    const report = (serial: number) => ({
      enabled: true, configured: true, running: true, tsig_key_name: `panel-ns-node${nodeB}-g2.`, error: null, errors: [],
      zones: [
        { name: "catalog.invalid.", serial: 99, catalog: true, last_transfer_at: t0.toISOString(), last_refresh_at: null },
        { name: "example.test.", serial, last_transfer_at: t0.toISOString(), last_refresh_at: t0.toISOString() },
        { name: "two.test.", serial: 5, last_transfer_at: t0.toISOString(), last_refresh_at: t0.toISOString() },
      ],
    });
    expect((await dnsReport(req("/api/remote/dns/status", tokenB, { zones: "x" }), params)).status).toBe(400);
    expect((await dnsReport(req("/api/remote/dns/status", tokenB, report(9)), params)).status).toBe(204);
    let st = await admin.api.admin.nodes.dnsStatus({ id: nodeB });
    expect(st.health).toBe("lagging");
    expect(st.zones.map((z) => [z.name, z.serial, z.primarySerial, z.inSync])).toEqual([
      ["example.test.", 9, 10, false],
      ["two.test.", 5, 5, true],
    ]);
    expect(st.warnings.map((w) => w.kind)).toContain("lagging");
    expect(st.nameservers.find((n) => n.hostname === "ns2.panel.test")).toMatchObject({ health: "lagging", zones: 2, behind: 1 });
    const dash = await admin.api.admin.dashboard();
    expect(dash.alerts.some((a) => a.kind === "dns_nameserver" && a.nodeId === nodeB)).toBe(true);
    // Een tweede melding houdt het begin van de achterstand vast.
    const lagSince = st.zones[0]!.lagSince!;
    await dnsReport(req("/api/remote/dns/status", tokenB, report(9)), params);
    expect((await admin.api.admin.nodes.dnsStatus({ id: nodeB })).zones[0]!.lagSince).toEqual(lagSince);

    // Monitor: korter dan N minuten achter = nog geen melding; daarna één melding aan de admins.
    const inbox = async () => (await getDb().select().from(schema.notifications).where(eq(schema.notifications.userId, admin.id))).filter((n) => n.title.startsWith("Nameserver"));
    resetDnsMonitor();
    // De node meldt elke minuut; hier doen we alsof de laatste melding net binnen is.
    const touch = async (at: Date) => {
      const r = await row(nodeB);
      await getDb().update(schema.dnsNameservers).set({ status: { ...r.status!, reportedAt: at.toISOString() } }).where(eq(schema.dnsNameservers.id, r.id));
      return at;
    };
    await checkNameservers(await touch(new Date(lagSince.getTime() + 60_000)));
    await flushNotify();
    expect(await inbox()).toHaveLength(0);
    await checkNameservers(await touch(new Date(lagSince.getTime() + 16 * 60_000)));
    await checkNameservers(await touch(new Date(lagSince.getTime() + 17 * 60_000)));
    await flushNotify();
    expect((await inbox()).map((n) => n.title)).toEqual(["Nameserver behind the primary"]);
    // NOTIFY kwam aan: serial gelijk → in sync, melding "weer in orde".
    await dnsReport(req("/api/remote/dns/status", tokenB, report(10)), params);
    st = await admin.api.admin.nodes.dnsStatus({ id: nodeB });
    expect(st.health).toBe("ok");
    expect(st.zones.every((z) => z.inSync && z.lagSince === null)).toBe(true);
    await checkNameservers();
    await flushNotify();
    expect((await inbox()).map((n) => n.title).sort()).toEqual(["Nameserver behind the primary", "Nameserver in sync again"]);
    // Geen melding meer: onbereikbaar.
    await checkNameservers(new Date(Date.now() + 4 * 60_000));
    await flushNotify();
    expect((await inbox()).map((n) => n.title)).toContain("Nameserver unreachable");
    expect((await row(nodeB)).health).toBe("unreachable");
  });

  it("poort 53 van buitenaf: UDP en TCP apart, uitkomst bewaard; dicht = waarschuwing", async () => {
    const seen: string[] = [];
    setPortProbe(async (ip, zone, tcp) => {
      seen.push(`${ip} ${zone} ${tcp ? "tcp" : "udp"}`);
      if (tcp) throw new Error("timeout (TCP)");
    });
    const r = await admin.api.admin.nodes.checkDnsPort({ id: nodeB });
    expect(r).toMatchObject({ udp: true, tcp: false, error: "TCP: timeout (TCP)" });
    expect(seen.sort()).toEqual(["198.51.100.20 catalog.invalid. tcp", "198.51.100.20 catalog.invalid. udp"]);
    const st = await admin.api.admin.nodes.dnsStatus({ id: nodeB });
    expect(st.portCheck).toMatchObject({ udp: true, tcp: false });
    expect(st.warnings.map((w) => w.kind)).toContain("port_closed");
    await expect(admin.api.admin.nodes.checkDnsPort({ id: nodeC })).rejects.toMatchObject({ message: "DNS_NOT_CONFIGURED" });
  });

  it("aanmelden met --dns-secondary: alleen als de node nog onbekend is; lokale node weigert", async () => {
    calls.length = 0;
    const res = await dnsEnroll(req("/api/remote/dns/enroll", tokenC, { ipv6: "2001:db8:3::30" }), params);
    expect(res.status).toBe(200);
    const cfg = await res.json();
    expect(cfg).toMatchObject({ enabled: true, known: true, hostname: "ns3.panel.test", tsig: { name: `panel-ns-node${nodeC}-g1.` } });
    expect(await row(nodeC)).toMatchObject({ ipv4: "203.0.113.30", ipv6: "2001:db8:3::30", enabled: true });
    expect(calls).toHaveLength(1);
    // De admin zet hem uit; opnieuw aanmelden verandert niets.
    await admin.api.admin.nodes.setDns({ id: nodeC, enabled: false, hostname: "ns3.panel.test", ipv4: "203.0.113.30", ipv6: "2001:db8:3::30" });
    const again = await (await dnsEnroll(req("/api/remote/dns/enroll", tokenC, {}), params)).json();
    expect(again).toEqual({ enabled: false, known: true });
    expect((await row(nodeC)).enabled).toBe(false);
    expect((await dnsEnroll(req("/api/remote/dns/enroll", tokenC, { ipv4: "nope" }), params)).status).toBe(400);
    expect((await dnsEnroll(req("/api/remote/dns/enroll", h.env.NODE_TOKEN!, {}), params)).status).toBe(409);
  });

  it("secundaire uitzetten haalt hem uit de NS-set; de daemon stopt (config uit), de rij en sleutel blijven", async () => {
    calls.length = 0;
    const st = await admin.api.admin.nodes.setDns({ id: nodeB, enabled: false, hostname: "ns2.panel.test", ipv4: "198.51.100.20", ipv6: "2001:db8:2::20" });
    expect(st).toMatchObject({ enabled: false, health: "disabled" });
    expect(calls[0]!.map((n) => n.hostname)).toEqual(["ns1.panel.test"]);
    expect((await listNameservers({ enabledOnly: true })).map((n) => n.hostname)).toEqual(["ns1.panel.test"]);
    expect((await listNameservers()).map((n) => n.hostname)).toEqual(["ns1.panel.test", "ns2.panel.test", "ns3.panel.test"]);
    expect(await (await dnsConfig(req("/api/remote/dns", tokenB), params)).json()).toEqual({ enabled: false, known: true });
    expect(st.glue.map((g) => g.hostname)).toEqual(["ns1.panel.test", "ns1.panel.test"]);
    expect(st.warnings.map((w) => w.kind)).toContain("single_nameserver");
    expect((await row(nodeB)).tsigKeyEnc).not.toBeNull();
    // Een uitgezette secundaire wordt niet bewaakt.
    resetDnsMonitor();
    await checkNameservers(new Date(Date.now() + 60 * 60_000));
    expect((await row(nodeB)).health).toBe("disabled");
  });

  it("node verwijderen haalt zijn nameserver weg (cascade)", async () => {
    await admin.api.admin.nodes.delete({ id: nodeC });
    expect((await listNameservers()).map((n) => n.hostname)).not.toContain("ns3.panel.test");
  });
});

describe("waarschuwingen over de set", () => {
  const ns = (hostname: string, ipv4: string | null, enabled = true) => ({ hostname, ipv4, ipv6: null, enabled, health: "ok", role: "secondary" });
  it("één nameserver, zelfde machine, zelfde /24, geen IP", () => {
    expect(setWarnings([ns("ns1.a.test", "192.0.2.1")]).map((w) => w.kind)).toEqual(["single_nameserver"]);
    expect(setWarnings([ns("ns1.a.test", "192.0.2.1"), ns("ns2.a.test", "192.0.2.1")]).map((w) => w.kind)).toEqual(["same_machine"]);
    expect(setWarnings([ns("ns1.a.test", "192.0.2.1"), ns("ns2.a.test", "192.0.2.77")]).map((w) => w.kind)).toEqual(["same_network"]);
    expect(setWarnings([ns("ns1.a.test", "192.0.2.1"), ns("ns2.a.test", "198.51.100.7")])).toEqual([]);
    expect(setWarnings([ns("ns1.a.test", "192.0.2.1"), ns("ns2.a.test", "192.0.2.2", false)]).map((w) => w.kind)).toEqual(["single_nameserver"]);
    expect(setWarnings([ns("ns1.a.test", "192.0.2.1"), ns("ns2.a.test", null)]).map((w) => w.kind)).toEqual(["no_ip"]);
  });
});
