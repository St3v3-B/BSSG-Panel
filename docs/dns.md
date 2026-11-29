# Own DNS (nameservers)

The panel can run its own authoritative nameservers: PowerDNS on the panel machine (the **primary**) and, optionally,
**secondary** nameservers on other nodes. A domain that uses own DNS gets its zone here: the panel shows which NS records
to set at the registrar, lets the owner edit records, and sets and maintains the records the panel itself needs
(sites, game servers, mail, verification, CAA).

> This page is being written together with the feature; see the sections below.

## Contract with the secondaries

Two parts of the panel work together: the **primary** (this machine: PowerDNS, zones, records, DNSSEC, the panel
records) and the **secondaries** (nodes running a secondary nameserver; their install, health and NS host names). The
agreement between them:

### Transfer

- The primary is PowerDNS Authoritative (`powerdns/pdns-auth-50:5.0.10`, pinned by digest) with the `gpgsql` backend on
  the existing Postgres, in its own database `pdns` with its own user `pdns`. It runs behind dnsdist (rate limiting,
  proxy protocol to PowerDNS so PowerDNS sees the real client address).
- Every zone is a member of the **catalog zone** (RFC 9432) `catalog.invalid.` (setting `DNS_CATALOG_ZONE`). PowerDNS is
  the producer. A secondary is a consumer: it transfers the catalog zone and from it learns which zones exist.
- Transfers are AXFR over TCP port 53 of the primary, signed with **TSIG**: one key per secondary node, algorithm
  `hmac-sha256`, name `panel-ns-<id>` (`<id>` = `dns_nameservers.id`). The panel creates the key in PowerDNS and stores the
  secret encrypted in `dns_nameservers.tsig_key_enc`. (PowerDNS as primary answers IXFR requests with a full AXFR.)
- Every zone (and the catalog zone) has the PowerDNS metadata `TSIG-ALLOW-AXFR` = the key names of all enabled
  secondaries, `ALLOW-AXFR-FROM` = their IPv4/IPv6 addresses and `ALSO-NOTIFY` = the same addresses (port 53). The panel
  sends a NOTIFY after every change (`PUT /zones/<zone>/notify`), so secondaries fetch the new serial within seconds.
- SOA: serial managed by PowerDNS (`SOA-EDIT-API: DEFAULT`, it increases with every API change), refresh 10800, retry
  3600, expire 604800, minimum (negative TTL) 60.

### The table `dns_nameservers`

The list of nameservers. NS records of every zone are built from it. Columns:

| Column | Meaning | Written by |
|---|---|---|
| `id` | identity | |
| `hostname` | NS host name, lower case, no trailing dot (unique) | primary row: panel at start (`DNS_PRIMARY_HOSTNAME`); secondaries: dns-secondary |
| `ipv4`, `ipv6` | public addresses (AXFR/NOTIFY ACL, glue) | same |
| `role` | `primary` (exactly one row) or `secondary` | same |
| `node_id` | the node of a secondary (unique, cascade on node delete); null for the primary | dns-secondary |
| `enabled` | false = no NS record and no transfer rights (maintenance, not ready yet) | dns-secondary |
| `tsig_key_name`, `tsig_algorithm`, `tsig_key_enc` | TSIG key (secret base64, encrypted with `PANEL_ENCRYPTION_KEY`) | panel (`ensureTsigKey`) |
| `last_serials` | last SOA serial per zone seen on this nameserver, `{"example.test": 2026112901}` | dns-secondary |
| `health`, `health_detail`, `last_seen_at` | `unknown` / `ok` / `lagging` / `down` | dns-secondary |
| `created_at`, `updated_at` | | |

### Functions (apps/web/server/dns/nameservers.ts)

| Function | What |
|---|---|
| `listNameservers({ enabledOnly })` | the rows, primary first |
| `ensureTsigKey(nameserverId)` | creates (or returns) the TSIG key of a secondary in PowerDNS and the table: `{ name, algorithm, secret }` |
| `nameserversChanged()` | call after any change to the table: NS records of all zones (and glue), the transfer ACL of every zone and the catalog zone (`TSIG-ALLOW-AXFR`, `ALLOW-AXFR-FROM`, `ALSO-NOTIFY`), then a NOTIFY. Returns `{ zones, errors }` |
| `applyTransferAcl()` | only the ACL part of `nameserversChanged()` |
| `primarySerials()` | SOA serial per zone on the primary (for health checks): `{ "example.test": 2026112901 }` |

The DNS check (`dns.zones.check`, and the domain check) asks every enabled nameserver in the table for the SOA serial
directly.
