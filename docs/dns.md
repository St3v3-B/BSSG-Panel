# DNS

The panel can run its own authoritative nameservers. The **primary** is PowerDNS Authoritative on the panel machine;
**secondaries** run on other nodes (see [Secondary nameservers on nodes](#secondary-nameservers-on-nodes)). A domain
that uses own DNS gets its zone here: the panel shows which nameservers to set at the registrar, the owner edits the
records, and the panel sets and maintains the records it needs itself (websites, game servers, mail, domain
verification, CAA).

This is optional. Without it, the [DNS help](websites.md#domains-and-ssl) for external providers (and Cloudflare) works
as before.

## Switching it on (admin)

1. `panel.env` needs `PDNS_API_KEY` and `PDNS_DB_PASSWORD` (install.sh generates both). The nameserver names and
   addresses are set in the panel (see [Choosing your nameserver names](#choosing-your-nameserver-names));
   `DNS_PRIMARY_HOSTNAME` and `DNS_PRIMARY_IPV4`/`DNS_PRIMARY_IPV6` in panel.env are only the first value.
2. Open **Admin, Settings, DNS server** and switch it on. The panel creates the database `pdns` with its own user `pdns`
   on the existing Postgres (schema of PowerDNS 5.0), the daemon runs `deploy/dns-primary.sh enable` (compose profile
   `dns`, kept in `COMPOSE_PROFILES`, so upgrades start it again), the panel adds the primary to `dns_nameservers` and
   creates the catalog zone.
3. Under **Nameservers** on the same page, check the host names, the IP address of the primary and the order. Give each
   host name an A (and AAAA) record: if the name is in a zone on the panel's own DNS, the panel sets it there and you add
   **glue** at the registrar (see below).
4. Open 53/udp and 53/tcp in the firewall.

By hand: `sudo deploy/dns-primary.sh enable|disable|status` (exit 3 = not configured, 4 = port 53 is taken).
Switching off stops the containers; zones, keys and records stay in the database.

**What runs** (compose profile `dns`, `panel.role=dns`, upstream images pinned by digest):

| Container | Image | What |
|---|---|---|
| `panel-dnsdist` | `powerdns/dnsdist-20:2.0.12` | Port 53 UDP+TCP. Rate limiting, then forwards to PowerDNS with the proxy protocol (PowerDNS sees the real client address). |
| `panel-pdns` | `powerdns/pdns-auth-50:5.0.10` | PowerDNS Authoritative with gpgsql (database `pdns`). API on port 8081 only on the internal network `panel-dns-api` (panel ↔ PowerDNS), with `PDNS_API_KEY`. |

- **No recursion.** PowerDNS Authoritative has no resolver; questions for zones that are not here get `REFUSED`, also with
  the RD bit. The only outgoing lookups are for ALIAS records (`PDNS_RESOLVER`, default 1.1.1.1).
- **Amplification and floods** (dnsdist, `deploy/dns/dnsdist.conf`): ANY over UDP gets an empty answer with TC (the client
  must retry over TCP, which a spoofed source cannot); above `DNS_RATE_LIMIT_QPS` (default 50) queries per second per
  IPv4 /24 or IPv6 /56, UDP answers get TC ("slip", like response rate limiting); above `DNS_BLOCK_QPS` (default 500)
  queries or responses per second for 10 s, the source is dropped for 60 s.
- **Hardening:** read-only root file systems, no capabilities, `no-new-privileges`, `version-string=anonymous`, no
  security polling. The API key is only in the environment of `panel-pdns` and the panel; it never goes to a node or into
  a Caddy route.
- **Port 53 taken?** On Ubuntu, systemd-resolved listens on 127.0.0.53:53, so publishing on 0.0.0.0:53 fails. Set
  `DNS_BIND_ADDR` to the public IPv4; `dns-primary.sh enable` refuses with `port_53_in_use` until then.
- **Backups:** the panel backup (docs/disaster-recovery.md) includes the database `pdns` as `pdns.sql` (zones, records,
  DNSSEC and TSIG keys); `panel-restore.sh` puts it back.

## Choosing your nameserver names

**Admin, Settings, DNS server, Nameservers** lists every nameserver of your own DNS in one place: the primary (this
machine) and the secondaries on nodes. Per line you edit the **host name**, the **IPv4/IPv6** address, switch a
secondary **on or off**, and move it **up or down**. The same host name and addresses can also be edited per node
(Admin, Nodes, node, DNS); both screens change the same row.

**One source of truth.** The table `dns_nameservers` (and the setting `dns_ns_domain`) is what counts:

- `DNS_PRIMARY_HOSTNAME`, `DNS_PRIMARY_IPV4` and `DNS_PRIMARY_IPV6` in panel.env are only the **start value**: they are
  used when the primary row is created (the first time own DNS or a secondary is switched on). A restart never puts them
  back over a value you set in the panel. One exception: when the primary has **no IP address at all** (for example
  `NODE_PUBLIC_IP` was empty when the row was made), the start values fill it in at the next start.
- `DNS_PRIMARY_OVERRIDE=1` turns them into an **override**: at every start the panel sets the primary's host name and
  addresses to the variables that are set, and the screen shows those fields read-only with an explanation. Remove the
  variable (and restart) to edit them in the panel again.
- Without a value, the primary is `ns1.<NS domain>` and its IPv4 comes from `NODE_PUBLIC_IP`, then `MAIL_PUBLIC_IPV4`, then
  the reported IP of the local node. The screen also suggests the public A/AAAA record of the node or panel domain (asked
  through the resolvers of the DNS check; no "what is my IP" service is used).

**Order.** The list is the order of the NS set: the first line is `ns1`, the second `ns2`, and so on. It decides the
numbering, the list for the registrar, and the order in which the panel shows the NS records of every zone. The primary
does not have to be first; it stays the primary in the SOA record (MNAME) wherever it is. DNS itself has no order within a
record set: resolvers pick a nameserver themselves.

**Rules** (checked in the browser and again on the server):

- a valid host name with at least two labels (`ns1.example.com`; no `_`, no wildcard), unique across all nameservers
  (`DNS_NS_INVALID`, `DNS_NS_DUPLICATE`, `DNS_HOSTNAME_TAKEN`);
- not the apex of a zone on the panel (`example.com` itself would collide with the records of that zone; use
  `ns1.example.com`, `DNS_NS_ZONE_APEX`);
- every enabled nameserver, and always the primary, needs an IPv4 or IPv6 address (`DNS_IP_REQUIRED`).

**Set the NS domain.** Type a domain (`example.com`) and press **Suggest names**: every nameserver gets
`ns1.example.com`, `ns2.example.com`, … in the current order (a host name fixed by panel.env stays). Saving also stores
the domain in `dns_ns_domain`, so new secondaries get `ns<n>.example.com` as suggestion.

**Inside or outside your own DNS.** For each host name the screen tells you:

- **in a zone on this DNS** (`ns1.example.com` while `example.com` is a verified zone here): the panel sets the A/AAAA
  records in that zone itself. At the registrar of `example.com` you also register `ns1.example.com` with its IP as an own
  nameserver (**glue**). Without glue, a resolver asking `ns1.example.com` about `example.com` would first need the address
  of `ns1.example.com`, which is inside the zone it cannot read yet; the registrar breaks that loop by publishing the
  address in the parent zone (`.com`);
- **outside** (the domain is hosted somewhere else): set an A (and AAAA) record for the name yourself at the DNS host of
  that domain. The panel cannot do it.

**When you save.** `nameserversChanged()` runs at once: the NS records of every zone, the A/AAAA (glue) of nameserver
host names inside a zone on this DNS, the SOA MNAME, ALSO-NOTIFY, the TSIG keys of the secondaries, and a NOTIFY. The
secondaries are poked to fetch their configuration again (otherwise they do within a minute). Below the list, **What to
change at the registrar** shows the nameservers to set for every domain on this DNS, the glue records per zone, and the
A records you have to set yourself elsewhere. Remember that registrars and resolvers cache the old NS set for up to the
TTL of the parent zone (often one or two days): keep the old names working until then.

**The secondaries know the primary by IP.** Knot gets the addresses of the primary (`primaries` in
`GET /api/remote/dns`), never its host name: its NOTIFY ACL and transfer source are IP addresses, and transfers are signed
with the node's TSIG key. Renaming the primary therefore changes nothing on the nodes; changing its **IP** does (they get
the new address with the poke or the next poll, and Knot reloads).

**Warnings.** The screen, the DNS card of a node and the dashboard warn when:

- the **primary DNS server is off** while secondaries are on (they wait for it and do not answer for your zones);
- the **primary has no IP address** (the secondaries get no configuration, so Knot DNS does not start).

In both cases a secondary shows the state **waiting for the primary** (`waiting_primary`) instead of unreachable, and no
"nameserver down" notification is sent.

## Zones

Users open **DNS** in the menu. It is shown when the DNS server is on and the user may create zones or already has a
role on a zone (owner, member via [sharing](#sharing-a-zone), subuser, mail domain admin). See
[Who may create zones](#who-may-create-zones).

**Add a zone.** Enter the domain (`example.com`). Ownership is proven as for [websites](websites.md#domains-and-ssl) and
[mail](mail.md): the TXT record `_bssg-verify.<domain>` with the owner's `bssg-verify=<token>`, already covered when the
owner has a verified website or mail domain under that name, and always for an admin (who can also create a zone for
another user). Until it is verified, the zone is **not on the nameservers** at all: otherwise someone else's claim could
answer the TXT lookup itself. So verify at the old DNS provider **before** you switch the nameservers. An unverified claim
by someone else gives way to whoever proves it (like domains); a verified zone of another user above or below the name
blocks it (`DNS_ZONE_TAKEN`). The panel and node domains are reserved for admins.

**Verification happens by itself.** As for [websites](websites.md#domains-and-ssl), the panel checks unverified zones
on its own (`apps/web/server/auto-verify.ts`): every minute for 15 minutes, every 5 minutes up to 24 hours, then hourly, and
it stops after 14 days (**Check now** starts again). The lookup goes through the public resolvers, so the TXT record must be
at the **old** provider: an unverified zone is still not on our nameservers, and if you already switched the nameservers the
record can not be found until you switch back or an admin verifies the zone. As soon as it is right, the zone goes to
PowerDNS with its panel records, `dns.zone.verify` is logged with `auto: true` and the owner gets the notification
**Domain active**. Zones of an owner without access to own DNS (read-only) are not verified automatically. The zone list and
the zone page show **Not active yet, waiting for DNS** until then and update by themselves.

**Point the domain here.** The zone page (**Nameservers & DNSSEC**) lists the nameservers to set at the registrar: the
primary plus the enabled secondaries. If a nameserver host name lies inside this zone (`ns1.example.com` for
`example.com`), the registrar also needs **glue**: register `ns1.example.com` as an own nameserver with its IP address.
The panel shows these and sets the A/AAAA records in the zone itself.

**Rights.**

| Who | Can |
|---|---|
| Owner, admin (2FA) | everything, also delete the zone, DNSSEC, default TTL, activity log |
| Subuser with `domain.manage` on a server of the owner that has a domain in the zone | records, import, export, check |
| Member with the role **Manage** (see [Sharing a zone](#sharing-a-zone)) | records, import, export, check (role `manager`) |
| Mail domain admin of the mail domain equal to the zone, with the right `dns`, or member with **Mail records only** | only mail records: MX and TXT on `@`, `_dmarc`, `*._domainkey`, `_mta-sts`, `mta-sts`, `_smtp._tls`, autoconfig/autodiscover and the mail SRV records |
| Member with **Read only** | view the zone, the nameservers and the last check, export (role `viewer`, `DNS_READ_ONLY_ROLE` for anything else) |
| Anyone else | nothing (`DNS_ZONE_NOT_FOUND`) |

When several apply, the strongest counts (manager > mail > viewer). API keys only act as owner: memberships, subuser
rights and mail domain admin rights don't count with a key. Every change is in the activity log of the zone
(`dns.zone.*`, `dns.record.*`, `dns.member.*`).

### Sharing a zone

The owner (or an admin) shares a zone on its **Share** tab (`dns.members.*`, table `dns_zone_members`):

- enter a **username** (or Discord ID) of an existing account, or an **e-mail address**. An e-mail address always becomes an
  invitation (table `resource_invites`, shared with server invitations, see the
  [user guide](user-guide.md#inviting-by-e-mail)): the recipient accepts with their account or creates one with the link.
  An account created that way gets no DNS access of its own (`users.max_dns_zones = 0`) and no quota;
- pick a role: **Manage** (records, import, check), **Read only** (view and export) or **Mail records only** (as for mail
  domain admins). The role can be changed later, also on an open invitation.

Rules:

- Sharing is not a quota: members don't need DNS access themselves and the zone doesn't count for them. The **DNS** menu
  item appears for them (`dns.status` → `access.hasZones`), and the zone is in their list with the role and *shared*.
- Members can't delete the zone, change DNSSEC or the default TTL, see the activity log, or share it further (only the
  owner and admins: `permissions.share`).
- When the owner loses DNS access, the zone is read-only for the members too (`DNS_NOT_ALLOWED`); the owner can still stop
  sharing, but not add members.
- A member can leave with **Stop with this zone** (`dns.members.leave`).
- Activity log of the zone: `dns.member.add|update|remove|leave`, and for e-mail invitations
  `dns.member.invite_email|invite_resend|invite_update|invite_revoke|invite_accepted`.
- Deleting the zone removes its members and open invitations.

### Who may create zones

Own DNS is not for everyone by default: an admin gives access per user.

- **Per user** (Admin, Users, user, **Own DNS**): a limit of **DNS zones**. 0 = no access; empty (no own limit) = the plans
  and the global setting decide. Stored in `users.max_dns_zones`.
- **Per plan** (Admin, Billing, plans): **DNS zones**, added up over the user's running subscriptions (active, past due),
  like the mail of a plan. An own limit of the user goes first.
- **Global** (Admin, Settings, DNS server, **Who may create zones**, setting `dns_access`):
  - *Only admins*: nobody else, also not with a limit or a plan;
  - *Users with permission* (default): users with an own limit or a plan with zones;
  - *Everyone*: every user, with a **default limit** (unless an own limit or a plan gives something else; the larger of
    plan and default counts, an own limit of 0 still means no access). This is the old behaviour (before this setting).
- **Admins** (the account is an admin) always have access, without a limit. An admin can also create a zone for another
  user (owner ID), whatever that user's limit.

Without access `dns.zones.create` gives `DNS_NOT_ALLOWED`; at the limit `DNS_ZONE_LIMIT`. The update with this setting (migration
0060) gives every user who already had zones a limit equal to their number of zones, so nothing breaks; everyone else
starts without access.

**Losing access.** The zones of a user without access (limit 0, mode *only admins*, or the plan ended) stay: they keep
answering on the nameservers and the panel keeps its own records (websites, game servers, mail, verification, NS) up to
date. They become **read-only**: the owner can still view, check, export and sync them, see the activity log, and
**delete** them, but not change records, import, verify, or change DNSSEC or the TTL (`DNS_NOT_ALLOWED`). The page says
so. We chose this over deleting or fully freezing: deleting would break live domains, and a frozen zone without delete
would leave the user stuck with a domain they want to move elsewhere. An admin can still change everything.

Subusers, members and mail domain admins keep their rights on the zones of an owner with access; when the owner loses
access, the same read-only rule applies to them (they never delete). API keys follow the rules of their user.

## Records

The editor works per name and type (an RRset): A, AAAA, CNAME, MX, TXT, SRV, CAA, NS (delegating a sub name, not on `@`)
and ALIAS (only on `@`; PowerDNS looks up the target's addresses, so the apex can follow a CNAME-like target). Values are
checked in the browser and again on the server (`packages/api/dns-util.ts`): IP addresses, host names, `prio host` for MX,
`prio weight port target` for SRV, `flags tag "value"` for CAA, TXT up to 4000 bytes (split into 255-byte strings
automatically), no CNAME on `@` or next to other records, no duplicates.

**Changes are live within seconds.** Every change goes through the PowerDNS API (which clears its cache for the zone),
raises the SOA serial (`SOA-EDIT-API: DEFAULT`) and sends a NOTIFY to all secondaries right away; they fetch the new
version immediately.

- **TTL:** new records get 60 s (choices 1 s, 30 s, 1 min, 5 min, 15 min, 1 h, 4 h, 1 day; per record, and a default per zone). With
  60 s a changed record is everywhere within a minute.
- **Negative TTL:** the SOA minimum is 60 s. A resolver that asked for `testing.example.com` *before* you created it
  remembers "does not exist" for at most 60 seconds.
- **Still old on your own computer?** Clear the local cache: Windows `ipconfig /flushdns`; macOS
  `sudo dscacheutil -flushcache; sudo killall -HUP mDNSResponder`; Linux with systemd-resolved `resolvectl flush-caches`.
  Browsers have their own cache (Chrome: `chrome://net-internals/#dns`).

## Records the panel manages

When a domain uses own DNS, the panel sets the records it needs and keeps them up to date (on every change and every
5 minutes). They are marked **Managed by the panel** and cannot be edited in the editor:

| Source | Records |
|---|---|
| Nameservers | NS on `@` (from `dns_nameservers`), A/AAAA of nameserver host names inside the zone (glue) |
| Websites and HTTP domains | A (or AAAA) of the host name, and `*.host` for a wildcard, to the HTTP(S) entry of the node (the relay node when the node is behind a relay) |
| Game servers | A to the node itself and SRV `_minecraft._tcp.<host>` → `0 5 <port> <host>` (the Velocity proxy's port for a forced host) |
| Mail (verified mail domain in the zone, `MAIL_HOSTNAME` set) | MX, SPF, DKIM, DMARC, MTA-STS (`_mta-sts` + `mta-sts`), TLS-RPT, autoconfig/autodiscover CNAMEs and SRV, CalDAV/CardDAV SRV when that service is on; the verification TXT of an unverified mail domain |
| Mail server (`MAIL_HOSTNAME` inside the zone) | A/AAAA of `MAIL_HOSTNAME` (`MAIL_PUBLIC_IPV4/6`), SPF of the host (`v=spf1 a -all`), and per mail domain outside that domain the DMARC report authorization `<domain>._report._dmarc.<MAIL_HOSTNAME>` |
| Domain verification | `_bssg-verify.<zone>` with the owner's value |
| Certificates | CAA `0 issue "letsencrypt.org"` and `0 issuewild "letsencrypt.org"` |

Mail records (both rows above) follow the mail server: they are set when mail is switched on (also for mail domains that
already existed) and on every change to a mail domain (create, verify, DKIM rotation, MTA-STS mode, delete). Switching mail
off with **remove DNS records** (the default) removes them from every zone; your own records stay. Names that are not on
own DNS but in a linked Cloudflare zone get the same records via the Cloudflare API instead; see
[mail.md](mail.md#records-worden-automatisch-gezet). Own DNS wins when a name is in both.

Only domains of the zone owner count. Mail domains count when they belong to the zone owner, to a user with the
**manager** role on the zone (subuser with `domain.manage`, see [Zones](#zones)), or to the panel (admin mail domains
without an owner).

**Enable mail for this domain.** On an active zone the owner (or a manager) with mail hosting gets the button **Enable
mail for this domain** on the zone page. It adds the zone as a mail domain (`myMail.domains.create`); because the zone
is verified, the mail domain is active right away (no TXT step) and the panel sets the mail records above. If your own
MX, SPF or DMARC conflicts, you choose first: replace them (`myMail.domains.replaceDnsConflicts`) or keep them (the
conflict is listed). When mail is already active the button is a link to the mail domain. The same list ("Your domains")
is on the mail page when adding a mail domain; see [mail.md](mail.md#domein-uit-je-eigen-dns).

A verified zone also proves ownership of every name under it for the same owner (`coveredForOwner`): websites, mail
domains and sub-zones under it need no TXT record.

**Own records stay.** The panel stores which values are its own (`dns_managed_records`), so an RRset can hold both (an
extra TXT next to the panel's SPF, an extra CAA next to Let's Encrypt). Rules:

- if your own record already has exactly the value the panel wants, the panel takes it over; when the panel no longer
  needs it, it stays as your record;
- a **conflict** is reported instead of overwritten: your CNAME on a name where the panel wants a record (or the other
  way round); other A/AAAA/ALIAS/MX values than the panel's; a second SPF, DMARC, MTA-STS, TLS-RPT or DKIM record. The
  zone page lists the conflicts; your record is left alone until you change it;
- adding a record that collides with a panel record is refused with `DNS_RECORD_MANAGED`.

## Import and export

- **Zone file:** paste an export of the old provider (RFC 1035: `$ORIGIN`, `$TTL`, `@`, relative names, parentheses,
  comments). **AXFR:** give the old provider's nameserver; only works when it allows transfers to the panel (most don't:
  then use a zone file). Only port 53 and no private addresses.
- SOA, NS on `@` and DNSSEC records (DNSKEY, RRSIG, NSEC, …) are skipped; managed records are never overwritten; existing
  records with the same name and type are only replaced with **Replace existing records**. **Preview** shows what would
  happen.
- **Export** downloads the zone as a zone file without DNSSEC records.

## DNSSEC

New zones are signed: ECDSAP256SHA256 (algorithm 13) as one combined key (CSK), NSEC, online signing by PowerDNS. The
zone page shows the **DS record** (SHA-256) to give the registrar, and the DNSKEY for registrars that ask for the key.
The check compares the DS at the parent with ours.

**DNSSEC help** (card "DNSSEC at your registrar"): the DS as separate fields (key tag, algorithm, digest type, digest)
and the DNSKEY (flags 257, protocol 3, algorithm, public key), with step-by-step instructions for Vimexx, TransIP,
Cloudflare Registrar, Namecheap and a generic variant. The status comes from the check (`dnssec.stage`): the DS is asked
from the public resolvers (1.1.1.1, 8.8.8.8) **and** directly from the parent's nameservers (no cache), and validation
from the AD bit of the public resolvers: *DS not at the registrar yet* / *DS found but the key tag (or digest) does not
match* / *DS correct, resolvers do not validate yet* / *active and validating* / *bogus* (SERVFAIL). The scheduler
rechecks zones with DNSSEC every 15 minutes until they validate, then every 6 hours (`dnssecTick`, `server/dns/check.ts`).

- **Order when enabling:** DNSSEC is on in the zone first; add the DS at the registrar after the nameservers point here.
  Until the DS is there the zone works unsigned (check: "not at the registrar yet").
- **Order when disabling or leaving:** remove the DS at the registrar first, wait at least one day (the DS TTL at the
  parent), then switch DNSSEC off. A DS that does not match the keys makes the domain unreachable for validating
  resolvers (the check reports **error**).
- **Key rollover** (rarely needed; ECDSA P-256 keys need no regular rollover): with `pdnsutil` in `panel-pdns`:
  `pdnsutil add-zone-key <zone> ksk active ecdsa256` → publish the new DS at the registrar next to the old one → wait for
  the DS TTL (at least one day) → `pdnsutil deactivate-zone-key <zone> <old-id>` → wait one more day →
  `pdnsutil remove-zone-key <zone> <old-id>` → remove the old DS. The zone page shows all active keys.

## The check

**Check now** on the zone page (and the domain check of a website domain inside a zone, block "Own DNS"):

- **Nameservers at the registrar:** the NS records the parent hands out (via 1.1.1.1 and 8.8.8.8) against the nameserver
  list: ok, partial, other nameservers, or not set yet;
- **Serial on every nameserver:** the SOA serial asked directly from each enabled nameserver (`dns_nameservers`), against the
  primary's serial: up to date, behind, or no answer;
- **DS at the registrar:** matches, missing, or wrong (wrong = error).

## Wildcard certificates

A wildcard domain (`*.shop.example.com`) needs a DNS-01 challenge. With own DNS that works without Cloudflare:

- the Caddy build includes `caddy-dns/powerdns` next to `caddy-dns/cloudflare`;
- the route for a wildcard in a zone of the same owner gets `dns_challenge: { provider: "powerdns", api_token, server_url }`
  where `server_url` is the panel's **limited ACME-DNS API** (`/api/remote/acme-dns`; Caddy on the panel machine reaches
  it as `http://panel-web:3000`, other nodes and relay nodes as `https://<PANEL_DOMAIN>`) and `api_token` is a token per
  host name derived with `PANEL_ENCRYPTION_KEY`;
- that API mimics the three PowerDNS calls libdns needs (find zone, read zone, PATCH rrsets) and only allows TXT
  `_acme-challenge.<host>` for that one verified wildcard domain (values must look like ACME tokens). The real PowerDNS
  key never leaves the panel, and a leaked token can only set that one challenge record;
- behind Nginx Proxy Manager (`HTTP_MODE=npm`) only Cloudflare works for wildcards (certbot plugin of NPM).

## Moving

**To own DNS:** add the zone and verify it at the old provider → import the records (zone file or AXFR) → check the
records → lower the TTLs at the old provider a day earlier if you can → set the nameservers at the registrar (and glue)
→ wait until the check says "correct" → enable DNSSEC/add the DS → remove the old zone at the old provider after a few
days.

**Away from own DNS:** export the zone file → import it at the new provider → remove the DS at the registrar and wait a
day (if DNSSEC is on) → switch the nameservers → delete the zone here after the old TTLs expired.

## Contract with the secondaries

The primary and the [secondaries](#secondary-nameservers-on-nodes) share the table `dns_nameservers` and
`apps/web/server/dns-nameservers.ts` (both written by dns-secondary). The primary's side is
`apps/web/server/dns/nameservers.ts`:

- **Listener** (`onNameserversChanged`, registered at start and when the module loads). It gets the enabled nameservers
  with their TSIG secrets after every change and, when own DNS is on:
  1. imports the TSIG keys into PowerDNS (`/tsigkeys`, name without the trailing dot, e.g. `panel-ns-node3-g2`) and removes
     old `panel-ns-*` keys (rotation);
  2. sets on every zone **and** the catalog zone: `TSIG-ALLOW-AXFR` = the key names, `ALSO-NOTIFY` = the secondaries'
     IPv4/IPv6 on port 53, `ALLOW-AXFR-FROM` empty (an address there would allow transfers without a key);
  3. sets the NS records of all zones and the A/AAAA records of NS host names inside a zone on the panel's DNS;
  4. sends a NOTIFY for the catalog zone.
- **`registerDnsPrimary({ zoneSerials, hasZone })`**: serials straight from the PowerDNS API, and whether a zone is on the
  panel's DNS (verified zone) for the glue explanation.
- **The primary row:** `ensurePrimary()` creates it once, with `DNS_PRIMARY_HOSTNAME`/`_IPV4`/`_IPV6` as start values
  (otherwise `ns1.<NS domain>` and `NODE_PUBLIC_IP`); after that the panel is the source (see
  [Choosing your nameserver names](#choosing-your-nameserver-names)). `ensurePrimaryRow()` at start only fills a missing
  IP, or applies `DNS_PRIMARY_OVERRIDE=1`.
- **Order:** `dns_nameservers.position`; `listNameservers()` returns the NS set in that order. The SOA MNAME is the row with
  role `primary`, not the first one.
- **PowerDNS settings** (`deploy/dns/pdns.conf`): zones of kind `Primary`, the catalog `Producer`, every zone a member
  (`catalog` = setting `dns_catalog_zone`, default `catalog.invalid.`); `send-signed-notify=no` (PowerDNS would sign a
  NOTIFY with only the first key of TSIG-ALLOW-AXFR); `allow-axfr-ips=` empty; `zone-metadata-cache-ttl=0` and
  `zone-cache-refresh-interval=0` so metadata and new zones apply at once; `SOA-EDIT-API: DEFAULT`; SOA
  `<primary> <hostmaster> <serial> 10800 3600 604800 60`. PowerDNS answers IXFR with a full AXFR.
- **NOTIFY source address.** The secondaries accept a NOTIFY only from the IPv4 of the primary row. PowerDNS sends it
  from its container; Docker translates that to the address the host uses for outgoing traffic (the default route). On
  a machine with several public addresses, set `DNS_PRIMARY_IPV4` to that outgoing address (or add an SNAT rule for the
  `panel-dns` network). The transfers themselves are TSIG-signed, so a NOTIFY that is ignored only delays a change until
  the next SOA refresh (10800 s).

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
  label, or the setting `dns_ns_domain`) and its IPv4/IPv6 addresses. This is the same setting as
  [Admin, Settings, DNS server, Nameservers](#choosing-your-nameserver-names) (with a link there for the order);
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
