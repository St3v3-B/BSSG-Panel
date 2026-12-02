# Mail server

For administrators of the panel machine. The mail module is your own mail server next to the panel: Postfix (SMTP), Dovecot (IMAP,
ManageSieve), Rspamd (spam filter, DKIM), ClamAV (virus scanner), Unbound (own DNS resolver) and a separate Redis for Rspamd.
Everything runs as containers in the same compose stack as the panel, behind the compose profile `mail`, and is **off** by default.
You manage domains, mailboxes and aliases in the panel; Postfix and Dovecot read them straight from the panel database, so a new
mailbox works at once, without a restart.

There is a built-in webmail on `https://$MAIL_HOSTNAME/` (see [Webmail](#webmail)), a quarantine with message trace (see
[Quarantine and message trace](#quarantine-and-message-trace)), mail clients find the settings themselves (see
[Automatic setup of mail clients](#automatic-setup-of-mail-clients)) and the panel processes [DMARC reports](#dmarc-reports). Against
abuse there are outgoing limits per mailbox, postscreen, blocks after failed logins, app passwords with webmail 2FA and a relay host
(see [Protection against abuse](#protection-against-abuse)). Also: [MTA-STS and TLS reports](#mta-sts-and-tls-reports),
[shared mailboxes and distribution lists](#shared-mailboxes-and-distribution-lists), [importing mail](#importing-mail) from an old
provider, [mailboxes in the backups](#mailboxes-in-the-backups) and [calendar and contacts](#calendar-and-contacts) (CalDAV/CardDAV,
optional).

## How it fits together

```
internet ──25──▶ panel-postfix ──milter──▶ panel-rspamd ──▶ panel-clamav
                     │   ▲ 465/587 (SASL)        │ └──▶ panel-mail-redis
                     │   └──────────────┐        └──▶ panel-unbound (DNS, blacklists)
                     │ LMTP             │ auth
                     ▼                  │
              panel-dovecot ◀───────────┘  ◀──993/4190── mail clients
                     │
   panel-postgres ◀──┘ (views mail.v_*, role mail_reader, read-only; Postfix too)
```

| Container | Image | Ports on the host | Data (volume) |
|---|---|---|---|
| `panel-postfix` | own (`deploy/mail/postfix/`, Debian + Postfix 3.7) | 25, 465, 587 | `panel-postfix-spool` (queue) |
| `panel-dovecot` | own (`deploy/mail/dovecot/`, Debian + Dovecot 2.3) | 993, 4190 | `panel-vmail` (all mail) |
| `panel-rspamd` | `rspamd/rspamd` with a small addition | none | `panel-rspamd-data`, `panel-mail-dkim` (DKIM keys) |
| `panel-clamav` | `clamav/clamav` | none | `panel-clamav-db` (virus definitions) |
| `panel-unbound` | own (`deploy/mail/unbound/`) | none | none |
| `panel-mail-redis` | `redis:7-alpine` | none | `panel-mail-redis` |
| `panel-radicale` | own (`deploy/mail/radicale/`, Debian + Radicale 3.1), only with the profile `mail-dav` | none | `panel-mail-dav` (calendars and address books) |

Networks: `panel-mail-db` (internal, no internet: only Postgres, Postfix and Dovecot) and `panel-mail` (the mail containers among
themselves, with internet for outgoing mail, DNS and ClamAV updates). Postgres is always attached to `panel-mail-db`, also when the
module is off (Compose cannot make a service's networks depend on a profile); without mail containers nothing else is on it.

All mail containers, networks and volumes have the labels `panel.managed=true`, `panel.instance=main` and `panel.role=mail`. The daemon
only runs `docker exec` in them (doveadm, postqueue, postsuper, postconf, `mail-reload` and the DKIM files in panel-rspamd) and switches
the profile on or off with `deploy/mail.sh enable|disable`.

Configuration lives in `deploy/mail/` and is mounted read-only. Passwords and the hostname are never in those files: the entrypoints fill
them in from the environment at start.

## Requirements

- **A fixed public IP** with port 25 open in and out. Many home and cloud providers block outgoing traffic on port 25: ask them to open it
  or use another provider. The system check in the panel tests this.
- **Reverse DNS (PTR)** of that IP to `MAIL_HOSTNAME`. You set it at the provider of the IP, not in your DNS zone.
- **Ports 25, 465, 587, 993 and 4190** free on the host and open in the firewall. Caddy already has 80 and 443.
- **Memory**: count on about 2 GB extra, of which about 1.5 GB is for ClamAV.
- `HTTP_MODE=direct` (Caddy on its own 80/443). Behind Nginx Proxy Manager (`HTTP_MODE=npm`) Caddy does not get certificates; the mail
  module does not work there in this version.

## Settings in `/etc/panel/panel.env`

| Variable | Meaning |
|---|---|
| `MAIL_HOSTNAME` | Hostname of the mail server, for example `mail.example.com`. Must differ from `PANEL_DOMAIN` and `NODE_DOMAIN`. Empty = mail module off. |
| `MAIL_DB_PASSWORD` | Password of the database role `mail_reader`. `install.sh` generates it; the panel creates or updates the role at every start. |
| `MAIL_MASTER_PASSWORD` | Password of the Dovecot master user `panel-webmail`, with which the daemon logs in on behalf of a mailbox for the webmail. `install.sh` generates it (also on an upgrade). Empty = no master user, so the webmail cannot log in. |
| `MAIL_PUBLIC_IPV4`, `MAIL_PUBLIC_IPV6` | Public addresses for the system check and the DNS records. Empty = detect automatically. |
| `COMPOSE_PROFILES` | Contains `mail` when the mail stack is on and `mail-dav` when calendar and contacts are on. Do not set it yourself: `deploy/mail.sh` (and so the buttons in the panel) maintains it. |
| `MAIL_IMPORT_IMAGE` | Image with imapsync for [importing mail](#importing-mail). Empty = the daemon's fixed version (`gilleslamiral/imapsync:2.326`). |
| `MAIL_DAV_URL` | Where the panel reads Radicale for the webmail. Empty = `http://radicale:5232` (network `panel-frontend`). |

## Switching it on

1. Set the PTR (reverse DNS) of the IP to `MAIL_HOSTNAME` at your hosting provider. The panel sets the other records itself when the zone
   is on its own DNS or in a linked Cloudflare zone (see [Records are set automatically](#records-are-set-automatically)); otherwise set
   the A/AAAA of `MAIL_HOSTNAME` by hand.
2. Set `MAIL_HOSTNAME` in `/etc/panel/panel.env` and run the installation again, so that Caddy gets the certificate and panel and daemon
   see the new value:

   ```
   sudo sed -i 's/^MAIL_HOSTNAME=.*/MAIL_HOSTNAME=mail.example.com/' /etc/panel/panel.env
   sudo deploy/install.sh --non-interactive
   ```

   (Or in one go: `sudo MAIL_HOSTNAME=mail.example.com deploy/install.sh --non-interactive`.)
   Without a shell it also works in the panel: the **Mail** step of the installation wizard or the mail server hostname card in
   **Admin, Settings** writes `MAIL_HOSTNAME` (and `MAIL_PUBLIC_IPV4`/`MAIL_PUBLIC_IPV6`) to `panel.env` through the daemon
   (`deploy/panel-env-apply.sh` then recreates panel and Caddy; the panel is briefly away).
3. Open **Admin, Mail** in the panel and run the system check. When all required checks are green, switch the mail server on. The panel
   has the daemon run `deploy/mail.sh enable`, sets all mail records (the mail server and existing mail domains) and shows a summary of
   how many records were set automatically and what is left to do yourself (including the PTR at your provider).

**Switching off** first asks whether the panel's DNS records must go (yes by default). The panel then removes only the mail records it set
itself, on its own DNS and in Cloudflare; records you added (or that were already exactly right before the panel took them over) stay. Until
you **switch it on** again the panel sets no mail records.

By hand (without the system check):

```
sudo deploy/mail.sh enable     # COMPOSE_PROFILES=...,mail in panel.env, build images, start containers
sudo deploy/mail.sh status     # docker compose ps of the mail containers
sudo deploy/mail.sh disable    # stop containers; all mail stays in the volumes
```

`enable` builds and starts only the mail containers (`--no-deps`) and recreates Caddy if its mail site changed; the rest of the stack is left
alone. After `disable` the containers stay stopped, also after a reboot or a panel update: `install.sh` and `upgrade.sh` only start the
profile `mail` when it is in `COMPOSE_PROFILES` **and** `MAIL_HOSTNAME` is set.

## DNS

### Records are set automatically

The panel sets the mail records itself, no retyping (`apps/web/server/mail/dns-auto.ts`). For each record it looks where the name lives:

1. in a zone on the panel's **own DNS** ([dns.md](dns.md#records-the-panel-manages)): the panel sets it there;
2. otherwise in a zone of a **linked Cloudflare provider** (Admin, Settings, DNS providers): the panel sets it through the API, without
   proxy (orange cloud off; it does not work for SMTP/IMAP), and remembers which records are its own (`mail_cloudflare_records`);
3. otherwise you set it **yourself**: the page shows the records with copy buttons and checks them live.

What is set:

| Set | Records | When |
|---|---|---|
| Mail server | A/AAAA of `MAIL_HOSTNAME` to `MAIL_PUBLIC_IPV4/6`, SPF of the host (`v=spf1 a -all`, for HELO and bounces), and per external mail domain the DMARC authorisation `<domain>._report._dmarc.<MAIL_HOSTNAME>` | when switching on, at every start of the panel (so after a new `MAIL_HOSTNAME` or new IPs) and every 15 minutes |
| Mail domain | MX, SPF, DKIM (selector from the active key), DMARC, MTA-STS (`_mta-sts` + `mta-sts.`), TLS-RPT, autoconfig/autodiscover, SRV `_autodiscover`/`_imaps`/`_submissions`, and CalDAV/CardDAV SRV when those are on | when adding, verifying, rotating DKIM, changing MTA-STS, switching on, and every 15 minutes (so also when the domain moves to the own DNS or Cloudflare later) |

The panel cannot set the **PTR (reverse DNS)**: it belongs to the owner of the IP. Admin, Mail, **DNS of the mail server** shows the right
value and checks it through 1.1.1.1 and 8.8.8.8.

**Conflicts** are never overwritten silently. If there already is an MX to another provider, your own SPF or DMARC, or a CNAME on a name the
panel needs, the page reports the conflict and lets you **replace** (your conflicting records go, the panel's come in;
`replaceDnsConflicts`, activity log `mail.domain.dns_replace`) or keep your own records. In Cloudflare only an admin can replace (the token
belongs to the admin). The panel takes over a record that was already exactly right; on removal such a record stays.

**Removing**: deleting a mail domain removes only the panel's records for that domain (own DNS and Cloudflare); switching off with record
removal removes everything the panel set. Deleting a Cloudflare link first removes the panel's mail records from those zones.

**Status on the page**: the DNS tab of a mail domain (admin and customer) and the mail server show whether DNS is set automatically through
own DNS or Cloudflare, or must be set by you, with a badge per record (own DNS, Cloudflare, set yourself, conflict), the live check per
record and the button **Set records again** (`mail.domains.syncDns`, `myMail.domains.syncDns`, `mail.dns.sync`).

### By hand

Without own DNS or Cloudflare you set the records yourself. For the mail server itself (once; example `mail.example.com` on `203.0.113.10`):

| Record | Name | Value |
|---|---|---|
| A | `mail.example.com` | `203.0.113.10` |
| AAAA | `mail.example.com` | your IPv6 address (only if you have IPv6, and then also a PTR for IPv6) |
| PTR | `10.113.0.203.in-addr.arpa` | `mail.example.com` (at the provider of the IP) |
| TXT | `mail.example.com` | `v=spf1 a -all` (recommended: SPF for HELO and bounces) |

On the own DNS or in Cloudflare the panel sets the records below itself (see above). Domain admins with the `dns` permission may edit the
mail records on the own DNS.

Per mail domain (the panel shows them with a copy button and checks them live):

| Record | Name | Value |
|---|---|---|
| MX | `example.com` | `10 mail.example.com` |
| TXT (SPF) | `example.com` | `v=spf1 mx -all` |
| TXT (DKIM) | `dkim._domainkey.example.com` | `v=DKIM1; k=rsa; p=…` (the panel creates the key) |
| TXT (DMARC) | `_dmarc.example.com` | `v=DMARC1; p=none; rua=mailto:dmarc-reports@mail.example.com` |

Start DMARC with `p=none` and go to `p=quarantine` (and later `p=reject`) when the [DMARC reports](#dmarc-reports) recommend it. Domains
outside the domain of `MAIL_HOSTNAME` also need an authorisation record; see there.

Recommended, not required (the panel shows them separately as automatic setup of mail clients; they do not count for the DNS status or the
verification):

| Record | Name | Value | For |
|---|---|---|---|
| CNAME | `autoconfig.example.com` | `mail.example.com` | Thunderbird |
| CNAME | `autodiscover.example.com` | `mail.example.com` | Outlook |
| SRV | `_autodiscover._tcp.example.com` | `0 1 443 mail.example.com` | Outlook (if `autodiscover.` does not work) |
| SRV | `_imaps._tcp.example.com` | `0 1 993 mail.example.com` | RFC 6186 (among others Apple Mail, K-9) |
| SRV | `_submissions._tcp.example.com` | `0 1 465 mail.example.com` | RFC 8314 |

Instead of a CNAME an A record to the same IP is fine too; the panel accepts both.

With [calendar and contacts](#calendar-and-contacts) on, there are two more recommended SRV records (RFC 6764):

| Record | Name | Value | For |
|---|---|---|---|
| SRV | `_caldavs._tcp.example.com` | `0 1 443 mail.example.com` | Calendar apps (CalDAV) |
| SRV | `_carddavs._tcp.example.com` | `0 1 443 mail.example.com` | Contact apps (CardDAV) |

MTA-STS and TLS-RPT (recommended, separate in the panel; see [MTA-STS and TLS reports](#mta-sts-and-tls-reports)):

| Record | Name | Value |
|---|---|---|
| TXT | `_mta-sts.example.com` | `v=STSv1; id=<id from the panel>` (only in testing or enforce mode) |
| CNAME | `mta-sts.example.com` | `mail.example.com` (or an A record to the same IP) |
| TXT | `_smtp._tls.example.com` | `v=TLSRPTv1; rua=mailto:tls-reports@mail.example.com` |

## Ports

| Port | Service | What for |
|---|---|---|
| 25 | Postfix (postscreen, then SMTP) | Mail from other mail servers. No login; no relaying. |
| 465 | Postfix (submissions) | Sending from mail clients, TLS from the start, login required. |
| 587 | Postfix (submission) | Sending from mail clients, STARTTLS required, login required. |
| 993 | Dovecot (IMAPS) | Reading mail. |
| 4190 | Dovecot (ManageSieve) | Managing filter rules (STARTTLS required). |
| 10025 | Postfix (internal) | Not published. Automatic replies from Dovecot (Sieve vacation, redirect); only from the network `panel-mail`, not from the host. |

Settings for a mail client: server `MAIL_HOSTNAME`, username = the full mail address, IMAP 993 (SSL/TLS), SMTP 465 (SSL/TLS) or 587
(STARTTLS), password = the mailbox password or an app password.

Security in short: TLS 1.2 and higher only; never a login without TLS; relaying only after login (`mynetworks` is loopback only); you can
only send as your own address or an alias that goes to your mailbox (`smtpd_sender_login_maps` on `mail.v_senders`); passwords as Argon2id
hashes; outgoing limits, postscreen and blocks after failed logins (see [Protection against abuse](#protection-against-abuse)).

## Automatic setup of mail clients

When someone enters only their address and password in Outlook or Thunderbird, the program fetches the settings itself: IMAP 993 (SSL/TLS),
SMTP 465 (SSL/TLS) or 587 (STARTTLS), server `MAIL_HOSTNAME`, username the full address. Only for mail domains that **exist, are active and
verified**; for any other domain the panel answers exactly as it does to an invalid request (404, or one fixed error for autodiscover),
saying nothing about the domain.

| Program | Where | What |
|---|---|---|
| Thunderbird | `https://autoconfig.<domain>/mail/config-v1.1.xml?emailaddress=…` and `https://$MAIL_HOSTNAME/.well-known/autoconfig/mail/config-v1.1.xml?emailaddress=…` | `config-v1.1.xml` |
| Outlook | `POST https://autodiscover.<domain>/autodiscover/autodiscover.xml` (also `/Autodiscover/Autodiscover.xml`), and through SRV `_autodiscover._tcp` on `MAIL_HOSTNAME` | POX autodiscover (schema `outlook/responseschema/2006a`; not ActiveSync) |
| Apple Mail (iOS/macOS) | `https://$MAIL_HOSTNAME/apple/mail.mobileconfig?email=…`, and in the panel with the mail clients | configuration profile without password (not signed; the device asks for the password on installation) |

How it works:

- **Certificates without on-demand TLS.** At every scheduler tick (on a change, and again every hour) the panel gives the daemon the set of
  active, verified domains whose `autoconfig.<domain>` or `autodiscover.<domain>` pointed to this server at the last DNS check
  (`PUT /api/mail/autoconfig`; without that record Caddy would keep asking for a certificate in vain). Through `MAIL_HOSTNAME` (well-known,
  SRV) it also works without those records. The daemon stores the set (`$DATA_DIR/state/mail-autoconfig.json`) and adds two dynamic Caddy
  routes per domain, `autoconfig.<domain>` and `autodiscover.<domain>`, to the panel (`panel:3000`). Caddy only gets a certificate for
  those hostnames. A domain that drops out (deleted, inactive) loses its routes. A website that already has a route on such a hostname
  takes precedence.
- **Only `HTTP_MODE=direct`.** Behind Nginx Proxy Manager or a relay this Caddy gets no certificates; the daemon then stores the set but adds
  no routes. `MAIL_HOSTNAME` itself always works (the webmail site, `deploy/caddy/mail/on-site.caddy`): there the autoconfig paths come
  before the webmail.
- **Only these paths.** On `autoconfig.<domain>`/`autodiscover.<domain>` the panel answers 404 to everything but the autoconfig paths
  (`apps/web/server/proxy.ts`); panel, API and webmail cannot be reached there.
- **Safe parsing.** The autodiscover body is at most 16 KB (larger: 413). There is no XML parser with entities: a request with `DOCTYPE`,
  `ENTITY`, `CDATA` or processing instructions is refused, and only the element `EMailAddress` is read.
- Answers about a domain are cached for a minute, so a domain that was just verified works after at most a minute. The routes follow after
  the DNS check (every hour, or at once when you check again) and the next tick, plus issuing the certificate.

Testing from another machine:

```
curl -s 'https://autoconfig.example.com/mail/config-v1.1.xml?emailaddress=info@example.com'
curl -s -X POST -H 'Content-Type: text/xml' https://mail.example.com/autodiscover/autodiscover.xml --data \
  '<Autodiscover xmlns="http://schemas.microsoft.com/exchange/autodiscover/outlook/requestschema/2006"><Request><EMailAddress>info@example.com</EMailAddress><AcceptableResponseSchema>http://schemas.microsoft.com/exchange/autodiscover/outlook/responseschema/2006a</AcceptableResponseSchema></Request></Autodiscover>'
```

## Webmail

The webmail runs on `https://$MAIL_HOSTNAME/` (so not on the panel domain). Caddy (`deploy/caddy/mail/on-site.caddy`) sends everything to the
panel (`panel:3000` on the network `panel-frontend`) with the header `X-Panel-Site: webmail`; `header_up` overwrites a header sent by the
browser, and the panel and node sites always remove an incoming `X-Panel-Site` (`header_up -X-Panel-Site`). On that site the panel only
allows `/webmail/**` and `/api/webmail/**`. Live updates go through the daemon: `wss://$NODE_DOMAIN/api/webmail/ws`.

Users log in with their mail address and mailbox password (checked by the panel). After that the daemon talks to Dovecot and Postfix on their
behalf, as **master user**:

| | |
|---|---|
| Username | `<mail address>*panel-webmail` (for example `alice@example.com*panel-webmail`; separator `*`) |
| Password | `MAIL_MASTER_PASSWORD` |
| IMAP | `127.0.0.1:993` (`MAIL_IMAP_ADDR`), TLS with ServerName = `MAIL_HOSTNAME`; `MAIL_IMAP_INSECURE=1` only while there is a self-signed emergency certificate. Capabilities include IDLE, UIDPLUS, MOVE, SPECIAL-USE, LIST-EXTENDED, LIST-STATUS; at most 20 connections per mailbox per IP |
| Sending | `127.0.0.1:587` (`MAIL_SUBMISSION_ADDR`), STARTTLS, SASL PLAIN with the same username |
| From where | only loopback and the gateway of the Docker network `panel-mail` (= processes on the host through the published ports). Otherwise Dovecot refuses even the right password. Adjustable with `MAIL_MASTER_ALLOW_NETS` (comma-separated CIDRs, only in the environment of `panel-dovecot`). |

How it works: the entrypoint of `panel-dovecot` writes `/etc/dovecot/master-users` (in the container, `0640`, SHA512-CRYPT hash, never in the
repo). Dovecot first checks the master password and then (`pass = yes`) whether the mailbox exists in the database and is active. After login
the session is simply that of the mailbox: Dovecot returns `user=<mail address>` to Postfix, so `reject_sender_login_mismatch` and
`smtpd_sender_login_maps` apply to the real mailbox (the webmail can only send as its own address or alias), and Rspamd signs with DKIM as
for every logged-in user. The Postfix log shows `sasl_username=<mail address>`; the Dovecot log `Master user logging in as <mail address>`.

Note: Docker also forwards some connections from outside (for example IPv6 to an IPv4 container through `docker-proxy`) with the gateway
address. So `allow_nets` is an extra lock, not a replacement for the (long, generated) password.

What else the daemon uses (all `docker exec`, like the rest of the mail module):

```
docker exec -i panel-rspamd rspamc learn_spam < message.eml     # or learn_ham; controller on localhost, no password
docker exec -i panel-dovecot doveadm sieve put -u <address> vacation < vacation.sieve   # -a: activate at once
docker exec panel-dovecot doveadm sieve activate -u <address> vacation
docker exec panel-dovecot doveadm sieve deactivate -u <address>
docker exec panel-dovecot doveadm sieve get -u <address> vacation
docker exec panel-dovecot doveadm sieve list -u <address>          # "vacation ACTIVE"
docker exec panel-dovecot doveadm sieve delete -u <address> vacation   # only when it is not active
```

The Sieve extensions `vacation`, `date` and `relational` are on (absent from/to with `currentdate`). The automatic reply goes through Postfix
port 10025 (internal, only for the network `panel-mail`) and Rspamd, with DKIM. Every mailbox automatically has the folders `Drafts`, `Sent`,
`Junk`, `Trash` and `Archive` (with the SPECIAL-USE flag and subscribed). On saving Dovecot sets the flag `$HasAttachment` or
`$HasNoAttachment` (`mail_attachment_detection_options = add-flags`).

## Certificate

Caddy gets the certificate for `MAIL_HOSTNAME`, just as for the panel. For this the Caddyfile has the line
`import /etc/caddy/mail/{$MAIL_CADDY}-site*.caddy`: compose sets `MAIL_CADDY=on` once `MAIL_HOSTNAME` is set, and then
`deploy/caddy/mail/on-site.caddy` (a site for `MAIL_HOSTNAME` with a simple page) is loaded. Without `MAIL_HOSTNAME` the pattern matches
nothing and nothing changes for Caddy. The A record of `MAIL_HOSTNAME` must point to this machine and port 80/443 must be reachable.

Postfix and Dovecot mount the volume `panel-caddy-data` read-only and read
`/data/caddy/certificates/<issuer>/<MAIL_HOSTNAME>/<MAIL_HOSTNAME>.{crt,key}`. Without a certificate (the first minutes) they start with a
self-signed emergency certificate.

**Without a Caddy restart** (daemon, `daemon/internal/mail/certwatch.go`, every minute):

- Caddy is recreated when `MAIL_HOSTNAME` is set, together with the panel; the panel (or the admin) sets the A record of `MAIL_HOSTNAME`
  only after that. Caddy's first requests then fail and it waits longer and longer before trying again (1, 2, 2, 5, 10 ... minutes, up to
  6 hours). If Caddy does not serve a valid certificate yet while the A/AAAA of `MAIL_HOSTNAME` (asked from 1.1.1.1, not `/etc/hosts`) points
  to this machine, the daemon has Caddy reload its unchanged config through the admin API (`POST /load` with
  `Cache-Control: must-revalidate`); Caddy then requests the certificate at once. At most after 2, 5, 10, 30 and then every 60 minutes; a
  manual system check (checking again in the wizard) resets that wait. Only with `HTTP_MODE=direct`.
- When the certificate Caddy serves for `MAIL_HOSTNAME` changes (first issue or renewal), the daemon runs `mail-reload` in Postfix and
  Dovecot at once. The daily reload from the panel remains. By hand:

```
sudo deploy/mail.sh reload    # = docker exec panel-postfix mail-reload; same for panel-dovecot, panel-rspamd
```

## DKIM

The panel creates an RSA-2048 key per domain (selector `dkim`) and gives it to the daemon, which puts it in the volume `panel-mail-dkim`
(`/var/lib/rspamd/dkim/<domain>.<selector>.key`, plus a line `<domain> <selector>` in `selectors.map`) and reloads Rspamd. Rspamd signs all
mail from logged-in users for domains with a key (`use_domain = header`: the domain from the From line).

## Sender name

When sending while logged in (465/587, also the webmail) the mail server puts the mailbox name from the panel (`mail.mailboxes.name`) in the
From line, if the From line contains the own address or an own alias (equal to the login or to the envelope sender, which Postfix already
checked against `mail.v_senders`) and the program sent no name itself (or the name equals the address):
`From: "Alice" <alice@example.com>`, for non-ASCII as RFC 2047 (`=?UTF-8?B?…?=`). A name set in the mail client stays; a mailbox without a
name is left alone too.

How it works: at `MAIL FROM`, Postfix looks up the name of the logged-in mailbox with `check_sasl_access`
(`postfix/pgsql/display_names.cf`, view `mail.v_display_names`) and puts it at the top of the message as
`X-Panel-Sender-Name: b64:<base64>`. Rspamd (`rspamd/rspamd.local.lua`, prefilter `PANEL_SENDER_NAME`) rewrites From and removes that header
(also from incoming mail, so nobody can send it along). Because this is a prefilter and DKIM signing is a normal rule, Rspamd always signs
the rewritten message; `lua_mime.modify_headers` changes both Rspamd's own copy and the milter answer to Postfix, so the delivered message
matches the signature. `deploy/test/mail-stack.sh` checks the DKIM signature of every delivered message.

## Mail hosting for customers

A normal panel user can manage their own mail domains, mailboxes and aliases on the **Mail** page (only visible when they have mail hosting
or are a [domain admin](#domain-admins)). The limits come from:

1. the admin's **own setting** for the user (Admin, Users, user, Mail: on/off, domains, mailboxes, aliases, storage in MB), and otherwise
2. the user's **plans**: every plan has mail limits (Admin, Plans, 0 = no mail); those of all running subscriptions (`active`, `past_due`)
   add up.

Without either (or with the own setting off) the user has no mail. Storage = the sum of the quotas of all mailboxes in their domains
(assigned space); actual use (Dovecot) is shown next to it. The panel creates `postmaster@` and `abuse@` itself with the first mailbox and
they do not count. A lower quota deletes nothing, but growing is then no longer possible. In a domain with an owner an admin also stays
within that owner's quota.

**Proving ownership.** A customer domain only works after the customer has set a TXT record `_bssg-verify.<domain>` with the value
`bssg-verify=<token>` (the panel shows it as the first step). Until then the domain is in no view (`mail.v_*`), so Postfix and Dovecot do not
know it; no DKIM key goes to Rspamd and it can hold no mailboxes or aliases. Unverified domains disappear after 7 days. An admin can also
mark a domain as verified by hand.

**Verification is automatic.** As with [websites](websites.md#domains-and-ssl) the panel checks unverified mail domains itself
(`apps/web/server/auto-verify.ts`, only with `MAIL_HOSTNAME`): every minute for the first 15 minutes, then every 5 minutes up to 24 hours,
then every hour, with the same check as the check button. When the record is right, the domain is active (in the views, DKIM to the daemon),
`mail.domain.verify` with `auto: true` is in the log and the owner gets a notification (`domain_active`). Because an unverified domain
disappears after 7 days, the check stops then too (`activation.expiresAt`). Until then the list shows an orange badge that it is not active
yet and waits for DNS; the list refreshes itself. If the record disappears later, the domain stays active. A customer cannot add the panel,
node and mail domain (with subdomains), known freemail domains and domains that already exist.

Admin, Mail, Domains shows the owner per domain, filters on it and can change it (the domain with its content must then fit in the new owner's
quota). If the new owner was a domain admin of that domain, that role lapses.

### A domain from your own DNS

If the user already has domains in the panel, they are shown as cards at the top when adding a mail domain (`myMail.domainSuggestions`, code
in `apps/web/server/mail/suggestions.ts`). One click adds the mail domain through the normal `myMail.domains.create`; the input field stays
below for other domains. Without such domains (or without mail rights) there is only the input field.

What is in the list (domains that are not a mail domain yet, also not someone else's, and that a customer may add):

| Source | Domain |
|---|---|
| Own zone | an active zone on the [own DNS](dns.md) that the user owns |
| Shared zone | an active zone of someone else on which the user has the manage role (see the rights in [dns.md](dns.md#zones)) |
| Website | the apex of every hostname of their websites and game servers (`www.customer.com` → `customer.com`) |
| Subdomain of your mail | a hostname of a site under an own verified mail domain (`shop.customer.com` under `customer.com`) |

A badge per domain:

- **Own DNS, records are automatic**: the domain is in such a zone. The panel sets MX, SPF, DKIM, DMARC, MTA-STS, TLS-RPT and
  autoconfig/autodiscover in the zone at once (see [dns.md](dns.md#records-the-panel-manages)); after the click the wizard shows that mail is
  ready, with the records and the check.
- **Already verified**: a verified zone, website or mail domain of the user already covers it (`coveredForOwner` in `domain-verify.ts`), or it
  is in a shared zone with the manage role (whoever may set the records can also set the TXT record). The mail domain is then active at once:
  no TXT step, and DKIM goes to the daemon at once.
- **Set the records yourself**: the existing page with first the TXT record and then the mail records.

**Conflicting records.** If an existing MX points to another provider (or the own DNS has your own SPF or DMARC), the card is marked as having
existing mail records and a click first asks for a choice. On own DNS: *replace* (`myMail.domains.replaceDnsConflicts` removes, after
creation, the own values that conflict with the mail records, so the panel can set its own; activity log `mail.domain.dns_replace`), *add and
keep my records* (the panel reports the conflict on the zone page, as always) or cancel. Outside own DNS the panel only checks the MX through
1.1.1.1/8.8.8.8 (at most 25 domains at a time) and warns; the user changes the MX.

**Security.** The list is only convenience. `myMail.domains.create` checks everything again: mail rights and quota, forbidden and taken names,
and whether the domain is already proven. Someone else's domain (without a role on their zone) stays a normal unverified domain with the TXT
step.

**From the zone page.** On an active zone the DNS page shows the owner, or a manager with mail rights, a button to switch on mail for this
domain (the same as the card). If mail is already active, there is a link to the mail domain.

**Admin.** Adding a domain in Admin, Mail shows the same cards for all zones and websites in the panel, with the owner
(`mail.domainSuggestions`, optionally per user). A click fills in the domain; then the wizard asks for the first mailbox or the postmaster
address. An admin domain is always verified at once and belongs to the panel (set the owner on the domain page); on own DNS the panel sets
the records and the admin can replace conflicting ones (`mail.domains.replaceDnsConflicts`).

### Domain admins

A **domain admin** is a normal panel user who may manage one or more mail domains of someone else, without becoming admin or owner
(`mail.domain_admins`: domain, user, permissions, who added them). The owner (the domain's admins tab, `myMail.domainAdmins.*`) and admins
(`mail.domainAdmins.*`, also for domains without an owner) invite by Discord ID or username, as with subusers; an unknown Discord ID gets an
empty account.

| Permission | What |
|---|---|
| `mailboxes` | Create and change mailboxes (name, quota, active), set the password, delete |
| `aliases` | Aliases, catch-all and distribution lists |
| `shared` | Create, change and delete shared mailboxes and their members |
| `security` | Security per mailbox: app passwords, resetting webmail 2FA, webmail only (limits and the sending block stay with the admin) |
| `backups` | View backups, restore a mailbox or folder |
| `imports` | Import mail |
| `dns` | DNS records, DKIM, verification, DNS check, MTA-STS mode |
| `reports` | DMARC and TLS reports |
| `quarantine` | Quarantine, allowed senders, message trace and statistics |
| `admins` | Full manager: manage domain admins and see the activity log |

By default a new domain admin gets everything except `admins`. **Deleting or transferring** a domain is never a permission: that stays with
owner and admin (FORBIDDEN `MAIL_OWNER_ONLY`). Every domain admin may see the domain and its mailboxes, aliases and lists; without the
permission for an action comes FORBIDDEN `MAIL_DOMAIN_PERMISSION`, and a domain they do not manage gives NOT_FOUND, just like an id that does
not exist. A domain admin cannot change their own permissions (`MAIL_DOMAIN_ADMIN_SELF`), but can leave the domain.

- **Limits**: everything a domain admin creates counts for the **owner's** mail quota (a domain without owner: only the limits of the domain),
  never for that of the domain admin. A domain admin needs no mail hosting of their own; they can only add domains with a quota of their own.
- **Management lapses with the owner**: if the owner has no mail any more (no own setting that is *on* and no running subscription with mail in
  the plan, so `myMail.quota` is null), the domain admins of their domains are **paused**: they no longer have access, with the same errors as
  a stranger (NOT_FOUND, or FORBIDDEN `MAIL_NOT_ENABLED` if they manage nothing else). This applies in the central check (`visibleDomains`,
  `mailDomainAccess`, `assertNeed`), in `myMail.access` (`managedDomains` counts only domains that are not paused), in the lists and in the
  search. The rows in `mail.domain_admins` stay; when the owner gets mail back they work again at once with the same permissions.
  `MailDomain.adminsPaused` is true when the domain has an owner without mail and there are domain admins; the admin then sees a label on the
  card and in the header, and an explanation in the admins tab (an owner without mail no longer sees their domains). The SQL rule is in
  `ownerHasMailSql` (`apps/web/server/mail/quota.ts`) and follows `effectiveQuota`.
- **Domains of the panel** (without owner): only admins assign domain admins (`mail.domainAdmins.*`; a customer gets NOT_FOUND). Only the limits
  of the domain itself apply (`maxMailboxes`, `maxQuotaMb`), the domain admin needs no mail of their own and such a domain never pauses. In
  the admin UI the domain is labelled as a panel domain, with an explanation in the admins tab.
- **Navigation**: `myMail.access` gives `{ enabled, ownMail, ownedDomains, managedDomains }`; the Mail page is there when `enabled` (own quota or
  at least one managed domain that is not paused). `myMail.domains.list` gives own plus managed domains, with `access` per domain (`role`
  owner/manager/admin, `permissions`, `canDelete`); the UI uses it to hide buttons and tabs.
- **Enforcement**: all `myMail.*` procedures go through `apps/web/server/mail/access.ts` (`visibleDomains`,
  `mailDomainAccess(scope, domainId, permission)`, `assertNeed`), including quarantine, trace, DMARC, TLS-RPT, import, backups and security
  per mailbox.
- **Activity log**: every change in a domain gets `activity_log.mail_domain_id` and the role in the metadata (`owner`, `manager` or `admin`);
  actions remain `mail.<action>` (customer side) and `admin.mail.<action>`. The owner and full managers see the domain's log in the activity
  tab (`myMail.domains.activity`), admins through `mail.domains.activity`. Management itself: `mail.domain_admin.<invite|update|remove>`.
- **Notifications**: the domain admin is notified (`mail_access`: in the panel and by e-mail, configurable) when added, when permissions
  change and when removed by someone else, and also when their access is **paused** or **restored** because the owner loses or regains mail
  (own setting by the admin, or a subscription with mail that is cancelled, suspended or active again). Per owner with domain admins the panel
  remembers whether they had mail (`mail.owner_access`) and compares that every scheduler tick (and right after an admin changes the mail
  quota); the first time is only the starting point. One notification per transition and per domain, only to the admins of that domain.

## DMARC reports

Receiving mail servers (Gmail, Outlook and others) send a daily **aggregate report** (RFC 7489, `rua`) to the address in the DMARC record:
which IPs sent mail on behalf of the domain, how much, and whether SPF and DKIM passed and were aligned. The panel recommends
`rua=mailto:dmarc-reports@$MAIL_HOSTNAME` per domain, processes the reports and shows them as charts with advice: in **Admin, Mail, DMARC
reports** (all domains or one, with a button to fetch now) and on the **DMARC** tab of every mail domain (also for customers, only their own
domains).

### How the reports reach the panel

```
receiver ──25──▶ panel-postfix ── transport_maps: dmarc-reports@$MAIL_HOSTNAME → pipe "dmarc" (user dmarc)
                                     └─▶ dmarc-store: one file per message in
                                         /var/spool/postfix/dmarc-reports/new   (volume panel-postfix-spool)
panel (every 5 min) ──▶ daemon GET /api/mail/dmarc/reports ── docker exec ls/cat + parse (Go)
                    ──▶ store in mail.dmarc_reports / mail.dmarc_records ──▶ POST …/ack (daemon deletes the files)
```

Chosen because this adds **no new port, no extra password and no mailbox**: on `MAIL_HOSTNAME` Postfix accepts only that one address
(`relay_domains` + `relay_recipient_maps`, any other address gets 550), the pipe runs as the unprivileged user `dmarc`, and the daemon uses
the same `docker exec` link as the rest of the mail module. The panel acknowledges only **after** storing; if it goes away in between, the
same message comes again and the unique index (reporter, report id) catches the duplicate. If reports pile up (panel off), Postfix defers
delivery above 5000 waiting messages (the senders try again later).

### Processing safely

The daemon parses (`daemon/internal/mail/dmarc.go`), with the standard library only:

| Limit | Value |
|---|---|
| Message | at most 6 MiB (dmarc-store drops larger ones, without a bounce), the parser refuses above 8 MiB |
| Attachment (decoded) | at most 8 MiB; MIME at most 64 parts and 5 levels deep |
| Formats | `.xml`, `.xml.gz` (gzip), `.zip`, recognised by the first bytes |
| Unpacked | at most 20 MiB per message, counted itself (a lying zip header does not help) |
| Zip | at most 16 entries; only `*.xml` is read |
| XML | strict; every `DOCTYPE`/`ENTITY` declaration is refused (no external entities, no "billion laughs"); at most 20 000 records, at most 8 reports per message |
| Content | IPs must be valid, counters 0-10⁸, period at most 62 days, free text is shortened and stripped of control characters |

The panel stores only reports for **verified mail domains** from its own database (others are dropped and counted as "unknown"), deduplicates
on reporter (`org_name`) + `report_id`, and deletes them **180 days** after the end of the report period (checked every hour). Deleting a domain
also deletes its reports. Note: DMARC reports are not signed; anyone can send one. The panel therefore shows them as information only and does
nothing automatically with them.

### Authorising the report address (RFC 7489 §7.1)

If the report address is in another domain than the policy domain (for example `customer.com` with reports to
`dmarc-reports@mail.example.com`), receivers only send reports if the zone of `MAIL_HOSTNAME` allows it:

| Record | Name | Value |
|---|---|---|
| TXT | `customer.com._report._dmarc.mail.example.com` | `v=DMARC1` |

Admin, Mail, DMARC reports shows per verified domain whether this record is needed and set (checked live). Not needed for the domain of
`MAIL_HOSTNAME` itself (`example.com` with `mail.example.com`). A wildcard (`*._report._dmarc.mail.example.com`) works too, but allows reports
for every domain; the panel stores only those of its own domains anyway.

### Advice

| Advice | When |
|---|---|
| Reports do not reach the panel | The last checked `_dmarc` record does not contain the report address. |
| No reports yet | No reports in the chosen period. |
| Mail that fails DMARC | Sources that fail both DKIM and SPF: your own service → extend SPF (`include:`/`ip4:`) or have it sign with DKIM; unknown → probably forgery. |
| Forwarded mail | DKIM passes, SPF does not (forwarding, mailing lists); no action needed. |
| Ready for `p=quarantine` | `p=none`, ≥ 98% passes, ≥ 14 days of data and ≥ 100 messages. |
| Ready for `p=reject` | `p=quarantine`, ≥ 99% passes, ≥ 30 days of data and ≥ 100 messages. |
| Policy applies to a part | `pct` < 100. |

"Passed" is what the receiver reports (`policy_evaluated`): DKIM or SPF alignment passed. The days in the chart are UTC days (that is how
receivers report).

### Checking by hand

```
docker exec panel-postfix ls /var/spool/postfix/dmarc-reports/new     # waiting reports
docker exec panel-postfix postconf relay_domains transport_maps         # dmarc-reports@$MAIL_HOSTNAME → dmarc:
docker logs panel-postfix 2>&1 | grep 'relay=dmarc'                     # deliveries to the pipe
```

## Quarantine and message trace

**What goes into quarantine.** Incoming mail (not logged in, not through the internal port 10025) that Rspamd would reject (action `reject`,
from score 15 by default) or in which ClamAV finds a virus (`CLAM_VIRUS`) is held instead of rejected: the postfilter `PANEL_QUARANTINE` in
`rspamd/rspamd.local.lua` gives the milter action `quarantine` (own action in `rspamd/local.d/actions.conf`: `no_threshold`,
`milter = "quarantine"`), and Postfix puts the message in its **hold queue** (`milter-hold` in the log). Rspamd adds the header
`X-Panel-Quarantine: reason=<spam|virus>; score=…; symbols=…; virus=…` (an incoming header with that name is always removed). Mail from
logged-in users is still rejected on `reject`. So the quarantine is simply the hold queue: no storage of its own, and `postqueue -p` shows
the messages with a `!`.

**Releasing and deleting.** The daemon does only this (in `panel-postfix`):

```
postqueue -j                          # which messages are on hold
postcat -e -h -q <id> …               # headers for the list (cached per queue id)
postcat -b -h -q <id>                 # preview; the daemon turns it into text (never HTML, never attachments)
postsuper -H <id> && postqueue -i <id>   # release: deliver without a new scan
postsuper -d <id> hold                # delete, only from the hold queue
postsuper -d - hold                   # clean up (ids on stdin)
```

Every action first checks with `postqueue -j` that the message really is on hold; the quarantine never touches a message in another queue.

**Allowed senders.** Per mail domain a list of addresses (`name@example.com`) or whole domains (`@example.com`). The panel gives them to the
daemon, which writes them as an Rspamd map: `/var/lib/rspamd/dkim/quarantine-allow.map` (volume `panel-mail-dkim`, lines
`<receiving domain>:<sender>`). Rspamd rereads the map itself. Spam from an allowed sender (envelope or From) is delivered with a spam mark;
viruses always go into quarantine. Note: senders can be forged, so do not allow large freemail domains.

**Message trace.** Postfix logs to stdout (`maillog_file = /dev/stdout`) with long queue ids (`enable_long_queue_ids = yes`, unique in time);
per scanned message Rspamd writes one line
`PANEL_TRACE {"qid":…,"action":…,"score":…,"symbols":[…],"subject":…,"from":…,"rcpts":[…],"msgid":…,"auth":…}`. The daemon reads both
through the Docker logs (`GET /api/mail/events?since=<cursor>`) and returns structured events (received, scanned, queued, delivered, deferred,
bounced, rejected, on hold, released, deleted). The panel fetches them every minute and stores the route per message in
`mail.trace_messages` / `mail.trace_events`, and counters per hour and domain in `mail.trace_stats` (400 days). The Docker logs themselves
rotate (3 × 10 MB per container); what the panel had not fetched when the log rotated is missing from the trace.

**Retention.** Admin, Mail, Quarantine: retention (14 days by default, for quarantine and trace) and maximum size of the quarantine (1024 MB by
default). Every hour the panel cleans up: the daemon deletes held messages older than the period, and then the oldest until the total size is
below the limit; the panel deletes trace data and handled quarantine rows older than the period.

**Who sees what.** The admin sees everything. A customer (Mail page) sees only incoming messages with a recipient in an own domain (and of those
only the own recipients) and outgoing messages of an own sender; any other id gives NOT_FOUND. A customer can view a quarantined message that
was also for other domains, but not release or delete it (`MAIL_QUARANTINE_SHARED`). Releasing, deleting and the list of allowed senders are in
the activity log (`admin.mail.quarantine.*`, `mail.quarantine.*`, `…allowlist.*`).

**Charts.** Delivered, spam (delivered with a mark), quarantine, rejected and bounced per hour (24 hours), per 6 hours (7 days) or per day in
Europe/Amsterdam (30 days): on the mail overview, the trace page and per domain (traffic tab). A message counts once, in the category where it
ended first.

By hand:

```
docker exec panel-postfix postqueue -p | grep '!'          # messages in quarantine
docker exec panel-postfix postcat -h -q <id> | grep X-Panel-Quarantine
docker exec panel-postfix postsuper -H <id>                # release
docker logs panel-rspamd 2>&1 | grep PANEL_TRACE | tail
```

## MTA-STS and TLS reports

**MTA-STS** (RFC 8461) tells other mail servers that they may deliver to a domain only over TLS with a valid certificate for `MAIL_HOSTNAME`
(protection against an attacker who filters out STARTTLS or slips in their own MX). Per mail domain you choose the mode in the panel (DNS tab,
MTA-STS card; admin and customer):

| Mode | What |
|---|---|
| Off (`none`) | No policy; the panel shows no `_mta-sts` record. |
| Testing (`testing`, default) | Policy with `mode: testing`, `max_age: 86400`: servers report problems (TLS reports) but still deliver. |
| Enforce (`enforce`) | Policy with `mode: enforce`, `max_age: 604800`: servers do not deliver without valid TLS. |

Start with testing and only enforce when the TLS reports have shown no errors for a few weeks.

How it works:

- **Policy.** `https://mta-sts.<domain>/.well-known/mta-sts.txt` gives `version: STSv1`, the mode, `mx: <MAIL_HOSTNAME>` and `max_age`. The panel
  serves it (`apps/web/server/mail/mta-sts.ts`) only for active, verified domains with a mode; for any other domain and any other path on
  `mta-sts.<domain>` the answer is 404.
- **Certificate and route.** As with autoconfig the daemon adds a dynamic Caddy route `mta-sts.<domain>` to the panel
  (`PUT /api/mail/autoconfig`, field `mta_sts`), but only if `mta-sts.<domain>` pointed here at the last DNS check (CNAME to `MAIL_HOSTNAME` or
  an A record to our IP). Caddy then gets the certificate; without that record Caddy would request certificates in vain. Only with
  `HTTP_MODE=direct`.
- **The id.** `_mta-sts.<domain>` = `v=STSv1; id=<id>`, with as id the first 20 hex characters of the SHA-256 of the policy text. So it changes by
  itself on every change (mode, `MAIL_HOSTNAME`); the panel then shows the record with the old value as a different value. Update the record,
  otherwise servers keep using the old policy until it expires.
- **DNS check.** `_mta-sts` (TXT with the right id), `mta-sts.` (CNAME/A) and `_smtp._tls` (TXT with our report address in `rua`) are part of every
  DNS check and are shown in their own section. They are recommended, not required: they do not count for the DNS status. With a Cloudflare
  link the automatic setup also sets the TXT records `_mta-sts` and `_smtp._tls`.

**TLS reports** (SMTP TLS Reporting, RFC 8460) arrive at `tls-reports@$MAIL_HOSTNAME` (the `rua` in `_smtp._tls`) and go exactly like the
[DMARC reports](#dmarc-reports):

```
receiver ──25──▶ panel-postfix ── transport_maps: tls-reports@$MAIL_HOSTNAME → pipe "tlsrpt" (user dmarc)
                                     └─▶ dmarc-store tlsrpt: /var/spool/postfix/tls-reports/new
panel (every 5 min) ──▶ daemon GET /api/mail/tlsrpt/reports ── parse (Go) ──▶ mail.tls_reports ──▶ POST …/ack
```

The daemon (`daemon/internal/mail/tlsrpt.go`) reads attachments `application/tlsrpt+gzip` or `+json` (also `.json`/`.json.gz`) with the same MIME
limits as DMARC, unpacks gzip up to at most 4 MiB (counted itself), accepts at most 100 policies and 1000 error lines per report and checks
dates, counters, domains and IPs. The panel stores only reports for its own verified domains, deduplicates on reporter + report id and deletes
them after 180 days. The TLS reports tab of a mail domain (admin and customer) shows successful and failed sessions per day, the kinds of
errors (for example `certificate-expired`, `sts-policy-fetch-error`) with MX and sending IPs, and the reporters; the admin can fetch them at
once (`mail.tlsrpt.fetchNow`). Like DMARC reports, TLS reports are not signed: information only.

Unlike with DMARC, domains outside the domain of `MAIL_HOSTNAME` need no authorisation record.

## Shared mailboxes and distribution lists

**Distribution lists** (the lists tab of a mail domain, admin and customer): one address (for example `team@example.com`) that goes to all
members, also external addresses. A list counts as one alias for the [plan limits](#mail-hosting-for-customers); members in an own domain must
exist. Postfix knows the list through `mail.v_aliases` (lists are there next to the aliases, with the members comma-separated), so there is no
separate list software.

With the option that **only members may post**, the mail server refuses mail from others to that list with
`550 5.7.1 Only members may post to …`: the daemon writes `lists.map` (an Rspamd map in `panel-mail-dkim`, lines `<list>` and
`<list>:<member>`, `PUT /api/mail/lists`) and the prefilter `PANEL_LIST_MEMBERS_ONLY` (`deploy/mail/rspamd/panel-lists.lua`) checks the
envelope sender and the From address. Such a refusal does not go into quarantine. Note: senders can be forged; this is a threshold against
unwanted mail, not security. For a message to several recipients the refusal applies to the whole message. The panel sends the map after every
change and again every hour.

**Shared mailboxes** (mailboxes tab): a mailbox without its own login (a random password stored nowhere; setting a password is not possible)
with a quota like any mailbox (counts for the limits). Members are mailboxes in domains of the same owner, with:

| Right | Dovecot ACL |
|---|---|
| Read | `lookup read write-seen` (own read flags: `INDEXPVT`) |
| Read and write | also `write write-deleted insert post expunge create delete` |
| Send as the address (option) | the member is in `mail.v_senders` for that address (Postfix `smtpd_sender_login_maps`) |

Members see the mailbox in their own IMAP account and in the webmail as `Shared/<address>` (Dovecot: plugin `acl`,
`acl_shared_dict = file:/var/vmail/shared-mailboxes.db`, namespace `shared` with prefix `Shared/%u/`). The daemon sets the ACL on every folder of
the shared mailbox (`PUT /api/mail/mailboxes/{address}/acl`: `doveadm acl set/delete` and `doveadm acl recalc`); new subfolders inherit the ACL. A
master login (webmail) gets the ACLs of the mailbox itself (`acl_user = %u`). Note: `doveadm` itself ignores ACLs, so check rights over IMAP.

```
docker exec panel-dovecot doveadm acl get -u info@example.com INBOX        # who has which rights
docker exec panel-dovecot cat /var/vmail/shared-mailboxes.db                 # who shares with whom
```

## Importing mail

Per mailbox (import tab, or from the menu of a mailbox; admin and customer): IMAP server of the old provider, port, SSL/TLS (993) or STARTTLS
(143), username and password. The panel stores the password encrypted (`mail.imports.password_enc`) while the job runs and **wipes it as soon as
it is done** (succeeded, failed or cancelled). So running it again asks for the password again, and is safe: imapsync skips messages that are
already there (it compares Message-ID and headers), nothing is duplicated.

How it works (`daemon/internal/mail/import.go`):

1. The panel creates a random token (only the SHA-256 is in `mail.imports`) and starts the job at the daemon (`PUT /api/mail/imports/{id}`).
   Dovecot has a third passdb (`dovecot-import.conf.ext`, view `mail.v_import_logins`): while the import runs (and at most 25 hours) the import
   container can log in as the mailbox with that token. No master password in the container.
2. The daemon looks up the host (public IPv4 addresses only; private, loopback, link-local and its own hostnames are refused) and creates a
   network `panel-mailimport-<id>-<hex>` with a /28 from `DOCKER_NETWORK_POOL`. With the egress filter on, that network may only reach that
   host:port and addresses inside the pool (Dovecot); no DNS, no internet, no ports of the host (`egress.Firewall.RestrictTemp`). If the filter
   is off (for example on `.test`), the import log says so.
3. `panel-dovecot` is temporarily attached to that network (only `network connect/disconnect`, as with MariaDB for sites) and a container
   `panel-mailimport-<id>-<hex>` (image `MAIL_IMPORT_IMAGE`, labels `panel.managed`, `panel.instance`, `panel.role=mail-import`,
   `panel.import_id`) runs imapsync: read-only, `cap_drop: ALL`, 512 MB, as `nobody`, passwords in files (0400) on a read-only mount, never in
   argv or env, the source through `--add-host`. Folders are matched automatically (`--automap`), dates stay (`--syncinternaldates`).
4. The panel asks for progress (messages, bytes, folders) and the last 64 KB of log (passwords replaced by `***`) when the page opens and every
   scheduler tick (`GET /api/mail/imports/{id}`). Cancelling stops the container. Afterwards container, network, link and password files
   disappear; the daemon cleans up leftover import containers and networks at its start. If the daemon restarted in between, the panel marks the
   import as failed (you can run it again).

Note: on its own network the import container can reach all ports of `panel-dovecot` (also LMTP and the SASL port for Postfix); the network only
exists while the import runs.

## Mailboxes in the backups

Mailboxes go to the same **backup locations** as server backups (S3, SFTP, FTP(S), SMB; by default the location of the local node, otherwise the
only one). Backup schedules in Admin, Mail: per mail domain or per customer (all domains of that customer), with a cron schedule in
Europe/Amsterdam (like server schedules) and how many runs to keep. On the **Backups** tab of a mail domain the admin can also back up at once, and
admin and customer can restore a **whole mailbox or one folder** (the customer only mailboxes in their own domains).

Guarantees (like server backups, and their code: `daemon/internal/backup` `PutObject`/`OpenObject`):

- **One object per mailbox**: `mail/<domain>/<run>/<local>_at_<domain>.tar.zst` (or `mail/owner-<id>/…` with a customer schedule): `tar` of
  `<MAIL_VMAIL_DIR>/<domain>/<local>` in `panel-dovecot` → zstd → SHA-256 while streaming. A mailbox that fails lets the rest continue (run
  partly succeeded).
- **Atomic at the location**: S3 with multipart (an object only exists after the last step), SFTP/FTP/SMB through `<key>.part` and renaming; after
  an error the half object is deleted.
- **Restore checks first**: the object goes to a temporary file on the node; if the SHA-256 or the length is wrong, the restore stops and the
  mailbox stays unchanged. Only then is the archive rewritten in Go (only folders and regular files, no absolute paths or `..`, owner vmail) and
  unpacked in `<MAIL_VMAIL_DIR>/.panel-restore/<id>`.
- **Swapping**: `doveadm kick`, the current mailbox (or folder: `Maildir/.<folder>` in Maildir++/mUTF-7; for INBOX `cur`/`new` and the uidlist) moves
  aside, the restored one takes its place (`mv -T`), then `doveadm force-resync` and `doveadm quota recalc`. So the content of that mailbox or
  folder is replaced; mail that arrived in it after the backup is gone.
- **Retention**: per schedule the last `keep` finished runs; older ones are removed from the location and the database.

Mailboxes that Dovecot is changing at that moment are taken as they are (Maildir files do not change; at most `tar` reports vanished files). The
panel asks the daemon for the status (`GET /api/mail/backups/{id}`, `/api/mail/restores/{id}`); the daemon keeps it only in memory: after a restart
of the daemon a running job is marked as failed.

## Calendar and contacts

Optional: Radicale (CalDAV/CardDAV) as container `panel-radicale` in the compose profile `mail-dav`. Switch it on in Admin, Mail (the calendar and
contacts card; the daemon runs `deploy/mail.sh dav-enable`, which adds `mail-dav` to `COMPOSE_PROFILES` and builds and starts only Radicale) or by
hand:

```
sudo deploy/mail.sh dav-enable     # or dav-disable (the calendars stay in the volume panel-mail-dav)
```

- **Address**: `https://$MAIL_HOSTNAME/dav/`. Apps find it through `https://$MAIL_HOSTNAME/.well-known/caldav` and `/.well-known/carddav` (redirect to
  `/dav/`) and through the SRV records `_caldavs._tcp`/`_carddavs._tcp` (see [DNS](#dns)). Username = the mail address, password = the mailbox
  password.
- **Login**: Caddy (`deploy/caddy/mail/on-site.caddy`) first sends every request to the panel (`forward_auth`, `GET /api/dav/auth` with
  `X-Panel-Site: dav`); it checks address and password like the webmail (Argon2id, active mailbox in an active, verified domain; no shared
  mailboxes), limits failed attempts per IP (20) and per address (10) per 15 minutes and answers with `X-Remote-User: <address>`. Radicale trusts
  only that header (`auth type = http_x_remote_user`, `rights = owner_only`: everyone sees only their own calendars and address books). Caddy
  removes an incoming `X-Remote-User` and the `Authorization` header to Radicale. A successful check is remembered in the panel's memory for 5
  minutes (otherwise every DAV request costs an Argon2 computation), so a new password applies within 5 minutes. Without `X-Panel-Site: dav`
  `/api/dav/auth` answers 404 (the panel and node sites always remove that header).
- **App passwords and blocks**: like Dovecot, `/api/dav/auth` accepts the main password (not when the main password is for the webmail only) or an
  [app password](#protection-against-abuse); a blocked IP does not get in and failed attempts count for the brute-force block (service
  `webmail`). The check is in one place: `verifyDavLogin` in `apps/web/server/mail/dav.ts`.
- **Network**: Radicale is only on `panel-frontend` (Caddy and the panel), without a published port.
- **Webmail**: the calendar and contacts settings show the connection details (server address, username), the appointments of the coming 30 days and
  the contacts (search), read-only. Chosen because editing belongs in a calendar app (phone, Thunderbird): one source, and the webmail need not
  write iCalendar/vCard. The panel reads Radicale directly (`MAIL_DAV_URL`, with the address from the webmail session as `X-Remote-User`);
  recurring appointments appear with their first occurrence.

## Protection against abuse

Everything is in **Admin, Mail**, on the security page (and per mailbox under security in the menu of the mailbox). The panel stores the settings
(`settings` `mail.security` and `mail.relay`) and gives them to the daemon, on every change and again every hour (so a new container also gets
everything back). Notifications go to the admins through the normal notification system (panel, Discord, e-mail), event `mail_security` (one
message per mailbox or IP per hour, repeats as a summary).

### Outgoing limits per mailbox

| | |
|---|---|
| What counts | Recipients per logged-in user (SASL, also the webmail) per **clock hour** and per **day (UTC)**, fixed windows. A message to 5 recipients counts as 5. |
| Default | 100 per hour, 500 per day. 0 = no limit. |
| Where set | Default (the mail security page), per plan (Admin, Plans, sending limit per hour/day: empty = default, 0 = no limit; applies to the mailboxes of customers with a running subscription, with several plans the most generous), per customer (Admin, Users, user, Mail: applies to all mailboxes in their domains) and per mailbox (admins only). Order: **mailbox > customer > plan > default**; the mailbox shows where its limit comes from. A plan change goes to Rspamd at once. A customer sees their limits but cannot change them. |
| Refusal | Rspamd gives the message a *soft reject*: the client gets a **temporary error (4xx)** with `451 4.7.1 Outgoing limit of N recipients per hour reached for <address>; try again later`. The message then does not count; refused recipients are counted separately. |
| Notification | Every refusal is in the list of recent refusals (kept 30 days) and notifies the admins. |
| Automatic block | If sent + refused in one window reach **3× the limit** (configurable, 0 = off), the panel blocks the mailbox for sending: Postfix refuses submission with `550 5.7.1 Sending from this mailbox is blocked`. Unblock on the mail security page or at the mailbox (admins only). An admin can also block by hand. |

Chosen for the **Rspamd module** (own Lua prefilter `PANEL_RATELIMIT` in `rspamd/rspamd.local.lua`, counters in `panel-mail-redis`) instead of a
Postfix policy service: Rspamd is already in the route of every logged-in message (milter), already has its own Redis and a map mechanism that
reloads without a restart (like the allowed senders), and no extra process or port is added. The limits are in
`/var/lib/rspamd/dkim/ratelimit.map` (volume `panel-mail-dkim`, lines `__default__ <hour>:<day>` and `<address> <hour>:<day>`,
`PUT /api/mail/ratelimits`). Every refusal gives a log line `PANEL_RATELIMIT {json}`; the daemon passes it on as event `ratelimit`
(`GET /api/mail/events`) and the panel processes it with the message trace (every minute). The sending block is in the database
(`mail.mailboxes.send_blocked_at`, view `mail.v_send_blocked`), so it applies at once and also when Rspamd is not running.

Note: if Rspamd or its Redis is not running, nothing is counted (`milter_default_action = accept`); the sending block does work.

### postscreen (port 25)

Port 25 first goes through **postscreen** (`master.cf`), then smtpd. Port 25 only: 465/587 are for logged-in users. Only tests that never delay or
refuse normal mail servers:

- **pregreet**: a client that talks before the greeting is a bot (`postscreen_greet_action = enforce`). A new client therefore waits a few seconds
  for the greeting once; after that postscreen remembers it (`PASS NEW`/`PASS OLD`).
- **DNSBL weighting** (`postscreen_dnsbl_threshold = 3`): `zen.spamhaus.org` 3, `b.barracudacentral.org` 2, `bl.spamcop.net` 2,
  `psbl.surriel.com` 1, `bl.mailspike.net` 1; positive `list.dnswl.org` -2, `wl.mailspike.net` -1. One large list is enough, the small ones only
  together.
- No *deep protocol tests* (pipelining, bare newline, non-SMTP): those make a legitimate server connect again.

Allowlist: loopback, the **gateway of the Docker network** (IPv6 and docker-proxy connections come from there; without an exception one bot could
have all those senders blocked; the entrypoint writes `/etc/postfix/postscreen_gateway.cidr`) and the panel's lists of addresses to always allow or
always refuse (`/var/spool/postfix/panel/postscreen_access.cidr`, `PUT /api/mail/postscreen`, then `postfix reload`). Refusing goes before allowing.

Postscreen queries the lists through **`panel-unbound`**, the recursive resolver of the mail module (with DNSSEC), like Rspamd. Spamhaus does not
answer public resolvers (Google, Cloudflare); through Unbound the machine asks itself, so the lists also work when the host uses a public resolver.
How it works: the lookups are done by the service `dnsblog` (`master.cf`), the only one chrooted in `/var/spool/postfix`, and it reads
`/var/spool/postfix/etc/resolv.conf`. `mail-dns` writes that at start (and at `mail-reload`) with the IP of the Unbound container (`MAIL_DNS_HOST`,
default `unbound`); a watch process follows a new IP after a restart of Unbound. The rest of Postfix keeps the container's resolver, because that
knows the names of the other containers (`rspamd`, `dovecot`, `postgres`). Chosen over a fixed IP for Unbound in compose: that needs a fixed subnet
for `panel-mail`, which an existing installation cannot get without recreating the network and which can collide with networks on the host. If
Unbound is gone, `dnsblog` falls back to the container's resolver: Spamhaus then gives `127.255.255.x`, which does not count in the weighting, so
nothing is refused wrongly.

### Brute force (IMAP, ManageSieve, SMTP submission, webmail)

| | |
|---|---|
| Source | The daemon reads the Docker logs of `panel-dovecot` (`imap-login`/`managesieve-login`: `… (auth failed, N attempts …): user=<…>, rip=…`) and `panel-postfix` (`warning: …[IP]: SASL PLAIN authentication failed`) and passes them on as event `auth_failed`; the webmail counts itself (also a wrong 2FA code). |
| Threshold | **10 failed logins within 15 minutes** per IP by default. |
| Block | 15 minutes the first time, each next one within 30 days **4× as long** (15 min, 1 hour, 4 hours, 16 hours, …), at most 7 days (configurable). |
| Enforcement | View `mail.v_ip_blocks`: Dovecot has a *deny* passdb at the front (`dovecot-sql-deny.conf.ext`; SMTP AUTH also goes through Dovecot), Postfix disconnects on 465/587 right at connecting (`check_client_access` with `smtpd_delay_reject = no`, `421 4.7.1`) and the webmail gives `TOO_MANY_ATTEMPTS`. Works without a restart. |
| Never block | Loopback, private networks (10/8, 172.16/12, 192.168/16, 100.64/10, link-local, fc00::/7; including the Docker gateway, where the daemon's webmail also comes from), `MAIL_PUBLIC_IPV4`/`MAIL_PUBLIC_IPV6` and the never-block list. |
| In the panel | Current blocks (with services and tried names), lifting them, blocking by hand, and the failed logins of the last 24 hours per IP. Failed logins are kept 2 days, blocks 90 days after they end. |

Delay: the panel processes the logs every minute; within that minute Dovecot already slows down every failed attempt (`auth_failure_delay`, 2 s).

### App passwords and webmail 2FA

- **App passwords** per mailbox (at most 20): name, created, last used (time and IP), revoke. Create them in the webmail (security settings, with the
  current password) or in the panel at the mailbox (owner or admin). Form `xxxx-xxxx-xxxx-xxxx` (80 bits), only visible on creation. Stored as an
  Argon2id hash, like the main password, plus a search key (first 16 hex characters of SHA-256) so Dovecot need not try every hash. Dovecot queries
  them with the function `mail.app_password_auth(address, password, ip)` (SECURITY DEFINER; `mail_reader` only has EXECUTE) as second passdb after the
  main password; it also updates "last used" (at most once a minute). An app password works for IMAP, ManageSieve and SMTP, not for the webmail.
- **Main password for the webmail only** (`webmail_only`): mail clients must then use an app password. The webmail keeps working (the panel checks the
  password itself; the daemon logs in as master user, and the passdb query allows the main password only when `%{master_user}` is set).
- **Webmail 2FA (TOTP)** per mailbox: switch it on in the webmail (current password, QR code, code); after that the login asks for the code after a
  correct password. Switch it off with password + code, or by the owner/admin in the panel (phone lost). The secret is stored encrypted in
  `mail.mailboxes.totp_secret_enc`.

### Relay host (smarthost)

For machines where outgoing port 25 is closed: the relay host on the mail security page. Host (hostname, not an IP: the certificate is checked against
it), port, encryption **STARTTLS** (usually 587) or **TLS from the start** (usually 465), user and password (encrypted in `settings`, never back to the
browser). The connection test makes a trial connection from the machine (TLS with certificate check, EHLO, AUTH; nothing is sent).

How it works: the daemon writes `relay_transport` (`panelrelay:[host]:port` or `panelrelays:[host]:port`) and `relay_passwd` (root, 0600) in the spool
volume of `panel-postfix` and sets `default_transport` (`PUT /api/mail/relay`, then `postfix reload`); the entrypoint applies it again at every start.
The transports `panelrelay`/`panelrelays` (`master.cf`) require TLS with `smtp_tls_security_level = secure` (valid certificate for the hostname), at
least TLS 1.2, and SASL without anonymous mechanisms. Only outgoing mail goes through the relay; delivery in own mailboxes and the DMARC reports do
not. DKIM signing still happens here, before the relay. With a relay host the system check for **outgoing port 25** is no longer required. Set up SPF
at the relay provider (`include:` of the provider), otherwise your mail lands in spam.

## Backup

You can send mailboxes themselves to a backup location with [backup schedules](#mailboxes-in-the-backups) (and restore them per mailbox or folder). For
a full machine backup these matter: the volumes `panel-vmail` (all mail, also the shared mailbox dict), `panel-postfix-spool` (queue and DMARC and TLS
reports not fetched yet), `panel-mail-dav` (calendars and contacts), `panel-mail-dkim` (DKIM keys and the lists map; without the keys the DNS records no
longer match) and the Postgres database of the panel (domains, mailboxes, passwords). `panel-rspamd-data`, `panel-mail-redis` and `panel-clamav-db` can
be rebuilt. Quarantined messages are in `panel-postfix-spool` (hold queue), as are the postscreen list and the relay host with its password
(`/var/spool/postfix/panel/`). Note: `deploy/uninstall.sh --purge` also deletes the mail volumes.

## Troubleshooting

Logs: `docker logs panel-postfix` (and `panel-dovecot`, `panel-rspamd`, `panel-clamav`, `panel-unbound`).

| Problem | Check |
|---|---|
| Container does not start: `MAIL_HOSTNAME is empty or invalid` | `MAIL_HOSTNAME` in panel.env (lower case), then `deploy/mail.sh enable`. |
| `password authentication failed for user "mail_reader"` | The panel sets the role at its start: restart the panel (`docker restart panel-web`) after a changed `MAIL_DB_PASSWORD`, then the mail containers. |
| Mail client warns about the certificate | `docker logs panel-postfix` shows `using a self-signed one`: Caddy has no certificate yet. Look in `docker logs panel-caddy` (A record, port 80), then `deploy/mail.sh reload`. |
| Incoming mail does not arrive | MX record; port 25 open from outside (`telnet mail.example.com 25` from another machine); `docker logs panel-postfix`. |
| Outgoing mail stays in the queue | `docker exec panel-postfix postqueue -p`; often the provider blocks outgoing 25 or PTR/SPF is missing. Try again: `docker exec panel-postfix postqueue -f`. |
| Our mail lands in other people's spam | PTR = `MAIL_HOSTNAME`, SPF, DKIM and DMARC green in the panel; IP not on a blacklist (system check). |
| System check: PTR, FCrDNS or HELO red while the PTR at your provider is already right | The panel judges these three checks with the public resolvers (1.1.1.1 and 8.8.8.8, asked directly: never the host's resolver or `/etc/hosts`; `apps/web/server/mail/check-resolvers.ts`). If the resolvers give different answers, all of them are shown with the check, with the TTL: the provider's resolver (used by the daemon on the host) can cache an old PTR for up to a day, and `/etc/hosts` with `127.0.1.1 <old hostname>` does not count. If 1.1.1.1 and 8.8.8.8 differ from each other, a change is still on its way: wait for the TTL. |
| Conflict on the DNS tab (MX or SPF to another provider) | See [Records are set automatically](#records-are-set-automatically): replace, or keep your records. |
| `Relay access denied` when sending | The mail client does not log in or uses port 25: use 465 or 587 with login. |
| `Sender address rejected: not owned by user` | You send as an address that is not of your mailbox. Create an alias to your mailbox. |
| Outlook/Thunderbird does not find the settings | Is the domain verified and active? Are the recommended records there (CNAME `autoconfig.`/`autodiscover.`, SRV)? Test with `curl` (see [Automatic setup of mail clients](#automatic-setup-of-mail-clients)); `curl -s --unix-socket /run/panel/daemon.sock -H "Authorization: Bearer $NODE_TOKEN" http://d/api/mail/autoconfig` shows the domains with routes. |
| Mailbox full | Raise the quota in the panel; `docker exec panel-dovecot doveadm quota get -u address@domain`. |
| MTA-STS policy not reachable | Was `mta-sts.<domain>` (CNAME/A) right at the last DNS check? Then the daemon adds the route; `curl -s https://mta-sts.<domain>/.well-known/mta-sts.txt`. After changing the mode, update the `_mta-sts` record (new id). |
| Importing mail fails at once | The log in the panel: `EXIT_AUTHENTICATION_FAILURE_USER1` = wrong details at the old provider; "private or local address" = the source is not a public IPv4 address. `docker ps --filter label=panel.role=mail-import` shows running imports. |
| Calendar app cannot log in | Is the service on (Admin, Mail) and is `panel-radicale` running? After 10 failed attempts per address wait 15 minutes. `docker logs panel-radicale`. |
| Rspamd without blacklists | `docker logs panel-rspamd` must start with `rspamd: DNS resolver unbound (…)`. Is `panel-unbound` running? |
| `451 4.7.1 Outgoing limit of … recipients per hour/day reached` | The outgoing limit of the mailbox (mail security page, or at the mailbox). Goes away by itself the next hour/day. |
| `550 5.7.1 Sending from this mailbox is blocked` | The mailbox is blocked for sending (automatically after 3× the limit, or by hand). Check the password (leaked?) and unblock at the mailbox. |
| Mail client can no longer log in, webmail can | Is the main password for the webmail only? Use an app password. Or the IP is blocked (blocked IP addresses on the mail security page). |
| Outgoing mail hangs with a relay host | `docker exec panel-postfix postqueue -p`: `SASL authentication failed` (details), `certificate verification failed` (hostname/certificate of the relay), `Connection refused` (port). Use the connection test in the panel. |
| Virus scanner slow at start | ClamAV first loads its definitions (a few minutes, about 1.5 GB RAM). Until then Rspamd delivers mail with a message in the log. |

Useful commands:

```
docker exec panel-postfix postqueue -p                 # queue
docker exec panel-postfix postsuper -d <queue-id>      # remove a message from the queue
docker exec panel-dovecot doveadm who                  # who is logged in
docker exec panel-dovecot doveadm user '*'             # all mailboxes as Dovecot sees them
docker exec panel-rspamd rspamc stat                   # statistics of the spam filter
```

## Testing

`deploy/test/mail-stack.sh` builds the images and starts a minimal stack with its own Postgres (labels `panel.test=true` +
`panel.instance=mailstack-<pid>`, random ports on 127.0.0.1, ClamAV off), and cleans everything up afterwards. `deploy/test.sh` checks the compose
configuration of the profile, the Caddy import, `deploy/mail.sh` and the quarantine parts (long queue ids, postfilter, map). `mail-stack.sh` tests:

- **Delivery**: SMTP, IMAPS with an Argon2id password, no open relay, submission with login (587 and 465), the sender address check, catch-all, DKIM
  signing, quota from SQL and `mail-reload`.
- **Webmail**: master login over IMAP and SMTP (right/wrong password, another network, someone else's sender), the special folders,
  `rspamc learn_spam/learn_ham` through `docker exec`, a Sieve vacation with an automatic reply, and the sender name from the panel in From (with its
  own DKIM check of the delivered message).
- **Reports**: a DMARC report to `dmarc-reports@$MAIL_HOSTNAME` (file in the spool folder, owner `dmarc`; other addresses there refused) and a TLS
  report to `tls-reports@` (file in `tls-reports/new`, not with the DMARC reports).
- **Quarantine**: spam from outside with a real score ≥ 15 (a test multimap rule) and a virus pre-result (a test rule `CLAM_VIRUS` with action reject,
  like the antivirus module) go on hold (`milter-hold`, long queue ids, `PANEL_TRACE` lines); the daemon functions run against the test containers
  (`TestRealStack` in `daemon/internal/mail`: list, preview, events, release, delete, clean up, allowed senders), the released message arrives, spam
  from an allowed sender is delivered and a smuggled `X-Panel-Quarantine` disappears.
- **Lists, shared mailboxes, backups and import**: a list `team@` in `mail.v_aliases` and a shared mailbox with alice as member (`mail.v_senders`,
  sending as `shared@` over 587), and `TestRealStackFeatures` (`daemon/internal/mail`): lists.map, ACL (alice opens `Shared/shared@panel.test` over IMAP,
  bob does not), backup of a mailbox to an SFTP test container (`.part` gone, SHA-256), restore with a wrong checksum (refused, mailbox unchanged),
  restore of INBOX and of the whole mailbox, and an import with imapsync from a second Dovecot (3 messages in INBOX and a folder; a second run skips
  them; a wrong password gives a readable error; container and network cleaned up). Then Rspamd refuses a strange sender to the list with 550 (not in
  quarantine), mail from a member reaches all members, and finally Radicale (only `X-Remote-User`, `owner_only`).
- **Protection**: postscreen on 25 only (a polite client of the test network gets through, a client that talks before the greeting is recognised as
  PREGREET, the gateway is on the allowlist), IP blocks in Dovecot (also with the right password) and on 587 (421), an app password for IMAP and SMTP
  (with "last used"), webmail only (main password refused for mail clients, master login works), the sending block (5.7.1), the log lines of failed
  logins, the outgoing limit (3 recipients per hour: the message over it gets 4xx and a `PANEL_RATELIMIT` line) and, in `TestRealStack`, the limits map,
  the postscreen list and the relay host with a real delivery through a fake relay on the gateway of the test network (STARTTLS with certificate check,
  AUTH PLAIN, DKIM signed).

ClamAV itself is off in that test. GTUBE is unsuitable as a test: Rspamd then stops the whole scan (also the postfilters), so such a message is refused
instead of held.
