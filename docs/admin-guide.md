# Admin guide

For people who install and run a panel. Users of the panel: see the [user guide](user-guide.md).
Examples use `panel.example.com`, `node1.example.com` and `node2.example.com`.

- [Installation](#installation)
- [The admin area](#the-admin-area)
- [Nodes: adding machines (join)](#nodes-adding-machines-join)
- [Templates](#templates)
- [Settings](#settings)
- [Updates and upgrades](#updates-and-upgrades)
- [Backups and S3](#backups-and-s3)
- [Network isolation](#network-isolation)
- [Emergency login](#emergency-login)
- [Rate limits](#rate-limits)
- [Uninstalling](#uninstalling)
- [Troubleshooting](#troubleshooting)

## Installation

The short version, on a dedicated Linux machine with Docker, systemd and free ports 80, 443 and 2022:

```bash
git clone https://github.com/harbor-panel/Harbor-Panel.git
cd Harbor-Panel
sudo deploy/install.sh
```

The installer asks for the panel and node domains and an e-mail address for Let's Encrypt. It writes `/etc/panel/panel.env`
(mode 600, all keys generated), installs the daemon with its systemd unit `panel-daemon`, starts the Compose stack
(panel, PostgreSQL, Redis, MariaDB, phpMyAdmin, Caddy) and prints a setup code. On a checkout that is exactly a release it pulls the
prebuilt images and downloads the daemon of that release instead of building them (a minute instead of 3 to 10); anything that fails
is built locally. `PANEL_PREBUILT=0` in `panel.env` always builds. Details: [installation.md](installation.md#prebuilt-images). Running it again is safe: existing values and
generated secrets are kept.

Then open `https://panel.example.com/setup`. The **installation wizard** asks for the setup code, creates the first admin (username,
password, the owner's Discord ID and mandatory TOTP, with recovery codes), optionally connects Discord, lets you switch features off and sets the mail host name.
Until it is finished every page leads to `/setup` and only the wizard and sign-in work; afterwards `/setup` is a 404. Lost the code:
`sudo deploy/install.sh --reset-setup-code`. With `OWNER_DISCORD_ID` in `panel.env` (or an existing admin) there is no wizard: sign in with
Discord and enable 2FA under **Account**.

Then open **Admin, Nodes**, add port ranges to the local node and create your first server. Requirements, all options
(`--non-interactive`, `--dry-run`, `--daemon-bin`, ...) and the configuration variables are in [installation.md](installation.md).

Optional: an own mail server (Postfix, Dovecot, Rspamd, ClamAV) on the panel machine, off by default. Requirements,
DNS, ports and troubleshooting: [mail.md](mail.md) (Dutch).

**Mail quarantine and message trace** (Admin, Mail): incoming mail that Rspamd would reject (spam score) or in which
ClamAV finds a virus is held instead of rejected. Under **Quarantine** you see everything that was held (filter on
status, reason, domain, search), read a safe text-only preview (no HTML, images or external content), and release
(optionally allowing the sender for the receiving domains) or delete a message. Retention (default 14 days, also for the
trace) and the maximum size of the quarantine are set on the same page; cleaning up runs every hour. **Message trace**
searches by sender, recipient, message ID or queue ID, period and status and shows the route of a message (received,
spam check, queued, delivered/deferred/bounced, with relay and DSN). The traffic chart (delivered, spam, quarantined,
rejected, bounced over 24 hours, 7 days or 30 days) is on the mail overview, the trace page and per domain (tab
**Traffic**). Every release, delete and allowlist change is in the activity log (`admin.mail.quarantine.*`,
`admin.mail.allowlist.*`). Details: [mail.md](mail.md#quarantine-and-message-trace).

## The admin area

The panel has two workspaces, each with its own sidebar (and menu on a phone):

- **Panel**: what every user has. Your own servers and websites, status pages, usage, phpMyAdmin, mail, plans and billing,
  **Account** (profile, 2FA, passkeys, notifications, push) and **API** (`/developers`). Admins see only their own things here,
  exactly like a normal user; all servers are under **Admin, Servers**.
- **Admin** (Dutch: **Beheer**): everything under `/admin`, only for admins.

Admins switch with the **Panel | Admin** control in the top bar, at the top of the menu on a phone, or in the user menu. The switch
takes you back to the page you last had open in the other workspace. The workspace follows the URL, so links between the two (for
example from a user's usage to **Admin, Users, Usage**) switch automatically. The admin workspace is always marked in orange: a stripe across
the top, an **Admin** banner in the sidebar, orange active items and an **Admin** badge in the top bar on a phone. A dot on **Admin**
means a panel or node update is waiting. In the command palette (Ctrl/Cmd+K) pages and results are grouped per workspace (users never
see admin pages), and notifications that lead to the admin area are labelled **Admin**.

The admin sidebar is a short, fixed list. Each item is a *hub*: its parts are tabs at the top of the page (or, for Settings, a
column on the left), not sub-items in the sidebar. The open tab is part of the URL, so the back button, bookmarks and links work.
Breadcrumbs (**Admin › hub › tab**) are in the top bar, and on a phone above the page; every crumb except the last is a link.

| Sidebar | Tabs on the page |
|---|---|
| Dashboard | (start page: status tiles that link to every part, see below) |
| Servers | Servers (`/admin/servers`), Templates (`/admin/templates`), Import (`/admin/import`) |
| Nodes | (list and node pages) |
| Users | Users (`/admin/users`), Usage (`/admin/usage`) |
| Mail (when mail hosting is on) | Overview, Domains, Queue, Quarantine, Trace, Security, DMARC (`/admin/mail/...`) |
| Backups | Storage locations (`/admin/backups`), Encryption and keys, Restore tests, Disaster recovery |
| Billing (when plans or billing are on) | Subscriptions and invoices (`/admin/billing`), Plans (`/admin/plans`) |
| Activity | (activity log) |
| Settings | Left column with sections, see [Settings](#settings) |

Dots stay on the main item: **Settings** when a panel update is waiting (and on *Panel updates* inside it), **Nodes** when a node runs
older code, **Mail** when the mail server is unreachable or its last system check failed.

To find something quickly: the command palette (Ctrl/Cmd+K) lists every admin page and every tab, with its hub (and section) as context,
for example *SMTP (outgoing e-mail) · Settings · Notifications and e-mail*. Settings also have their own search field (see below).

Old addresses keep working: `/admin/settings/backup-storage` goes to **Backups, Storage locations** and
`/admin/settings/disaster-recovery` to **Backups, Disaster recovery**.

The admin area is only reachable for accounts that are in the admin list **and** have two-factor authentication enabled **and**
verified it in the current session. This is enforced on the server for every admin call, not just hidden in the interface.

### Admins

The owner is always an admin and cannot be blocked or removed. It is `OWNER_DISCORD_ID` from `panel.env` or, when that is
empty, the Discord ID entered in the installation wizard. Make other users admin, or take the right away, on their page under
**Admin, Users** (**Make admin** / **Remove admin right**), or create a new admin account directly (see
[Creating accounts](#creating-accounts)). This works with and without a Discord ID (`users.is_admin`); removing also takes the
Discord ID out of the admin list. The panel refuses to remove the owner's admin right and refuses to remove the last active
(not blocked) admin, also when that is you. Every new admin, created or promoted, sends a notification to **all admins**
("New admin account created by X" / "User made admin") and writes `admin.user.admin_grant` to the activity log. In the inbox this
notification cannot be switched off; Discord, e-mail and push follow the preference "New admin account" under notifications. The
admin created by the installation wizard carries the owner's Discord ID (so Discord sign-in opens the same account) and is also
an admin through the `is_admin` flag on its user row. Turning off its username/password login is only allowed once Discord
sign-in is configured and linked, or a passkey exists. Both kinds need TOTP, verified in the current session, for the admin area.

#### Linking Discord and admin rights

Users can link Discord to an existing account themselves (Account, Sign-in methods) and unlink it again. Because a Discord ID in the
admin list (`admin_discord_ids`, including `OWNER_DISCORD_ID`) makes its account an admin, linking never grants admin rights by
itself:

- A Discord ID from the admin list can only be linked to an account that is **already an admin** through `users.is_admin` (for
  example the admin from the installation wizard linking the owner's Discord). Any other account gets "This Discord ID has admin
  rights" (`DISCORD_ADMIN_ID`); make that account admin first under Admin, Users, or let the person sign in with Discord directly.
- A Discord ID that already belongs to another account is never moved or merged (`DISCORD_ALREADY_LINKED`). Pre-created accounts
  (by Discord ID, or a subuser invitation) count as accounts too: delete the unused one first if the person wants to keep the other.
- Unlinking is refused for the owner's Discord ID and when the admin right of that account comes only from its Discord ID
  (`DISCORD_GRANTS_ADMIN`); otherwise unlinking would silently remove an admin. **Make admin** sets `is_admin` on the account; after
  that remove the Discord ID from the admin list (**Admins**) and the user can unlink.
- Unlinking, turning off the username/password login and deleting the last passkey all need another working sign-in method left.
  An account may now exist with passkeys only (migration 0061 dropped the "Discord or username" check on `users`).
- Blocked users cannot link. The OAuth state for linking is single-use, valid for 10 minutes and bound to the browser session and user
  that started it (table `oauth_states`, `purpose = link`, only its SHA-256). With 2FA on, starting a link needs a TOTP code, so a
  stolen session cookie alone is not enough to add a Discord login.
- The activity log shows `account.discord.link.start`, `account.discord.link`, `account.discord.link.refused` (with the reason) and
  `account.discord.unlink`; the user gets a notification on link and unlink.

### Dashboard

The start page of the admin area. Tiles show the most important status and link to the right place: servers (how many online), nodes
(online, needing an update), users, the mail queue (when mail is on), backups (latest restore test and panel backup), panel updates and
warnings. Below them: the nodes with memory and disk, the alerts (emergency login used, node offline, failed installs, failed backups,
low disk space), active usage alarms and shortcuts.

### Users

- Pre-create accounts by Discord ID, so you can assign a server before the person ever logs in.
- Approve pending accounts, block users, reset their 2FA (for example when they lost phone and recovery codes), manage admins.
- Set a **quota** per user (total RAM, disk and CPU, number of servers and databases, allowed templates and nodes,
  ports per server). Users with a quota can create their own servers within it. See the usage overview under **Quotas**.
- Turn on a **backup login** (username and password) for a user: the panel generates a password that is shown once; the user should
  change it on their account page. Delete all **passkeys** of a user (for example after a lost device) or end all their sessions.
- **Mail**: give a user mail hosting with their own limits (domains, mailboxes, aliases, storage), see [mail.md](mail.md#mail-hosting-for-customers) (Dutch).
- **Own DNS**: the number of **DNS zones** the user may have on the panel's own nameservers (0 = no access). Without an own
  limit the plans of the user count, and the global setting **Who may create zones** under Admin, Settings, DNS server
  (only admins / users with permission, the default / everyone with a default limit). Admins always have access. Taking
  access away keeps the user's zones answering, but makes them read-only (view, export, delete). The user list shows a
  **DNS** badge with zones and limit. See [dns.md, Who may create zones](dns.md#who-may-create-zones).

### Creating accounts

**Admin, Users, New user** creates a complete account (only for full admins: TOTP on and verified in this session; not with an
API key):

- **Username** (unique, 3-32 characters `a-z 0-9 . _ -`, used to sign in), **display name**, and optionally a **Discord ID** (Discord
  sign-in then opens this same account) and an **e-mail address** for notifications.
- **Role**: user or admin. An admin must set up two-factor authentication before the admin area opens.
- Optionally a **quota** straight away (otherwise later on the user's page). Packages are granted under **Admin, Billing**.
- **Access**, choose one:
  - **Invitation link** (recommended): a one-time link `https://panel.example.com/invite/<token>`, valid for 72 hours. The panel
    stores only the SHA-256 of the token; the link is shown once to copy and, when e-mail is set up and you filled in an address,
    can be sent by e-mail. With the link the new user chooses a password (Argon2id, at least 12 characters, like the backup login);
    an invited admin also scans a TOTP QR code and gets recovery codes. An e-mailed link also confirms that address for
    notifications. Without an e-mailed link the panel sends a normal confirmation mail to the address (if e-mail is set up).
  - **Temporary password**: shown once. At the first sign-in (with username and password) the user must choose a new one; until
    then every call except signing out and changing the password is refused (`PASSWORD_CHANGE_REQUIRED`), also after a Discord or
    passkey sign-in. API keys of an existing account keep working.

Invitation links work once, expire, and stop working when you send a new one, revoke it, or block the user. Every invalid link
(unknown, used, revoked, expired, blocked account) shows the same message; the reason is only in the activity log
(`auth.invite.invalid`). The invitation page works without a session and is reachable during the installation wizard (it then only
says the link is invalid).

On a user's page under **Access and role**:

- **New invitation link**: for example after a forgotten password. Earlier open links expire. For an account that already has TOTP
  the user must also enter a code from their app; the link alone is not enough. Accepting ends the user's other sessions.
- **Temporary password**: replaces the password, signs the user out everywhere and requires a change at the next sign-in.
- **Revoke invitation**.
- An account without a username (for example pre-created by Discord ID) first gets one here.

The user list shows per account the **role** (owner, admin, user), the **sign-in methods** (Discord, password, number of passkeys)
and the status badges **Invitation open** and **Must change password**.

### Usage per user

**Admin, Users, Usage** lists every user with servers, with the CPU, memory and disk of their own servers and the storage of their backups
(sort by any column, search by name or Discord ID, period 24 hours, 7 or 30 days). Click a user for the same overview they see under
**Usage**: totals over time, backup storage per day and a table per server. CPU/memory/disk come from the existing per-minute
measurements (`server_stats`); the panel only adds one row per user per day for the backup trend (`usage_daily`, 90 days).

### Servers

Create servers for any user and choose node, template, limits and ports. You can change limits live, change the
owner, ports and variables, suspend a server with a reason, switch its template (optionally reinstalling),
reinstall, delete, or **transfer** it to another node (see [multi-node.md](multi-node.md)). A toggle controls whether a game
server may have domains attached.

The list has a **Table / Cards** switch (remembered per browser). **Cards** shows the same cards as the Panel overview (status,
address, CPU, memory and disk with the CPU sparkline) plus the owner; search, filters and *Load more* work in both views. Bulk
actions and the quick power buttons are in the table. To stay fast with many servers, only running servers fetch usage, and only
while their card is on screen.

### Live updates, command palette and push

- **Live updates** go over one Server-Sent Events stream per browser tab (`GET /api/events` on the panel domain; same origin, so the
  CSP needs nothing extra). Caddy passes `text/event-stream` through unbuffered; if you put another proxy in front (Nginx Proxy Manager,
  Cloudflare), make sure it does not buffer or time out long-lived responses (the panel sends a heartbeat every 25 seconds). Without the
  stream the UI simply polls as before. Events are filtered per user with the same rules as the API (owner, subuser permissions, full
  admin with 2FA). While at least one browser is connected the panel fetches live stats from each node every 10 seconds and the progress
  of running backups every 2 seconds, instead of every browser polling the daemon. With several panel processes behind a load balancer a
  browser only gets the events of its own process (the rest it picks up by polling).
- The **command palette** (Ctrl/Cmd+K) searches servers, websites, databases, domains, mailboxes and, for admins, users on the server.
- **Push notifications** need no external account: the panel generates its own VAPID key pair on first use (stored encrypted in
  `settings`, key `vapid_keys_enc`) and sends encrypted messages straight to the browser's push service. The panel only accepts
  subscriptions from the known push services (`fcm.googleapis.com`, `*.push.services.mozilla.com`, `*.push.apple.com`,
  `*.notify.windows.com`), so it can never be made to call other hosts. Outgoing HTTPS from the panel container to those hosts must be
  allowed. Devices that report 404/410 or fail five times in a row are removed automatically. Admins additionally get a **Panel update
  available** notification (once per version) when a newer panel version is found.

### Activity log

Every action is logged with user, server and IP. Search by user, server or action. Old entries are removed after the
retention period in **Settings, General** (default 90 days, 0 keeps everything).

### Monitoring and errors

**Overview → Monitoring** shows the most important numbers and graphs of the last 14 days (sessions, requests and
errors, response time, queues, scheduler, backups, mail, servers, CPU/memory/disk per node) and the settings of the
Prometheus endpoint `/api/metrics` (bearer token, or without token from localhost). Each daemon has `/api/metrics` as
well (node token). A ready-made Grafana dashboard is in `deploy/monitoring/`.

**Overview → Errors** groups crashes, failed jobs (backups, deploys, imports, restore tests, updates), errors the
daemons report and server errors of the panel by kind and cause, with counts, last time and a link to the details.
Mark groups as resolved; a new kind of error notifies the admins. Personal data and secrets are removed from the texts.
Everything about both, and about uptime checks, is in [monitoring.md](monitoring.md).

## Nodes: adding machines (join)

Nodes are the machines running the daemon. The panel's own machine is the local node and is registered automatically.

To add a machine:

1. Open **Admin, Nodes, Add node**. Fill in a domain for the node (for example `node2.example.com`; empty uses a suggestion) and
   choose whether the node supports domains (websites and game-server domains need Caddy on ports 80 and 443).
2. The panel shows a one-line command with a **join code**. The code is single use and valid for one hour; the node token is never
   part of the command:

   ```bash
   curl -fsSL https://panel.example.com/join | sudo bash -s -- <join-code>
   ```

3. Run it as root on the new machine. The script checks the machine (Linux, amd64 or arm64), offers to install Docker, waits until the
   node domain resolves (with a connected Cloudflare zone the panel creates the A record itself), downloads the daemon from the panel and
   checks its SHA-256, installs the systemd unit, starts MariaDB (and Caddy) and reports progress. The panel shows each step live.
4. When the node is ready, open the game ports in its firewall. Default allocations are created from the ports you entered.

Options of the join script: `--yes` (no questions), `--no-ufw`, `--ip IPV4`, `--dry-run`. The older way, a git checkout plus
`deploy/install.sh --node-only`, still works and is described in [multi-node.md](multi-node.md).

### HTTP(S) via another node (relay)

A node that cannot use ports 80 and 443 (another web server already runs there, the machine is behind NAT, or it gets no inbound
traffic at all) can send **all its HTTP(S)** through another node, the *relay node*. Choose it per node in **Admin, Nodes, <node>,
HTTP(S) entry, HTTP(S) via**, or already in the **Add node** form. Only nodes with their own ports 80/443 that do not relay
themselves can be a relay node; the local node (the panel machine) always uses its own ports.

How it works:

- The daemon of the node keeps an outgoing, encrypted tunnel (websocket over HTTPS with multiplexed streams) open to
  `https://<relay node>/api/relay/tunnel`. Both sides prove a per-pair secret that the panel hands out; the node also checks the TLS
  certificate of the relay node. It reconnects by itself with backoff.
- Caddy on the relay node serves the node domain and every web domain of the node, gets their certificates (HTTP-01 on the relay
  node because DNS points there, or a DNS challenge for wildcard domains with a connected Cloudflare provider) and sends the
  requests through the tunnel. The relay node only forwards host names the panel assigned to that node; everything else is refused.
- Everything that used Caddy on the node keeps working through the relay: websites, HTTP domains of game servers, the console
  websocket, uploads and downloads, and the panel's own calls to the daemon (the panel reaches `https://<node domain>`, which now
  resolves to the relay node).
- **Not via the relay:** game ports, Minecraft domains (A + SRV records point to the node's own IP) and SFTP. Those stay direct, so
  open them in the node's firewall. The SFTP port does not have to be 22 or 2022.
- SSL status in the panel comes from the relay node, which holds the certificates.

Changing the setting:

1. Pick the relay node and press **Apply**. The panel warns that DNS has to change: the node domain and all web domains of the node
   must point to the relay node (back to the node itself when you switch to own ports). Records in a connected Cloudflare zone or with a
   linked DNS provider are changed by the panel; the list on the card shows which ones you must change by hand and whether they
   already point to the right IP.
2. Put Caddy on the node into the matching mode. The card shows the command; run it as root on the node:

   ```bash
   curl -fsSL https://panel.example.com/join | sudo bash -s -- --http-mode relay    # or: --http-mode direct
   ```

   In relay mode Caddy publishes no ports (the `caddy-relay` compose profile); the daemon delivers the sites to it over a local socket.
   A node joined with **HTTP(S) via** set gets this mode automatically; `--no-public-http` makes the join script refuse to continue
   if the panel has no relay set for the node. For `deploy/install.sh --node-only` set `HTTP_MODE=relay`.
3. The card shows the tunnel as seen from the node (connected, latency, reconnects, last error) and from the relay node. A warning
   appears while the node still runs Caddy on its own ports.

A relay node cannot be deleted while other nodes relay through it, and a node that relays for others cannot use a relay itself.

### Behind Nginx Proxy Manager

If a machine already runs [Nginx Proxy Manager](https://nginxproxymanager.com/) (NPM) on ports 80 and 443, the node can run behind
it instead of next to it. NPM keeps the ports and the certificates; the panel manages the proxy hosts in NPM itself through NPM's
(unofficial) REST API, for every domain it manages on that node: the node domain, websites, HTTP domains of game servers and, on
the panel machine, the panel domain. Switch it on per node in **Admin, Nodes, <node>, Nginx Proxy Manager**. It cannot be combined
with an HTTP(S) relay (in either direction).

**Only needed when NPM shares the IP address with the node.** If NPM runs on its own machine or its own IP address, leave the node on
**direct**: Caddy then takes 80 and 443 on the node's IP, NPM keeps 80 and 443 on its own IP, and both get their own DNS records.
The same holds for the HTTP(S) relay: it is meant for nodes without a usable public IP or without free ports 80/443. A node with its
own IP needs neither.

How it works:

- Caddy on the node runs **without TLS and without ACME**, and publishes its port 80 only on `NPM_CADDY_ADDR` (default
  `<docker0 IP>:8081`, normally `172.17.0.1:8081`: reachable from NPM in a container and on the host, not from the internet). It routes
  by host name to the containers exactly as in direct mode and passes NPM's `X-Forwarded-For`/`-Proto` on to the sites.
- The daemon logs in to NPM (`POST /api/tokens`, the token is renewed before it expires and after a 401) and makes the proxy hosts in
  NPM match the domains of the node: one proxy host per domain, forward `http://<NPM_CADDY_ADDR>` (or the forward host/port set on the
  card), websockets and HTTP/2 always on, "force SSL" as set, and nginx options for long-running streams (timeouts of one hour, no
  buffering, no upload size limit). Every proxy host the panel creates has the marker `# managed-by-panel <instance>` on the first
  line of its *Advanced* config. **Proxy hosts without that marker are never changed or deleted.** If a domain already exists in NPM
  (as a proxy host, redirection host or 404 host of your own) the panel reports a conflict on the card, in the domain's SSL status and
  on the dashboard, and leaves it alone: remove it in NPM yourself if the panel should take over.
- Certificates: Let's Encrypt via NPM, with the HTTP challenge (default) or the DNS challenge through Cloudflare (API token with
  Zone:DNS:Edit, stored encrypted). Wildcard domains always need the DNS challenge: the token of a Cloudflare DNS provider linked to
  the domain is used, otherwise the token on the card. An existing valid certificate in NPM that covers the domain (also one of yours,
  for example a wildcard) is reused and never deleted; certificates the panel requested itself are deleted with their proxy host.
  After a failed request the panel waits an hour before trying again (Let's Encrypt limits), unless you change the settings. NPM
  renews its certificates itself.
- The SSL status of the domains comes from NPM (certificate present and valid, the last error of the request, or a conflict) instead
  of a TLS check against Caddy.
- Game ports, Minecraft domains and SFTP do not go through NPM.

Where the credentials live: only in the panel. The NPM password and the Cloudflare token are stored encrypted
(`nodes.npm_password_enc`, `nodes.npm_cloudflare_token_enc`) and are never sent back to the browser; the card only shows that one is
saved. The daemon of that node fetches them with its node token (`GET /api/remote/npm`, at start, every minute and right after a
change) and keeps them in memory only. Use a separate NPM account **with the admin role and without two-factor authentication**
(NPM only lets admins set the advanced config the panel uses).

Setting it up on a remote node:

1. In **Admin, Nodes, <node>, Nginx Proxy Manager** press **Run behind Nginx Proxy Manager**, fill in the NPM URL as the node reaches
   it (for example `http://127.0.0.1:81`), the NPM user and password, and the SSL choice. **Test connection** logs in from the node and
   shows the NPM version and the number of proxy hosts; it changes nothing. Then **Save**.
2. Put Caddy on the node behind NPM. The card shows the command; run it as root on the node:

   ```bash
   curl -fsSL https://panel.example.com/join | sudo bash -s -- --http-mode npm    # back: --http-mode direct
   ```

   A new node can be joined straight into this mode: set NPM on the node card before running the join command (the panel then
   answers `http_mode=npm`), or append `--http-mode npm` to the join command. `--npm-caddy-addr HOST:PORT` picks another address for
   Caddy; for `deploy/install.sh --node-only` set `HTTP_MODE=npm` (and optionally `NPM_CADDY_ADDR`). Only the SFTP port is opened in
   ufw; 80/443 belong to NPM.
3. The card and the dashboard show the state the node reports: connected (with the NPM version and the number of proxy hosts),
   login failed, unreachable, conflicts, or that the node still runs Caddy in another mode. DNS of the domains points to the
   machine itself, as in direct mode.

On the panel machine itself the panel domain is only reachable through NPM, so the panel needs NPM before anyone can log in. Run
the installer with the NPM login once; it is imported into the database at the next start (and not again, so what you choose later
on the card stays):

```bash
sudo deploy/install.sh --http-mode npm --npm-url http://127.0.0.1:81 --npm-email panel@example.com --npm-password '...'
```

This adds `deploy/docker-compose.npm.yml` (Caddy HTTP-only on `NPM_CADDY_ADDR`, with `caddy/Caddyfile.npm-panel`) to the compose
stack; upgrades keep the mode. The daemon then creates the proxy hosts for the panel domain and the node domain and requests their
certificates. Afterwards `NPM_PASSWORD` may be emptied in `panel.env`. `--http-mode direct` puts Caddy back on 80/443 (stop NPM
first). Switching a node back to direct does not delete the proxy hosts in NPM; delete the ones with the marker yourself if NPM stays.

Testing against a real NPM: `go test ./proxy -run TestRealNPM` (in `daemon/`) starts `jc21/nginx-proxy-manager` and Caddy with
`Caddyfile.npm` in Docker (test labels, random ports, no certificates) and checks the whole chain NPM, Caddy, container.

**Allocations** are IP and port ranges per node: `25565`, `25565-25600` or `25565,25570-25575`. Game servers take one or more
allocations; websites need none. **Update daemon** on a node makes it download the daemon of the current panel version and restart.
A node with servers cannot be removed: move or delete the servers first.

### Maintenance mode and evacuating a node

Before you work on a machine, put its node in **maintenance** (**Admin, Nodes, <node>, Maintenance mode**):

- No new servers land on the node: creating a server for a user, users creating their own (quota), plans (automatic node choice)
  and moving a server *to* the node all refuse with `NODE_IN_MAINTENANCE`. Existing servers keep running.
- Owners of servers on the node see a banner on their server pages and a badge on the overview ("in maintenance from … until …",
  with your optional message). Planned start and end are information only; times are entered and shown in Europe/Amsterdam.
- With **Notify the owners** checked, every owner gets one notification (panel inbox, Discord, e-mail, depending on their own
  settings, event *Node maintenance and server moves*) listing their servers on the node. Changing the text or the planning sends a
  new one; saving without changes does not.

**Evacuate** moves servers off the node. Choose the servers (all are selected), a target per server (or *Automatic*) and how many
moves run at the same time (1 to 5). Each move is the normal transfer (**Admin, Servers, <server>, Move**): stop, copy the data and the
databases through the panel, create the server on the target, move domains and routes, start it again if it was running, and only then
remove it from the old node.

- *Automatic* is decided when that server's move starts: the node with the most free RAM (nodes with unlimited RAM first) that has
  enough free disk and free allocations, supports domains if the server is a website or has domains, is not in maintenance, is ready and
  not offline, and preferably has the same HTTP(S) mode (own ports 80/443 or the same relay). The planner shows each candidate and why
  it does not fit.
- Progress is shown per server and refreshes every two seconds. **Cancel the rest** stops queued moves; the move that is running
  finishes. A panel restart during an evacuation marks the interrupted move as failed (the server stays where it was) and continues
  with the rest.
- A failed move leaves the server on the old node, running as before. The admin who started the evacuation gets a notification (and
  the admin Discord webhook a message). Fix the cause (free ports, room on the target) and evacuate it again.
- After a move the list shows the new address of game servers and every DNS record the owner has to change: `A` records of
  websites and HTTP domains point to the HTTP(S) entry of the new node (its own IP, or that of its relay node), Minecraft domains to
  the node's own IP, and the `_minecraft._tcp` SRV record to the new port. The owner gets a notification with a link to the domains
  page of the server, which shows the same records with copy buttons and a live check. Records in a connected Cloudflare zone can be
  set from there with one click.

**End maintenance** makes the node accept new servers again and cancels queued moves. Nothing moves back automatically; move servers
back yourself if you want to.

## Templates

Templates are YAML files read from `TEMPLATES_DIR` (`/app/templates` in the panel container, from `templates/` in the repo) at every
start. The format is described in [`templates/SCHEMA.md`](../templates/SCHEMA.md) and validated by a schema, so a broken template fails CI
instead of production.

In **Admin, Servers, Templates** you can list, create, edit and validate templates in a YAML editor. Templates live in the database; at startup a
file from `TEMPLATES_DIR` is added when its slug is new and replaces the stored one only when its `version` is higher. So bump `version`
when you change a template file, and keep in mind that a newer file version overwrites edits made in the editor. A template defines the image, the startup command (with `{{VARIABLES}}`),
how to stop, the install script, config files the panel writes, user-editable variables and, for websites, the HTTP port.

Allocations have a protocol (TCP, UDP or both, the default). Game templates can describe their ports (for example a UDP game port
plus a Steam query port); then the template decides the protocol. Steam games (Valheim, Satisfactory, Palworld, Rust, CS2) and
Terraria, their ports and what to open in the firewall: see [Steam games and Terraria](steam-games.md).

## Converting a single egg

**Admin, Templates, New** can turn one Pterodactyl or Pelican egg (JSON or YAML, no connection to another panel needed) into a
template. Choose or paste the egg, read the listed points, check the template and save. Nothing is stored or run before that. Config
files with the `file`, `ini` or `xml` parser are left out and listed: set the port in those files yourself. Only use eggs you trust.

## Importing from Pterodactyl or Pelican

**Admin, Servers, Import** brings users, servers and their files over from an existing Pterodactyl (1.x) or Pelican panel. The source is
**only read**: the panel sends nothing but `GET` requests to its API and only reads over SFTP. The source panel and its servers keep
running; switch them off yourself when you are done.

1. **Connect.** Enter the panel URL and an **Application API key** (Pterodactyl: *Admin, Application API*, `ptla_…`; Pelican: `peli_…`)
   with read permission on Users, Nodes, Allocations, Nests/Eggs and Servers. For files, add one or both of:
   - a **Client API key** of an admin account (*Account, API Credentials*, `ptlc_…`/`pacc_…`): the newest *completed* backup of each
     server is downloaded (`/api/client/servers/<id>/backups/<uuid>/download`). No new backup is made on the source, because that
     would change it; make fresh backups there first if you want current data.
   - an **SFTP login** on the Wings nodes: your panel username and password there. The panel logs in as `<username>.<server id>`
     on the FQDN and SFTP port of the source node (override the host and port if needed) and reads all files. API keys do not work
     for Wings SFTP.
   Without either, servers are created empty and the template's install script runs.
   The keys and the SFTP password are stored encrypted (AES-GCM with `PANEL_ENCRYPTION_KEY`) only while the import exists: they are
   wiped as soon as every server is imported, or when you press **Disconnect**.
2. **Eggs → templates.** Every egg gets a suggestion based on its name, docker image, start command and variables; a suggestion of
   50% or more is selected automatically. Pick another template or skip the egg (its servers are then not imported). **Convert** turns
   an egg into template YAML for you to review: `/mnt/server` becomes `/home/container`, bash install scripts are run with bash,
   `{{server.build.default.port}}`-style placeholders become `{{SERVER_PORT}}`, simple Laravel rules (`in:`, `integer`, `boolean`,
   `regex:`) become patterns, and the comments at the top list what could not be converted (ini/xml config files, wildcard keys,
   built-in variables). Check that the image runs as a non-root user (uid 1000). **Save as template** stores it and maps the egg.
3. **Users → accounts.** A user is linked automatically when an account here has the same Discord ID (the user's `external_id`, or
   the Discord ID of a Pelican OAuth login), e-mail address or name. Otherwise choose **Create account** with the person's Discord ID
   (like *Admin, Users, Create*: the name comes with the first Discord login; the source username is used until then and the source
   e-mail is kept as an unconfirmed address), link to another account, or skip the user (their servers are skipped too).
4. **Servers.** Choose which servers come along, the default target node and, per server, another node. Allocations: the same
   port as on the source when it is free on the target node, otherwise the first free one. Limits are taken over (unlimited RAM in
   the source becomes the default memory of the template's type, see [Default limits](#default-limits-per-server-type)). Variables the template does not know are dropped and listed in the dry run.
5. **Dry run** shows, with the current choices, which accounts would be created and for every server the owner, template, node, ports,
   file method, dropped variables, warnings, or why it would be skipped. It creates and changes nothing (it does read the list of
   backups on the source).
6. **Start import.** First the accounts, then one server at a time: create it on the target node (without install when files come
   along), copy the files (backup → unpacked into the server; or SFTP → streamed), done. Progress and copied bytes are shown per
   server. A server that fails is removed again and marked *Failed* with the reason; fix the cause and press **Resume**: only failed
   and remaining servers run again, imported servers are never imported twice. **Stop after this server** pauses the import. Imported
   servers are not started.

One import exists at a time. Imported servers are normal servers: databases, subusers, schedules and backups of the source are not
imported.

## Settings

**Admin, Settings** is one page with a column of sections on the left (on a phone: a list to pick from). The search field above it
matches names, sections and keywords; Enter opens the first hit (for example `smtp` opens *Notifications and e-mail, SMTP*).

| Section | Page | What |
|---|---|---|
| General | Name, logo and limits (`/admin/settings`) | Panel name, logo URL and accent colour; default limits for new game servers and websites (see below); the MOTD of sleeping servers; data retention of the activity log |
| Access and sign-in | Discord sign-in (`/admin/settings/login`) | Discord sign-in (OAuth2 app) and bot token; these take precedence over `panel.env` |
| | Features (`/admin/settings/features`) | Switched-off features disappear from the menus and the server refuses them |
| | Terminal and SSH (`/admin/settings/terminal`) | The global switch for the web terminal and SSH shell |
| Notifications and e-mail | SMTP (`/admin/settings/email`) | The SMTP server for notification e-mails and confirmation links (password stored encrypted) |
| | Admin notifications (`/admin/settings/notifications`) | A Discord webhook for admin-wide notifications, and the default usage alarms for new servers |
| Updates | Panel updates (`/admin/settings/updates`) | Panel updates from GitHub, see below |
| | Image updates (`/admin/settings/image-updates`) | Global policy `auto`, `notify` or `off` and a maintenance window; owners can override it per server. The daemon checks every `IMAGE_CHECK_INTERVAL` (default `24h`) |
| Integrations | DNS providers (`/admin/settings/dns-providers`) | Cloudflare API tokens, so the panel can create DNS records and issue wildcard certificates |
| | CurseForge (`/admin/settings/curseforge`) | The API key for CurseForge mods and modpacks |
| | DNS server (`/admin/settings/dns-server`) | The panel's own nameservers (PowerDNS, compose profile `dns`, port 53): on/off, status, **Who may create zones** (only admins, users with permission, or everyone with a default limit), and **Nameservers**: host names (e.g. `ns1.example.com`, `ns2.example.com`), IP addresses, on/off of secondaries and their order, with an "NS domain" helper and what to set at the registrar (nameservers and glue). The panel is the source of truth; `DNS_PRIMARY_*` in panel.env is only the start value unless `DNS_PRIMARY_OVERRIDE=1`. See [dns.md, Choosing your nameserver names](dns.md#choosing-your-nameserver-names) |
| | Database hosts (`/admin/settings/database-hosts`) | The local MariaDB is registered at startup (`local`, host `panel-mariadb`); add and test more hosts |
| Mail server | Mail server (`/admin/settings/mail-host`) | The mail host name and public IPs (written to `panel.env` through the daemon, the panel restarts briefly) |
| Billing | Billing settings (`/admin/settings/billing`) | Optional plans and payments with Stripe or Mollie (off by default). Once on, **Billing** appears in the sidebar. Plans can bundle several servers with mail and DNS: see [billing.md](billing.md) |

Backup locations, encryption, restore tests and disaster recovery are not settings but their own item: **Admin, Backups**.

### Default limits per server type

*Name, logo and limits* has two sets of default limits side by side: **Game servers** and **Websites** (CPU, memory, swap and disk,
with the same rules: memory at least 64 MB, swap -1 = unlimited, CPU and disk 0 = unlimited). The type follows from the template
(`type: game` or `type: web`). A new install starts with:

| | CPU | Memory | Swap | Disk |
|---|---|---|---|---|
| Game servers | 200% (2 cores) | 2048 MB | 0 | 10 GB |
| Websites | 50% (half a core) | 512 MB | 0 | 5 GB |

Websites get less because a PHP or static site with a CMS runs well within 512 MB, half a core is enough for normal traffic (a peak
only gets slower, it is not cut off) and 5 GB holds the code, uploads and logs of an ordinary site. After an update from a version with
one set, both sets start with the old values, so nothing changes until you adjust them.

What a new server gets, in this order:

1. what the admin (or the user in the wizard) fills in;
2. the template's `recommended` memory or disk, when it is higher than the default and fits (on the node, or in the user's quota);
3. the default of the template's type.

Where it is used: *Admin, Servers, Create* (the fields follow the chosen template and switch along with another template or type
until you change them yourself), the *New server* and Minecraft wizards for admins (Minecraft is always a game server), one-click apps
(websites; an app that needs more disk gets that), and `admin.servers.create` through the API when `limits` is left out. Users without
admin rights see a modest default in the wizards (they cannot read these settings), always within their quota. Cloning keeps the limits
of the source; billing plans have their own limits. Through the API, `defaultLimitsByType: { game, web }` is the field to read and write;
the old `defaultLimits` still works and means the game-server set.

Install-specific settings (domains, keys, ports) live in `/etc/panel/panel.env`, not in the database. Discord values there are a fallback for the
ones set in the panel. After changing that file: `systemctl restart panel-daemon` and bring the Compose stack up again. Reference:
[`deploy/panel.env.example`](../deploy/panel.env.example).

## Updates and upgrades

### Versions

The panel has a normal version number, `MAJOR.MINOR.PATCH`, kept in [`VERSION.md`](../VERSION.md). An update exists only when that number on
`main` is higher than the installed one; ordinary pushes in between are not offered. An update installs exactly the commit that raised the
number (the release), never an unfinished commit after it, and never goes back to a lower version. Each new number on `main` also becomes a git
tag `v<version>` with a GitHub release.

### From the panel

**Admin, Settings, Updates, Panel updates** shows the installed and the newest version, the changes in the new version with their CI status and an **Update panel** button
(optionally only when CI is green). The update runs `deploy/upgrade.sh` detached on the host: the panel is unavailable for a minute or two,
game servers keep running, and if the health check fails the previous version is restored automatically. The page shows the steps, the result and
the last log lines. Turn **Allow panel updates** off on a machine where you develop.

### From the shell

```bash
cd Harbor-Panel
sudo deploy/upgrade.sh --check      # is there a newer version?
sudo deploy/upgrade.sh --dry-run    # show what would happen
sudo deploy/upgrade.sh              # update to the newest version, roll back on failure
sudo deploy/upgrade.sh --ref <sha>  # a specific commit
```

`upgrade.sh` refuses to run with local changes in the checkout, takes a lock, runs `install.sh --non-interactive` at the new commit and checks
panel, daemon and Compose services. An update goes to a release commit, so it uses the prebuilt images and daemon of that release
([installation.md](installation.md#prebuilt-images)); right after a release, before CI has published them, it builds locally. Logs and
`status.json` are in `/var/lib/panel/upgrade`. The plain way, `git pull && sudo deploy/install.sh
--non-interactive`, still works but has no rollback.

Remote nodes are not updated by this. Use **Update daemon** on the node in **Admin, Nodes**, or run the join command again.

## Backups and S3

### Server backups

Backups of servers go to S3-compatible storage (AWS S3, MinIO, Backblaze B2, Cloudflare R2 and similar). Add a target under
**Admin, Backups, Storage locations**: endpoint URL, bucket, region, path-style on or off, access key and secret key, then run the connection
test. A default target can be chosen per node. Keys are stored encrypted. Users create, restore and schedule backups themselves. Each server keeps
at most `max_backups_per_server` completed backups (default 7); the oldest is removed from S3 when a new one completes. More: [backups.md](backups.md).

### The panel itself (disaster recovery)

Use **panel backups**: one encrypted file with the panel database, `/etc/panel/panel.env` (with `PANEL_ENCRYPTION_KEY`, without which the
encrypted secrets in the database cannot be read), the daemon state, all customer MariaDB databases, the Caddy certificates and the mail.
Set them up in **Admin, Backups, Disaster recovery**: make the **recovery key** (shown once; store it outside the machine, without it a panel backup
cannot be restored), then a schedule, a backup location and how many to keep. From the shell: `sudo deploy/panel-backup.sh [--to DIR]`.
Server files are not in a panel backup; they come from the server backups above.

Restoring on a new machine is one command (`get.sh --restore <location>`); see [disaster-recovery.md](disaster-recovery.md), "Machine
broken, what now?". Check a backup now and then without changing anything:
`sudo deploy/panel-restore.sh --from <location> --key-file key.txt --verify-only`.

A quick manual dump (not a replacement for a panel backup):

```bash
docker exec panel-postgres pg_dump -U panel panel > panel.sql
docker exec panel-mariadb sh -c 'MYSQL_PWD="$MARIADB_ROOT_PASSWORD" mariadb-dump -uroot --all-databases --single-transaction' > mariadb.sql
```

## Network isolation

Every server gets its own Docker network (`panel-site-<uuid>`, label `panel.role=site`), also game servers; nothing uses the shared default
`bridge`. Sites never see each other. A website with a database is not put on a shared network: the daemon connects MariaDB to that site's
own network. A Velocity proxy and its backends share one extra network (`panel-net-<proxy-uuid>`, `panel.role=proxy-net`).

The subnets come from `DOCKER_NETWORK_POOL` in `panel.env`:

| Value | Meaning |
|---|---|
| empty (default) | `10.213.0.0/16`: a `/28` per server and a `/26` per Velocity network |
| a CIDR, for example `10.50.0.0/16` | use that block instead |
| `docker` | let Docker pick from its default pools (only about 30 networks fit there) |

The block must not overlap with your LAN, VPN or other Docker networks. After changing it, restart the daemon; existing networks keep their
subnet until the server is recreated.

**Egress filter.** The daemon adds an iptables chain `PANEL-EGRESS-<PANEL_INSTANCE>`, jumped to from `DOCKER-USER` and `INPUT` only for
traffic from the network pool. Containers of servers (and their install, deploy, backup and terminal containers) can still reach the
internet, published ports (also through the host's IP, so a Velocity proxy reaches its backends), DNS and their own network, but not the
host itself or private ranges (`10/8`, `172.16/12`, `192.168/16`, `100.64/10`, `169.254/16`). For a restic backup to an S3 target or an
external database host on a private address the daemon opens a temporary rule. Other containers on the machine are not affected. The
filter is on by default and off on test installations (`NODE_DOMAIN` ending in `.test`). In `panel.env`: `DOCKER_EGRESS_FILTER=off`
turns it off (`on` forces it on), and `DOCKER_EGRESS_ALLOW` lists IPv4 addresses or prefixes that stay reachable, comma-separated
(for example a database host or Git server on your LAN); restart the daemon after a change. `uninstall.sh` removes the chain.
IPv4 only, as the daemon's networks have no IPv6.

## Emergency login

For the case that Discord itself is unavailable, the panel has one emergency account with a password (Argon2id) and a
mandatory authenticator code (TOTP). Treat it as a break-glass account.

- **Set or reset** it on the panel host: `sudo deploy/install.sh --set-emergency-password`. It asks for a password
  (at least 14 characters) and prints a new QR code and secret once; scan it right away. Running it again replaces the
  password and the TOTP secret, ends the account's sessions and lifts a global lockout (see below).
- **Disable** it: `sudo deploy/install.sh --disable-emergency` (or `docker exec panel-web node apps/web/emergency-cli.mjs --disable`) (removes password and secret,
  blocks the account, ends its sessions). Setting a password again enables it.
- **Log in** through the small *Emergency login* link on the login page: password and the 6-digit code together.
  The session counts as admin with 2FA verified, under the same rules as any admin session.
- **Audit**: every attempt, good or bad, is in the activity log (`auth.emergency_login`, `auth.emergency_login.failed`,
  `emergency.credentials.set`, `emergency.credentials.disabled`), and a successful login is shown as an alert on the
  admin dashboard for 7 days.
- **Lockout**: 5 failed attempts per IP, and 20 over all IPs, within 15 minutes lock the login (`TOO_MANY_ATTEMPTS`,
  `Retry-After: 900`). The global limit stops a slow distributed guess; resetting the password on the host lifts it.

There is deliberately no panel page or admin button to create or reset it: the account exists for when the normal login is
broken, and someone who took over an admin session must not be able to plant a lasting password backdoor with it.
Shell access to the panel host is the proof of ownership.

## Rate limits

Counters live in Redis (shared between panel processes); if Redis is unreachable the panel counts in memory (at most
50,000 counters, oldest dropped first), so a Redis outage never blocks logins. All windows are fixed; an HTTP 429 always
carries `Retry-After` (in seconds), a tRPC error has code `TOO_MANY_REQUESTS`.

| What | Limit |
|---|---|
| tRPC, signed in (session or API key) | 1,200 requests/min per user, of which 300 mutations/min |
| tRPC, not signed in | 300 requests/min per IP |
| API key (tRPC and REST `/api/v1` together) | 120 requests/min per key |
| Invalid API key (Bearer) | 30/min per IP, then 429 |
| TOTP / recovery code | 5 failures per 10 min per user and per IP; after 5 failures a not yet verified session is ended (sign in again) |
| Emergency login | 5 failures per IP and 20 globally per 15 min |
| Password login | 10 failures per IP, 5 per username per 15 min |
| Passkey login | 10 failures per IP per 15 min; 30 option requests per IP per 15 min |
| Setup code (installation wizard) | 5 failures per IP and 30 globally per 15 min |
| Creating accounts (Admin, Users, New user) | 20 per admin per hour |
| Invitation links and temporary passwords (also again) | 30 per admin per hour |
| Invitation page: invalid links | 20 per IP per 15 min; wrong TOTP codes on one invitation: 5 per 15 min |
| Changing a temporary password: wrong current password | 5 per user per 15 min |
| Discord login start and callback, test login | 20/min per IP |
| Node tokens on `/api/remote/*` | only invalid tokens count, 60/min per IP; a valid node is never limited |
| Payment webhooks (Stripe, Mollie) | 120/min per IP |
| Git deploy webhooks | 60/min per IP and 20/min per site |
| SFTP authentication | 10 failures per username and IP, 30 per IP per 10 min (the daemon also allows at most 64 unauthenticated connections, 8 per IP) |

The client IP is the first `X-Forwarded-For` entry set by Caddy (or `X-Real-IP`). Users behind one NAT share the
per-IP counters only while not signed in.

## Uninstalling

`deploy/uninstall.sh` removes a panel or node installation:

```bash
sudo deploy/uninstall.sh --dry-run            # show what would be removed, change nothing
sudo deploy/uninstall.sh --backup             # dump PostgreSQL + MariaDB and copy panel.env first, then remove
sudo deploy/uninstall.sh --purge              # also delete the data
sudo deploy/uninstall.sh --purge --yes        # no confirmation prompt
```

Without `--yes` it lists everything and asks you to type the panel domain (on a node: the node domain).

| Removed | When |
|---|---|
| The `panel-daemon` unit (stopped, disabled, deleted) and `/usr/local/bin/panel-daemon` | always |
| Containers, networks and locally built images with **both** `panel.managed=true` and `panel.instance=<PANEL_INSTANCE>`: the Compose stack, game servers, websites, install containers | always |
| Docker volumes with those labels (PostgreSQL, MariaDB, Caddy certificates), `/etc/panel`, `DATA_DIR` (`/var/lib/panel`, all server files), `/opt/panel-node` | only with `--purge` |

Without `--purge` volumes, configuration and data stay, so running `install.sh` again brings the panel back as it was. To move the panel to
another machine, make a [panel backup](disaster-recovery.md) first and restore it there. `--backup[=DIR]` writes
`postgres.sql`, `mariadb.sql` and `panel.env` to `DIR` (default `/root/panel-backup-<date>`, mode 700) and aborts before removing anything if a
dump fails. The script never touches Docker objects without both labels, other panel instances, the git checkout, Docker itself, firewall rules
or DNS records. A node that joined with the join script can also be removed with `join.sh --uninstall [--purge]`; delete the node in
**Admin, Nodes** as well.

## Troubleshooting

Logs:

```bash
journalctl -u panel-daemon -f        # daemon
docker logs -f panel-web             # panel
docker logs -f panel-caddy           # Caddy and certificates
docker compose --env-file /etc/panel/panel.env -f deploy/docker-compose.yml ps
```

| Symptom | Check |
|---|---|
| Servers show `unknown` | The panel cannot reach the node: `systemctl status panel-daemon`, Caddy running, `NODE_DOMAIN` resolves, node token correct |
| `/admin` sends you to Account | Enable 2FA and verify it in this session |
| Certificate stays pending or `dns_wrong` | A record wrong or the Cloudflare proxy is on; set the record to DNS only |
| Join script waits for DNS | Create the A record shown in the panel, or connect a Cloudflare zone |
| New servers fail with an address pool error | `DOCKER_NETWORK_POOL` overlaps with another network or is full; pick another block |
| Update rolled back | See the log on the Updates page or in `/var/lib/panel/upgrade` |
| Port 80, 443 or 2022 in use | Stop the other service; the installer needs them. On a remote node you can instead run HTTP(S) through a relay node (see Nodes) and pick another SFTP port |
| Relay tunnel not connected | The card in Admin, Nodes shows the last error. `HTTP 401`/`403`: wrong or old secret, press Apply again; certificate error: the relay node has no valid certificate for its own domain yet; `journalctl -u panel-daemon` on both nodes |
| Site behind a relay shows "unavailable" | The tunnel is down or Caddy on the node is not in relay mode (`--http-mode relay`) |

More symptoms and fixes: [troubleshooting.md](troubleshooting.md).
