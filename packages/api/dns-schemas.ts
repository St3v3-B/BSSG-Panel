/**
 * Eigen DNS (PowerDNS Authoritative op de panelmachine, plus secundaire nameservers op nodes): zones, records,
 * DNSSEC, import/export en de controle. Wordt via ./schemas.ts geëxporteerd. Zie docs/dns.md.
 *
 * Rollen op een zone (DnsZoneRole):
 * - `admin`   volledige admin (2FA in deze sessie): alles, ook zones van anderen
 * - `owner`   eigenaar van de zone: alles
 * - `manager` subuser met `domain.manage` op een server van de eigenaar met een domein in de zone: records bewerken,
 *             importeren en exporteren; niet: zone verwijderen, DNSSEC of de standaard-TTL wijzigen
 * - `mail`    domeinbeheerder van het maildomein (= de zone) met het recht `dns`: alleen mailrecords (MX, TXT op de apex,
 *             `_dmarc`, `*._domainkey`, `_mta-sts`, `mta-sts`, `_smtp._tls`, autoconfig/autodiscover en de mail-SRV's)
 * - `viewer`  lid met de rol "alleen lezen" (Delen): bekijken en exporteren, niets wijzigen of controleren
 *
 * Delen (tabel dns_zone_members, `dns.members.*`): de eigenaar (of een admin) geeft een gebruiker een rol op de zone:
 * `manage` → rol `manager`, `mail` → rol `mail`, `read` → rol `viewer`. Leden hebben zelf geen DNS-toegang nodig (delen
 * kost geen quotum), kunnen de zone niet verwijderen, DNSSEC/TTL niet wijzigen en niet verder delen; ze kunnen zichzelf
 * verwijderen (`dns.members.leave`). Via een API-sleutel telt een lidmaatschap niet (zoals subuser- en
 * domeinbeheerderrechten): alleen de eigenaar handelt met een sleutel. Heeft de eigenaar geen toegang meer, dan is de
 * zone ook voor de leden alleen-lezen. Activiteitenlog `dns.member.<add|update|remove|leave>`.
 *
 * Fouten (message): DNS_DISABLED (eigen DNS staat uit, PRECONDITION_FAILED), DNS_UNREACHABLE (PowerDNS antwoordt niet),
 * DNS_ZONE_NOT_FOUND, DNS_ZONE_TAKEN, DNS_ZONE_INVALID, DNS_ZONE_RESERVED, DNS_ZONE_UNVERIFIED, DNS_RECORD_INVALID: <code>
 * (code uit dns-util.ts), DNS_RECORD_MANAGED (de naam/het type is van het panel), DNS_RECORD_NOT_ALLOWED (rol mag dit
 * record niet), DNS_IMPORT_TOO_LARGE, DNS_AXFR_REFUSED, DNS_AXFR_FAILED, ADMIN_ONLY.
 *
 * Toegang (wie mag zones hebben, zie DnsAccessSettings en DnsUserAccess): FORBIDDEN `DNS_NOT_ALLOWED` bij
 * `dns.zones.create` zonder toegang, en bij elke wijziging (records, import, verify, DNSSEC/TTL) op een zone waarvan de
 * eigenaar geen toegang (meer) heeft: die zone is alleen-lezen (`readOnly`), maar blijft beantwoord en kan nog worden
 * bekeken, gecontroleerd, geëxporteerd, gesynchroniseerd (panelrecords) en verwijderd. PRECONDITION_FAILED
 * `DNS_ZONE_LIMIT` als de eigenaar zijn limiet heeft bereikt.
 */
import { z } from "zod";
import { DomainActivation } from "./activation-schemas";
import { DNS_MAX_TTL, DNS_MIN_TTL, DNS_RECORD_TYPES, isZoneName, normZone } from "./dns-util";

const Id = z.number().int().positive();

export const DnsRecordType = z.enum(DNS_RECORD_TYPES);
export type DnsRecordType = z.infer<typeof DnsRecordType>;
export const DnsTtl = z.number().int().min(DNS_MIN_TTL).max(DNS_MAX_TTL);

/** Zonenaam: kleine letters, zonder punt aan het eind, geen wildcard. */
export const DnsZoneName = z
  .string()
  .trim()
  .transform(normZone)
  .refine(isZoneName, "invalid zone name");

