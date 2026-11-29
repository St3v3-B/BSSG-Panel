# Changelog

All notable changes to this project are documented in this file. The format is based on
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project follows
[Semantic Versioning](https://semver.org/spec/v2.0.0.html); the version lives in [`VERSION.md`](VERSION.md).

## [Unreleased]

## [0.3.0] - 2026-11-29

### Added

- **Backup locations SFTP, FTP(S) and SMB** next to S3: full backups go to a remote server or a NAS share (SFTP with a recorded host key), with tests, downloads and deletions through the daemon. Incremental backups stay on S3.

### Changed

- **Releases**: the update target and the GitHub tag are the commit on `main` itself that raised `VERSION.md` (for a merged branch: the
  merge), so a release contains everything merged before it.

## [0.2.0] - 2026-11-29

### Added

- **Versions**: the version lives in `VERSION.md`. Panels only offer an update when that number goes up, and install exactly the release commit; plain pushes are no longer updates. Every new version is tagged and released on GitHub.
- **One-command install**: `curl -fsSL https://raw.githubusercontent.com/St3v3-B/BSSG-Panel/main/get.sh | sudo bash` installs Docker when needed, clones the repo and runs the installer (or upgrades an existing install).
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

[Unreleased]: https://github.com/St3v3-B/BSSG-Panel/compare/v0.3.0...HEAD
[0.3.0]: https://github.com/St3v3-B/BSSG-Panel/compare/v0.2.0...v0.3.0
[0.2.0]: https://github.com/St3v3-B/BSSG-Panel/releases/tag/v0.2.0
