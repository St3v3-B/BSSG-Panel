<div align="center">

<img src="docs/assets/banner.svg" alt="BSSG Panel: one self-hosted control panel for Minecraft servers and websites" width="100%">

<br>

[![CI](https://github.com/St3v3-B/BSSG-Panel/actions/workflows/check.yml/badge.svg)](https://github.com/St3v3-B/BSSG-Panel/actions/workflows/check.yml)
[![License: AGPL-3.0-or-later](https://img.shields.io/badge/license-AGPL--3.0--or--later-blue)](LICENSE)
![Status](https://img.shields.io/badge/status-active%20development-orange)
[![Stars](https://img.shields.io/github/stars/St3v3-B/BSSG-Panel?style=flat&logo=github)](https://github.com/St3v3-B/BSSG-Panel/stargazers)

![Next.js](https://img.shields.io/badge/Next.js-16-black?logo=next.js)
![TypeScript](https://img.shields.io/badge/TypeScript-5.9-3178c6?logo=typescript&logoColor=white)
![Go](https://img.shields.io/badge/Go-daemon-00add8?logo=go&logoColor=white)
![PostgreSQL](https://img.shields.io/badge/PostgreSQL-16-336791?logo=postgresql&logoColor=white)
![Caddy](https://img.shields.io/badge/Caddy-2-1f88c0?logo=caddy&logoColor=white)
![Docker](https://img.shields.io/badge/Docker-powered-2496ed?logo=docker&logoColor=white)

### Run Minecraft servers, websites and mail from one panel, on your own hardware.

Templates · live console · files and SFTP · automatic HTTPS · backups to S3, SFTP, FTP or SMB · multi-node · mail with webmail · 2FA and passkeys

<br>

```bash
curl -fsSL https://raw.githubusercontent.com/St3v3-B/BSSG-Panel/main/get.sh | sudo bash
```

<sub>One command on a fresh Linux server. It installs Docker if needed, sets everything up and hands you a setup code. <a href="#quick-start">Details</a></sub>

<br>

[Quick start](#quick-start) ·
[Screenshots](#screenshots) ·
[Features](#feature-tour) ·
[Documentation](#documentation) ·
[Compare](#how-it-compares) ·
[Roadmap](#roadmap) ·
[Contributing](#contributing)

</div>

---

## At a glance

<table>
<tr>
<td width="33%" valign="top">

**🎮 Game servers**<br>
Paper, Folia, Fabric, Velocity, any Java JAR, Valheim, Palworld, Rust, CS2, Terraria. Live console, sleep mode, plugins and modpacks, player management.

</td>
<td width="33%" valign="top">

**🌐 Websites**<br>
Static, PHP 8.2–8.4, Node.js. Domains with automatic HTTPS, MariaDB with phpMyAdmin, one-click WordPress, Git deploy, cron and SSH.

</td>
<td width="33%" valign="top">

**✉️ Mail**<br>
Optional Postfix, Dovecot, Rspamd and ClamAV with webmail, DKIM, DMARC reports, quarantine and automatic mail-client setup.

</td>
</tr>
<tr>
<td valign="top">

**💾 Backups**<br>
To S3-compatible storage, an SFTP or FTP server or an SMB share on your NAS, with database dumps, checksums, schedules and one-click restore.

</td>
<td valign="top">

**🖥️ Multi-node**<br>
Add a machine with one command. Move servers between nodes, maintenance mode, relay or Nginx Proxy Manager for nodes without 80/443.

</td>
<td valign="top">

**🔒 Locked down**<br>
Non-root, read-only containers with their own network and an egress filter. TOTP for admins, passkeys, domain verification, encrypted secrets.

</td>
</tr>
</table>

## Why

Running a few Minecraft servers *and* a few websites for friends or a small community usually means two panels,
two logins, two update cycles and two sets of quirks. BSSG Panel replaces both:

- **One model for everything.** A game server and a website are both a container from a template, so console,
  files, SFTP, limits, backups and permissions work the same for both.
- **Built for trusted communities.** No public sign-up, and billing is optional (off by default). Real isolation anyway, so one compromised
  WordPress plugin cannot reach anything else.
- **Light to run.** One command to install, one env file, one Go daemon per machine. Add a second machine with a single command.
- **Pleasant to use.** Modern sidebar UI, light and dark themes, English and Dutch, works well on a phone.

## Screenshots

<div align="center">
  <img src="docs/screenshots/home.d.dark.png" alt="Servers overview, dark theme" width="49%">
  <img src="docs/screenshots/home.d.light.png" alt="Servers overview, light theme" width="49%">
  <br>
  <img src="docs/screenshots/files.d.dark.png" alt="File manager, dark theme" width="49%">
  <img src="docs/screenshots/website.d.light.png" alt="Website domains and SSL, light theme" width="49%">
  <br>
  <img src="docs/screenshots/backups.d.dark.png" alt="Backups, dark theme" width="49%">
  <img src="docs/screenshots/admin.d.light.png" alt="Admin dashboard, light theme" width="49%">
</div>

<div align="center">
  <br>
  <img src="docs/screenshots/home.m.dark.png" alt="Mobile: servers" width="19%">
  <img src="docs/screenshots/files.m.dark.png" alt="Mobile: files" width="19%">
  <img src="docs/screenshots/admin.m.dark.png" alt="Mobile: admin" width="19%">
  <img src="docs/screenshots/home.m.light.png" alt="Mobile: servers, light theme" width="19%">
  <img src="docs/screenshots/admin.m.light.png" alt="Mobile: admin, light theme" width="19%">
</div>

<sub>Screenshots are taken against the built-in mock with sample data. The name, logo and accent colour are configurable.</sub>

## Feature tour

### Minecraft

- **Templates** for Paper, Folia, Fabric, Velocity and any Java JAR (Java 8 to 25), with checksum-verified downloads and a version picker.
- **Live console** over a websocket straight to the node: 500-line backlog, command history, auto-reconnect.
- **Sleep mode.** Empty servers stop on their own and wake up when a player connects.
- **Plugins, mods and modpacks** from Modrinth and Hangar, with update detection.
- **Crash detection** with exit code, out-of-memory and crash-report capture, and automatic restart with backoff.
- **Domains for game servers** with SRV records, so players do not type a port.
- **Player management**: online players, whitelist, operators, bans and kicks, also while the server is stopped.

### Networks and Bedrock

- **Velocity networks in a few clicks.** Pick backends and the panel writes `velocity.toml`, the forwarding secret and the backend settings.
- **Bedrock support** through Geyser and Floodgate, including the key distribution on a Velocity network.

### Websites

- **Static, PHP 8.2 / 8.3 / 8.4, Node.js and Adminer** templates. Each site is a non-root, read-only container on its own network.
- **Domains and SSL.** The panel shows the exact DNS records, checks them live and issues Let's Encrypt certificates through Caddy, including wildcards via Cloudflare.
- **One-click apps**: WordPress, Grav and Nextcloud, with database, config and admin login created for you.
- **PHP settings** (memory, upload size, timeouts, extensions), **cron** schedules and a log viewer.
- **MariaDB databases**, one user per database with rights on that database only, and phpMyAdmin built into the panel.
- **Git deploy** with deploy keys, webhooks for GitHub, GitLab, Gitea and Bitbucket, build commands and atomic publishing.
- **Web terminal and SSH** into a locked-down tools container with the site's files and database.

### Operations

- **Backups to S3, SFTP, FTP(S) or SMB** (any S3-compatible bucket, a remote server or a NAS share), with database dumps and checksums, **schedules** and one-click restore. Incremental backups (restic) on S3.
- **Quotas** per user (RAM, disk, CPU, servers, databases, allowed templates and nodes) so friends can create their own servers safely.
- **Automatic image updates** with a policy per server and a maintenance window.
- **Discord webhooks and bot** for crashes, failed backups, full disks and offline nodes, plus `/start`, `/stop` and `/restart` commands.
- **File manager** with a Monaco editor, drag and drop upload and zip support, plus built-in **SFTP**.
- **Activity log** of every action.
- **Duplicate servers** (staging copies, optionally with databases) and **usage alarms** for CPU, memory and disk.
- **Notifications** in the panel, by e-mail and on Discord, plus public **status pages**.
- **REST API** with documentation in the panel, for API keys limited by permission and server.
- Optional **plans and billing** (Stripe or Mollie), off by default.

### Multi-node

- **Join a machine with one command** (`install.sh --node-only`). Each node brings its own daemon, Caddy and MariaDB.
- **Per-node domains** and a background monitor that notices when a node goes offline.
- **Move servers between nodes**, including their databases.
- **Maintenance mode** per node with one-click evacuation to other nodes.
- Nodes without ports 80/443: route their HTTP(S) **through another node (relay)** or run them **behind Nginx Proxy Manager**.
- **Import from Pterodactyl or Pelican**: users, eggs (as templates) and servers with their files.

### Mail (optional)

- **Own mail server** on the panel machine (Postfix, Dovecot, Rspamd, ClamAV), off by default and switched on from **Admin, Mail** after a system check.
- **Mail domains, mailboxes and aliases** in the panel, with DKIM keys, the exact DNS records and a live check. Customers can get mail hosting with their own limits.
- **Webmail** on the mail host name, and automatic setup for Thunderbird, Outlook and Apple Mail (autoconfig, autodiscover, configuration profile).
- **DMARC reports** are received and shown as charts with advice per domain.
- **Quarantine and message trace**: mail stopped by the spam filter or virus scanner is held (14 days by default) for release or deletion, with allowed senders, a search through what happened to each message, and traffic charts.

Requirements (port 25, PTR record) and setup: [docs/mail.md](docs/mail.md) (Dutch).

### Security

- Discord login, passkeys and an optional backup login with username and password; mandatory TOTP for admins, API keys, and per-server permissions for subusers.
- Hardened containers: non-root, no capabilities, read-only root filesystem, resource limits, one network per server, and an egress filter that keeps containers away from the host and private networks.
- Domains only get a route and certificate after the owner proves them with a TXT record.
- Short-lived Ed25519 browser tokens, `openat2` path confinement for files, AES-256-GCM for secrets at rest, rate limits on every API call, a nonce-based Content Security Policy.
- An emergency account (password and authenticator code) for when Discord is down.

More detail: [Security model](#security-model).

## Architecture

The panel stores everything in PostgreSQL. On each node a small Go daemon does the work in Docker. Caddy is the only HTTP(S) entry point.

```mermaid
flowchart LR
    B[Browser]
    subgraph Node["Node"]
        C["Caddy :80/:443<br/>automatic HTTPS"]
        D["Daemon (Go)<br/>unix socket + SFTP :2022"]
        M[(MariaDB)]
        G["Game containers"]
        S["Site containers<br/>own network each"]
    end
    subgraph Main["Main machine"]
        P["Panel<br/>Next.js + tRPC"]
        DB[(PostgreSQL)]
        R[(Redis)]
    end
    N2["More nodes<br/>daemon + Caddy + MariaDB"]
    B -- "HTTPS panel domain" --> C --> P
    B -- "WSS console / file transfer" --> C --> D
    B -- "SFTP" --> D
    B -- "HTTPS site domains" --> C --> S
    P -- "HTTPS + node token" --> D
    P -- "HTTPS + node token" --> N2
    P --- DB
    P --- R
    D -- "Docker API" --> G
    D -- "Docker API" --> S
    D -- "routes via admin socket" --> C
    S -. "own DB only" .-> M
```

**Design decisions**

- **The daemon is never exposed directly.** It listens on a unix socket that Caddy proxies on the node's own subdomain. Only SFTP talks to it directly.
- **The daemon owns the routes.** It re-applies all Caddy routes on startup, after a Caddy restart and every five minutes.
- **Caddy's admin API is a unix socket**, so no container can reconfigure it.
- **Everything the daemon creates is labelled** `panel.managed=true` and `panel.instance=...`. It never touches other containers on the machine.
- **Contracts first.** The tRPC contract, daemon OpenAPI, template schema and Caddy interface were written before the implementation.

## Quick start

> [!IMPORTANT]
> Use a **dedicated Linux server** (tested on Ubuntu 24.04) with systemd. Ports **80, 443 and 2022** must be free,
> and two DNS A records must point to it, for example `panel.example.com` and `node1.example.com`.

### 1. Install

```bash
curl -fsSL https://raw.githubusercontent.com/St3v3-B/BSSG-Panel/main/get.sh | sudo bash
```

That is all. The script:

1. installs what is missing (git, curl, openssl and Docker with the Compose plugin),
2. downloads BSSG Panel to `/opt/bssg-panel`,
3. asks for your two domains and an e-mail address for Let's Encrypt,
4. generates every secret, builds the daemon (no Go needed), starts the stack and prints a one-time **setup code**.

<details>
<summary>Prefer to look before you run? Or install without questions?</summary>

```bash
# read it first
curl -fsSL https://raw.githubusercontent.com/St3v3-B/BSSG-Panel/main/get.sh | less

# the manual way, same result
git clone https://github.com/St3v3-B/BSSG-Panel.git && cd BSSG-Panel && sudo deploy/install.sh

# unattended
curl -fsSL https://raw.githubusercontent.com/St3v3-B/BSSG-Panel/main/get.sh | sudo \
  PANEL_DOMAIN=panel.example.com NODE_DOMAIN=node1.example.com ACME_EMAIL=you@example.com \
  bash -s -- --non-interactive
```

Options after `bash -s --` go straight to `deploy/install.sh`. `PANEL_DIR` changes the install directory, `INSTALL_DOCKER=0`
refuses the automatic Docker install. Everything else: [docs/installation.md](docs/installation.md).
</details>

### 2. Finish in the browser

Open `https://panel.example.com/setup` and enter the setup code. The installation wizard then:

- creates your admin account (username, password and an authenticator app, with recovery codes),
- makes you the **owner** with your Discord ID, so Discord sign-in opens the same account and nobody can remove you,
- optionally connects a Discord application, lets you switch features off and sets up mail.

Then go to **Admin, Nodes**, add a port range and create your first server or website.

### Add another machine

In **Admin, Nodes** create a node. The panel prints a one-line command with a single-use join code (valid for one hour), which you run as root on
the new machine:

```bash
curl -fsSL https://panel.example.com/join | sudo bash -s -- <join-code>
```

See [docs/multi-node.md](docs/multi-node.md).

### Update

Click **Admin, Settings, Updates** in the panel, or run the same one-liner again: on an installed machine it upgrades
(`deploy/upgrade.sh`: fetch, reinstall, health check and automatic rollback).

```bash
curl -fsSL https://raw.githubusercontent.com/St3v3-B/BSSG-Panel/main/get.sh | sudo bash
```

### Uninstall

```bash
cd /opt/bssg-panel
sudo deploy/uninstall.sh --dry-run          # see what would be removed
sudo deploy/uninstall.sh --backup           # dump the databases first; add --purge to delete data too
```

See the [admin guide](docs/admin-guide.md#uninstalling).

## Configuration

All install-specific settings live in one file, `/etc/panel/panel.env`, read by Docker Compose and by the daemon. No domain is hardcoded in the code or database.
The commented reference is [`deploy/panel.env.example`](deploy/panel.env.example); the main variables are explained in
[docs/installation.md](docs/installation.md#configuration).

## Documentation

| Guide | For |
|---|---|
| [Installation](docs/installation.md) | Install, configure, update |
| [User guide](docs/user-guide.md) | Signing in, servers, console, files, SFTP, backups, schedules, domains, databases, subusers, API keys, 2FA, passkeys, graphs, mail |
| [Admin guide](docs/admin-guide.md) | Install, setup wizard, nodes (join), templates, settings, updates, backups and S3, network isolation, emergency login, rate limits, uninstall, troubleshooting |
| [Multi-node](docs/multi-node.md) | Join machines, transfer servers |
| [Backups](docs/backups.md) | Backup locations (S3, SFTP, FTP, SMB), restores, schedules |
| [Disaster recovery](docs/disaster-recovery.md) | Encrypted panel backups, the recovery key, and restoring the whole panel on a new machine |
| [Minecraft](docs/minecraft.md) | Sleep mode, Velocity, Bedrock, plugins and modpacks |
| [Steam games and Terraria](docs/steam-games.md) | Valheim, Satisfactory, Palworld, Rust, CS2 and Terraria: ports (UDP), firewall, updates |
| [Websites](docs/websites.md) | Domains and SSL, PHP, cron, apps, databases |
| [Mail](docs/mail.md) (Dutch) | Mail server, DNS, webmail, mail clients, DMARC reports, customer mail hosting |
| [Troubleshooting](docs/troubleshooting.md) | Logs and common problems |
| [Building](docs/building.md) | Build from source on Ubuntu and Windows (WSL 2 or native) |
| [Development](docs/development.md) | Monorepo, `make check`, contracts, tests |
| [Template format](templates/SCHEMA.md) | Write your own templates |

## Templates

A template is one YAML file, validated by a zod schema so a broken template fails CI instead of production.

| Type | Templates |
|---|---|
| Game | Paper, Folia, Fabric, Velocity, Generic Java (8, 11, 17, 21, 25), Generic Node.js, Valheim, Satisfactory, Palworld, Rust, Counter-Strike 2, Terraria |
| Web | Static (nginx), PHP 8.2, PHP 8.3, PHP 8.4 (nginx and PHP-FPM), Node.js, Adminer |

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

## Security model

Even with trusted users, a hacked WordPress or Minecraft plugin must not reach anything else.

- **Containers** run as non-root with an init process, all capabilities dropped, `no-new-privileges`, PID, CPU, RAM and swap limits, and a read-only root filesystem.
  Every server (website or game server) sits on its own bridge network; MariaDB is attached per site. An egress filter blocks traffic from
  those networks to the host and to private address ranges.
- **Panel and node** use a per-node token and short-lived (10 minute) Ed25519 JWTs bound to one server, one user and explicit permissions. The daemon enforces permissions itself.
- **Files** are resolved with `openat2(RESOLVE_BENEATH)`, so a server cannot escape its directory, not even through symlinks. Zip-slip is rejected. Soft disk limits warn at 90%.
- **Secrets** (database passwords, DNS tokens, TOTP secrets, node tokens) are encrypted with AES-256-GCM. Sessions are stored as SHA-256 hashes; SFTP passwords use Argon2id; logins and API calls are rate-limited.
- **Domains** need a TXT record (`_bssg-verify.<domain>`) from their owner before the panel creates a route, requests a certificate or changes DNS.
- **Admin access** requires membership in the admin list, TOTP enabled and verified in the current session, checked on the server for every call.

An internal review is in [docs/security-review.md](docs/security-review.md). To report a vulnerability, see [SECURITY.md](SECURITY.md).

## How it compares

BSSG Panel overlaps with both of these projects but has a different focus. This table is based on their public documentation and may be out of date; corrections are welcome.

| | **BSSG Panel** | **Pelican** | **aaPanel** |
|---|---|---|---|
| Main focus | Game servers and websites in one panel | Game server hosting | Web hosting on a Linux server |
| Game servers | Minecraft-focused templates, a few Steam games and Terraria, plus generic Java and Node | Many games through eggs | Not a focus |
| Websites | Static, PHP, Node with domains, SSL and databases | Not a focus | Core feature |
| Runs workloads in | Docker containers | Docker containers | Mostly directly on the host |
| Multi-node | Yes, one-line join | Yes | Not a focus |
| Account model | Trusted community, Discord login (plus passkeys and backup password login), billing optional | Local accounts, multi-user | Local admin account |
| Licence | AGPL-3.0-or-later | AGPL-3.0 | Free edition, proprietary |
| Maturity and community | New and small | Large and established | Large and established |

Choose Pelican if you host many different games for many people, and aaPanel if you want a classic hosting control panel without containers.
Choose BSSG Panel if you mostly run Minecraft and a few websites for a community and want one tool for both.

## Repository layout

```text
apps/web/      Next.js panel (UI under app/, tRPC routers and jobs under server/)
daemon/        Go node daemon (Docker, console, files, SFTP, backups, Caddy integration)
packages/      Contracts (tRPC, OpenAPI, template schema) and the database schema
templates/     Game and web templates
deploy/        Docker Compose, Caddy, systemd unit, install script
tests/         Integration, multi-node and browser tests
docs/          Guides and screenshots
```

| Part | Choice |
|---|---|
| Frontend | Next.js 16, TypeScript, Tailwind CSS 4, shadcn/ui, xterm.js, Monaco |
| Backend | Next.js with tRPC 11, Drizzle ORM, zod 4 |
| Data | PostgreSQL 16 (panel), MariaDB 11 (customer databases), Redis (jobs and rate limits) |
| Node daemon | Go, Docker SDK, websockets, SFTP |
| Reverse proxy | Caddy 2, configured live through its admin API |

## Development

```bash
pnpm install
make dev      # panel on :3000 against an in-memory mock, no daemon or database needed
make check    # everything CI runs
```

Details, contracts and test conventions: [docs/development.md](docs/development.md).

### Built with Claude Code

Most of this project was written by Claude Code agents working in parallel, each in its own git worktree, coordinated by an orchestrating session that
wrote the contracts first and reviewed and merged the results. The rules they followed are in [`CLAUDE.md`](CLAUDE.md).

## Roadmap

Done: contracts, Minecraft end to end, files and SFTP, subusers, websites with domains and SSL, databases, sleep mode, backups and schedules, quotas, multi-node,
Velocity and Bedrock, plugins and modpacks, one-click apps, image updates, notifications and status pages, HTTP(S) relay and Nginx Proxy Manager mode,
player management, Git deploy, web terminal and SSH, REST API, server duplication, usage alarms, node maintenance, Pterodactyl/Pelican import, optional billing,
Steam games and Terraria, installation wizard, passkeys, domain verification, mail server with webmail, mail client autoconfiguration, DMARC reports,
mail quarantine and message trace, egress filter, one-command install.

Ideas:

- A first tagged release, prebuilt daemon binaries and container images.
- SSH login with public keys.
- Git submodules for deploys.
- IPv6.
- More one-click apps and game templates.

Out of scope: public sign-up, running your own nameservers.

## FAQ

<details>
<summary><b>Can I use it without Discord?</b></summary>

Mostly. The first admin, created by the installation wizard, signs in with a username, password and authenticator code; the wizard
also records your Discord ID as the owner, so Discord sign-in works for that account as soon as you connect a Discord application. Other accounts are
created by their Discord ID, but every user can add passkeys or turn on a backup login with username and password. For emergencies there is a
built-in emergency account with a password and a mandatory authenticator code.
</details>

<details>
<summary><b>Does it support multiple machines?</b></summary>

Yes. Add a node in the admin area and run the printed one-line command on the new machine. Servers can be moved between nodes.
</details>

<details>
<summary><b>Can it run next to Pelican, Pterodactyl or aaPanel?</b></summary>

Only if they do not use ports 80, 443 and 2022. The panel only touches Docker objects with its own labels, so other containers stay untouched.
</details>

<details>
<summary><b>Is there IPv6?</b></summary>

Not yet. The DNS check warns about leftover AAAA records for that reason.
</details>

<details>
<summary><b>Where are backups stored?</b></summary>

In any S3-compatible bucket (AWS S3, MinIO, Backblaze B2, Cloudflare R2 and others), on an SFTP or FTP server, or on an SMB share of a NAS or Windows machine. See [docs/backups.md](docs/backups.md).
</details>

<details>
<summary><b>Is it production ready?</b></summary>

It is under active development; releases are tagged on GitHub and the panel updates itself to them. It is tested on a single machine and in a two-machine setup. Keep your own backups and read the [changelog](CHANGELOG.md).
</details>

## Contributing

Issues and pull requests are welcome. Read [CONTRIBUTING.md](CONTRIBUTING.md), run `make check` before opening a PR and keep commits small.
Please follow the [Code of Conduct](CODE_OF_CONDUCT.md). Security issues go through [SECURITY.md](SECURITY.md).

## License

BSSG Panel is free software under the **GNU Affero General Public License v3.0 or later** ([AGPL-3.0-or-later](LICENSE)).
You may use, study, modify and share it. If you let other people use a modified version over a network, for example as a hosting panel, you must offer them the modified source under the same license.

Copyright (C) 2026 St3v3-B and contributors.

<div align="center">
<br>
<sub>Made for friends who play Minecraft and run websites.</sub>
</div>