/** Wie een record beheert: het panel zet en houdt deze waarden bij (niet bewerkbaar in de editor). */
export const DnsManagedSource = z.enum(["site", "game", "mail", "verify", "caa", "ns", "node"]);
export type DnsManagedSource = z.infer<typeof DnsManagedSource>;

export const DnsRecordValue = z.object({
  /** Waarde in de notatie van de editor (zie dns-util.ts). */
  value: z.string(),
  /** null = eigen record van de gebruiker. */
  managed: z.object({ source: DnsManagedSource, ref: z.string().nullable() }).nullable(),
});

export const DnsRrset = z.object({
  /** Relatief ("@", "www", "_dmarc"). */
  name: z.string(),
  /** Volledig, zonder punt aan het eind. */
  fqdn: z.string(),
  /** Een type uit DNS_RECORD_TYPES, of een geïmporteerd type (PTR, TLSA, …) dat alleen getoond en verwijderd kan worden. */
  type: z.string(),
  ttl: z.number().int(),
  values: z.array(DnsRecordValue),
  /** De aanroeper mag deze RRset bewerken (rol en type); beheerde waarden blijven altijd staan. */
  editable: z.boolean(),
});
export type DnsRrset = z.infer<typeof DnsRrset>;

/** Het panel wil een record zetten, maar er staat al een eigen record dat ermee botst: niet overschreven, gemeld. */
export const DnsConflict = z.object({
  name: z.string(),
  type: z.string(),
  wanted: z.array(z.string()),
  found: z.array(z.string()),
  source: DnsManagedSource,
});
export type DnsConflict = z.infer<typeof DnsConflict>;

export const DnsNameserverRole = z.enum(["primary", "secondary"]);
/** Zoals dns_nameservers.health (dns-secondary): disabled = uitgezet. */
export const DnsNameserverHealth = z.enum(["unknown", "ok", "lagging", "unreachable", "disabled", "waiting_primary"]);
/** Uit de tabel dns_nameservers (contract met dns-secondary, docs/dns.md). */
export const DnsNameserver = z.object({
  hostname: z.string(),
  ipv4: z.string().nullable(),
  ipv6: z.string().nullable(),
  role: DnsNameserverRole,
  health: DnsNameserverHealth,
});
export type DnsNameserver = z.infer<typeof DnsNameserver>;

export const DnsZoneRole = z.enum(["admin", "owner", "manager", "mail", "viewer"]);
export type DnsZoneRole = z.infer<typeof DnsZoneRole>;

/**
 * pending_verification: eigendom nog niet bewezen, de zone staat nog niet op de nameservers.
 * active: staat op de nameservers. error: laatste synchronisatie met PowerDNS mislukte (syncError).
 */
export const DnsZoneStatus = z.enum(["pending_verification", "active", "error"]);

export const DnsZone = z.object({
  id: Id,
  name: z.string(),
  ownerUserId: Id,
  ownerName: z.string().nullable(),
  status: DnsZoneStatus,
  dnssec: z.boolean(),
  defaultTtl: z.number().int(),
  role: DnsZoneRole,
  conflicts: z.number().int(),
  syncError: z.string().nullable(),
  lastCheckedAt: z.date().nullable(),
  /** Uitslag van de laatste controle in één woord (null = nog niet gecontroleerd). */
  lastCheckStatus: z.enum(["ok", "warning", "error"]).nullable(),
  createdAt: z.date(),
  /**
   * De eigenaar heeft geen toegang (meer) tot eigen DNS: de zone blijft beantwoord, de panelrecords blijven bijgewerkt,
   * maar niemand behalve een admin kan hem nog wijzigen (wel bekijken en, als eigenaar, verwijderen).
   */
  readOnly: z.boolean().default(false),
  /** De rol komt (ook) uit Delen: de aanroeper is lid en kan zichzelf verwijderen (`dns.members.leave`). */
  shared: z.boolean().default(false),
  /** Automatische verificatie (zie ./activation-schemas.ts); de zone staat pas op de eigen nameservers na `active`. */
  activation: DomainActivation.optional(),
});
export type DnsZone = z.infer<typeof DnsZone>;

