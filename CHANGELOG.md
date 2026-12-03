# Changelog

All notable changes to Harbor Panel (called BSSG Panel up to 0.8.x) are documented in this file. The format is based on
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project follows
[Semantic Versioning](https://semver.org/spec/v2.0.0.html); the version lives in [`VERSION.md`](VERSION.md).

## [Unreleased]

### Changed

- UPnP: the port of a game server is only open while the server runs or sleeps. A Minecraft server behind a proxy on the same
  node keeps its main port closed; with the proxy on another node the port opens.

## [0.14.1] - 2026-12-03

### Fixed

- Installation and backup scripts: a search in the output of another command could very rarely give the wrong answer.
- The panel showed 0.14.0 as not passed on GitHub: a new version of a script checker rejected existing scripts.

## [0.14.0] - 2026-12-03

### Added

- UPnP: a node at home can open ports in the router for game servers, SFTP, websites and mail. Off by default
  (Admin, Nodes, a node). Experimental: tested on one home router (SFTP, reachable from the internet).

## [0.13.1] - 2026-12-02

### Changed

- Image scans list vulnerabilities without a fix again (`trivy.yaml` removed).

### Fixed

- Temporary containers (Git deploys, database tools, backup checks) no longer leave empty Docker volumes behind.

## [0.13.0] - 2026-12-02

### Changed

- The daemon uses the maintained Docker client `moby` instead of `github.com/docker/docker`.

### Security

- The old package `github.com/docker/docker`, with four reported advisories, is no longer part of the daemon.

## [0.12.1] - 2026-12-02

### Changed

- Mail images: Unbound and Radicale are now based on Alpine, Postfix on Debian 13.
- Image scans only report vulnerabilities that have a fix (`trivy.yaml`).

### Security

- The phpMyAdmin image no longer contains a compiler and development packages.

## [0.12.0] - 2026-12-02

### Added

- Admin, Templates, New: convert a Pterodactyl or Pelican egg file (JSON or YAML) into a template.

### Fixed

- Problem help recognises Paper's message that a newer Java version is needed.

### Security

- Converted eggs use shell variables in the start command, so a variable value is never read as shell code.

## [0.11.0] - 2026-12-02

### Added

- One-click apps: DokuWiki (wiki), Shaarli (links), MyBB (forum) and Matomo (visitor statistics). The setup wizards of MyBB and
  Matomo are protected with a generated account, so nobody else can finish them.
- Problem help: after a crash the server page shows the cause it recognises (memory, disk, EULA, Java version, port, plugins,
  mods, database and more) and what to do. Everything is checked inside the panel.

## [0.10.0] - 2026-12-02

### Added

- Moving a server: records in the panel's own DNS are switched to the target node first (and the nameservers checked, up to
  75 seconds) before the route and certificate are created there. A failed move puts them back. Domains hosted elsewhere
  are listed to change yourself.
- Inside a server, all its sections are in the sidebar, in groups. On mobile the tab bar stays.
- Adding a node: checks of the node's DNS, HTTP(S) and Nginx Proxy Manager forwarding with a concrete fix, in the panel and
  in the join script. Node records are created in the panel's own DNS when the name falls under a verified zone.
- Reachability test of game ports and SFTP from outside, with the port to forward.
- Mail wizard (hostname, PTR, DNS records, certificate, blacklists) and DNSSEC help per registrar with a DS check at the
  parent zone.
- System status (Admin > Monitoring): checks per panel, node and domain, with a host checklist after installation.
- Remote nodes can be updated from Admin > Updates, one by one, all together or automatically in a maintenance window, with
  signature verification and rollback. Nodes on an older daemon need one manual update first; the page shows the command.

### Fixed

- The mail certificate no longer needs a Caddy restart: the daemon requests it again once DNS is right, and reloads Postfix
  and Dovecot when the certificate changes.

## [0.9.8] - 2026-12-02

### Fixed

- Nodes behind Nginx Proxy Manager: the daemon retries a request (read, update, delete) when NPM drops the connection
  while it reloads nginx, instead of failing the site or SSL step. A delete that finds the host already gone on the
  retry counts as done.

