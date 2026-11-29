# DNS

<!-- The primary nameserver (PowerDNS on the panel machine, zones, records, DNSSEC) is described by dns-primary; this
     file holds the section about secondary nameservers on nodes. -->

## Secondary nameservers on nodes

Every node except the panel machine can run an extra nameserver for all zones of the panel. The panel machine keeps
the primary (PowerDNS Authoritative with its zones in Postgres); a node runs **Knot DNS** as secondary.

```text
             catalog zone + AXFR/IXFR (TSIG per node)
 PowerDNS  ------------------------------------------>  Knot DNS on node2 (ns2.example.com)
 primary   ------------------------------------------>  Knot DNS on node3 (ns3.example.com)
 (panel)          NOTIFY on every change
```

### How it works

- All zones are members of a **catalog zone** (RFC 9432, `catalog.invalid.` by default). A secondary only knows that
  one zone; it adds and removes the member zones itself when the catalog changes.
- Each secondary has its **own TSIG key** (HMAC-SHA256, made by the panel, stored encrypted). Zone transfers
  (AXFR/IXFR) only work with that key; the primary refuses unsigned or wrongly signed transfer requests.
- The primary sends **NOTIFY** to every secondary after a change; the secondary checks the SOA and fetches the change.
- The NS records of every zone, ALSO-NOTIFY and TSIG-ALLOW-AXFR on the primary come from the list of nameservers
  (table `dns_nameservers`). Turning a secondary off removes it from the NS set and revokes its key on the primary.

Why Knot DNS and not PowerDNS as secondary: Knot has response rate limiting built in (mod-rrl), reads catalog zones as
a consumer, never recurses, keeps its data in a small LMDB database (journal, timers, catalog) and runs as one
unprivileged process. PowerDNS Authoritative has no RRL and would need dnsdist in front of it.

### On the node

- Compose service `knot` in `deploy/docker-compose.node.yml`, profile `dns`, container `panel-knot`, image pinned by
  digest (`cznic/knot:3.4@sha256:…`; override with `DNS_IMAGE`). Port 53 UDP and TCP published; set `DNS_BIND_ADDR`
  to the public IPv4 when something else (systemd-resolved on 127.0.0.53) holds port 53 on the host. install.sh and
  join.sh do that automatically.
- Hardening: uid 53, read-only root file system, no capabilities, `no-new-privileges`, 512 MB memory, port 53 bound
  through `net.ipv4.ip_unprivileged_port_start` inside the container only. No outgoing transfers, empty
  `identity`/`version`, UDP answers at most 1232 bytes, RRL 200 answers/s per network block (slip 2).
- The daemon writes `$DATA_DIR/dns/knot.conf` (mode 0640, group 53) with the settings it fetches from the panel
  (`GET /api/remote/dns`: catalog zone, addresses of the primary, TSIG key), starts and stops the service with
  `dns.sh enable|disable` (next to `docker-compose.node.yml`, `NODE_COMPOSE_DIR`), and runs `knotc reload` when the key
  or the primary changes. When the nameserver is switched off, the container is removed and `knot.conf` (with the key)
  is deleted; the zone data stays in the volume `panel-knot-data`.
- Every minute the daemon reports the serial, the last transfer and the last successful check at the primary per zone,
  plus recent errors from the Knot log (`POST /api/remote/dns/status`). `GET /api/dns` on the daemon shows the same.

### In the panel

**Admin, Nodes, node, DNS (secondary nameserver):**

- switch the nameserver on or off, set its NS host name (default `ns<n>.<domain>`, the panel domain without its first
  label, or the setting `dns_ns_domain`) and its IPv4/IPv6 addresses;
- **Rotate key**: a new TSIG key replaces the old one at once on the primary and on the node (Knot reloads without
  restarting);
- **Check now**: the panel sends a SOA query for the catalog zone to port 53 of the node, over UDP and over TCP;
- the zones on this nameserver with their serial next to the serial of the primary, the last transfer and the last
  check; a zone with an older serial is marked as behind;
- all nameservers (primary and secondaries) with their health;
- the glue records (A/AAAA of the NS host names) to set at the registrar. When the domain of the nameservers is itself
  on the panel's DNS, the panel sets these A/AAAA records in that zone automatically;
- warnings when there is only one nameserver, when all nameservers run on the same machine or in the same /24, when
  port 53 is closed, and when a nameserver does not report or is behind.

Admins get a notification (inbox, Discord, e-mail, push, as set for "node offline") when a secondary stops reporting
for three minutes, or when a zone is behind the primary for longer than 15 minutes (setting `dns_lag_minutes`), and
again when it is back in sync. The dashboard shows the same as an alert.

### Installing

```bash
# join (one line from Admin > Nodes > Add node), plus the option:
curl -fsSL https://panel.example.com/join | sudo bash -s -- <join-code> --dns-secondary [--ipv6 2001:db8::10]
# or from a checkout:
deploy/install.sh --node-only --dns-secondary [--ipv6 2001:db8::10] ...
```

`--dns-secondary` writes `DNS_SECONDARY=1` to `panel.env`; the daemon then enrolls the node at its first start
(`POST /api/remote/dns/enroll`): the panel creates the nameserver with a host name, the IPs of the node and a new key.
That happens only once: when an admin later switches it off in the panel, it stays off. Without the option, switch the
nameserver on in the panel after the join.

**Firewall:** allow 53/udp and 53/tcp from anywhere on the node (resolvers all over the internet query it), also in
the firewall of your provider. The node fetches the zones from the panel machine over TCP 53 (outgoing). With ufw
active, join.sh (after asking) and install.sh open 53/udp and 53/tcp.

### What the primary has to do (contract with dns-primary)

- Register a listener with `onNameserversChanged()` (`apps/web/server/dns-nameservers.ts`); it gets the enabled
  nameservers with their TSIG secrets after every change and sets the NS records of all zones, ALSO-NOTIFY (the IPs of
  the secondaries) and TSIG-ALLOW-AXFR (their key names) on every zone including the catalog zone, imports the TSIG
  keys, and sets the A/AAAA records of the NS host names in their own zone when that zone is on the panel's DNS.
- Put every zone in the catalog zone (kind producer; member zones of kind primary).
- Run PowerDNS with `send-signed-notify=no`: PowerDNS signs a NOTIFY with only the first key of TSIG-ALLOW-AXFR, which
  the other secondaries do not know. An unsigned NOTIFY only triggers a SOA check; the transfer itself is signed.
- Keep `allow-axfr-ips` narrow (no transfers without a key).
- Optionally `registerDnsPrimary({ zoneSerials, hasZone })`: the panel then uses the primary's own serials for the
  sync check and knows whether the domain of the nameservers is on its own DNS. Without it, the panel asks the primary
  for the SOA itself.

### A machine that is only a DNS server

A node can also be **only** a nameserver: tick **Only DNS** in Admin, Nodes, Add node and run the join command (or
`install.sh --node-only --dns-only`). The daemon then runs in a light mode (`NODE_ROLE=dns`): no server containers,
routes, SFTP, egress filter, relay, Nginx Proxy Manager or MariaDB; only DNS, system figures, uptime probes, updates and
the hello to the panel. Every other daemon endpoint answers 409 `node_dns_only`. The panel never places servers, sites,
databases or relay traffic on such a node (`NODE_DNS_ONLY`); it is enrolled as secondary nameserver right away
(`DNS_SECONDARY=1`). The firewall needs 53/udp, 53/tcp and the public port of the daemon (default 8443). See
[Multi-node, a machine that is only a DNS server](multi-node.md#a-machine-that-is-only-a-dns-server) for converting it
to a full node later.