export const DnsDsRecord = z.object({
  keyTag: z.number().int(),
  algorithm: z.number().int(),
  digestType: z.number().int(),
  digest: z.string(),
  /** Volledige regel voor de registrar: `<zone>. IN DS <keytag> <alg> <type> <digest>`. */
  text: z.string(),
});
export type DnsDsRecord = z.infer<typeof DnsDsRecord>;

export const DnsZonePermissions = z.object({
  /** Alle eigen records bewerken (anders alleen `mailRecords`). */
  records: z.boolean(),
  /** Mailrecords bewerken. */
  mailRecords: z.boolean(),
  /** DNSSEC en standaard-TTL (en verwijderen). */
  manage: z.boolean(),
  /** Zone verwijderen (ook als hij alleen-lezen is). */
  delete: z.boolean().default(false),
  /** Leden beheren (tabblad Delen): eigenaar en admin. */
  share: z.boolean().default(false),
  /** Zonebestand exporteren (niet voor de rol `mail`). */
  export: z.boolean().default(true),
});

/** Verificatie van een nog niet geverifieerde zone (zelfde soort TXT-record als bij domeinen). */
export const DnsZoneVerification = z.object({
  name: z.string(),
  value: z.string(),
  status: z.enum(["ok", "missing", "wrong", "unchecked"]),
  actual: z.array(z.string()),
  checkedAt: z.date().nullable(),
});

export const DnsZoneDetail = DnsZone.extend({
  rrsets: z.array(DnsRrset),
  conflictList: z.array(DnsConflict),
  /** Deze NS-records zet de gebruiker bij zijn registrar (de primaire en de secundaires die aan staan). */
  nameservers: z.array(DnsNameserver),
  /** Glue: nameservers die zelf in deze zone liggen (bij de registrar als "eigen nameserver" met IP opgeven). */
  glue: z.array(z.object({ hostname: z.string(), ipv4: z.string().nullable(), ipv6: z.string().nullable() })),
  /** DS-records voor de registrar (leeg zonder DNSSEC of als de zone nog niet actief is). */
  ds: z.array(DnsDsRecord),
  /** DNSKEY-regel (sommige registrars vragen die in plaats van een DS). */
  dnskey: z.string().nullable(),
  verification: DnsZoneVerification.nullable(),
  /** SOA-serial op de primaire (null als de zone niet actief is). */
  serial: z.number().int().nullable(),
  /** SOA-minimum: zo lang onthoudt een resolver een eerder "bestaat niet". */
  negativeTtl: z.number().int(),
  permissions: DnsZonePermissions,
});
export type DnsZoneDetail = z.infer<typeof DnsZoneDetail>;

export const DnsCheckStatus = z.enum(["ok", "missing", "wrong", "partial", "unchecked"]);
/** Uitslag van dns.zones.check (en het blok `ownDns` in de domeincheck). */
export const DnsZoneCheck = z.object({
  zoneId: Id,
  zone: z.string(),
  checkedAt: z.date(),
  /** NS bij de registrar (de parent, via 1.1.1.1 en 8.8.8.8) tegen de nameserverlijst. */
  delegation: z.object({ status: DnsCheckStatus, expected: z.array(z.string()), actual: z.array(z.string()) }),
  /** SOA-serial per nameserver, rechtstreeks gevraagd. lagging = lagere serial dan de primaire. */
  serials: z.array(
    z.object({
      hostname: z.string(),
      ip: z.string().nullable(),
      role: DnsNameserverRole,
      serial: z.number().int().nullable(),
      status: z.enum(["ok", "lagging", "unreachable"]),
    }),
  ),
  primarySerial: z.number().int().nullable(),
  /** DNSSEC: DS bij de parent tegen onze sleutels. off = DNSSEC uit voor de zone. */
  dnssec: z.object({
    status: z.enum(["ok", "missing", "wrong", "off", "unchecked"]),
    expected: z.array(z.string()),
    actual: z.array(z.string()),
    /**
     * Fijnere stap voor de DNSSEC-hulp (null bij off/unchecked): missing = nog geen DS bij de registrar;
     * keytag_mismatch = DS gevonden maar geen keytag van onze sleutel; digest_mismatch = keytag klopt, digest niet;
     * published = DS klopt, resolvers valideren nog niet (cache/TTL); validating = actief en valideert (AD-bit van
     * 1.1.1.1 en 8.8.8.8); bogus = DS klopt maar validerende resolvers geven SERVFAIL.
     */
    stage: z.enum(["missing", "keytag_mismatch", "digest_mismatch", "published", "validating", "bogus"]).nullable().default(null),
    /** DS rechtstreeks bij de nameservers van de parent-zone (niet gecachet). */
    parent: z.array(z.object({ server: z.string(), ds: z.array(z.string()), error: z.string().nullable() })).default([]),
  }),
  status: z.enum(["ok", "warning", "error"]),
});
export type DnsZoneCheck = z.infer<typeof DnsZoneCheck>;

