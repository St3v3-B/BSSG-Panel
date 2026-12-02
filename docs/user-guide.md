# User guide

For people who log in to a panel somebody else runs. Admins should also read the
[admin guide](admin-guide.md). Examples use `panel.example.com` and `node1.example.com`; your
panel has its own domains.

- [Finding your way](#finding-your-way)
- [Signing in, 2FA and recovery codes](#signing-in-2fa-and-recovery-codes)
- [Your servers](#your-servers)
- [Console and logs](#console-and-logs)
- [Files](#files)
- [SFTP](#sftp)
- [Backups](#backups)
- [Schedules](#schedules)
- [Domains](#domains)
- [Databases and phpMyAdmin](#databases-and-phpmyadmin)
- [Statistics (usage graphs)](#statistics-usage-graphs)
- [Usage overview](#usage-overview)
- [Command palette (Ctrl/Cmd+K)](#command-palette-ctrlcmdk)
- [Live updates](#live-updates)
- [Installing the panel as an app and push notifications](#installing-the-panel-as-an-app-and-push-notifications)
- [Subusers and permissions](#subusers-and-permissions)
- [Duplicating a server](#duplicating-a-server)
- [Usage alarms](#usage-alarms)
- [Web terminal and SSH](#web-terminal-and-ssh)
- [API keys](#api-keys)
- [REST API](#rest-api)
- [Notifications and the Discord bot](#notifications-and-the-discord-bot)
- [Quotas: creating your own servers](#quotas-creating-your-own-servers)
- [New server](#new-server)
- [Mail and webmail](#mail-and-webmail)

## Finding your way

The sidebar (on a phone: the menu button at the top left) has three groups:

- **Services**: **My servers** (game servers and websites), and when available **Status pages**, **phpMyAdmin** and **Mail**.
- **Usage and billing**: **Usage**, and when your panel uses them **Plans** and **Billing**.
- **Account and API**: **Account** (profile, 2FA, passkeys, sessions, notifications, push) and **API** (API keys and the REST API).

The bar at the top shows where you are. Click a group heading to fold it away. Press Ctrl/Cmd+K to jump anywhere.

Admins also have a second workspace, **Admin**, with its own sidebar and an orange stripe across the top; they switch with
**Panel | Admin** in the top bar. In **Panel** an admin sees only their own servers, like everyone else. See the
[admin guide](admin-guide.md#the-admin-area).

### The tour

The first time you sign in, a short tour points out the important places: your servers, opening or creating a server,
the console, files, backups, the API, your account and the command palette. Use **Next** and **Back** (or the arrow
keys), or **Skip tour** (Esc). Admins get a second part in **Admin**: nodes, templates, users, system settings, backup
locations and disaster recovery.

Whether you finished or skipped it is stored with your account, not in the browser, so it does not come back on another
device. Each part has a version: when a later release adds a step, you only see the new steps. Restart it with
**Tour › Restart tour** on the **Account** page or **Restart tour** in the command palette (admins also have
**Restart Admin tour**). The tour never shows on the sign-in page or during the setup wizard, and waits while another
dialog is open.

## Signing in, 2FA and recovery codes

Login is with Discord. If an admin has not created your account yet, you land on a waiting
screen until they approve you. You can switch the interface between English and Dutch and between
light and dark at any time (bottom of the sidebar; on a phone, open the menu).

Two other ways to sign in, both set up under **Account**:

- **Passkeys**: sign in with your fingerprint, face, phone or a security key, without Discord or a password. A passkey counts as a
  fully verified sign-in, and on the code screen you can use it instead of your 2FA code. Up to 20 per account.
- **Backup login** with your own username and password, off by default, for when signing in with Discord does not work. With 2FA on,
  the panel still asks for your code. On the login page choose **Sign in with username and password**.

### Linking sign-in methods

**Account, Sign-in methods** lists your ways to sign in: Discord, username and password, and passkeys. Keep at least two, so you
still get in when one stops working.

- **Link Discord** (only when Discord sign-in is set up on the panel): the panel sends you to Discord to confirm which Discord account
  you link, and back to the account page. With 2FA on it first asks for your code. The link expires after 10 minutes and works once,
  only in the browser session that started it. Does the Discord account already belong to another account on the panel? Then nothing
  is linked or merged; sign in with that account or ask an admin.
- **Unlink** Discord only works when a password or a passkey remains. The owner's Discord account, and a Discord ID that gives
  you admin rights, stay linked (ask another admin).
- **Create** a username and password: the same form and rules as the backup login (at least 12 characters).

Right after signing in, the panel asks once per sign-in for the method you are missing: **Link Discord** after a sign-in with your
username and password, or **Create a username and password** after a sign-in with Discord. **Do it now** opens the form on the account
page, **Later** asks again at your next sign-in, and **Don't ask again** stops asking on every device (you can still do it under
Account). The question waits until the tour is done and never shows on the setup, invitation or password-change pages. You get
a notification (inbox, and e-mail if you chose so for "New sign-in") when Discord is linked to or unlinked from your account.

### Accepting an invitation

An admin can create an account for you and send you an **invitation link** (`https://panel.example.com/invite/...`). Open it,
check your username and choose a password (at least 12 characters). Were you invited as an admin? Then also scan the QR code with
your authenticator app, enter the six-digit code and save the recovery codes. After that you are signed in. Next time, choose
**Sign in with username and password** on the login page (or Discord, if the admin linked your Discord ID).

The link works **once** and expires after 72 hours. Says the page the link is not valid? Then it was already used, revoked or
expired: ask the admin for a new one.

Got a **temporary password** instead? Sign in with your username and that password; the panel then asks you to choose your own
password before anything else.

### Two-factor authentication

Under **Account** scan the QR code with any TOTP app (Aegis, 2FAS, Google Authenticator, a password
manager, ...) and confirm with a six-digit code. Can't scan it? Type the key shown below the QR code.
From then on every login asks for a code. 2FA is optional for users and **mandatory for admins**: the
admin area stays closed until it is enabled and verified in the current session.

### Recovery codes

When you enable 2FA the panel shows **10 recovery codes**, once. Copy or download them and keep them
somewhere safe. Each code works one time instead of an app code, for example when you lose your phone:
on the code screen at login choose **Use a recovery code instead**.

- The account page shows how many codes are left and warns when only two remain.
- **Generate new codes** replaces all existing codes; the old ones stop working at once.
- Out of codes and lost your phone? Ask an admin to reset your 2FA.

### Sessions

**Account, Active sessions** lists where you are signed in. Sign out one device or everywhere else.
Sessions also end on their own after a period of inactivity.

## Your servers

The home page lists your game servers and websites as cards with live status, address and CPU,
memory and disk meters. A card shows a badge when a newer container image is available.

Open a server to see its tabs. Which tabs you see depends on the server type and your permissions.

| Tab | What it does |
|---|---|
| **Console** (game) / **Logs** (website) | Live console with command input and history, or a read-only log viewer |
| **Files** | File manager with editor, search, permissions, archives, upload and download |
| **Plugins / Mods** | Search and install from Modrinth and Hangar, update and uninstall, import modpacks (see [minecraft.md](minecraft.md)) |
| **Domains** | Attach domains, see the exact DNS records, live DNS and SSL status |
| **Network** | Velocity proxy: add backends and manage the network |
| **Bedrock** | Let Bedrock players join through Geyser and Floodgate |
| **Apps** | One-click apps for websites (WordPress, Grav, Nextcloud, DokuWiki, Shaarli, MyBB, Matomo) |
| **Databases** | MariaDB databases, one user per database, phpMyAdmin |
| **Statistics** | CPU, memory, disk and network graphs |
| **Backups** | Create, restore, download and delete backups |
| **Schedules** | Cron-style tasks: restart, command, backup or shell command |
| **Users** | Invite subusers with fine-grained permissions (owner only) |
| **Settings** | Rename, limits, variables, SFTP details and password, sleep mode, image updates, PHP settings, reinstall, delete |

### Power controls

Start, stop, restart and kill are in the header. They react immediately; the real state follows a
moment later. **Kill** ends the process at once and can lose unsaved world data, so prefer **Stop**.
If the node cannot be reached the status shows `unknown` with the time it was last seen.

### Crashes

The daemon notices when a server exits unexpectedly (exit code, out-of-memory, crash report) and
restarts it with a growing delay and a limit. You are notified when it happens.

## Console and logs

- The console connects straight to the node and shows the last 500 lines when it opens.
- Type a command and press Enter. The up and down arrows walk through your command history.
- When the connection drops, the console reconnects on its own.
- Websites have a **Logs** tab instead: a read-only viewer with a filter, pause/follow and download.

You need `console.read` to watch and `console.write` to send commands.

## Files

The **Files** tab manages the server's directory. Nothing outside that directory is reachable, not even
through symlinks.

| Action | How |
|---|---|
| Open and edit | Click a text file. The editor highlights syntax; **Ctrl+S** (**Cmd+S** on a Mac) saves. Leaving with unsaved changes asks first. |
| Upload | Drag files onto the list, or use **Upload**. |
| Download | One file directly; a selection or a folder as **.zip** or **.tar.gz**. |
| New file or folder, rename, delete | Buttons above the list, or the menu on each row. |
| Move | Select items, choose **Move** and type the destination folder, for example `/plugins`. |
| Compress and extract | **Compress** packs the selection into a `.tar.gz` archive. **Extract** unpacks `.zip`, `.tar`, `.tar.gz` / `.tgz` and `.tar.zst` in the current folder. |
| Search | **Search** finds files by name from the current folder down; `*` and `?` work as wildcards. **Search file contents** finds text inside files (text files up to 1 MB, binary files are skipped) and shows the line number. Very broad searches show only the first results. |
| Permissions (chmod) | Choose **Permissions** on one or more items. Tick read, write and execute for owner, group and others, or type an octal mode such as `644` or `755`. For folders you can apply it recursively, with one mode for files and one for folders; symlinks are skipped. Special bits (setuid, setgid, sticky) need an extra confirmation. |

Browser uploads and downloads use one-time links that expire after ten minutes. When the server is at its
disk limit, uploads and saves are refused with a clear message; a warning appears at 90%.

You need `files.read` to browse and download, and `files.write` for everything that changes something.

## SFTP

SFTP is handy for many files at once, with tools like FileZilla or WinSCP. The **SFTP** card on the **Settings** tab shows the exact
connection details with copy buttons, and is where you set your SFTP password for that server. The same card, for any of
your servers, is on the **SFTP & SSH** tab of the **API** page.

| Field | Value |
|---|---|
| Host | the node's domain, for example `node1.example.com` |
| Port | `2022`, unless your admin changed it |
| Username | `<your Discord name>.<shortId>`, where `shortId` is the first eight characters of the server UUID |
| Password | your SFTP password for this server (at least 12 characters, set on the **Settings** tab) or an API key |

Your permissions apply over SFTP too: with only `files.read` the connection is read-only.

## Backups

On the **Backups** tab:

- **Create** a backup, optionally including the server's databases (dumped with `mariadb-dump`). Progress is shown while it runs.
- Every backup has a size and a SHA-256 checksum. A failed backup shows its reason and sends a notification.
- **Restore** needs the `backup.restore` permission. The checksum is checked again before the files are replaced.
- **Download** a backup through a one-time link.
- When the maximum number of backups is reached, the oldest one is removed automatically. You can also delete backups yourself.

Backups go to the S3-compatible storage your admin configured. Details: [backups.md](backups.md).

## Schedules

The **Schedules** tab runs tasks on a cron expression (five fields, timezone `Europe/Amsterdam`).

| Action | What it does |
|---|---|
| `restart` | Restart the server |
| `command` | Send a console command (game servers) |
| `backup` | Create a backup |
| `exec` | Run a shell command in a website container; the last 4 KiB of output is kept |

**Run now** runs a schedule immediately. You need `schedule.manage`.

## Domains

On the **Domains** tab of a website (or of a game server, if the admin allows it):

1. Add a domain, for example `www.example.com`.
   The first time, prove the domain is yours: add the TXT record `_bssg-verify.<domain>` with the value shown on the tab
   (`bssg-verify=…`) and click **Check now**. Until then the panel requests no certificate. One record on the main domain
   covers all its subdomains, also on your other servers; `www.` and other subdomains of a verified domain need nothing extra.
2. The panel shows the exact DNS records to create, with copy buttons and step-by-step instructions for common DNS
   providers. For a game server it also shows the SRV record, so players can join without a port.
3. The status refreshes every 30 seconds: DNS (`ok`, `missing`, `wrong IP`, `behind Cloudflare proxy`) and SSL
   (`pending`, `waiting for DNS`, `requesting`, `active`, `failed`). The Let's Encrypt certificate is requested as soon as
   DNS is right, usually within a minute.

Tips: switch the Cloudflare proxy (orange cloud) off for these records, remove AAAA records (there is no IPv6 yet) and do not
put a CNAME on the apex. If the admin connected a Cloudflare account, the panel can create the records for you, and wildcard
certificates become possible. Extra domains can redirect to the main one. You need `domain.manage`.
More: [websites.md](websites.md).

## Databases and phpMyAdmin

On the **Databases** tab you create MariaDB databases. Each database gets its own user with rights on that
database only. The tab shows host, port, database name, user and a password you can reveal, copy or reset.

- From inside the website the host is `panel-mariadb`, port `3306`. Databases are not reachable from the internet.
- **Open in phpMyAdmin** (or **phpMyAdmin** in the sidebar, which embeds it in the panel) signs you in to phpMyAdmin
  (`https://panel.example.com/phpmyadmin/`) with a temporary account that sees only your databases. You never type a database password there.
- Databases on other nodes work too (the panel connects through that node's daemon). Databases on an external database host an admin
  added are not available in phpMyAdmin.

You need `database.manage`.

## Statistics (usage graphs)

The **Statistics** tab shows CPU, memory, disk and network (in and out) for the last hour, 24 hours, 7 days or 30 days, with
average, peak and the server's limit. The panel measures every minute while the server runs and keeps per-minute values for
24 hours, 15-minute values for 7 days and hourly values for 30 days. Gaps mean the server was off or its node was unreachable.
**Show as table** gives the same numbers as a table. You need `console.read`.

## Uptime checks

The **Uptime** tab checks from outside whether your website (HTTP), a game port (TCP) or your Minecraft server (ping) can
be reached, every 1, 5 or 15 minutes, optionally also from a second node. You see the uptime over 24 hours, 7 days and
30 days, a bar per day and the response time, and you get a notification after a number of failed checks in a row and
again when it is back (*Account → Notifications → Uptime check*). Websites with a verified domain get a check
automatically. You can only check addresses of your own server, never other URLs. Status pages show an uptime bar per
check. Details: [monitoring.md](monitoring.md).

## Usage overview

**Usage** in the side bar shows CPU, memory, disk and backup storage of all servers you **own**, for 24 hours, 7 days or 30 days:
the sum over your servers per step (in the style of the statistics graphs, with your total limits), the backup storage per day, and a
table per server with average and peak CPU, average memory, the latest disk measurement and the storage of its backups (for
incremental backups only what each snapshot actually added). Servers you only use as a subuser count for their owner. The numbers come
from the same measurements as the Statistics tab; the backup trend is a daily snapshot kept for 90 days.

## Command palette (Ctrl/Cmd+K)

Press **Ctrl+K** (or **⌘K** on a Mac), or tap the magnifying glass in the top bar (also on phones), to search and jump. Type part of a
name, a domain, a database or mailbox name, or the first characters of a server ID; the search runs on the panel, so it also works with
hundreds of servers. Without a search term you get the pages of the panel. For admins pages and results are grouped per workspace
(**Pages · Panel** and **Pages · Admin**, the current workspace first).

- **↑/↓** move, **Enter** opens, **Esc** closes.
- **→** (or the arrow button on a row) on a server or website shows its actions: open, console, start, restart, stop, create a backup,
  files and statistics. You only see actions your permissions allow (for example no start/stop without `power`).
- On a server page the palette starts with the actions for that server.
- **New server** and **New Minecraft server** are actions too, if you may create servers (see [New server](#new-server)).
- In the console and the file editor Ctrl+K keeps its usual meaning there; use the button instead.

## Live updates

The panel keeps one live connection per browser tab (Server-Sent Events). Server status, the CPU/memory shown on the overview,
backup and restore progress, new notifications and (for admins) the update badge change as soon as something happens, without
reloading. You only receive events about servers you have access to. If the connection drops (network change, the panel restarts), the
panel reconnects by itself and refreshes the screen; meanwhile it falls back to refreshing every few seconds as before. The small dot
next to the search button shows the state (hover for a description).

## Installing the panel as an app and push notifications

The panel can be installed as an app (Chrome, Edge and Android: **Install** in the address bar or under **Account → Push
notifications**; iPhone/iPad: **Share → Add to Home Screen**). The app opens without browser bars and has shortcuts to your servers,
usage and account.

Under **Account → Push notifications** click **Enable on this device** and allow notifications. Each device you enable is listed
(remove one with the bin icon); **Send test notification** checks them. In the notification table below it, the **Push** column chooses
per event what you get on your devices; by default a crash, an unreachable server, a full disk, a failed backup and (admins) an
offline node, an image update and a new panel version. Clicking a notification opens the right page in the panel. On iPhone and iPad
push only works in the app added to the home screen (iOS 16.4 or newer). Push messages are encrypted end-to-end for your browser; the
panel sends them directly to the push service of your browser (Google, Mozilla, Apple or Microsoft), without other services.

## Subusers and permissions

As the owner of a server (game server or website) you add people on the **Users** tab and pick what they may do. Enter
one of:

- an **e-mail address**: the panel sends an invitation (see below);
- a **username** or a **Discord ID** of someone with an account: they get access right away (an unknown Discord ID gets an
  account that becomes active on their first Discord login).

| Permission | Allows |
|---|---|
| `console.read` | Console or logs, live stats and graphs |
| `console.write` | Send commands |
| `power` | Start, stop, restart, kill |
| `files.read` | Browse and download files; read-only SFTP |
| `files.write` | Edit, upload, delete, move, chmod, compress, extract; write SFTP |
| `backup.create`, `backup.restore` | Create and restore backups |
| `database.manage` | Create databases, reset passwords, phpMyAdmin |
| `domain.manage` | Add domains, change redirects |
| `schedule.manage` | Manage schedules |
| `players.read`, `players.manage` | Minecraft: see online players, whitelist, operators and bans; change them |
| `deploy.read`, `deploy.manage` | Websites: see Git deploys and logs; connect a repository and deploy |
| `terminal` | Web terminal and SSH shell (implies `files.read` and `files.write`) |

Only the owner manages subusers and can delete the server.

### Inviting by e-mail

Type an e-mail address, choose the permissions and press **Send invitation**. The address is normalised (spaces removed,
lower case). The recipient gets an e-mail with a link (`/invite/r/…`) that works **once** and is valid for **7 days**; the
date is in the e-mail.

- **They already have an account**: they sign in and press **Accept invitation**.
- **They don't have an account yet**: on the same page they choose a username and password (they can link Discord
  later). The new account only gets access to this server: no quota to create servers and no own DNS. The address counts
  as confirmed (the link came by e-mail).

The panel always answers the same, whether the address already has an account or not, so an invitation never reveals
who has an account. The invitation is listed under **Invited, waiting for an account** until it is accepted. There you
can **change the rights**, **send it again** (a new link; the old one stops working, and an expired invitation becomes
valid again) or **revoke** it. When it is accepted, the person moves to the list of users and the server's activity log
shows `server.subuser.invite_accepted`.

Limits against abuse: invitations (new and sent again) per inviter (20 per hour), per server (10 per hour) and per e-mail
address (5 per day); invalid links per IP. Only the owner (or an admin) can invite, never with an API key, and never with
more rights than they have themselves. If the server changes owner before the invitation is accepted, the link no longer
works. E-mail must be set up by an admin (Admin › Settings › E-mail); otherwise you get *E-mail is not set up*.

### Sharing a DNS zone

See [Sharing a zone](dns.md#sharing-a-zone): on the zone page the owner opens the **Share** tab, enters a username or an
e-mail address and picks a role (**Manage**, **Read only** or **Mail records only**). Members see the zone in their **DNS**
list (with their role, marked *shared*), even without DNS access of their own, and can leave it with **Stop with this
zone**.

## Duplicating a server

On **Settings, Duplicate** you make a copy of a server, for example a staging copy of a website or a test copy of a world.

- The copy gets the same template, variables, limits and settings, and counts against your quota. Game servers get new ports;
  websites get no domains (add a new one in the same dialog if you like).
- Files are copied while the source keeps running (Minecraft saves are paused for a moment, like during a backup). Stop the source
  first if files change a lot.
- **Databases** can be copied too: each gets a new name and user. Config files that point to the old database (for example
  `wp-config.php` or `.env`) are **not** rewritten; the progress screen lists old and new names so you can change them.
- Subusers, domains, webhooks and network membership are not copied. You can follow and cancel the copy; a cancelled or failed copy
  is removed again.

Admins can also pick another owner and node.

## Usage alarms

On **Settings, Usage alarms** you get a notification when a server stays above a limit: CPU or memory above a percentage of its
limit for a number of minutes, or disk above a percentage. You get one message when the alarm starts and one when it is back to
normal (after dropping 10 points below the threshold, 5 for disk), with a cooldown so a server hovering around the threshold does not
flood you. Crashes and unexpected stops are reported by the normal crash notification. Admins set the defaults.

## Web terminal and SSH

The **Terminal** tab opens a shell in the browser. It runs in a short-lived tools container that only sees the files of this server
(mounted at `/home/container`) and its own network, so the site's database is reachable at `panel-mariadb:3306`. It has the server's
limits, no root and no access to other servers or the host. For PHP sites the PHP version of the site and `composer` are available.

The same shell is available over SSH with your SFTP login:

```bash
ssh -p 2022 <your discord name>.<shortId>@node1.example.com
```

You need the `terminal` permission (which includes file access). A shell closes after 15 minutes without input or after 4 hours.
Admins can turn the terminal off per server or for the whole panel; SFTP keeps working.

## API keys

Everything for scripts and tools is on the **API** page (`/developers`) in the menu. It has four tabs:

| Tab | What is there |
|---|---|
| **Keys** | Create, review and revoke API keys |
| **Quick start** | Base URL, the three steps to get going, examples in curl, Python and JavaScript, and **Try it** |
| **Documentation** | Every endpoint, grouped per section, with search |
| **SFTP & SSH** | Per server: the SFTP details, your SFTP password, the `ssh` command and a link to Git deploy |

The **Account** page only links to it (old links to `/account#api-keys` still work via that card).

On the **Keys** tab:

- Pick a name, the permissions the key may use and optionally an expiry date. The key is shown **once**; copy it right away.
- A key never gives more than you have yourself: on each server it gets the overlap of its permissions and yours. A key never
  gives admin access.
- Send it as a bearer token (`Authorization: Bearer <key>`), or use it as the SFTP/SSH password.
- Optionally limit a key to some of your servers. Keys are rate limited (120 requests per minute).
- The list shows the first characters of each key and when it was last used. Delete a key to revoke it immediately.

## REST API

The panel has a small, stable REST API at `https://panel.example.com/api/v1` for scripts: list servers and their stats, power
actions, console commands, files (list, read, write, delete), backups (list, create, restore) and databases. It uses the same
permissions as the panel and only accepts API keys (`Authorization: Bearer <key>`), never your browser session.

On the API page:

- **Quick start** fills in your panel's address and one of your own servers (pick another one from the list). The examples only
  contain actions you may do on that server, and never a real key: they read it from the `PANEL_KEY` environment variable.
- **Documentation** only lists what you can use with a key: endpoints that need a permission you don't have on any of your
  servers, or that belong to a feature the admin turned off (such as backups or databases), are hidden, with a note saying how
  many. Should the API ever get admin-only endpoints, only admins see them, marked **Admins only**.
- **Try it** sends read-only `GET` requests to this panel only, with a key you paste. The key stays in the page's memory
  (it is not stored, not put in the URL, and your browser cookies are not sent). Other methods are refused.

The OpenAPI 3.1 description is at `/api/v1/openapi.json`.

```bash
export PANEL_KEY="<your API key>"
curl -H "Authorization: Bearer $PANEL_KEY" https://panel.example.com/api/v1/servers
curl -H "Authorization: Bearer $PANEL_KEY" -X POST -H 'content-type: application/json' \
  -d '{"action":"restart"}' https://panel.example.com/api/v1/servers/<uuid>/power
```

## Notifications and the Discord bot

Notifications arrive in the panel (the bell in the top bar), and optionally on Discord, by e-mail and as push notifications on your
devices (see [Installing the panel as an app and push notifications](#installing-the-panel-as-an-app-and-push-notifications)). Under **Account** you choose per
event (for example a crash, a full disk, a failed backup, install or certificate, a node that goes offline or comes back) which channels
you want.

- **Discord**: paste a Discord webhook URL. It is never shown again after saving, only a hint. **Send test message** checks it.
- **E-mail**: enter your address; the panel sends a confirmation link (valid for 24 hours) and only uses the address after you click it.
  This needs an SMTP server configured by the admin.

If the admin enabled the Discord bot, `/servers`, `/status`, `/start`, `/stop` and `/restart` work for
the servers you may control.

## Quotas: creating your own servers

If an admin gave you a quota you can create servers yourself (**New server**, see below) within it: total RAM, disk, CPU,
number of servers, ports per server and databases, allowed templates and nodes. Your usage is shown on the home page.

## New server

Administrators, and users with a quota, have a **New server** button on the home page (also in the command palette). It
opens a choice screen with cards per category. You only see what you may create: with a quota only the templates in it,
and categories the admin turned off (games or websites) are hidden.

| Category | Choices |
|---|---|
| **Minecraft** | Opens the [New Minecraft server wizard](minecraft.md#new-minecraft-server-wizard) (Paper, Fabric, Folia, Velocity network, modpack) |
| **Other games** | Valheim, Satisfactory, Palworld, Rust, Counter-Strike 2, Terraria, generic Java and generic Node.js (see [steam-games.md](steam-games.md)) |
| **Website** | Static website, PHP (you choose the version in the wizard), Node.js, Adminer |
| **One-click apps** | WordPress, Grav, Nextcloud, DokuWiki, Shaarli, MyBB and Matomo on a new PHP website. WordPress, Nextcloud, MyBB and Matomo need a database: they are only offered when databases are on and your quota has room for one |

The wizard for games and websites has these steps; your choices are kept in the tab (also after a refresh) until you create
the server, and **Start over** clears them.

1. **Name**.
2. **Settings**: the template variables you may change yourself (for example the server name, password or maximum number
   of players), checked against the rules of the template. Choices with fixed values are a list. For PHP you also pick the
   PHP version.
3. **Resources**: memory, CPU and disk. With a quota you see how much is left; the template's recommended values are filled
   in (capped to your quota). Admins get the default limits from the settings.
4. **Node and ports**: admins choose the node and one port per port of the template (Valheim's Steam query port must be the
   game port + 1, Satisfactory needs a second, reliable port). With a quota the panel picks free ports for you; for games
   with several ports you choose how many (at least the required ones, at most what your quota allows). Open the listed ports
   with the same protocol (UDP/TCP) in your firewall. Websites have no ports.
5. **Domain** (websites): optionally connect a domain straight away (and redirect `www.`). After creating, the domain is
   added to the site; you prove ownership with the TXT record shown there and on the **Domains** tab, which also lists the
   A/AAAA records. If you already have a server, the wizard shows the TXT value so you can set it in advance.
6. **App** (WordPress, Nextcloud): optionally create an administrator account. The password is generated and shown once
   on the **Apps** tab when the installation is done.
7. **Summary**: check everything and create. Errors from the panel (for example "quota exceeded" or "no free port") take
   you back to the step that fixes them.

After creating you land on the server page: game servers on the console, websites on the logs, with a card that follows
the installation, then installs the app (with a link to its progress and login details) and shows the domain
verification. You can close the card when everything is done.

## Mail and webmail

If your account includes mail hosting (or you are a [domain manager](#domain-managers)), the sidebar has a **Mail** page with your limits (domains, mailboxes, aliases, storage):

1. Add a domain you own and prove it with the TXT record `_bssg-verify.<domain>` the page shows (the same kind of record as for
   [web domains](#domains)). Unverified domains are removed after 7 days.
2. Set the DNS records the page shows (MX, SPF, DKIM, DMARC) and check them live. Records for automatic setup in mail programs are
   listed separately and are optional.
3. Create mailboxes and aliases. The page shows the connection details for mail programs, and an Apple configuration profile.

The **DMARC** tab of a domain shows the reports other mail servers send about it, with advice. Mailbox users read their mail in the
webmail at the mail server's own address (`https://<mail host name>/`) with their mail address and mailbox password: folders, search,
spam reporting, a signature, an out-of-office reply and changing the password. Details for admins: [mail.md](mail.md) (Dutch).

### Quarantine, message trace and traffic

If you have mail hosting, the **Mail** page links to **Quarantine** and **Message trace** for your own domains.
The quarantine holds incoming mail that the spam filter or virus scanner stopped: open a message for a text-only
preview (links are not clickable and nothing is loaded from the internet), then **Release** it (it is delivered without a
new check; tick the box to always allow that sender for your domain) or **Delete** it. Under **Allowed senders** you
add addresses (`name@example.com`) or whole domains (`@example.com`) whose spam is delivered with a spam mark
instead of held; viruses are always held. A message that was also sent to someone outside your domains can only be
released or deleted by an administrator. **Message trace** shows what happened to a message for or from your domains
(delivered, rejected, bounced, …) with every step. The **Traffic** chart (mail overview and per domain) shows how much
mail was delivered, marked as spam, quarantined, rejected or bounced. Messages are kept for 14 days unless the
administrator chose otherwise.

### Domain managers

The owner of a mail domain can let someone else manage it without making them the owner: open the domain on the
**Mail** page, tab **Managers**, and invite a user by Discord ID or user name (like [subusers](#subusers-and-permissions)).
Tick what they may do: mailboxes (create, password, quota, delete), aliases and lists, shared mailboxes, mailbox
security (app passwords, reset webmail 2FA), backups, import, DNS/DKIM/MTA-STS, DMARC/TLS reports, and quarantine and
trace. By default everything is ticked except **Manage domain managers**; with that right someone is a *full manager*
who can add and remove other managers and see the activity log. Deleting or transferring the domain always stays with
the owner (and administrators).

A manager sees the domain on their own **Mail** page with the label **manager**, even without mail hosting of their
own, and only the buttons and tabs their rights allow. Everything they create counts towards the owner's limits, never
their own. They never see the owner's other domains. A manager can leave a domain at any time (**Leave domain**). The
**Activity** tab (owner and full managers) shows who did what on the domain: the owner, managers and administrators.
Managers get a notification when they are added, when their rights change and when they are removed (event "Access to
a mail domain" in your notification settings).
