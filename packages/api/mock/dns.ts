/** Mock van eigen DNS (`dns.*`, `admin.dnsServer.*`): één actieve zone met panelrecords en eigen records. */
import { TRPCError } from "@trpc/server";
import { absName, contentToValue, normZone, nsHostnameErrors, relName, validateRrset, zoneOfHost, DNS_NEGATIVE_TTL } from "../dns-util";
import type * as s from "../schemas";
import type { Implementation } from "../trpc-builder";

type Rr = { fqdn: string; type: string; ttl: number; values: Array<{ content: string; managed: { source: s.DnsManagedSource; ref: string | null } | null }> };
interface MockZone {
  id: number;
  name: string;
  ownerUserId: number;
  dnssec: boolean;
  defaultTtl: number;
  verified: boolean;
  createdAt: Date;
  rr: Rr[];
  check: s.DnsZoneCheck | null;
}

const NS: s.DnsNameserver[] = [
  { hostname: "ns1.panel.test", ipv4: "192.0.2.10", ipv6: "2001:db8::10", role: "primary", health: "ok" },
  { hostname: "ns2.panel.test", ipv4: "198.51.100.20", ipv6: null, role: "secondary", health: "ok" },
];

export interface DnsMockUsers {
  getDnsAccess: Implementation["admin"]["users"]["getDnsAccess"];
  setDnsZones: Implementation["admin"]["users"]["setDnsZones"];
  /** Voor AdminUser.dns. */
  summary: (userId: number) => { allowed: boolean; limit: number | null; zones: number };
}