export const DnsImportSource = z.discriminatedUnion("kind", [
  /** Zonebestand geplakt (hooguit 1 MB). */
  z.object({ kind: z.literal("zonefile"), text: z.string().min(1).max(1_000_000) }),
  /** AXFR bij de oude provider (hostnaam of IP, poort 53); werkt alleen als die het toestaat. */
  z.object({ kind: z.literal("axfr"), server: z.string().trim().min(1).max(253) }),
]);

export const DnsImportInput = z.object({
  id: Id,
  source: DnsImportSource,
  /** true: bestaande eigen RRsets met dezelfde naam en hetzelfde type vervangen; false: die overslaan. */
  overwrite: z.boolean().default(false),
  /** Alleen tonen wat er zou gebeuren. */
  dryRun: z.boolean().default(false),
});

export const DnsImportResult = z.object({
  added: z.number().int(),
  replaced: z.number().int(),
  /** Niet overgenomen, met reden (system_type, apex_ns, managed, exists, not_allowed, unsupported_type, invalid_value, syntax, out_of_zone). */
  skipped: z.array(z.object({ name: z.string(), type: z.string(), reason: z.string(), line: z.number().int().nullable() })),
  dryRun: z.boolean(),
});
export type DnsImportResult = z.infer<typeof DnsImportResult>;

export const DnsRecordSetInput = z.object({
  zoneId: Id,
  /** Relatief ("@", "www") of volledig. */
  name: z.string().trim().max(253),
  type: DnsRecordType,
  ttl: DnsTtl,
  /** Waarden in de editornotatie; vervangen de eigen waarden van deze RRset (beheerde waarden blijven). */
  values: z.array(z.string().max(4000)).min(1).max(100),
  /** Bij hernoemen of van type wisselen: de oude RRset (wordt verwijderd). */
  previous: z.object({ name: z.string().trim().max(253), type: z.string() }).nullable().default(null),
});

export const DnsRecordDeleteInput = z.object({ zoneId: Id, name: z.string().trim().max(253), type: z.string() });

/**
 * Wie mag zones aanmaken (Beheer › Instellingen › DNS-server, setting `dns_access`):
 * - `admins`: alleen admins;
 * - `granted` (standaard): admins, en gebruikers met een limiet > 0 (eigen limiet van een admin, of een pakket);
 * - `everyone`: iedereen, met `defaultLimit` zones als de gebruiker geen eigen limiet of pakket met zones heeft.
 */
export const DnsAccessMode = z.enum(["admins", "granted", "everyone"]);
export type DnsAccessMode = z.infer<typeof DnsAccessMode>;
export const DnsAccessSettings = z.object({
  mode: DnsAccessMode,
  /** Alleen bij `everyone`: zones per gebruiker zonder eigen limiet of pakket (minstens 1). */
  defaultLimit: z.number().int().min(1).max(10_000),
});
export type DnsAccessSettings = z.infer<typeof DnsAccessSettings>;
export const DNS_ACCESS_DEFAULTS: DnsAccessSettings = { mode: "granted", defaultLimit: 5 };

/**
 * Toegang van één gebruiker. `limit` null = onbeperkt (admin). Volgorde (behalve bij `admins`, waar alleen admins
 * mogen): eigen limiet (users.max_dns_zones) > som van de pakketten (lopende abonnementen) > `defaultLimit` bij
 * `everyone` (het grootste van pakket en standaard) > geen.
 */