## [0.9.7] - 2026-12-01

### Fixed

- A backup started right after cancelling another one could fail with "upload ended": cleaning up the cancelled upload
  removed the folder the new upload was writing into. A new upload now waits until the cleanup on the same location is
  done, and a failed backup reports the real upload error.
- The panel image no longer ships npm, npx and corepack (not used at runtime); this removes a security finding in npm's
  own dependencies (cross-spawn) and makes the image smaller.

## [0.9.6] - 2026-12-01 (not published: the release was stopped by the security scan; everything is in 0.9.7)

### Changed

- Dependency updates: the npm production and development groups, `@simplewebauthn/server` 14 (passkeys), the Go modules of
  the daemon and the GitHub Actions used by CI and releases.

### Fixed

- Two flaky tests in CI (daemon status reporting, an e2e field next to the sign-in bar).

## [0.9.5] - 2026-11-30

### Fixed

- Cancelling a panel backup or a server backup while the upload hangs (for example on an S3 server that does not answer)
  now stops within a second; before, the job stayed "uploading" and the server could stay busy for up to 1.5 minutes. An
  interrupted multipart upload is aborted and no partial object is left under the backup's name.

## [0.9.4] - 2026-11-30

### Added

- **Mail DNS records are set automatically.** Switching the mail server on sets the A/AAAA and SPF of the mail host and the
  full set for every mail domain (MX, SPF, DKIM, DMARC, MTA-STS, TLS-RPT, autoconfig, SRV, CalDAV/CardDAV): on the own DNS,
  or through a linked Cloudflare zone (new; proxy off), otherwise as a list to copy. Existing records that clash (for
  example an MX to another provider) are reported with a choice to replace or keep them, never overwritten silently. DKIM
  rotation updates the record. Switching mail off or deleting a mail domain removes only the panel's records (after a
  confirmation). Admin, Mail shows per record where it is set, plus the mail server's own DNS (PTR at your host).

### Fixed

- The mail checks (PTR, FCrDNS, HELO) used the server's own resolver and `/etc/hosts`, so a stale PTR cached by the hosting
  company or a `127.0.1.1` hosts entry gave false errors. They now ask 1.1.1.1 and 8.8.8.8 and show both answers when they
  differ.
- "Could not verify" on the blacklist check (Spamhaus refuses public resolvers) no longer blocks switching mail on; once the
  mail stack runs, its own resolver checks again.

## [0.9.3] - 2026-11-30

### Changed