export function createDnsMock(d: { id: () => number; userName: (id: number) => string | null; isAdmin: (id: number) => boolean; user?: (id: number) => s.UserPublic | null }): { dns: Implementation["dns"]; dnsServer: Implementation["admin"]["dnsServer"]; users: DnsMockUsers } {
  let enabled = true;
  // Toegang (zie dns/quota.ts op de server): gebruiker 2 heeft een eigen limiet van 3 zones.
  let access: s.DnsAccessSettings = { mode: "granted", defaultLimit: 5 };
  const ownLimit = new Map<number, number | null>([[2, 3]]);
  const accessOf = (uid: number): s.DnsUserAccess => {
    const n = zones.filter((z) => z.ownerUserId === uid).length;
    const o = ownLimit.get(uid) ?? null;
    const [limit, source]: [number | null, s.DnsUserAccess["source"]] = d.isAdmin(uid)
      ? [null, "admin"]
      : access.mode === "admins"
        ? [0, "admins_only"]
        : o !== null
          ? [o, "override"]
          : access.mode === "everyone"
            ? [access.defaultLimit, "default"]
            : [0, "none"];
    return { allowed: limit === null || limit > 0, limit, zones: n, source };
  };
  const z1: MockZone = {
    id: 1,
    name: "harbor-panel.test",
    ownerUserId: 2,
    dnssec: true,
    defaultTtl: 60,
    verified: true,
    createdAt: new Date(Date.now() - 7 * 86_400_000),
    check: null,
    rr: [
      { fqdn: "harbor-panel.test.", type: "NS", ttl: 3600, values: NS.map((n) => ({ content: `${n.hostname}.`, managed: { source: "ns" as const, ref: null } })) },
      { fqdn: "harbor-panel.test.", type: "A", ttl: 60, values: [{ content: "192.0.2.10", managed: { source: "site", ref: "harbor-panel.test" } }] },
      { fqdn: "www.harbor-panel.test.", type: "CNAME", ttl: 300, values: [{ content: "harbor-panel.test.", managed: null }] },
      { fqdn: "_minecraft._tcp.play.harbor-panel.test.", type: "SRV", ttl: 60, values: [{ content: "0 5 25565 play.harbor-panel.test.", managed: { source: "game", ref: "play.harbor-panel.test" } }] },
      { fqdn: "play.harbor-panel.test.", type: "A", ttl: 60, values: [{ content: "192.0.2.10", managed: { source: "game", ref: "play.harbor-panel.test" } }] },
      { fqdn: "harbor-panel.test.", type: "CAA", ttl: 3600, values: [{ content: '0 issue "letsencrypt.org"', managed: { source: "caa", ref: null } }] },
      {
        fqdn: "harbor-panel.test.",
        type: "TXT",
        ttl: 60,
        values: [
          { content: '"google-site-verification=abc123"', managed: null },
        ],
      },
      { fqdn: "_bssg-verify.harbor-panel.test.", type: "TXT", ttl: 60, values: [{ content: '"bssg-verify=mocktoken"', managed: { source: "verify", ref: null } }] },
    ],
  };
  // Een zone van een ander die met gebruiker 2 gedeeld is (alleen lezen), voor de lijst en het tabblad Delen.
  const z2: MockZone = { ...z1, id: 2, name: "gedeeld.test", ownerUserId: 1, dnssec: false, createdAt: new Date(Date.now() - 3 * 86_400_000), rr: z1.rr.filter((r) => r.type === "NS").map((r) => ({ ...r, fqdn: "gedeeld.test." })) };
  const zones: MockZone[] = [z1, z2];
  const members: Array<{ zoneId: number; userId: number; role: s.DnsZoneMemberRole; createdAt: Date }> = [
    { zoneId: 2, userId: 2, role: "read", createdAt: new Date(Date.now() - 86_400_000) },
  ];
  const ROLE: Record<s.DnsZoneMemberRole, s.DnsZoneRole> = { manage: "manager", read: "viewer", mail: "mail" };
  let viewer = 2;
  const roleOf = (z: MockZone): s.DnsZoneRole => {
    if (z.ownerUserId === viewer) return "owner";
    const m = members.find((x) => x.zoneId === z.id && x.userId === viewer);
    return m ? ROLE[m.role] : "admin";
  };
  const sharedOf = (z: MockZone) => z.ownerUserId !== viewer && members.some((x) => x.zoneId === z.id && x.userId === viewer);
  const visible = (z: MockZone) => z.ownerUserId === viewer || members.some((x) => x.zoneId === z.id && x.userId === viewer) || d.isAdmin(viewer);
  const memberOut = (m: (typeof members)[number]): s.DnsZoneMember => ({ user: d.user?.(m.userId) ?? { id: m.userId, discordId: "200000000000000099", name: d.userName(m.userId), avatarUrl: null }, role: m.role, addedBy: "Eigenaar", createdAt: m.createdAt });
  const ok = { ok: true as const };
  const err = (code: "NOT_FOUND" | "BAD_REQUEST" | "PRECONDITION_FAILED" | "CONFLICT", message: string) => {
    throw new TRPCError({ code, message });
  };
  const find = (id: number) => zones.find((z) => z.id === id) ?? err("NOT_FOUND", "DNS_ZONE_NOT_FOUND");
  const readOnlyOf = (z: MockZone) => !accessOf(z.ownerUserId).allowed;
  const list = (z: MockZone): s.DnsZone => ({
    id: z.id,
    name: z.name,
    ownerUserId: z.ownerUserId,
    ownerName: d.userName(z.ownerUserId),
    status: z.verified ? "active" : "pending_verification",
    dnssec: z.dnssec,
    defaultTtl: z.defaultTtl,
    role: roleOf(z),
    conflicts: 0,
    syncError: null,
    lastCheckedAt: z.check?.checkedAt ?? null,
    lastCheckStatus: z.check?.status ?? null,
    createdAt: z.createdAt,
    readOnly: readOnlyOf(z),
    shared: sharedOf(z),
  });
  const detail = (z: MockZone): s.DnsZoneDetail => ({
    ...list(z),
    rrsets: z.rr
      .slice()
      .sort((a, b) => a.fqdn.localeCompare(b.fqdn) || a.type.localeCompare(b.type))
      .map((r) => ({
        name: relName(r.fqdn, z.name),
        fqdn: r.fqdn.replace(/\.$/, ""),
        type: r.type,
        ttl: r.ttl,
        values: r.values.map((v) => ({ value: contentToValue(r.type, v.content), managed: v.managed })),
        editable: !readOnlyOf(z) && roleOf(z) !== "viewer" && !(r.type === "NS" && r.fqdn === `${z.name}.`),
      })),
    conflictList: [],
    nameservers: NS,
    glue: [],
    ds: z.verified && z.dnssec ? [{ keyTag: 12345, algorithm: 13, digestType: 2, digest: "a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90", text: `${z.name}. IN DS 12345 13 2 a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90` }] : [],
    dnskey: z.verified && z.dnssec ? `${z.name}. IN DNSKEY 257 3 13 mdsswUyr3DPW132mOi8V9xESWE8jTo0dxCjjnopKl+GqJxpVXckHAeF+KkxLbxILfDLUT0rAK9iUzy1L53eKGQ==` : null,
    verification: z.verified ? null : { name: `_bssg-verify.${z.name}`, value: "bssg-verify=mocktoken", status: "unchecked", actual: [], checkedAt: null },
    serial: z.verified ? 2026112901 : null,
    negativeTtl: DNS_NEGATIVE_TTL,
    permissions: (() => {
      const r = roleOf(z);
      const own = r === "owner" || r === "admin";
      return { records: !readOnlyOf(z) && r !== "viewer" && r !== "mail", mailRecords: !readOnlyOf(z) && r !== "viewer", manage: !readOnlyOf(z) && own, delete: own, share: own, export: r !== "mail" };
    })(),
  });
  const needOn = () => {
    if (!enabled) err("PRECONDITION_FAILED", "DNS_DISABLED");
  };

  const dns: Implementation["dns"] = {
    status: ({ ctx }) => {
      const uid = ctx.session?.userId ?? 2;
      viewer = uid;
      return { enabled, nameservers: enabled ? NS : [], access: enabled ? { ...accessOf(uid), hasZones: zones.some((z) => z.ownerUserId === uid || members.some((m) => m.zoneId === z.id && m.userId === uid)) } : null };
    },
    members: {
      list: ({ input }) => (find(input.id), members.filter((m) => m.zoneId === input.id).map(memberOut)),
      add: ({ input }) => {
        const z = find(input.id);
        if (members.some((m) => m.zoneId === z.id && m.userId === 3)) err("CONFLICT", "ALREADY_MEMBER");
        if (input.who.toLowerCase() === "onbekend") err("NOT_FOUND", "USER_NOT_FOUND");
        const m = { zoneId: z.id, userId: 3, role: input.role, createdAt: new Date() };
        members.push(m);
        return memberOut(m);
      },
      update: ({ input }) => {
        const m = members.find((x) => x.zoneId === input.id && x.userId === input.userId) ?? err("NOT_FOUND", "MEMBER_NOT_FOUND");
        m.role = input.role;
        return memberOut(m);
      },
      remove: ({ input }) => {
        const i = members.findIndex((x) => x.zoneId === input.id && x.userId === input.userId);
        if (i < 0) err("NOT_FOUND", "MEMBER_NOT_FOUND");
        members.splice(i, 1);
        return ok;
      },
      leave: ({ input, ctx }) => {
        const uid = ctx.session?.userId ?? 2;
        const i = members.findIndex((x) => x.zoneId === input.id && x.userId === uid);
        if (i < 0) err("NOT_FOUND", "NOT_A_MEMBER");
        members.splice(i, 1);
        return ok;
      },
    },
    zones: {
      list: ({ ctx }) => {
        needOn();
        viewer = ctx.session?.userId ?? 2;
        return zones.filter(visible).map(list);
      },
      create: ({ input, ctx }) => {
        needOn();
        if (!input.ownerUserId) {
          const a = accessOf(ctx.session?.userId ?? 2);
          if (!a.allowed) throw new TRPCError({ code: "FORBIDDEN", message: "DNS_NOT_ALLOWED" });
          if (a.limit !== null && a.zones >= a.limit) err("PRECONDITION_FAILED", "DNS_ZONE_LIMIT");
        }
        if (zones.some((z) => z.name === input.name)) err("CONFLICT", "DNS_ZONE_TAKEN");
        const z: MockZone = { id: d.id(), name: normZone(input.name), ownerUserId: input.ownerUserId ?? ctx.session?.userId ?? 2, dnssec: true, defaultTtl: 60, verified: false, createdAt: new Date(), rr: [], check: null };
        zones.push(z);
        return detail(z);
      },
      get: ({ input, ctx }) => {
        needOn();
        viewer = ctx.session?.userId ?? 2;
        const z = find(input.id);
        if (!visible(z)) err("NOT_FOUND", "DNS_ZONE_NOT_FOUND");
        return detail(z);
      },
      verify: ({ input }) => {
        const z = find(input.id);
        z.verified = true;
        z.rr.push({ fqdn: `${z.name}.`, type: "NS", ttl: 3600, values: NS.map((n) => ({ content: `${n.hostname}.`, managed: { source: "ns" as const, ref: null } })) });
        return detail(z);
      },
      delete: ({ input }) => {
        const i = zones.findIndex((z) => z.id === input.id);
        if (i < 0) err("NOT_FOUND", "DNS_ZONE_NOT_FOUND");
        zones.splice(i, 1);
        return ok;
      },
      update: ({ input }) => {
        const z = find(input.id);
        if (input.dnssec !== undefined) z.dnssec = input.dnssec;
        if (input.defaultTtl !== undefined) z.defaultTtl = input.defaultTtl;
        return detail(z);
      },
      sync: ({ input }) => detail(find(input.id)),
      check: ({ input }) => {
        const z = find(input.id);
        z.check = {
          zoneId: z.id,
          zone: z.name,
          checkedAt: new Date(),
          delegation: { status: "ok", expected: NS.map((n) => n.hostname), actual: NS.map((n) => n.hostname) },
          serials: NS.map((n) => ({ hostname: n.hostname, ip: n.ipv4, role: n.role, serial: 2026112901, status: "ok" as const })),
          primarySerial: 2026112901,
          dnssec: z.dnssec ? { status: "missing", expected: ["12345 13 2 a1b2c3d4…"], actual: [], stage: "missing", parent: [{ server: "ns1.dns.nic.test", ds: [], error: null }] } : { status: "off", expected: [], actual: [], stage: null, parent: [] },
          status: z.dnssec ? "warning" : "ok",
        };
        return z.check;
      },
      lastCheck: ({ input }) => find(input.id).check,
      export: ({ input }) => {
        const z = find(input.id);
        const lines = z.rr.flatMap((r) => r.values.map((v) => `${r.fqdn}\t${r.ttl}\tIN\t${r.type}\t${v.content}`));
        return { filename: `${z.name}.zone`, text: `$ORIGIN ${z.name}.\n${lines.join("\n")}\n` };
      },
      import: ({ input }) => {
        find(input.id);
        return { added: input.source.kind === "zonefile" ? 3 : 5, replaced: 0, skipped: [{ name: "@", type: "SOA", reason: "system_type", line: 1 }], dryRun: input.dryRun };
      },
      activity: ({ input }) => {
        const z = find(input.id);
        const items: s.ActivityEntry[] = [
          { id: 1, action: "dns.record.set", user: { id: z.ownerUserId, discordId: "200000000000000002", name: d.userName(z.ownerUserId), avatarUrl: null }, serverUuid: null, serverName: null, metadata: { name: "www", type: "CNAME" }, ip: "192.0.2.1", at: new Date(Date.now() - 3_600_000) },
          { id: 2, action: "dns.zone.create", user: { id: z.ownerUserId, discordId: "200000000000000002", name: d.userName(z.ownerUserId), avatarUrl: null }, serverUuid: null, serverName: null, metadata: { name: z.name }, ip: "192.0.2.1", at: z.createdAt },
        ];
        return { items: input.cursor ? [] : items, nextCursor: null };
      },
    },
    records: {
      set: ({ input }) => {
        const z = find(input.zoneId);
        const v = validateRrset(z.name, input);
        if (!v.ok) err("BAD_REQUEST", `DNS_RECORD_INVALID: ${v.error}`);
        const fq = (v as { fqdn: string }).fqdn;
        if (input.previous) {
          const pf = absName(input.previous.name, z.name);
          z.rr = z.rr.filter((r) => !(r.fqdn === pf && r.type === input.previous!.type));
        }
        const cur = z.rr.find((r) => r.fqdn === fq && r.type === input.type);
        const managed = cur?.values.filter((x) => x.managed) ?? [];
        const values = [...managed, ...(v as { contents: string[] }).contents.filter((c) => !managed.some((m) => m.content === c)).map((c) => ({ content: c, managed: null }))];
        if (cur) Object.assign(cur, { ttl: input.ttl, values });
        else z.rr.push({ fqdn: fq, type: input.type, ttl: input.ttl, values });
        return detail(z);
      },
      delete: ({ input }) => {
        const z = find(input.zoneId);
        const fq = absName(input.name, z.name);
        for (const r of z.rr) if (r.fqdn === fq && r.type === input.type) r.values = r.values.filter((x) => x.managed);
        z.rr = z.rr.filter((r) => r.values.length > 0);
        return detail(z);
      },
    },
  };

  const status = (): s.DnsServerStatus => ({
    enabled,
    configured: true,
    reachable: enabled,
    version: enabled ? "5.0.10" : null,
    zones: zones.length,
    catalogZone: "catalog.invalid",
    primaryHostname: "ns1.panel.test",
    nameservers: NS.map((n, i) => ({ ...n, enabled: true, nodeId: i === 0 ? null : 2, lastSeenAt: new Date() })),
    error: null,
    access,
  });
  // Nameservers (Beheer › Instellingen › DNS-server › Nameservers): de primaire, een secundaire en een uitgezette.
  type MockNs = { id: number; role: "primary" | "secondary"; hostname: string; ipv4: string | null; ipv6: string | null; enabled: boolean; nodeId: number | null; nodeName: string | null; nodeIp: string | null };
  let nsList: MockNs[] = [
    { id: 1, role: "primary", hostname: "ns1.panel.test", ipv4: "192.0.2.10", ipv6: "2001:db8::10", enabled: true, nodeId: 1, nodeName: "node1", nodeIp: null },
    { id: 2, role: "secondary", hostname: "ns2.panel.test", ipv4: "198.51.100.20", ipv6: null, enabled: true, nodeId: 2, nodeName: "node2", nodeIp: "198.51.100.20" },
    { id: 3, role: "secondary", hostname: "ns3.extern.test", ipv4: "203.0.113.30", ipv6: null, enabled: false, nodeId: 3, nodeName: "node3", nodeIp: "203.0.113.30" },
  ];
  let nsDomainSet: string | null = null;
  const own = () => zones.filter((z) => z.verified).map((z) => z.name);
  const overview = (errors: string[] = []): s.DnsNameserverOverview => {
    const entries = nsList.map((n, i) => ({
      id: n.id,
      role: n.role,
      hostname: n.hostname,
      ipv4: n.ipv4,
      ipv6: n.ipv6,
      enabled: n.enabled,
      position: i + 1,
      nodeId: n.nodeId,
      nodeName: n.nodeName,
      suggestedIpv4: n.role === "primary" ? "192.0.2.10" : n.nodeIp,
      suggestedIpv6: n.role === "primary" ? "2001:db8::10" : null,
      health: (n.enabled ? "ok" : "disabled") as s.DnsNameserverEntry["health"],
      locked: { hostname: false, ipv4: false, ipv6: false },
      ownZone: zoneOfHost(n.hostname, own()),
    }));
    const on = entries.filter((e) => e.enabled);
    return {
      dnsEnabled: enabled,
      nsDomain: nsDomainSet ?? "panel.test",
      nsDomainSet: nsDomainSet !== null,
      envOverride: false,
      nameservers: entries,
      zones: zones.map((z) => ({ name: z.name, verified: z.verified })),
      registrar: {
        nameservers: on.map((e) => e.hostname),
        zones: own(),
        glue: on.filter((e) => e.ownZone).map((e) => ({ hostname: e.hostname, zone: e.ownZone!, ipv4: e.ipv4, ipv6: e.ipv6 })),
        external: on.filter((e) => !e.ownZone).map((e) => ({ hostname: e.hostname, ipv4: e.ipv4, ipv6: e.ipv6 })),
      },
      warnings: entries.some((e) => e.role === "primary" && !e.ipv4 && !e.ipv6) ? [{ kind: "primary_no_ip" as const, message: "The primary nameserver has no IP address." }] : [],
      errors,
    };
  };
  const dnsServer: Implementation["admin"]["dnsServer"] = {
    status,
    setEnabled: ({ input }) => ((enabled = input.enabled), status()),
    setAccess: ({ input }) => ((access = input), status()),
    syncAll: () => ({ zones: zones.length, errors: 0 }),
    nameservers: () => overview(),
    saveNameservers: ({ input }) => {
      const ids = input.nameservers.map((n) => n.id);
      if (ids.length !== nsList.length || ids.some((id) => !nsList.some((n) => n.id === id))) throw new TRPCError({ code: "BAD_REQUEST", message: "DNS_NS_LIST_MISMATCH" });
      const errs = nsHostnameErrors(input.nameservers.map((n) => n.hostname), zones.map((z) => z.name));
      errs.forEach((e, i) => {
        if (e) throw new TRPCError({ code: "BAD_REQUEST", message: `${e === "invalid" ? "DNS_NS_INVALID" : e === "duplicate" ? "DNS_NS_DUPLICATE" : "DNS_NS_ZONE_APEX"}: ${input.nameservers[i]!.hostname}` });
      });
      nsList = input.nameservers.map((n) => {
        const cur = nsList.find((x) => x.id === n.id)!;
        const on = cur.role === "primary" ? true : n.enabled;
        if (on && !n.ipv4 && !n.ipv6) throw new TRPCError({ code: "BAD_REQUEST", message: `DNS_IP_REQUIRED: ${n.hostname}` });
        return { ...cur, hostname: n.hostname, ipv4: n.ipv4, ipv6: n.ipv6, enabled: on };
      });
      if (input.nsDomain !== undefined) nsDomainSet = input.nsDomain;
      return overview();
    },
  };
  const users: DnsMockUsers = {
    getDnsAccess: ({ input }) => ({ override: ownLimit.get(input.id) ?? null, plan: 0, settings: access, isAdmin: d.isAdmin(input.id), effective: accessOf(input.id) }),
    setDnsZones: ({ input }) => (ownLimit.set(input.id, input.maxZones), ok),
    summary: (uid) => {
      const a = accessOf(uid);
      return { allowed: a.allowed, limit: a.limit, zones: a.zones };
    },
  };
  return { dns, dnsServer, users };
}