export const DnsUserAccess = z.object({
  /** Mag zones aanmaken en eigen zones wijzigen (limiet > 0 of admin). */
  allowed: z.boolean(),
  limit: z.number().int().nullable(),
  /** Zones waarvan de gebruiker eigenaar is. */
  zones: z.number().int(),
  source: z.enum(["admin", "override", "plan", "default", "none", "admins_only"]),
});
export type DnsUserAccess = z.infer<typeof DnsUserAccess>;

/** Voor iedereen: staat eigen DNS aan, welke nameservers, en de toegang van de aanroeper. */
export const DnsServiceStatus = z.object({
  enabled: z.boolean(),
  nameservers: z.array(DnsNameserver),
  /** null als eigen DNS uit staat. */
  access: DnsUserAccess.extend({
    /** De aanroeper heeft een rol op minstens één zone (eigenaar, subuser, domeinbeheerder of lid via Delen): het menu-item blijft. */
    hasZones: z.boolean(),
  })
    .nullable()
    .default(null),
});

/** Beheer › Gebruikers › gebruiker › Eigen DNS. */
export const DnsUserAccessAdmin = z.object({
  /** Eigen limiet (null = geen; dan de pakketten en de globale instelling). */
  override: z.number().int().nullable(),
  /** Som van de zones in de lopende pakketten. */
  plan: z.number().int(),
  settings: DnsAccessSettings,
  /** Het account is admin (altijd toegang). */
  isAdmin: z.boolean(),
  effective: DnsUserAccess,
});
export type DnsUserAccessAdmin = z.infer<typeof DnsUserAccessAdmin>;

/** Beheer › Instellingen › DNS-server. */
export const DnsServerStatus = z.object({
  enabled: z.boolean(),
  /** PDNS_API_KEY en PDNS_DB_PASSWORD staan in panel.env. */
  configured: z.boolean(),
  reachable: z.boolean(),
  version: z.string().nullable(),
  zones: z.number().int(),
  catalogZone: z.string(),
  primaryHostname: z.string().nullable(),
  nameservers: z.array(DnsNameserver.extend({ enabled: z.boolean(), nodeId: Id.nullable(), lastSeenAt: z.date().nullable() })),
  error: z.string().nullable(),
  /** Wie mag zones aanmaken. */
  access: DnsAccessSettings.default(DNS_ACCESS_DEFAULTS),
});
export type DnsServerStatus = z.infer<typeof DnsServerStatus>;

/**
 * Beheer › Instellingen › DNS-server › Nameservers: alle nameservers (de primaire en de secundaires op nodes) in de
 * volgorde van de NS-set. Eén bron van waarheid: de tabel dns_nameservers (+ setting dns_ns_domain). panel.env
 * (DNS_PRIMARY_HOSTNAME/_IPV4/_IPV6) is alleen een startwaarde, behalve met DNS_PRIMARY_OVERRIDE=1: dan zet de env die
 * velden van de primaire bij elke start en zijn ze hier alleen-lezen (`locked`).
 */
export const DnsNameserverEntry = z.object({
  id: Id,
  role: DnsNameserverRole,
  hostname: z.string(),
  ipv4: z.string().nullable(),
  ipv6: z.string().nullable(),
  /** De primaire staat altijd aan. */
  enabled: z.boolean(),
  /** 1 = ns1 (eerste in de NS-set), 2 = ns2, … */
  position: z.number().int().positive(),
  nodeId: Id.nullable(),
  nodeName: z.string().nullable(),
  /**
   * Voorstel voor de IP's. Primaire: DNS_PRIMARY_IPV4, NODE_PUBLIC_IP, MAIL_PUBLIC_IPV4, het IP van de lokale node, anders
   * het publieke A/AAAA-record van NODE_DOMAIN of PANEL_DOMAIN (via de resolvers van de DNS-controle). Secundaire: het IP
   * van de node.
   */
  suggestedIpv4: z.string().nullable(),
  suggestedIpv6: z.string().nullable(),
  health: DnsNameserverHealth,
  /** Door panel.env vastgezet (DNS_PRIMARY_OVERRIDE=1 en de variabele gezet); alleen bij de primaire. */
  locked: z.object({ hostname: z.boolean(), ipv4: z.boolean(), ipv6: z.boolean() }),
  /** Zone op de eigen DNS (geverifieerd) waarin de hostnaam ligt: het panel zet daar de A/AAAA, glue bij de registrar. */
  ownZone: z.string().nullable(),
});
export type DnsNameserverEntry = z.infer<typeof DnsNameserverEntry>;

