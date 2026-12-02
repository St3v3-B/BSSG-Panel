<div align="center">

<img src="docs/assets/banner.svg" alt="Harbor Panel: self-hosted control panel for game servers, websites and mail" width="100%">

[![CI](https://github.com/harbor-panel/Harbor-Panel/actions/workflows/check.yml/badge.svg)](https://github.com/harbor-panel/Harbor-Panel/actions/workflows/check.yml)
[![Release](https://img.shields.io/github/v/release/harbor-panel/Harbor-Panel?logo=github&label=release)](https://github.com/harbor-panel/Harbor-Panel/releases/latest)
[![Status: beta](https://img.shields.io/badge/status-beta-f59e0b)](#faq)
[![Images on GHCR](https://img.shields.io/badge/images-ghcr.io-2496ed?logo=docker&logoColor=white)](https://github.com/orgs/harbor-panel/packages?repo_name=Harbor-Panel)
[![License: AGPL-3.0-or-later](https://img.shields.io/badge/license-AGPL--3.0--or--later-blue)](LICENSE)
[![Stars](https://img.shields.io/github/stars/harbor-panel/Harbor-Panel?style=flat&logo=github)](https://github.com/harbor-panel/Harbor-Panel/stargazers)

## Game servers, websites and mail. One panel. Your hardware.

**Start a Minecraft server, publish a website and send mail from your own domain, without three different panels.**<br>
Automatic HTTPS, your own DNS, encrypted backups, and every server in its own locked-down container.

```bash
sudo bash -c "$(curl -fsSL https://raw.githubusercontent.com/harbor-panel/Harbor-Panel/main/get.sh)"
```

> [!NOTE]
> Harbor Panel is in **beta**: expect rough edges, and read the
> [CHANGELOG](CHANGELOG.md) before you update. Harbor Panel was called BSSG Panel up to 0.8.x; existing installations
> update to the new name without manual steps ([details](docs/development.md#rename-to-harbor-panel)).

<sub>One command on a fresh Linux server: installs Docker if needed, pulls the latest release and hands you a setup code. <a href="#quick-start">Details</a></sub>

[Quick start](#quick-start) ·
[Features](#what-it-does) ·
[Mail](#mail-that-sets-itself-up) ·
[Screenshots](#screenshots) ·
[Docs](#documentation) ·
[Compare](#how-it-compares) ·
[Roadmap](#roadmap) ·
[FAQ](#faq) ·
[Contributing](#contributing)

<br>

<img src="docs/screenshots/hero.webp" alt="Live server statistics, the command palette, and switching between the Panel and Admin workspaces" width="100%">

<sub>Live stats, the command palette (<kbd>Ctrl</kbd>/<kbd>Cmd</kbd>+<kbd>K</kbd>) and the Panel and Admin workspaces. Recorded against the built-in mock with sample data.</sub>

</div>

## What it does

<table>
<tr>
<td width="33%" valign="top">

### 🎮 Game servers
Paper, Folia, Fabric, Velocity and any Java JAR, plus Valheim, Palworld, Rust, CS2, Satisfactory and Terraria.
Live console, sleep mode, plugins, mods and modpacks. Crashed? The panel names the cause it recognises **and what to do**.

</td>
<td width="33%" valign="top">

### 🌐 Websites
Static, PHP 8.2–8.4 and Node.js. Domains with automatic HTTPS, your own DNS with DNSSEC, MariaDB with phpMyAdmin,
**7 one-click apps**, Git deploy, cron, web terminal and SSH.

</td>
<td width="33%" valign="top">

### ✉️ Mail
Your own mail server with **webmail, calendar and contacts**. A wizard checks your setup, and the panel writes the DNS records
it can. Spam and virus filter included. [See how](#mail-that-sets-itself-up)

</td>
</tr>
<tr>
<td valign="top">

### 💾 Backups
To S3, SFTP, FTP(S) or SMB. **Encrypted with age** by default, S3 object lock, incremental (restic),
**automatic restore tests**, SHA-256 and MD5 checksums.

</td>
<td valign="top">

### 🛟 Disaster recovery
The whole panel (database, keys, certificates, MariaDB, mail) in one encrypted archive on a schedule.
Restore it on a new machine with one command.

</td>
<td valign="top">

### 🖥️ Multi-node
Add a machine with one command. Move servers between nodes, maintenance mode with evacuation,
relay or Nginx Proxy Manager for nodes without 80/443. Nodes can be secondary nameservers, or DNS only.

</td>
</tr>
<tr>
<td valign="top">

### ⚡ Live and installable
Status, usage and backup progress arrive live (Server-Sent Events). Install it as an app (PWA) with
push notifications, next to e-mail and Discord.

</td>
<td valign="top">

### 🧩 API
A REST API with keys limited by permission and server, and an API page per user with
curl/Python/JavaScript examples, searchable docs and "try it".

</td>
<td valign="top">

### 🔒 Locked down
Non-root, read-only containers on their own network with an egress filter. Passkeys, TOTP
for admins, domain verification, AES-256-GCM secrets.

</td>
</tr>
</table>

Two workspaces keep it tidy: everyone works in **Panel** (own servers, websites, mail, usage, API); admins switch to the
orange **Admin** workspace for nodes, users, templates, mail and system settings.

## Mail that sets itself up

Running a mail server is usually the part people give up on. Here you switch it on from **Admin, Mail**, and the panel does the
tedious work. It is optional and off by default.

<table>
<tr>
<td width="50%">
<picture><source media="(prefers-color-scheme: light)" srcset="docs/screenshots/mail.d.light.png"><img src="docs/screenshots/mail.d.dark.png" alt="Mail server overview with containers, queue and traffic"></picture>
<p align="center"><sub>Containers, queue, domains and traffic</sub></p>
</td>
<td width="50%">
<picture><source media="(prefers-color-scheme: light)" srcset="docs/screenshots/mail-security.d.light.png"><img src="docs/screenshots/mail-security.d.dark.png" alt="Mail security: sending limits, brute-force protection and blocked IPs"></picture>
<p align="center"><sub>Sending limits, brute-force protection, blocked IPs</sub></p>
</td>
</tr>
</table>

| | What you get |
|---|---|
| 🪄 **Easy setup** | A wizard checks the hostname, PTR, DNS, certificate and blacklists. MX, SPF, DKIM, DMARC, MTA-STS and more are set for you when the domain is on the panel's DNS or a linked Cloudflare account; otherwise you copy them and the panel checks them live |
| 📬 **For your users** | Webmail with two-factor login, calendar and contacts, and automatic setup in Thunderbird and Outlook |
| 👥 **For teams** | Aliases, shared mailboxes, distribution lists, and **domain admins** who manage only their own domain |
| 🛡️ **Protection** | Rspamd and ClamAV, quarantine, sending limits that stop a hacked mailbox, IP blocks after failed logins, app passwords |
| 🔎 **Insight** | Message trace ("where did my mail go?"), DMARC reports as charts with advice, TLS reports |
| 🚚 **Moving in** | Import mailboxes from your old provider over IMAP, without duplicates when you run it again |

```mermaid
flowchart LR
    I([Internet]) -- "port 25" --> P["Postfix"]
    P <-- "spam, viruses, DKIM" --> R["Rspamd + ClamAV"]
    P --> D["Dovecot<br/>mailboxes"]
    R -. "spam or virus" .-> Q[("Quarantine")]
    D --- W["Webmail, phone,<br/>Outlook, Thunderbird"]
    W -- "send" --> P
```

> [!IMPORTANT]
> You need a fixed public IP with **port 25 open in both directions**, a **PTR record** you can change, and about **2 GB of extra RAM**.
> Many home connections block port 25. Mail does not work in Nginx Proxy Manager mode yet. Full guide: [docs/mail.md](docs/mail.md) (Dutch).

## Screenshots

<sub>Shown in your GitHub theme (dark or light). Taken against the built-in mock with sample data; name, logo and accent colour are configurable.</sub>

<table>
<tr>
<td width="50%">
<picture>
  <source media="(prefers-color-scheme: light)" srcset="docs/screenshots/console.d.light.png">
  <img src="docs/screenshots/console.d.dark.png" alt="Minecraft server with live console and statistics">
</picture>
<p align="center"><sub><b>Server</b>: live console, power controls and stats</sub></p>
</td>
<td width="50%">
<picture>
  <source media="(prefers-color-scheme: light)" srcset="docs/screenshots/admin.d.light.png">
  <img src="docs/screenshots/admin.d.dark.png" alt="Admin workspace dashboard">
</picture>
<p align="center"><sub><b>Admin workspace</b>: nodes, alerts and usage alarms</sub></p>
</td>
</tr>
<tr>
<td>
<picture>
  <source media="(prefers-color-scheme: light)" srcset="docs/screenshots/backups.d.light.png">
  <img src="docs/screenshots/backups.d.dark.png" alt="Backups with encryption, restore tests and checksums">
</picture>
<p align="center"><sub><b>Backups</b>: encrypted, restore-tested, SHA-256 and MD5</sub></p>
</td>
<td>
<picture>
  <source media="(prefers-color-scheme: light)" srcset="docs/screenshots/disaster-recovery.d.light.png">
  <img src="docs/screenshots/disaster-recovery.d.dark.png" alt="Disaster recovery settings with the recovery key">
</picture>
<p align="center"><sub><b>Disaster recovery</b>: recovery key, schedule and retention</sub></p>
</td>
</tr>
<tr>
<td>
<picture>
  <source media="(prefers-color-scheme: light)" srcset="docs/screenshots/developers.d.light.png">
  <img src="docs/screenshots/developers.d.dark.png" alt="API page with searchable endpoint documentation">
</picture>
<p align="center"><sub><b>API page</b>: keys, quick start and docs per user</sub></p>
</td>
<td>
<picture>
  <source media="(prefers-color-scheme: light)" srcset="docs/screenshots/palette.d.light.png">
  <img src="docs/screenshots/palette.d.dark.png" alt="Command palette">
</picture>
<p align="center"><sub><b>Command palette</b>: pages, servers and actions</sub></p>
</td>
</tr>
</table>

<details>
<summary><b>More screenshots</b>: files, websites, all servers, usage</summary>
<br>
<table>
<tr>
<td width="50%">
<picture>
  <source media="(prefers-color-scheme: light)" srcset="docs/screenshots/files.d.light.png">
  <img src="docs/screenshots/files.d.dark.png" alt="File manager">
</picture>
<p align="center"><sub>File manager</sub></p>
</td>
<td width="50%">
<picture>
  <source media="(prefers-color-scheme: light)" srcset="docs/screenshots/website.d.light.png">
  <img src="docs/screenshots/website.d.dark.png" alt="Website domains and SSL">
</picture>
<p align="center"><sub>Website domains and SSL</sub></p>
</td>
</tr>
<tr>
<td>
<picture>
  <source media="(prefers-color-scheme: light)" srcset="docs/screenshots/admin-servers.d.light.png">
  <img src="docs/screenshots/admin-servers.d.dark.png" alt="Admin: all servers as a table">
</picture>
<p align="center"><sub>Admin: all servers</sub></p>
</td>
<td>
<picture>
  <source media="(prefers-color-scheme: light)" srcset="docs/screenshots/usage.d.light.png">
  <img src="docs/screenshots/usage.d.dark.png" alt="Usage per user with trends">
</picture>
<p align="center"><sub>Usage with trends</sub></p>
</td>
</tr>
<tr>
<td colspan="2" align="center">
<picture>
  <source media="(prefers-color-scheme: light)" srcset="docs/screenshots/home.d.light.png">
  <img src="docs/screenshots/home.d.dark.png" alt="My servers" width="50%">
</picture>
<p align="center"><sub>My servers (Panel workspace)</sub></p>
</td>
</tr>
</table>
</details>

<details>
<summary><b>On a phone</b></summary>
<br>
<p align="center">
<picture><source media="(prefers-color-scheme: light)" srcset="docs/screenshots/home.m.light.png"><img src="docs/screenshots/home.m.dark.png" alt="Mobile: my servers" width="24%"></picture>
<picture><source media="(prefers-color-scheme: light)" srcset="docs/screenshots/console.m.light.png"><img src="docs/screenshots/console.m.dark.png" alt="Mobile: console" width="24%"></picture>
<picture><source media="(prefers-color-scheme: light)" srcset="docs/screenshots/files.m.light.png"><img src="docs/screenshots/files.m.dark.png" alt="Mobile: files" width="24%"></picture>
<picture><source media="(prefers-color-scheme: light)" srcset="docs/screenshots/developers.m.light.png"><img src="docs/screenshots/developers.m.dark.png" alt="Mobile: API page" width="24%"></picture>
</p>
<p align="center">
<picture><source media="(prefers-color-scheme: light)" srcset="docs/screenshots/admin.m.light.png"><img src="docs/screenshots/admin.m.dark.png" alt="Mobile: admin dashboard" width="24%"></picture>
<img src="docs/screenshots/home-menu.m.dark.png" alt="Mobile: Panel workspace menu" width="24%">
<img src="docs/screenshots/admin-menu.m.dark.png" alt="Mobile: Admin workspace menu" width="24%">
</p>
</details>

## Quick start

> [!IMPORTANT]
> Use a **dedicated Linux server** (Debian or Ubuntu, tested on Ubuntu 24.04) with systemd. Ports **80, 443 and 2022** must be free,
> and two DNS A records must point to it, for example `panel.example.com` and `node1.example.com`.

**1. Install**

```bash
sudo bash -c "$(curl -fsSL https://raw.githubusercontent.com/harbor-panel/Harbor-Panel/main/get.sh)"
```

The script installs what is missing (git, curl, openssl, Docker with Compose), puts the latest release in `/opt/harbor-panel`, asks for your
two domains and a Let's Encrypt e-mail, generates every secret, pulls the prebuilt images and daemon (or builds them when a release has none),
starts the stack and prints a one-time **setup code**.

**2. Finish in the browser.** Open `https://panel.example.com/setup`, enter the code, and the wizard creates your admin account
(password plus authenticator app), records you as the **owner**, and optionally connects Discord, switches features off and sets up mail.

**3. Create something.** In **Admin, Nodes** add a port range, then create your first game server or website.

<details>
<summary>Read the script first, install unattended, or add another machine</summary>

```bash
# read it first
curl -fsSL https://raw.githubusercontent.com/harbor-panel/Harbor-Panel/main/get.sh | less

# the manual way, same result
git clone https://github.com/harbor-panel/Harbor-Panel.git && cd Harbor-Panel && sudo deploy/install.sh

# unattended
curl -fsSL https://raw.githubusercontent.com/harbor-panel/Harbor-Panel/main/get.sh | sudo \
  PANEL_DOMAIN=panel.example.com NODE_DOMAIN=node1.example.com ACME_EMAIL=you@example.com \
  bash -s -- --non-interactive
```

Options after `bash -s --` go to `deploy/install.sh`. `PANEL_REF=main` installs the newest commit instead of the latest release,
`PANEL_PREBUILT=0` always builds locally, `INSTALL_DOCKER=0` refuses the automatic Docker install. See [docs/installation.md](docs/installation.md).

**Another machine**: create a node in **Admin, Nodes**; the panel prints a one-line command with a single-use join code (valid for one hour):

```bash
curl -fsSL https://panel.example.com/join | sudo bash -s -- <join-code>
```

See [docs/multi-node.md](docs/multi-node.md). To uninstall: `sudo deploy/uninstall.sh --dry-run`, see the [admin guide](docs/admin-guide.md#uninstalling).
</details>

### Updates

> [!TIP]
> Updates are **real versions only**. The panel offers an update when [`VERSION.md`](VERSION.md) on `main` goes up, and then installs
> exactly that tagged release commit. Pushes in between are never offered.

Click **Admin, Settings, Updates** (optionally only when CI is green), or run the install one-liner again on the machine.
Either way `deploy/upgrade.sh` fetches the release, pulls its prebuilt images from GHCR and its daemon binary, **verifies the
cosign signatures and digests** of everything it uses (releases are signed keylessly by the release workflow, with an SBOM per
image and a Trivy scan before publishing), runs a health check and **rolls back automatically** if something fails. Remote nodes are updated from
**Admin, Updates**: one by one, all together or in a maintenance window. What changed: [CHANGELOG.md](CHANGELOG.md).

### Disaster recovery in three steps

1. **Make a recovery key** in **Admin, System settings, Disaster recovery** and keep it off the machine (password manager, paper in a safe).
   The panel only holds the public half, so it can make backups but cannot open them.
2. **Schedule panel backups** to S3, SFTP, FTP or SMB: database, `panel.env` with its keys, daemon state, customer databases, certificates and mail, encrypted with age.
3. **Machine gone?** On a fresh server run the restore command the panel showed you, enter the key, and everything comes back:

   ```bash
   sudo bash -c "$(curl -fsSL https://raw.githubusercontent.com/harbor-panel/Harbor-Panel/main/get.sh)" get.sh --restore <file-or-location>
   ```

Game and website files come back from their own server backups; the restore lists the latest one for each server.
Full walkthrough: [docs/disaster-recovery.md](docs/disaster-recovery.md).

## Feature tour

<details>
<summary><b>🎮 Minecraft and other games</b></summary>

- **New server wizard**: pick Paper, Fabric, Folia, a Velocity network or a Modrinth/CurseForge modpack, a version and resources within your quota, and land in the console while it installs.
- **Templates** for Paper, Folia, Fabric, Velocity and any Java JAR (Java 8 to 25), with checksum-verified downloads and a version picker.
- **Steam games and Terraria**: Valheim, Satisfactory, Palworld, Rust, Counter-Strike 2 and Terraria, with UDP ports and updates.
- **Live console** over a websocket straight to the node: 500-line backlog, command history, auto-reconnect.
- **Sleep mode**: empty servers stop on their own and wake up when a player connects.
- **Plugins, mods and modpacks** from Modrinth, Hangar, CurseForge and Bukkit, with update detection.
- **Velocity networks** in a few clicks, and **Bedrock** through Geyser and Floodgate.
- **BlueMap** with one click, on its own verified domain.
- **Problem help**: after a crash the server page names the cause it recognises (memory, disk, EULA, plugins, mods and more) and what to do.
- **Reachability test** of game ports from outside, with the port to forward.
- **Restarts with countdown** messages, crash detection with automatic restart and backoff, domains with SRV records.
- **Player management**: online players, whitelist, operators, bans and kicks, also while the server is stopped.
</details>

<details>
<summary><b>🌐 Websites</b></summary>

- **Static, PHP 8.2 / 8.3 / 8.4, Node.js and Adminer**. PHP sites run on a prebuilt image and install in seconds.
- **Domains and SSL**: the exact DNS records, a live check and Let's Encrypt certificates through Caddy, including wildcards via Cloudflare or your own DNS.
- **Own DNS** (optional): an authoritative nameserver on the panel machine with nodes as secondaries, a record editor, zone import and export, records the panel keeps up to date itself, DNSSEC on by default, and changes live within seconds.
- **New server** chooser: games, websites and one-click apps with a wizard that only offers what your quota allows.
- **One-click apps**: WordPress, Grav, Nextcloud, DokuWiki, Shaarli, MyBB and Matomo, with database, config and admin login
  created for you (MyBB and Matomo finish in a short protected wizard).
- **MariaDB** with one user per database and phpMyAdmin built into the panel.
- **Git deploy** with deploy keys, webhooks (GitHub, GitLab, Gitea, Bitbucket), build commands and atomic publishing.
- **PHP settings, cron, logs, staging copies**, and a **web terminal and SSH** into a locked-down tools container.
</details>

<details>
<summary><b>💾 Backups and operations</b></summary>

- **Backups to S3, SFTP, FTP(S) or SMB** with database dumps and schedules; incremental backups (restic) on every location type.
- **Encrypted** with age while uploading (on by default), with a recovery key you keep offline; `age -d` works without the panel. S3 object lock per location.
- **Automatic restore tests** in a throwaway container without network, with a notification when one fails.
- **SHA-256 and MD5** per backup, checked on restore and download.
- **Monitoring**: Prometheus metrics for panel and daemon with a ready-made Grafana dashboard, a Monitoring page and an **error overview** in Admin, and **uptime checks from outside** (HTTP, TCP, Minecraft ping) with an uptime bar on status pages.
- **System status**: checks per panel, node and domain, with a host checklist after installation.
- **First-run tour** for Panel and Admin, remembered per user.
- **Usage per user and server** with trends, **quotas** (RAM, disk, CPU, servers, databases, templates, nodes), usage alarms.
- **Automatic image updates** with a maintenance window, **Discord** webhooks and bot, **status pages**, an activity log.
- **File manager** with Monaco editor, drag and drop upload, zip support, and built-in **SFTP**.
- Optional **plans and billing** (Stripe or Mollie), off by default.
</details>

<details>
<summary><b>🖥️ Multi-node</b></summary>

- **Join a machine with one command**. Each node brings its own daemon, Caddy and MariaDB.
- **Move servers between nodes**, including their databases and DNS records (the panel's own DNS is switched first), and **maintenance mode** with one-click evacuation.
- Nodes without ports 80/443: route through **another node (relay)** or run **behind Nginx Proxy Manager**.
- **Import from Pterodactyl or Pelican**: users, eggs (as templates) and servers with their files.
</details>

## Architecture

The panel keeps everything in PostgreSQL. On each node a small Go daemon does the work in Docker, and Caddy is the only HTTP(S) entry point.

```mermaid
flowchart LR
    B([Browser / PWA])
    subgraph Main["Main machine"]
        P["Panel<br/>Next.js + tRPC"]
        DB[(PostgreSQL)]
        R[(Redis)]
        ML["Mail (optional)<br/>Postfix · Dovecot · Rspamd"]
    end
    subgraph Node["Every node"]
        C["Caddy :80/:443<br/>automatic HTTPS"]
        D["Daemon (Go)<br/>unix socket + SFTP :2022"]
        M[(MariaDB)]
        G["Game containers"]
        S["Site containers<br/>own network each"]
    end
    BK[("Backup locations<br/>S3 · SFTP · FTP · SMB")]
    B -- "HTTPS + live events" --> C --> P
    B -- "WSS console, file transfer" --> C --> D
    B -- "SFTP" --> D
    B -- "site domains" --> C --> S
    P -- "HTTPS + node token" --> D
    P --- DB
    P --- R
    D -- "Docker API" --> G
    D -- "Docker API" --> S
    D -- "routes via admin socket" --> C
    S -. "own DB only" .-> M
    D -- "encrypted backups" --> BK
    P -. "panel backups (DR)" .-> BK
```

- **The daemon is never exposed directly.** It listens on a unix socket that Caddy proxies on the node's own subdomain; only SFTP talks to it directly.
- **The daemon owns the routes.** It re-applies all Caddy routes on startup, after a Caddy restart and every five minutes.
- **Caddy's admin API is a unix socket**, so no container can reconfigure it.
- **Everything the daemon creates is labelled** (`panel.managed=true`, `panel.instance=...`); it never touches other containers on the machine.
- **Contracts first.** The tRPC contract, daemon OpenAPI, template schema and Caddy interface were written before the implementation.

## Documentation

| Guide | What is in it |
|---|---|
| [Installation](docs/installation.md) | Install, configure (`/etc/panel/panel.env`), update |
| [User guide](docs/user-guide.md) | Servers, console, files, SFTP, backups, schedules, domains, databases, subusers, API, 2FA, passkeys, mail |
| [Admin guide](docs/admin-guide.md) | Workspaces, setup wizard, creating accounts and invitations, nodes, templates, settings, updates, network isolation, emergency login, uninstall |
| [Backups](docs/backups.md) | Locations (S3, SFTP, FTP, SMB), encryption, restore tests, checksums, schedules |
| [Disaster recovery](docs/disaster-recovery.md) | Panel backups, the recovery key, restoring on a new machine |
| [Monitoring](docs/monitoring.md) | Prometheus metrics, Grafana dashboard, error overview, uptime checks |
| [System status](docs/system-status.md) (Dutch) | Health checks per panel, node and domain |
| [Multi-node](docs/multi-node.md) | Join machines, transfer servers, DNS-only nodes |
| [DNS](docs/dns.md) | Own nameservers, zones and records, DNSSEC, secondaries on nodes, glue |
| [Minecraft](docs/minecraft.md) | Sleep mode, Velocity, Bedrock, plugins and modpacks, BlueMap |
| [Steam games and Terraria](docs/steam-games.md) | Ports (UDP), firewall, updates |
| [Websites](docs/websites.md) | Domains and SSL, PHP, cron, apps, databases, Git deploy |
| [Billing](docs/billing.md) | Optional plans and payments |
| [Mail](docs/mail.md) (Dutch) | Mail server, DNS, webmail, mail clients, DMARC, security, domain admins |
| [Troubleshooting](docs/troubleshooting.md) | Logs and common problems |
| [Building](docs/building.md) · [Development](docs/development.md) | Build from source, monorepo, `make check`, contracts, tests |
| [Template format](templates/SCHEMA.md) | Write your own game or web templates |

<details>
<summary><b>Templates</b>: one YAML file each</summary>

| Type | Templates |
|---|---|
| Game | Paper, Folia, Fabric, Velocity, Generic Java (8, 11, 17, 21, 25), Generic Node.js, Valheim, Satisfactory, Palworld, Rust, Counter-Strike 2, Terraria |
| Web | Static (nginx), PHP 8.2, PHP 8.3, PHP 8.4 (nginx and PHP-FPM), Node.js, Adminer |

A template is validated by a zod schema, so a broken template fails CI instead of production.

```yaml
schema: 1
slug: java-generic
name: Generic Java
type: game
version: 1
image: eclipse-temurin:25-jre
startup: java -Xms128M -Xmx{{SERVER_MEMORY}}M -jar {{JAR_FILE}}
stop: { type: command, value: stop }
ready_pattern: "Done \\("
variables:
  - key: JAR_FILE
    name: JAR file
    default: server.jar
    user_editable: true
install:
  image: alpine:3.22
  script: echo "Upload $JAR_FILE via SFTP or the file manager." > /home/container/README.txt
```
</details>

## Security model

Even with trusted users, a hacked WordPress or Minecraft plugin must not reach anything else.

- **Containers** run as non-root with an init process, all capabilities dropped, `no-new-privileges`, PID, CPU, RAM and swap limits and a read-only root filesystem.
  Every server sits on its own bridge network; MariaDB is attached per site. An egress filter blocks traffic to the host and to private address ranges.
- **Panel and node** use a per-node token and short-lived (10 minute) Ed25519 JWTs bound to one server, one user and explicit permissions. The daemon enforces them itself.
- **Files** are resolved with `openat2(RESOLVE_BENEATH)`, so a server cannot escape its directory, not even through symlinks. Zip-slip is rejected.
- **Secrets** are encrypted with AES-256-GCM; sessions are stored as SHA-256 hashes, SFTP passwords with Argon2id; logins and API calls are rate-limited.
- **Backups** are encrypted with a key the panel cannot read back; **domains** need a TXT record (`_bssg-verify.<domain>`) before they get a route or certificate.
- **Admin access** requires the admin list, TOTP enabled and verified in the current session, checked on the server for every call.

An internal review is in [docs/security-review.md](docs/security-review.md). To report a vulnerability, see [SECURITY.md](SECURITY.md).

## How it compares

Harbor Panel overlaps with these projects but has a different focus. Based on their public documentation; corrections are welcome.

| | **Harbor Panel** | **Pelican / Pterodactyl** | **aaPanel** |
|---|---|---|---|
| Main focus | Game servers, websites and mail in one panel | Game server hosting | Web hosting on a Linux server |
| Game servers | Minecraft-focused, plus a few Steam games, Terraria, generic Java and Node | Many games through eggs | Not a focus |
| Websites | Static, PHP, Node with domains, SSL, databases, Git deploy | Not a focus | Core feature |
| Mail | Optional, built in (setup wizard, webmail, automatic DNS, quarantine) | No | Plugin |
| Runs workloads in | Docker containers, one network each | Docker containers | Mostly directly on the host |
| Multi-node | Yes, one-line join | Yes | Not a focus |
| Panel disaster recovery | One encrypted archive, one-command restore | Manual | Manual |
| Accounts | Trusted community: Discord, passkeys, optional password login | Local accounts | Local admin account |
| Licence | AGPL-3.0-or-later | AGPL-3.0 / MIT | Free edition, proprietary |
| Maturity | New and small | Large and established | Large and established |

Choose Pelican or Pterodactyl to host many different games for many people, aaPanel for a classic hosting panel without containers,
and Harbor Panel to run Minecraft, a few websites and mail for a community with one tool.

## Roadmap

Next up: SSH login with public keys, IPv6, mTLS between panel and nodes, more DNS providers, Git submodules for deploys,
and more one-click apps and game templates. Also planned: moving the daemon from the `github.com/docker/docker` Go package
to its successor `moby` (see [SECURITY.md](SECURITY.md#known-dependency-alerts)). Out of scope: public sign-up.
What already shipped is in the [changelog](CHANGELOG.md).

## FAQ

<details>
<summary><b>Can I use it without Discord?</b></summary>

Yes. The first admin, created by the installation wizard, signs in with a username, password and authenticator code. Other accounts
are created by their Discord ID, but every user can add passkeys or turn on a backup login with username and password, and there is a
built-in emergency account (password plus authenticator code) for when Discord is down.
</details>

<details>
<summary><b>Can it run next to Pelican, Pterodactyl or aaPanel?</b></summary>

Only if they do not use ports 80, 443 and 2022. The panel only touches Docker objects with its own labels, so other containers stay untouched.
</details>

<details>
<summary><b>Where do backups go, and can I read them without the panel?</b></summary>

Any S3-compatible bucket (AWS, MinIO, Backblaze B2, Cloudflare R2 and others), an SFTP or FTP server, or an SMB share on a NAS.
Encrypted backups are normal [age](https://age-encryption.org) files: with your recovery key `age -d` opens them anywhere. See [docs/backups.md](docs/backups.md).
</details>

<details>
<summary><b>What happens if the machine dies?</b></summary>

Restore the last panel backup on a new machine with `get.sh --restore`, change DNS if the IP changed, then restore each server from its
own backup. Remote nodes reconnect by themselves. See [docs/disaster-recovery.md](docs/disaster-recovery.md).
</details>

<details>
<summary><b>Is there IPv6?</b></summary>

Not yet. The DNS check warns about leftover AAAA records for that reason.
</details>

<details>
<summary><b>Is it production ready?</b></summary>

It is young and under active development. Releases are tagged on GitHub, ship prebuilt images and update with automatic rollback, and every
change runs the full test suite. It is tested on single machines and in a two-machine setup. Keep your own backups and read the [changelog](CHANGELOG.md).
</details>

## Contributing

Issues and pull requests are welcome. Read [CONTRIBUTING.md](CONTRIBUTING.md), run `make check` before opening a PR and keep commits small.
Please follow the [Code of Conduct](CODE_OF_CONDUCT.md); security issues go through [SECURITY.md](SECURITY.md), not public issues.

```bash
pnpm install
make dev      # panel on :3000 against an in-memory mock, no daemon or database needed
make check    # everything CI runs
```

<details>
<summary>Repository layout and stack</summary>

```text
apps/web/      Next.js panel (UI under app/, tRPC routers and jobs under server/)
daemon/        Go node daemon (Docker, console, files, SFTP, backups, Caddy integration)
packages/      Contracts (tRPC, OpenAPI, template schema) and the database schema
templates/     Game and web templates
deploy/        Docker Compose, Caddy, mail, systemd unit, install, upgrade and restore scripts
tests/         Integration, multi-node and browser tests
docs/          Guides, screenshots (docs/screenshots/capture.mjs) and assets
```

| Part | Choice |
|---|---|
| Frontend | Next.js 16, TypeScript, Tailwind CSS 4, shadcn/ui, xterm.js, Monaco |
| Backend | Next.js with tRPC 11, Drizzle ORM, zod 4, Server-Sent Events |
| Data | PostgreSQL 16 (panel), MariaDB 11 (customer databases), Redis (jobs and rate limits) |
| Node daemon | Go, Docker SDK, websockets, SFTP, restic |
| Reverse proxy | Caddy 2, configured live through its admin API |

Details, contracts and test conventions: [docs/development.md](docs/development.md).
</details>

**Built with Claude Code.** Most of this project was written by Claude Code agents working in parallel, each in its own git worktree,
coordinated by an orchestrating session that wrote the contracts first and reviewed and merged the results. The rules they follow are in [`CLAUDE.md`](CLAUDE.md).

## License

Harbor Panel is free software under the **GNU Affero General Public License v3.0 or later** ([AGPL-3.0-or-later](LICENSE)).
If you let other people use a modified version over a network, for example as a hosting panel, you must offer them the modified source under the same license.

Copyright (C) 2026 St3v3-B and contributors.

<div align="center">
<br>
<sub>Made for friends who play Minecraft, run websites and want their own mail.<br>Like it? A ⭐ helps others find it.</sub>
</div>