- **A better-looking installer** (install, upgrade and join): an anchor header with version, clear steps, questions in one
  calm style with the answer confirmed on one line, the server's public IP with a check that your domains point to it
  (warning when Let's Encrypt would fail), "10 secrets generated" instead of ten lines, one line per image with its size,
  and a summary box with the setup code at the end. Without colour, UTF-8 or a terminal the output stays plain ASCII and
  fits in 80 columns.
- **IPv4 for all downloads** (curl, git, apt). Docker picks its own address; when a pull fails over IPv6 the installer
  retries over IPv4. `HARBOR_IPV6=1` allows IPv6; servers without IPv4 fall back automatically.
- The documented install line is `sudo bash -c "$(curl -fsSL …/get.sh)"`, which also works with sudo-rs (Ubuntu 25.10+).

### Fixed

- The first question appeared too early (during "Checking requirements") and the answer could get lost, giving "not a
  valid domain"; error messages now appear on their own line under the question.
- One temporary network error while pulling an image made the installer build all images locally. Pulls are retried
  (3x) and only an image that really fails is built locally.
- `curl … | sudo bash` with sudo-rs stopped the installer silently at its first question; it now says what to run instead.
- A finished upgrade could appear twice in the activity log when two browser tabs polled the update status at once.

## [0.9.2] - 2026-11-30

First release from the GitHub organisation [`harbor-panel`](https://github.com/harbor-panel/Harbor-Panel); images are now
`ghcr.io/harbor-panel/harbor-panel-*` and `ghcr.io/harbor-panel/harbor-php`. Installations on 0.9.1 move over by themselves.

### Added

- **Installer progress**: `get.sh`, `install.sh`, `upgrade.sh` and `join.sh` show numbered steps with their duration, a live
  status line for long steps (never more than a few seconds of silence), an explicit "waiting for apt" when Ubuntu is
  installing updates in the background (unattended-upgrades) on a new server, one line per image, and a summary at the end.
  All raw output goes to a log file (`/var/log/harbor-panel-install.log`); on an error you see its last lines. Ctrl+C says
  where it stopped; running the installer again is safe.

## [0.9.1] - 2026-11-30

### Changed

- **New home: the GitHub organisation `harbor-panel`.** The repository is now
  [`harbor-panel/Harbor-Panel`](https://github.com/harbor-panel/Harbor-Panel) and the one-line installer is
  `curl -fsSL https://raw.githubusercontent.com/harbor-panel/Harbor-Panel/main/get.sh | sudo bash`. From 0.9.2 releases come
  from the organisation (signature identity
  `https://github.com/harbor-panel/Harbor-Panel/.github/workflows/release.yml@refs/heads/main`, images
  `ghcr.io/harbor-panel/harbor-panel-<name>` and `ghcr.io/harbor-panel/harbor-php`). Existing installations move over without
  manual steps: `install.sh` still accepts `St3v3-B/Harbor-Panel` signatures for releases up to 0.9.1 (and `St3v3-B/BSSG-Panel`
  up to 0.8.x), takes the image registry that belongs to the release, moves the checkout's git remote once the new repository
  answers, and the update check falls back to the old address until the move is done. A custom registry, image prefix or
  fork remote stays. See [docs/development.md](docs/development.md#move-to-the-harbor-panel-organisation).
- PHP web templates (version 11) use `ghcr.io/harbor-panel/harbor-php`; until that image exists the daemon pulls the same tag
  under `ghcr.io/st3v3-b/harbor-php`.

### Upgrade notes

- After the transfer: run `php-images.yml` once in the organisation and make the new packages (`harbor-php`, after release
  0.9.2 the `harbor-panel-*` packages) public. The old packages under `ghcr.io/st3v3-b` stay and should stay public; they are
  updated only best effort from now on (optional secret `LEGACY_GHCR_TOKEN`).

## [0.9.0] - 2026-11-30

### Changed

- **BSSG Panel is now Harbor Panel**: new name, logo (an anchor in the accent colour), icons, banner and phpMyAdmin theme;
  repository `St3v3-B/Harbor-Panel`, images `ghcr.io/st3v3-b/harbor-panel-<name>` and `ghcr.io/st3v3-b/harbor-php`. Existing
  installations update without manual steps: the checkout's git remote, the image names in `panel.env`, the default panel
  name and MOTD text move over (only when they are still the old defaults), and `install.sh` accepts the old release
  signature for releases up to 0.8.x. Labels, container names, paths, environment variables and the database keep their
  names. See [docs/development.md](docs/development.md#rename-to-harbor-panel).
- **Beta label**: the panel shows "Harbor Panel 0.9.0" with a *Beta* badge (sidebar, setup, dashboard, Updates), from the new
  file `STAGE`; the release title says "(beta)". `VERSION.md`, tags and updates are unchanged.
- The User-Agent of outgoing requests is `harbor-panel/<version>[-<stage>]`.

### Upgrade notes

- After the repository is renamed and the first images exist: make the GHCR packages `harbor-panel-*` and `harbor-php`
  public (Packages, Package settings, Change visibility), as was done for the `bssg-*` packages.
- New installations clone to `/opt/harbor-panel`; existing ones keep `/opt/bssg-panel`.

## [0.8.1] - 2026-11-30

### Fixed

- Webmail: "Messages could not be loaded" in folders with more than one page of messages (for example after importing a
  mailbox). The daemon sends the next-page cursor as a number; the panel now accepts it.

## [0.8.0] - 2026-11-30

### Added

- **Plans with several servers**: a plan is now a bundle of parts (game servers and websites, each with templates,
  resources and a quantity) plus mail and DNS limits, e.g. "1 game server + 2 websites + 2 mail domains + 1 DNS zone".
  Customers pick a name and template per server when ordering. If a server cannot be created, the others stay and the
  subscription shows "partly delivered" with a retry for admins. Suspending, cancelling and deleting apply to all servers
  of a subscription. Existing plans become one part each.
- **Invite by e-mail**: on a game server or website, Users accepts an e-mail address. The person gets an invitation,
  creates an account (or accepts with an existing one) and only gets access to that server. Open invitations can be
  resent, changed or revoked.
- **Share a DNS zone** with another user as manager, mail records only or read only (tab Sharing on the zone).
- **Domains verify themselves**: web domains, mail domains and DNS zones are checked automatically (every minute at
  first, then less often, for up to 14 days) and become active as soon as the DNS is right, with a notification. Until
  then they show "Not active yet, waiting for DNS" with what to set and when the next check is.
- **Mail from your own domains**: "Add mail domain" lists the domains you already have (own DNS zones, website
  domains). One click on a domain on the own DNS gives a working mail domain with all records set; zones have an
  "Enable mail" button.
- **Linking sign-in methods**: after signing in with a password you are asked to link Discord, after signing in with
  Discord to create a username and password (Now / Later / Don't ask again). Account, Sign-in methods lists and
  manages Discord, password and passkeys.
- **Default resources per server type**: separate default limits for game servers and websites (Admin, Settings).
- **GB or MB**: every RAM, swap, disk and mail storage field has a GB/MB switch (1.5 GB = 1536 MB); the choice is
  remembered.
- DNS: TTL of 1 and 30 seconds.

### Changed

- Sign in with username and password is a button next to Discord and passkey.
- The sign-in question is a bar above the page instead of a card over the content.
- "Make admin" also sets the admin flag for someone who is admin only through their Discord ID.

## [0.7.4] - 2026-11-30

### Changed

- DNS: "Add a zone" is its own button at the top of the DNS page and opens a dialog, instead of a form next to the list.

## [0.7.3] - 2026-11-30

### Changed

- The record list of a DNS zone hides records that only the panel sets and that cannot be changed or deleted (SOA, NS,
  glue, CAA, verification, site and mail records). "Show panel records (n)" shows them; searching always searches all.

### Fixed

- Links in e-mails (invitations, e-mail verification, notifications), Discord notifications, Git deploy webhooks and the
  Mollie/Stripe webhook and payment return URLs used `PANEL_URL`, which install.sh sets to `http://127.0.0.1:3000` so the
  daemon reaches the panel locally. They now use the public address (`PANEL_PUBLIC_URL`, default
  `https://PANEL_DOMAIN`). Invitations sent before this release contain the wrong link: send them again.

## [0.7.2] - 2026-11-30

### Changed

- **Own DNS only for users with access**: admins give a user a number of DNS zones (Admin, Users, user, Own DNS, or
  per plan); 0 means no access. Admin, Settings, DNS server chooses who may create zones: only admins, users with access
  (default) or everyone (with a default limit). Users without access do not see DNS in the menu. Users who lose access
  keep their zones (still answered and kept up to date) and can view, export or delete them, but no longer edit them.
  Existing zone owners keep access for the zones they have.

## [0.7.1] - 2026-11-29

### Added

- **Choose your nameserver names**: Admin, Settings, DNS server, Nameservers lists the primary and all secondaries with
  host name, IP addresses, on/off and order, a helper that fills in `ns1.<domain>`, `ns2.<domain>`, … and a summary of
  what to change at the registrar (nameservers and glue). The panel is the source; `DNS_PRIMARY_*` in panel.env is only
  the starting value (or an explicit override with `DNS_PRIMARY_OVERRIDE=1`).
- Clear status when the primary DNS server is off or has no IP address: secondaries show "waiting for the primary"
  instead of "unreachable", with a warning on the dashboard and suggested IP addresses.

### Fixed

- Switching on the DNS server failed with "address already in use" on machines where systemd-resolved holds port 53:
  `dns-primary.sh` and `dns.sh` now publish port 53 on the public IP by themselves (`DNS_BIND_ADDR`).
- Scripts started by the daemon (DNS, mail, panel.env changes) read panel.env fresh, so a value changed after the daemon
  started is no longer overridden by its stale copy.

### Security

- Dependency updates for open Dependabot alerts: `decode-uri-component` 0.5.1 and `stream-json` 3.9.0 (both via
  minio, with small patches for their ESM-only builds), `esbuild` 0.25 for drizzle-kit (dev only), and in the daemon
  `otlptracehttp` 1.47.0 (all OpenTelemetry modules on 1.47.0) and `golang.org/x/net` 0.62.0. `pnpm audit` and
  govulncheck report nothing the code calls. The remaining `github.com/docker/docker` alerts are about the Docker
  engine; the daemon only uses the client API.

## [0.7.0] - 2026-11-29

### Added

- **Own DNS**: an optional authoritative nameserver on the panel machine (PowerDNS behind dnsdist, no recursion, rate
  limiting against amplification), switched on in Admin, Settings, DNS server. Users add zones (proven with the same TXT
  record as domains), edit records (A, AAAA, CNAME, MX, TXT, SRV, CAA, NS, ALIAS) and import or export zone files. The
  panel sets and maintains the records it needs itself (sites, game server SRV, the full mail set, verification, CAA)
  without overwriting your own. Changes are on all nameservers within seconds (default TTL 60 s). DNSSEC is on by default,
  with the DS records for the registrar and a check. Wildcard certificates work through the own DNS, without Cloudflare.
- **Nodes as secondary nameservers** (Knot DNS): zones follow automatically through a catalog zone and TSIG-signed
  transfers, one key per node. Admin, Nodes, DNS shows sync status, port 53 and the glue records for the registrar, and
  warns about a single nameserver or nameservers in one network; outages and lag are notified.
- **DNS-only nodes**: `install.sh --node-only --dns-only` or `join.sh … --dns-only` installs only the daemon and the
  nameserver. The node shows up in Admin, Nodes as "Only DNS" and is never used to host servers or sites.
- **New server** on My servers: a chooser for Minecraft, other games, websites and one-click apps, and a wizard for games and
  websites (settings from the template, resources within your quota, ports, optionally a domain).
- **Admins create accounts**: users or admins with an invitation link (one-time, 72 hours) or a temporary password that must
  be changed at first login. Admins can grant or take away the admin role; all admins are notified about new admins.

### Changed

- The owner and the last active admin can no longer lose the admin role, also not through the old admin list.
- The panel backup includes the DNS database (zones and DNSSEC keys).

## [0.6.0] - 2026-11-29

### Added

- **Monitoring**: Prometheus metrics for panel and daemon (`/api/metrics`, token or localhost) with a ready-made Grafana
  dashboard, a Monitoring page in Admin with history, and an error overview that groups crashes, failed jobs, daemon errors
  and server errors, with "resolved" and a notification for new kinds of errors.
- **Uptime checks from outside** per server or site (HTTP, TCP, Minecraft ping), optionally confirmed from a second node,
  with notifications and an uptime bar on status pages. Only your own domains and ports can be checked.
- **Signed releases**: images, daemon binaries and checksums are signed with cosign (keyless) and come with SBOMs; installs
  and updates verify them (`PANEL_VERIFY`), and the panel only offers signed releases. Images are scanned with Trivy,
  dependencies with govulncheck and pnpm audit; Dependabot is configured and the browser tests run in CI.
- **First-run tour** for Panel and Admin, remembered per user (also on other devices), restartable from the account page.
- **New Minecraft server wizard**: type or modpack (Modrinth/CurseForge), version, resources within your quota, and straight
  to the console.
- **Backup key rotation** with a key ring; every backup remembers its key.
- **Send limits per mail plan** (mailbox > customer > plan > default) and notifications when domain admins are paused or
  resumed.

### Changed

- **Admin is much easier to navigate**: a short sidebar (Dashboard, Servers, Nodes, Users, Mail, Backups, Billing,
  Monitoring, Activity, Settings) with tabs on the pages themselves, Settings as one page with sections and a search box,
  Backups in one place, and dashboard tiles that link to every part. Old addresses redirect.
- postscreen looks up blocklists through the panel's own resolver (unbound), so DNSBL checks work behind public resolvers.
- One shared age implementation for backups and disaster recovery (format unchanged).
- New README, screenshots and GitHub page.

## [0.5.0] - 2026-11-29

### Added

- **Two workspaces, Panel and Admin**: everyone works in Panel (own servers, websites, mail, usage, billing, account, API);
  admins switch to a clearly marked Admin workspace (orange accent) with grouped sections: overview, servers and
  infrastructure, users and billing, mail, and system settings split into separate pages. Admin > Servers can show all servers
  as table or cards.
- **API page per user** (`/developers`): keys, quick start with curl/Python/JavaScript for your own servers, searchable docs
  filtered to your permissions, "try it" for GET requests, and SFTP/SSH details.
- **Mail domain admins**: owners and admins can let other panel users manage a mail domain with chosen permissions; their
  work counts against the owner's plan, everything is logged per domain, and access pauses when the owner loses mail hosting.
- **Encrypted backups**: full and mail backups are encrypted with age while uploading (on by default), with a recovery key
  you keep offline (`age -d` works without the panel). S3 object lock (WORM) per location.
- **Automatic restore tests** for full, mail and incremental backups (throwaway container without network, checksums,
  decrypt, unpack, databases; `restic check` plus a sample restore), with a notification when one fails.
- **MD5 next to SHA-256** for server, mail and panel backups (stored, shown, checked on restore and download; `.md5` files in
  md5sum format and S3 metadata). SHA-256 stays the primary integrity check.
- **Disaster recovery**: back up the whole panel (database, panel.env with keys, daemon state, MariaDB, certificates, mail)
  as one encrypted archive on a schedule, and restore it on a new machine with `get.sh --restore <location>`.

### Changed

- The test-login limit is configurable (`PANEL_TEST_LOGIN_IP_MAX`, only for test environments).

## [0.4.0] - 2026-11-29

### Added

- **Prebuilt images and daemon per release**: every release publishes the panel, phpMyAdmin, Caddy, mail and Radicale images to
  GHCR (`ghcr.io/st3v3-b/bssg-panel-<name>:<version>`, amd64 + arm64) and the daemon binaries with `SHA256SUMS`. Installs, updates and
  new nodes on a release pull those instead of building (minutes faster) and fall back to building locally when something is missing.
  `PANEL_PREBUILT=0` always builds; `get.sh` installs the latest release (`PANEL_REF=main` for the newest commit).
- **PHP sites in seconds**: the PHP 8.2/8.3/8.4 templates run on `ghcr.io/st3v3-b/bssg-php:<version>` with mysqli, gd, intl and exif
  built in (rebuilt weekly); installing a site takes seconds instead of about ten minutes. Existing sites switch over without reinstalling.
- **Live updates**: server status, usage, backup progress, notifications and the update badge arrive over one live connection
  (Server-Sent Events) per tab, filtered by permissions, with polling as fallback.
- **Command palette** (Ctrl/Cmd+K): search servers, websites, databases, domains, mailboxes and users, with actions per server.
- **App and push notifications**: install the panel as an app (PWA) and get Web Push notifications per event, next to panel, e-mail
  and Discord; no external service. Admins get a notification when a new panel version is available.
- **Usage per user**: CPU, memory, disk and backup storage per user and server, with trends (Usage, Admin > Usage).
- **Minecraft**: BlueMap with one click (read-only map on its own verified domain), restarts with countdown messages (button and
  schedules), and CurseForge mods, Bukkit plugins and Fabric modpacks next to Modrinth and Hangar (API key set by the admin).
- **Mail security**: outgoing limits per mailbox, customer or default with automatic sending blocks, postscreen on port 25, IP blocks
  after repeated failed logins (IMAP, SMTP, webmail, DAV), app passwords, webmail-only main passwords, two-factor login for webmail, and a
  relay host (smarthost) with mandatory TLS. New page Admin > Mail > Security.
- **Mail features**: MTA-STS per domain and TLS reports (RFC 8460); distribution lists (optionally members only) and shared mailboxes
  with "send as"; importing mail from an old provider (imapsync in an isolated container); mailboxes in the backups (all backup
  locations, restore a whole mailbox or one folder); optional calendar and contacts (CalDAV/CardDAV with Radicale) shown in the webmail.
- **Incremental backups to SFTP, FTP and SMB** (restic over sftp with the recorded host key, or through rclone).

### Changed

- **Faster**: new database indexes and query rewrites (activity lists up to 10× faster on large installs), Caddy compresses text with
  zstd/gzip, and server statistics come from cgroup v2 instead of a Docker stats stream per server (about 5× less CPU with 20 servers).
- **Updates** are only offered once the GitHub release has its files, so an update finds the prebuilt images.
- CI: actions on Node 24; `get.sh` is tested in a bare Debian container.

### After upgrading

- Make the new GHCR packages public once (GitHub, Packages, each `bssg-panel-*` and `bssg-php`, Package settings, Public).
- Rebuild the mail images (`sudo deploy/mail.sh enable`) and add the new DNS records per mail domain (`mta-sts`, `_mta-sts`, `_smtp._tls`).

## [0.3.0] - 2026-11-29

### Added

- **Backup locations SFTP, FTP(S) and SMB** next to S3: full backups go to a remote server or a NAS share (SFTP with a recorded host key), with tests, downloads and deletions through the daemon. Incremental backups stay on S3.

### Changed

- **Releases**: the update target and the GitHub tag are the commit on `main` itself that raised `VERSION.md` (for a merged branch: the
  merge), so a release contains everything merged before it.

## [0.2.0] - 2026-11-29

### Added

- **Versions**: the version lives in `VERSION.md`. Panels only offer an update when that number goes up, and install exactly the release commit; plain pushes are no longer updates. Every new version is tagged and released on GitHub.
- **One-command install**: `curl -fsSL https://raw.githubusercontent.com/St3v3-B/Harbor-Panel/main/get.sh | sudo bash` installs Docker when needed, clones the repo and runs the installer (or upgrades an existing install).
- **Owner in the installation wizard**: the wizard asks for the owner's Discord ID; that account is always an admin, cannot be blocked or removed and opens with Discord sign-in too.

## [0.1.0]

First public version (not tagged).

### Added

- **Core**: Next.js 16 and tRPC panel, Go node daemon, Caddy for automatic HTTPS, PostgreSQL, Redis and MariaDB, installed with one script (`deploy/install.sh`).
- **Contracts first**: tRPC contract (zod), daemon OpenAPI, panel remote API, template schema and a Caddy router interface, with an in-memory mock for UI work.
- **Login and access**: Discord OAuth2, TOTP two-factor authentication with recovery codes, passkeys (WebAuthn), an optional backup login with
  username and password, access levels (`public`, `pending`, `user`, `admin`) enforced centrally, API keys, subusers with per-server permissions,
  rate limits on logins, TOTP and every API call (with `Retry-After`), emergency login for when Discord is unavailable.
- **Installation wizard** (`/setup`, protected by a one-time setup code): first admin with username, password and TOTP, optional Discord,
  features on or off, mail host name.
- **Game servers**: Paper, Folia, Fabric, Velocity, generic Java (8 to 25) and generic Node.js templates, plus Valheim, Satisfactory, Palworld, Rust,
  Counter-Strike 2 and Terraria; live console with backlog, stats every two seconds, restart-safe daemon, crash detection with auto-restart and backoff,
  disk limits with warnings.
- **Minecraft extras**: sleep mode, Velocity network management, Bedrock support through Geyser and Floodgate, plugin and mod search and install from Modrinth and Hangar,
  modpack import, version picker, domains and SRV records for game servers.
- **Files**: file manager with Monaco editor, drag and drop upload, zip and unzip, built-in SFTP authenticated against the panel.
- **Websites**: static, PHP 8.2 to 8.4, Node.js and Adminer templates; per-site networks; MariaDB databases with one user per database; domains with live DNS checks,
  provider-specific help, Cloudflare integration, wildcard certificates; domain ownership verification with a TXT record; branded status pages; PHP settings;
  one-click WordPress, Grav and Nextcloud; Git deploy; staging copies with publishing to production; web terminal and SSH.
- **Mail (optional)**: own mail server (Postfix, Dovecot, Rspamd, ClamAV) behind a compose profile, mail domains, mailboxes and aliases with DKIM,
  mail hosting for customers with limits, webmail, autoconfiguration for Thunderbird, Outlook and Apple Mail, DMARC aggregate reports with advice, quarantine with message trace and traffic charts.
- **Operations**: backups to S3 with database dumps and checksums, schedules (restart, command, backup, shell command), per-user quotas,
  automatic image updates with a maintenance window, Discord webhooks and a slash-command bot, notifications in the panel and by e-mail,
  activity log, REST API, server duplication, usage alarms, optional plans and billing (Stripe or Mollie).
- **Multi-node**: one-line node join (`curl … /join | sudo bash`, or `install.sh --node-only`), per-node domains, background node monitor, server transfers
  between nodes including databases, HTTP(S) relay and Nginx Proxy Manager mode, maintenance mode with evacuation, import from Pterodactyl and Pelican.
- **Admin area**: users, servers (suspend, change template, transfer), nodes and allocations, templates editor, settings and branding, S3 targets, DNS providers.
- **Interface**: sidebar layout, light and dark themes, English and Dutch, mobile-friendly, optimistic power controls and performance work (node cache, indexes).
- **Security**: hardened containers on their own network per server with an egress filter, `openat2` path confinement, Ed25519 browser tokens,
  AES-256-GCM secrets (also DNS tokens in the daemon state), strict redirects, security headers with a nonce-based CSP, a sandboxed daemon unit,
  an internal security review.
- **Quality**: unit, contract, Docker and end-to-end tests, GitHub Actions workflow running `make check`.
- **Licence**: AGPL-3.0-or-later.

[Unreleased]: https://github.com/harbor-panel/Harbor-Panel/compare/v0.9.7...HEAD
[0.9.7]: https://github.com/harbor-panel/Harbor-Panel/compare/v0.9.5...v0.9.7
[0.9.6]: https://github.com/harbor-panel/Harbor-Panel/compare/v0.9.5...v0.9.6
[0.9.5]: https://github.com/harbor-panel/Harbor-Panel/compare/v0.9.4...v0.9.5
[0.9.4]: https://github.com/harbor-panel/Harbor-Panel/compare/v0.9.3...v0.9.4
[0.9.3]: https://github.com/harbor-panel/Harbor-Panel/compare/v0.9.2...v0.9.3
[0.9.2]: https://github.com/harbor-panel/Harbor-Panel/compare/v0.9.1...v0.9.2
[0.9.1]: https://github.com/harbor-panel/Harbor-Panel/compare/v0.9.0...v0.9.1
[0.9.0]: https://github.com/harbor-panel/Harbor-Panel/compare/v0.8.1...v0.9.0
[0.8.1]: https://github.com/harbor-panel/Harbor-Panel/compare/v0.8.0...v0.8.1
[0.8.0]: https://github.com/harbor-panel/Harbor-Panel/compare/v0.7.4...v0.8.0
[0.7.4]: https://github.com/harbor-panel/Harbor-Panel/compare/v0.7.3...v0.7.4
[0.7.3]: https://github.com/harbor-panel/Harbor-Panel/compare/v0.7.2...v0.7.3
[0.7.2]: https://github.com/harbor-panel/Harbor-Panel/compare/v0.7.1...v0.7.2
[0.7.1]: https://github.com/harbor-panel/Harbor-Panel/compare/v0.7.0...v0.7.1
[0.7.0]: https://github.com/harbor-panel/Harbor-Panel/compare/v0.6.0...v0.7.0
[0.6.0]: https://github.com/harbor-panel/Harbor-Panel/compare/v0.5.0...v0.6.0
[0.5.0]: https://github.com/harbor-panel/Harbor-Panel/compare/v0.4.0...v0.5.0
[0.4.0]: https://github.com/harbor-panel/Harbor-Panel/compare/v0.3.0...v0.4.0
[0.3.0]: https://github.com/harbor-panel/Harbor-Panel/compare/v0.2.0...v0.3.0
[0.2.0]: https://github.com/harbor-panel/Harbor-Panel/releases/tag/v0.2.0
