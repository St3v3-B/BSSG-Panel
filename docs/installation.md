# Installation

This guide installs Harbor Panel on one dedicated Linux machine. That machine runs the panel,
its databases, Caddy and the node daemon. You can add more machines later, see
[multi-node.md](multi-node.md).

## Requirements

| What | Details |
|---|---|
| OS | Linux with systemd. Developed and tested on Ubuntu 24.04. |
| Docker | Docker Engine with the Compose plugin. `get.sh` installs it when it is missing. |
| Go | Not required: on a release the daemon binary is downloaded; otherwise it is built in a `golang` container when Go is missing. A binary of your own works too (`--daemon-bin`). |
| Free ports | `80`, `443` (TCP and UDP) and `2022` (SFTP). Game servers use extra ports of your choice. |
| DNS | Two A records pointing to the machine, for example `panel.example.com` and `node1.example.com`. |
| Discord | Optional: a Discord application (OAuth2) for Discord sign-in. You can add it in the installation wizard or later. |
| Memory | The panel stack itself is light. Plan the rest for your game servers (a Paper server wants 1.5 GB or more). |

There is no IPv6 support yet. Remove stale AAAA records for your domains. The installer itself downloads over IPv4
(`HARBOR_IPV6=1` allows IPv6, see [Network](#what-you-see-during-the-installation)).

## 1. Create the Discord application (optional)

Without Discord the first admin signs in with a username, password and authenticator code; you can connect Discord later in the
installation wizard or in **Admin, Settings, Access and sign-in, Discord sign-in**. To prepare it now:

1. Open the [Discord developer portal](https://discord.com/developers/applications) and create an application.
2. Under **OAuth2**, add the redirect URI `https://panel.example.com/api/auth/discord/callback`
   (replace the domain with yours; it must match exactly).
3. Copy the **client ID** and **client secret**.
4. Optional: in Discord, enable Developer Mode (Settings, Advanced) and copy your own user ID. Set it as
   `OWNER_DISCORD_ID` if that Discord account should be the owner (always an admin).

Optional: for the slash-command bot (`/servers`, `/status`, `/start`, `/stop`, `/restart`) create a bot in the same
application, invite it with the `applications.commands` scope and keep the bot token for `DISCORD_BOT_TOKEN`.

## 2. Run the installer

One command on the server:

```bash
sudo bash -c "$(curl -fsSL https://raw.githubusercontent.com/harbor-panel/Harbor-Panel/main/get.sh)"
```

`get.sh` checks for root, Linux and systemd, installs missing git, curl and openssl, installs Docker through
`https://get.docker.com` when it is missing (`INSTALL_DOCKER=0` to refuse), clones the repository to `/opt/harbor-panel`
(`PANEL_DIR` to change it; installations from before 0.9.0 keep `/opt/bssg-panel`), checks out the latest release (`PANEL_REF=main` for the newest commit instead, or another
branch) and starts `deploy/install.sh`. The installer's questions come from
your terminal, also through the pipe. Options after `bash -s --` are passed to `install.sh`, for example
`curl -fsSL …/get.sh | sudo bash -s -- --non-interactive`. On a machine where the panel is already installed and without options,
it runs `deploy/upgrade.sh` in the existing checkout instead.

The manual way gives the same result:

```bash
git clone https://github.com/harbor-panel/Harbor-Panel.git
cd Harbor-Panel
sudo deploy/install.sh
```

The installer asks for the panel domain, the node domain and an e-mail address for Let's Encrypt, then:

1. writes `/etc/panel/panel.env` (mode `600`) and generates every key and password,
2. installs the daemon to `/usr/local/bin/panel-daemon` (downloaded for a release, see [Prebuilt images](#prebuilt-images), else
   built) and installs the `panel-daemon` systemd unit,
3. pulls (release) or builds and starts the Docker Compose stack: panel, PostgreSQL, Redis, MariaDB, phpMyAdmin and Caddy,
4. prints the address of the installation wizard and a one-time **setup code**.

Admin account, Discord and features are not asked; the installation wizard sets them up. `OWNER_DISCORD_ID`,
`DISCORD_CLIENT_ID`, `DISCORD_CLIENT_SECRET` and `DISCORD_BOT_TOKEN` from the environment or an existing `panel.env` still work.

Running it again is safe. Existing values are kept, generated secrets are never regenerated, and
restarting the daemon leaves running game servers alone.

### What you see during the installation

The installer starts with a small header (the Harbor anchor, the version, the log file) and then works in numbered steps.
Each step ends with `✓` and how long it took, or with `✗` and the reason. A step that takes a while without output of its
own (installing Docker, waiting for apt, pulling or building images, starting the stack, waiting for the panel) shows a
live line with the elapsed time, so the screen is never silent for more than a few seconds. A fresh install of a release
looks like this on a terminal (`get.sh` does steps 1 to 3, `install.sh` the rest):

```text
      O
   ---+---    Harbor Panel 0.9.2  beta
      |       installer
   \  |  /
    '-+-'

  Log      /var/log/harbor-panel-install.log
  Network  IPv4 only (HARBOR_IPV6=1 allows IPv6)

◆ Step 1/11 · Base packages (git, curl, openssl)
  ✓ Base packages (git, curl, openssl) · already installed                    0 s

◆ Step 2/11 · Docker
    Ubuntu is installing updates in the background (unattended-upgrades); waiting
      until apt is free.
    ✓ apt is free                                                         2 min 14 s
    ✓ installing Docker (get.docker.com, usually 1-3 minutes)                   58 s
    ✓ starting Docker (systemctl enable --now docker)                            2 s
  ✓ Docker                                                              3 min 16 s

◆ Step 3/11 · Downloading Harbor Panel
    downloading Harbor Panel to /opt/harbor-panel
    ✓ git clone https://github.com/harbor-panel/Harbor-Panel.git                 6 s
    version 27b2464
  ✓ Downloading Harbor Panel                                                   7 s

◆ Step 4/11 · Checking requirements
    Route: prebuilt release 0.9.2 · signed
    go is missing: the daemon comes from release 0.9.2 (or is built in a golang
      container if that fails)
  ✓ Checking requirements                                                      3 s

◆ Step 5/11 · Configuration (/etc/panel/panel.env)
    This server's public IPv4 address: 203.0.113.10
  ✓ Panel domain · panel.example.com
    ✓ panel.example.com points to this server (203.0.113.10)
  ✓ Node domain · node1.example.com
    ! node1.example.com points to 198.51.100.7, not to this server
      (203.0.113.10). Let's Encrypt will fail until it does.
  ? Continue with node1.example.com anyway? (y/N) › y
  ✓ Email for Let's Encrypt · admin@example.com
    ✓ written: /etc/panel/panel.env (mode 600)
    ✓ 10 secrets generated (stored in /etc/panel/panel.env, mode 600)
  ✓ Configuration (/etc/panel/panel.env)                                     36 s
...
◆ Step 8/11 · Images of release 0.9.2
    Docker picks IPv4 or IPv6 for a pull itself; a pull that fails over IPv6 is
      tried again over IPv4
    ✓ harbor-panel-web:0.9.2 · 412 MB                                          41 s
    ↻ harbor-panel-phpmyadmin: network error, retrying (1/3)
    ✓ harbor-panel-phpmyadmin:0.9.2 · 187 MB                                   15 s
    ⠹ harbor-panel-caddy:0.9.2 … 0:07
```

The last line is the live line: on a terminal it updates in place. Every question gets its own line: the prompt
(`? Panel domain e.g. panel.example.com › `, a current value in brackets is kept with Enter), a wrong answer gets a short
red message under it and the same question again, and once answered only `✓ Panel domain · panel.example.com` stays. The
installer shows the public IPv4 address of the server and checks the DNS of both domains: when a domain does not point to this
server you get a yellow warning and the choice to go on anyway (with *no* it asks the domain again). Questions never appear
while a step or a status line is still running, and keys pressed earlier (Enter to see whether it still runs) are not taken as
an answer. Hidden answers (the node token) are never shown or logged.

At the end you get a box with the essentials:

```text
╭─ ✓ Harbor Panel is installed in 4 min 12 s ──────────────────────────────────╮
│ Panel       https://panel.example.com                                        │
│ Setup code  7KQ2-MX9P                                                        │
│ Next        Open https://panel.example.com/setup and enter the setup code    │
│             (a new code: sudo /opt/harbor-panel/deploy/install.sh            │
│             --reset-setup-code)                                              │
│                                                                              │
│ Status      systemctl status panel-daemon                                    │
│             docker ps --filter label=panel.managed=true                      │
│ Logs        journalctl -u panel-daemon -f                                    │
│             docker logs -f panel-web                                         │
│ Upgrade     sudo /opt/harbor-panel/deploy/upgrade.sh                         │
│                                                                              │
│ Images      prebuilt ghcr.io/harbor-panel/harbor-panel-<name>:0.9.2          │
│ Settings    /etc/panel/panel.env                                             │
│                                                                              │
│ Log         /var/log/harbor-panel-install.log                                │
╰──────────────────────────────────────────────────────────────────────────────╯
```

A failure ends with a red box instead: the error, what to do (fix the cause, run the same command again) and the log, after
the last 20 lines of that log. `deploy/upgrade.sh` shows `Updating Harbor Panel 0.9.1 → 0.9.2` in its header and ends with a
box with the new version, the old one and how to roll back; the join command of a remote node shows `Joining <panel> as a new
node` and a box with the node and its commands.

Everything fits in 80 columns: long lines are wrapped or shortened. **Without a terminal** (a log, a pipe, CI), with
`NO_COLOR=1`, with `TERM=dumb` or without a UTF-8 locale the installer uses plain ASCII instead (`[5/11] Configuration`,
`ok 3 s`, `FAIL`, `+---+` boxes, a `... still busy: harbor-panel-caddy:0.9.2 (0:20)` line every 20 seconds instead of the
live line); without a terminal there are no colours or escape codes at all. All information is in the text, never only in a
colour:

```text
Harbor Panel 0.9.2 (beta) - installer
Full output: /var/log/harbor-panel-install.log
Network: IPv4 only (HARBOR_IPV6=1 allows IPv6)
[1/11] Base packages (git, curl, openssl)
  ok already installed - 0 s
...
[8/11] Images of release 0.9.2
  ok harbor-panel-web:0.9.2 - 412 MB - 41 s
  retry harbor-panel-phpmyadmin: network error, retrying (1/3)
  ok harbor-panel-phpmyadmin:0.9.2 - 187 MB - 15 s
  ... still busy: harbor-panel-caddy:0.9.2 (0:20)
```

**All raw output** (apt, the Docker installer, image pulls and builds, compose) goes to `/var/log/harbor-panel-install.log`
(`HARBOR_INSTALL_LOG` to change it; a dry run writes it under `--root`), together with the questions and answers (without
hidden ones) and the names of the generated secrets. A remote node joined with the join command writes
`/var/log/harbor-panel-join.log`, an update `/var/lib/panel/upgrade/upgrade-<time>.log`. When a step fails, the installer
shows the last 20 lines of that log; `tail -50 /var/log/harbor-panel-install.log` shows more.

**Network (IPv4).** The installer does all its own network traffic over IPv4: `curl -4` for every download (daemon, cosign,
`SHA256SUMS`, `get.docker.com`), `git clone --ipv4` and `git fetch --ipv4`, and `Acquire::ForceIPv4` for apt (also for the apt
runs of the Docker installer). Exceptions: `git ls-remote` has no IPv4 option (one short check of a release tag and of the
repository move), and the Docker installer's own downloads choose the address themselves. Docker chooses IPv4 or IPv6 for an
image pull itself; there is no per-pull option. A pull is therefore retried up to three times on a network error (connection
reset, timeout, TLS handshake, 5xx, `toomanyrequests`; after 2, 5 and 10 seconds), and when an attempt failed over IPv6 the
installer (as root) blocks exactly that IPv6 address with a temporary `unreachable` route, so the next attempt uses IPv4; the
routes are removed again when the images are done (also after Ctrl+C) and nothing is changed permanently. Definite errors
(`manifest unknown`, `denied`) are not retried. Only an image that still cannot be pulled is built locally (the others of the
release are used and checked against the signed `IMAGES`; the summary says `built locally: <name>`), with the reason (network,
not published, no access); when IPv4 reaches the registry but every attempt over IPv6 failed, the installer says so and how
to work around it. Set `HARBOR_IPV6=1` to allow IPv6 (for servers without IPv4); a machine without an IPv4 default route
(`ip -4 route show default` empty) uses IPv4 and IPv6 by itself, and the header says so.

**When a step takes long:**

- *Waiting until apt is free*: on a fresh VPS Ubuntu installs security updates in the background right after the first
  boot (`unattended-upgrades`), and apt can only do one thing at a time. The installer waits for up to 20 minutes
  (`HARBOR_APT_WAIT=<seconds>` to change that). Let it wait; if it gives up, check `ps aux | grep -E 'apt|dpkg|unattended'`,
  wait or reboot, and run the command again.
- *Installing Docker*: usually 1 to 3 minutes, longer on a slow mirror.
- *Images*: pulling a release takes a minute or two. Building locally (a development checkout, or when the pull fails)
  takes 5 to 15 minutes the first time; the installer says so.
- *Waiting for the panel to answer*: the first start creates the database, up to a minute or two. After 3 minutes the
  installer continues with a warning; see `docker logs panel-web`.
- Follow the details live in a second terminal: `tail -f /var/log/harbor-panel-install.log`.

**Ctrl+C** stops the installer cleanly: it says at which step it stopped (`Aborted at step 8/11 (Images of release
0.9.2). Running the installer again is safe: ...`) and leaves no temporary files or half checkout behind. Run the same command
again: existing values and secrets are kept and finished work (Docker, the checkout, pulled images) is not redone. An
interrupted package installation is finished first (`dpkg --configure -a`). For the join command the join code is used up
once it has been exchanged (step 2); create a new one in **Admin, Nodes** and run that command.

### Installer options

```text
--non-interactive   no prompts; values come from the environment
--dry-run           change nothing; write to --root (default a temp dir) and print docker/systemctl commands
--root DIR          (only with --dry-run) target directory instead of /
--daemon-bin PATH   use a prebuilt panel-daemon instead of building with Go
--no-start          do not (re)start the unit and compose
--node-only         install a remote node only (see multi-node.md)
--http-mode M       direct (Caddy on 80/443) or npm (behind Nginx Proxy Manager, see the admin guide)
--set-emergency-password   set the emergency account (see the admin guide), changes nothing else
--reset-setup-code  print a new setup code while the wizard is not finished
```

`deploy/install.sh --help` lists every option.

Every variable in [`deploy/panel.env.example`](../deploy/panel.env.example) can be passed in the
environment. A variable set in the environment wins over the value in an existing `panel.env`.

### Prebuilt images

Building everything on the machine takes 3 to 10 minutes. For every release (a new number in `VERSION.md`, tag `v<version>`)
GitHub Actions publishes ready-made images and daemon binaries:

- `ghcr.io/harbor-panel/harbor-panel-<name>:<version>` (and `:latest`) for `web`, `phpmyadmin`, `caddy`, `postfix`, `dovecot`,
  `rspamd`, `unbound` and `radicale` (calendars/contacts, profile `mail-dav`), for `linux/amd64` and `linux/arm64`;
- `panel-daemon-linux-amd64`, `panel-daemon-linux-arm64`, `IMAGES` (the digest of every image), SBOMs and `SHA256SUMS` as
  assets of the GitHub release, all signed with cosign by the release workflow (see
  [Verifying a release](development.md#verifying-a-release)).

`install.sh` (also through `get.sh`, `upgrade.sh`, **Update panel** and `--node-only`) uses them when the checkout is **exactly
a release**: the tag `v<version from VERSION.md>` points to `HEAD` (looked up on `origin` when the tag was not fetched) and no
tracked file has local changes. It then writes `PANEL_IMAGE_PREFIX`/`PANEL_IMAGE_TAG` to `panel.env`, runs `docker compose pull`
for the images it would otherwise build and starts with `up -d --no-build`, and downloads the daemon binary for this
architecture, checked against `SHA256SUMS`. Before using anything it verifies the signature of `SHA256SUMS` (cosign, keyless:
only the release workflow of this repository on `main` can have made it) and compares the digests of the pulled images with the
signed `IMAGES`. Each part falls back on its own and says so: a failed pull (images not published yet, package private, no network)
is retried on network errors and then builds only the image that could not be pulled (when none could be pulled, all
images are built locally as before and the two variables are cleared again); a release without downloadable assets builds the
daemon. A failed **check** (bad or missing signature, checksum or digest mismatch) never uses the artifact; what happens then is
`PANEL_VERIFY` (below): by default the installation stops for the daemon and the images are built locally. On any other checkout (a development commit, local changes) everything is built
locally exactly as before. `--dry-run` prints the chosen route (`route: prebuilt release ...` or `route: build locally (...)`).

A remote node that joins through the panel (`join`) gets the daemon from the panel as before; when the panel itself runs a
release image, the node pulls the prebuilt Caddy image of that release too.

Right after a release the images take a few minutes to build; an update in that window simply builds locally.

| Variable | Meaning |
|---|---|
| `PANEL_PREBUILT` | Empty (default) or `auto`/`1`: use prebuilt images and daemon on a release checkout. `0`: always build locally |
| `PANEL_IMAGE_REGISTRY` | Registry and namespace of the images, default `ghcr.io/harbor-panel` (images `<registry>/harbor-panel-<name>:<version>`). The default follows the release: releases up to 0.9.1 are only under `ghcr.io/st3v3-b`, and `install.sh` picks that for them by itself; a custom registry (mirror) is used as it is |
| `PANEL_IMAGE_PREFIX`, `PANEL_IMAGE_TAG` | Written by `install.sh`, do not edit: empty means locally built `panel-<name>:local` |
| `PANEL_VERIFY` | Signature checks: `require` (a failed check stops `install.sh`; an upgrade rolls back), `warn` (a failed check builds that part locally, with a warning) or `off` (no signature check; the daemon is still checked against `SHA256SUMS`). Empty (default): `require` for the daemon, `warn` for the images |

`PANEL_RELEASE_BASE_URL` (environment only, for tests) replaces `https://github.com/harbor-panel/Harbor-Panel/releases/download`.
To check signatures `install.sh` downloads one pinned cosign version (checksum in `install.sh`, cached in `/var/lib/panel/tools`)
unless `PANEL_COSIGN` points to a cosign binary (for example on a machine without access to GitHub); `PANEL_COSIGN_BASE_URL`
replaces the download location (the pinned checksum still applies). Verification also needs the Sigstore trust root
(`tuf-repo-cdn.sigstore.dev`) once.

### Non-interactive install

```bash
sudo PANEL_DOMAIN=panel.example.com NODE_DOMAIN=node1.example.com \
     ACME_EMAIL=you@example.com \
     deploy/install.sh --non-interactive
```

Add `OWNER_DISCORD_ID=<your discord id> DISCORD_CLIENT_ID=<id> DISCORD_CLIENT_SECRET=<secret>` to set up Discord sign-in
right away; with an owner set, the panel already has an admin and skips the wizard.

## 3. Installation wizard and first login

Open `https://panel.example.com/setup` (until the wizard is finished every page leads there):

1. **Setup code**: enter the code the installer printed. It is also in the panel log
   (`docker logs panel-web 2>&1 | grep 'Setup code'`); `sudo deploy/install.sh --reset-setup-code` prints a new one.
2. **Admin account**: a username and password, the **owner's Discord ID** (required) and a mandatory authenticator app (TOTP).
   Save the recovery codes shown once. The Discord ID makes this account the owner: always an admin, never blocked or removed, and
   Discord sign-in (once configured) opens this same account. Find it in Discord under Settings, Advanced, Developer Mode, then
   right-click your name and choose Copy User ID.
3. **Discord** (optional): client ID, client secret and optionally the bot token, with a test. Values set here take precedence
   over `panel.env`.
4. **Features**: switch off what you do not need (game servers, websites, databases, backups, Git deploy, status pages, mail).
   Switched-off features disappear from the menus and the server refuses them.
5. **Mail** (optional): the mail host name and public IPs, see [mail.md](mail.md).
6. **Finish**: after this `/setup` no longer exists. Everything can be changed later in **Admin, Settings**.

Then open **Admin, Nodes**, add a port range to the local node (allocations) and create your first server or website.

With `OWNER_DISCORD_ID` set there is no wizard: sign in with Discord (the owner is always an admin), enable two-factor
authentication under **Account** (admins must do this before the admin area opens) and continue in **Admin**.

## Configuration

Everything install-specific lives in `/etc/panel/panel.env`, read by Docker Compose and by the
daemon's systemd unit. The commented reference is
[`deploy/panel.env.example`](../deploy/panel.env.example). The important variables:

| Variable | Meaning |
|---|---|
| `PANEL_DOMAIN`, `NODE_DOMAIN` | Domains of the panel and of this node's daemon |
| `ACME_EMAIL` | E-mail for Let's Encrypt |
| `OWNER_DISCORD_ID` | Optional owner, always admin, can never be removed; empty means the wizard creates the first admin and asks for the owner's Discord ID (stored in the database). A value here takes precedence |
| `DISCORD_CLIENT_ID`, `DISCORD_CLIENT_SECRET` | Optional Discord OAuth2 application (fallback; values from the wizard or **Admin, Settings, Access and sign-in, Discord sign-in** take precedence) |
| `DISCORD_BOT_TOKEN` | Optional slash-command bot; empty means off |
| `PANEL_ENCRYPTION_KEY` | 32 bytes base64, AES-256-GCM for secrets in the database (generated) |
| `NODE_TOKEN` | Token of the local node (generated) |
| `NODE_PUBLIC_IP` | IPv4 for DNS instructions; empty means auto-detect |
| `MARIADB_ROOT_PASSWORD` | Root password of the bundled MariaDB (generated) |
| `SFTP_PORT`, `DAEMON_PORT` | Defaults `2022` and `8080` |
| `HTTP_MODE` | `direct` (default, Caddy on 80/443), `relay` or `npm`; see the [admin guide](admin-guide.md#nodes-adding-machines-join) |
| `DOCKER_NETWORK_POOL` | Address block for the per-server networks; see [Network isolation](admin-guide.md#network-isolation) |
| `DOCKER_EGRESS_FILTER`, `DOCKER_EGRESS_ALLOW` | Egress filter on/off (empty = on) and the IPv4 addresses/prefixes that stay reachable; see [Network isolation](admin-guide.md#network-isolation) |
| `MAIL_HOSTNAME` and the other `MAIL_*` | Optional mail server; empty means off, see [mail.md](mail.md) |
| `SESSION_IDLE_DAYS`, `SESSION_MAX_DAYS` | Session lifetime without use and in total (defaults `30` and `90`) |
| `IMAGE_CHECK_INTERVAL` | How often the daemon checks for new images (default `24h`, `0` is off) |
| `PANEL_PREBUILT`, `PANEL_IMAGE_REGISTRY` | Prebuilt images and daemon on a release, see [Prebuilt images](#prebuilt-images) |
| `NODE_POLL_INTERVAL_MS` and friends | Background node monitor tuning |

## Where things live

| Path | What |
|---|---|
| `/etc/panel/panel.env` | All configuration and secrets |
| `/var/lib/panel/volumes/<uuid>` | Data of each server |
| `/var/lib/panel/state` | Daemon state: server specs, routes, SFTP host key |
| `/run/panel/` | Daemon socket and Caddy admin socket |
| `panel-daemon` (systemd) | The node daemon |
| Docker objects with label `panel.managed=true` | Everything the panel created |

## Updating

Use **Admin, Settings, Updates** in the panel, run the one-liner from step 2 again, or on the host:

```bash
cd /opt/harbor-panel              # or wherever you cloned it (/opt/bssg-panel before 0.9.0)
sudo deploy/upgrade.sh          # fetch origin/main, run install.sh, health check, roll back on failure
```

`git pull && sudo deploy/install.sh --non-interactive` also works, without the rollback. See the
[admin guide](admin-guide.md#updates-and-upgrades).

## Backups of the panel (disaster recovery)

Set up panel backups right after the installation: **Admin, Backups, Disaster recovery**, make the recovery key and store it outside the
machine, then turn on the schedule to a backup location. If the machine breaks, one command on a new machine brings the panel back:

```bash
sudo bash -c "$(curl -fsSL https://raw.githubusercontent.com/harbor-panel/Harbor-Panel/main/get.sh)" get.sh --restore <path-or-URL-of-the-panel-backup>
```

A panel backup holds the database, `panel.env`, daemon state, customer databases, certificates and mail, but not the files of game
servers and websites (those come from the server backups). Everything, step by step: [disaster-recovery.md](disaster-recovery.md).

## Uninstalling

```bash
sudo deploy/uninstall.sh --dry-run    # list what would be removed
sudo deploy/uninstall.sh --backup     # dump PostgreSQL and MariaDB first, then remove (keeps data unless --purge)
```

Details: [admin guide](admin-guide.md#uninstalling).

## Changing the domain

Edit `/etc/panel/panel.env`, run `systemctl restart panel-daemon`, bring the stack up again
(`docker compose --env-file /etc/panel/panel.env -f deploy/docker-compose.yml up -d`) and update the
redirect URI in the Discord portal.

## Day-to-day management

```bash
cd Harbor-Panel
docker compose --env-file /etc/panel/panel.env -f deploy/docker-compose.yml ps
docker compose --env-file /etc/panel/panel.env -f deploy/docker-compose.yml logs -f
systemctl status panel-daemon
journalctl -u panel-daemon -f
```

More detail on how the containers reach each other is in [`deploy/README.md`](../deploy/README.md).
Problems? See [troubleshooting.md](troubleshooting.md).