export const DnsNameserverOverview = z.object({
  /** Eigen DNS staat aan (anders worden wijzigingen bewaard en pas bij het aanzetten toegepast). */
  dnsEnabled: z.boolean(),
  /** Domein van de NS-hostnamen (setting dns_ns_domain, anders het panel-domein zonder het eerste label). */
  nsDomain: z.string(),
  /** true als dns_ns_domain gezet is (anders afgeleid). */
  nsDomainSet: z.boolean(),
  /** DNS_PRIMARY_OVERRIDE=1 in panel.env. */
  envOverride: z.boolean(),
  nameservers: z.array(DnsNameserverEntry),
  /** Alle zones op het panel (voor de controle in het scherm: geen NS-hostnaam gelijk aan een zone-apex). */
  zones: z.array(z.object({ name: z.string(), verified: z.boolean() })),
  /** Wat bij de registrar moet: de NS-set (in volgorde) voor elk domein, en glue per NS-hostnaam in een eigen zone. */
  registrar: z.object({
    nameservers: z.array(z.string()),
    /** Geverifieerde zones op de eigen DNS. */
    zones: z.array(z.string()),
    glue: z.array(z.object({ hostname: z.string(), zone: z.string(), ipv4: z.string().nullable(), ipv6: z.string().nullable() })),
    /** NS-hostnamen buiten de eigen DNS: daar zet de admin zelf een A/AAAA-record. */
    external: z.array(z.object({ hostname: z.string(), ipv4: z.string().nullable(), ipv6: z.string().nullable() })),
  }),
  /**
   * primary_off: eigen DNS staat uit terwijl er secundaires aan staan (die wachten dan op de primaire);
   * primary_no_ip: de primaire heeft geen IPv4/IPv6 (de secundaires krijgen geen configuratie, Knot start niet).
   */
  warnings: z.array(z.object({ kind: z.enum(["primary_off", "primary_no_ip"]), message: z.string() })),
  /** Na saveNameservers: fouten bij het bijwerken van PowerDNS (de wijziging zelf is bewaard). */
  errors: z.array(z.string()),
});
export type DnsNameserverOverview = z.infer<typeof DnsNameserverOverview>;

/** Lege tekst = null. */
const emptyToNull = (v: unknown) => (typeof v === "string" ? (v.trim() === "" ? null : v.trim()) : v);

export const DnsNameserversInput = z.object({
  /**
   * Alle nameservers (elke id precies één keer) in de nieuwe volgorde. Fouten: BAD_REQUEST `DNS_NS_LIST_MISMATCH`,
   * `DNS_NS_INVALID: <host>`, `DNS_NS_DUPLICATE: <host>`, `DNS_NS_ZONE_APEX: <host>`, `DNS_IP_REQUIRED: <host>`; CONFLICT
   * `DNS_HOSTNAME_TAKEN`; PRECONDITION_FAILED `DNS_PRIMARY_ENV_OVERRIDE` (een vastgezet veld anders dan panel.env).
   */
  nameservers: z
    .array(
      z.object({
        id: Id,
        hostname: z.string().trim().toLowerCase().max(253).transform((h) => h.replace(/\.$/, "")),
        ipv4: z.preprocess(emptyToNull, z.ipv4().nullable()),
        ipv6: z.preprocess(emptyToNull, z.ipv6().nullable()),
        enabled: z.boolean(),
      }),
    )
    .min(1)
    .max(32),
  /** Setting dns_ns_domain (voorstel voor nieuwe secundaires); undefined = ongewijzigd, null = wissen. */
  nsDomain: z
    .string()
    .trim()
    .toLowerCase()
    .transform((d) => d.replace(/\.$/, ""))
    .refine((d) => isZoneName(d), "invalid domain")
    .nullable()
    .optional(),
});
export type DnsNameserversInput = z.input<typeof DnsNameserversInput>;
