# Development

## Monorepo layout

```text
apps/web/          Next.js 16 panel (App Router, Tailwind 4, shadcn/ui)
  app/             pages and components (user side and /admin)
  server/          tRPC routers, auth, daemon client, background jobs, Discord bot
daemon/            Go node daemon (Docker engine, console, files, SFTP, backups, Caddy proxy)
packages/api/      contracts: tRPC contract (zod), daemon OpenAPI, mock, template schema
packages/db/       Drizzle schema and migrations (PostgreSQL 16)
templates/         game and web templates (YAML), format in templates/SCHEMA.md
deploy/            docker-compose, Caddy build, systemd unit, install script
tests/             integration, multi-node and browser (Playwright) tests
```

## Toolchain

Node 22, pnpm, Go 1.26 or newer, TypeScript 5.9 and Docker (for the database tests and the Docker-backed daemon tests).
Next.js 16 differs from older versions (for example `middleware.ts` is now `proxy.ts`); see `apps/web/AGENTS.md`.

For step-by-step setup of the toolchain on Ubuntu or Windows, see [building.md](building.md).

## Running it locally

```bash
pnpm install
make dev            # panel on :3000 against the in-memory mock, no daemon or database needed
```

The mock implements the complete tRPC contract with sample data. Pick a role with
`MOCK_ROLE=admin|user|pending|anonymous`.

## Checks

```bash
make check          # what CI runs
```

`make check` runs `pnpm install`, the OpenAPI lint, typecheck and tests for all TypeScript packages, `gofmt`, `go vet`, `go build`, `go test`
for the daemon, a migration run on an empty PostgreSQL and the sandbox tests of `deploy/upgrade.sh` and `deploy/uninstall.sh`. Other useful commands:

```bash
pnpm --filter @panel/api gen         # regenerate TS types after editing openapi.yaml
pnpm --filter @panel/db generate     # new migration after editing schema.ts
deploy/test.sh                       # shellcheck, compose validation, template smoke tests
deploy/test/mail-stack.sh            # mail stack end to end (own Postgres, test labels, random ports)
make e2e                             # browser tests: real panel + daemon + Docker
make integration                     # real panel + daemon + Docker, API level
make audit                           # govulncheck (daemon) and pnpm audit (panel), needs internet
```

### CI

| Workflow | When | What |
|---|---|---|
| `check.yml` | every push and pull request | `make check` as root; job `audit`: `make audit` (govulncheck, `pnpm audit --prod --audit-level high`) |
| `e2e.yml` | pull requests, pushes to `main`, nightly, by hand | `make e2e` (Playwright against a real panel and daemon). PRs and `main` skip phpMyAdmin (`E2E_PMA=0`, no image build); nightly runs everything. Browsers are cached per Playwright version; on a failure traces, screenshots, the HTML report and the panel/daemon logs are uploaded as an artifact. 60 minute limit |
| `release.yml` | a new version in `VERSION.md` on `main` | release, images, daemon binaries, SBOMs, Trivy, signatures (see below) |
| `php-images.yml` | changes in `deploy/images/php/`, weekly | the PHP images of the web templates, with Trivy, SBOMs and signatures |

The e2e suite needs nothing a GitHub runner lacks: it runs as root through `sudo` (like the daemon in production), Docker is
there, the egress filter of the daemon is off on `.test` domains (it never touches the runner's firewall) and no spec uses
systemd. Specs that need the internet for a third party (Modrinth, GeyserMC downloads) skip themselves with a reason instead of
failing. The test login (`PANEL_INSECURE_TEST_LOGIN=1`) is only set by `tests/lib/env.sh`, and the panel refuses it on anything
but a `.test` domain.

Vulnerability exceptions are explicit and reviewed in a pull request: `.trivyignore` for the images (each with `exp:<date>`
and a reason) and `auditConfig.ignoreGhsas` in `pnpm-workspace.yaml` for npm. Dependabot (`.github/dependabot.yml`) proposes
grouped weekly updates for Go, npm, Docker base images and GitHub Actions. Third-party actions in the release path are pinned to
a commit SHA.

## Verifying a release

Every release is built and signed by `.github/workflows/release.yml` on `main`, with cosign **keyless** signing: GitHub Actions
gets a short-lived certificate from Sigstore for the identity
`https://github.com/St3v3-B/Harbor-Panel/.github/workflows/release.yml@refs/heads/main` (issuer
`https://token.actions.githubusercontent.com`), and every signature is recorded in the public transparency log (Rekor). There
is no long-lived key to steal; a signature can only come from that workflow file on `main`. Releases up to 0.8.x were built
before the rename (see [Rename to Harbor Panel](#rename-to-harbor-panel)) and carry the identity
`https://github.com/St3v3-B/BSSG-Panel/.github/workflows/release.yml@refs/heads/main`; `install.sh` accepts that identity
only for those releases (`release_signer_identities` in `deploy/rebrand-migrate.sh`).

What a release contains:

| Asset / object | Signed how |
|---|---|
| `panel-daemon-linux-amd64`, `panel-daemon-linux-arm64` | `cosign sign-blob`, bundle `<file>.sigstore.json` |
| `IMAGES` | one line per image: `<name> ghcr.io/st3v3-b/harbor-panel-<name>@sha256:<digest>` (the multi-arch manifest list) |
| `sbom-<image>-<arch>.spdx.json`, `sbom-panel-daemon.spdx.json` | SPDX-JSON from syft |
| `SHA256SUMS` | checksums of all of the above; `cosign sign-blob`, bundle `SHA256SUMS.sigstore.json` |
| `ghcr.io/st3v3-b/harbor-panel-<name>:<version>` | `cosign sign --recursive` on the digest (manifest list and each platform); the SBOM of each platform as a signed `spdxjson` attestation |

Before publishing, every image is scanned with Trivy: the report goes to GitHub code scanning (Security tab) and a CRITICAL
vulnerability with an available fix stops the release (exceptions in `.trivyignore`). `SHA256SUMS` and its signature are
uploaded last, so a release is only complete, and only offered as an update by the panel, when everything above exists.

**What `install.sh` checks** (release route): it downloads `SHA256SUMS` and `SHA256SUMS.sigstore.json`, verifies the
signature with the identity above using a pinned cosign (`COSIGN_VERSION` and checksums in `install.sh`), checks the daemon
binary and `IMAGES` against `SHA256SUMS`, and after `docker compose pull` compares the digest of every pulled image with
`IMAGES` (a registry mirror that copied the images by digest passes too). One signature covers everything, and the images
are checked by content address, so a tag that was moved in the registry is caught. `PANEL_VERIFY` decides what a failed check
does (`require`, `warn`, `off`, see [installation.md](installation.md#prebuilt-images)); the defaults are `require` for the
daemon, because it runs as root with the Docker socket, and `warn` for the images, because building them locally from the
checkout is always possible and safe, and a registry hiccup should not break an unattended update. In both cases an
unverified artifact is never used. The panel only offers an update when the release has `SHA256SUMS` **and**
`SHA256SUMS.sigstore.json` (`apps/web/server/updates.ts`).

**By hand** (cosign 2.4 or newer):

```bash
V=0.9.0
ID=https://github.com/St3v3-B/Harbor-Panel/.github/workflows/release.yml@refs/heads/main   # up to 0.8.x: .../St3v3-B/BSSG-Panel/...
ISS=https://token.actions.githubusercontent.com
gh release download "v$V" -R St3v3-B/Harbor-Panel -D "harbor-$V" && cd "harbor-$V"

# 1. SHA256SUMS comes from the release workflow, and the files match it
cosign verify-blob --bundle SHA256SUMS.sigstore.json --certificate-identity "$ID" --certificate-oidc-issuer "$ISS" SHA256SUMS
sha256sum -c SHA256SUMS

# 2. a daemon binary on its own
cosign verify-blob --bundle panel-daemon-linux-amd64.sigstore.json --certificate-identity "$ID" \
  --certificate-oidc-issuer "$ISS" panel-daemon-linux-amd64

# 3. an image: signature, and the digest is the one in the signed IMAGES
cosign verify --certificate-identity "$ID" --certificate-oidc-issuer "$ISS" "ghcr.io/st3v3-b/harbor-panel-web:$V"
docker buildx imagetools inspect "ghcr.io/st3v3-b/harbor-panel-web:$V" --format '{{json .Manifest}}' | jq -r .digest
grep '^web ' IMAGES

# 4. the SBOM attestation of one platform
d=$(docker buildx imagetools inspect "ghcr.io/st3v3-b/harbor-panel-web:$V" --raw | jq -r '.manifests[] | select(.platform.architecture=="amd64") | .digest')
cosign verify-attestation --type spdxjson --certificate-identity "$ID" --certificate-oidc-issuer "$ISS" \
  "ghcr.io/st3v3-b/harbor-panel-web@$d" | jq -r .payload | base64 -d | jq '.predicate.packages | length'
```

The PHP images of the web templates (`ghcr.io/st3v3-b/harbor-php:<version>`) are signed the same way by `php-images.yml`:
use `--certificate-identity https://github.com/St3v3-B/Harbor-Panel/.github/workflows/php-images.yml@refs/heads/main`.

`deploy/test-prebuilt.sh` (part of `make check`) tests the checks with a test key instead of keyless signing: a good
release, a tampered `SHA256SUMS`, a missing signature, a different key, a signed checksum mismatch, wrong image digests and
the cosign download itself, each with `require`, `warn` and `off`.

### Query performance

The test PostgreSQL runs with `pg_stat_statements`. To see which queries the whole suite spends its time on:

```bash
PANEL_PGSS_OUT=/tmp/pgss.jsonl pnpm --filter @panel/web test
node scripts/pgss-report.mjs /tmp/pgss.jsonl 20       # highest total time, highest mean, most calls
```

For realistic volumes (300 servers, 100k activity rows by default, ~850k stats rows, 50k play sessions) there is a seeded benchmark that times the
heavy list procedures and prints `EXPLAIN (ANALYZE)` of the activity queries and the foreign keys without an index:

```bash
PANEL_DB_BENCH=1 PANEL_DB_BENCH_OUT=/tmp/db-bench.txt pnpm --filter @panel/web exec vitest run server/perf-db.test.ts
PANEL_DB_BENCH_ACTIVITY=1000000 ...                   # same with a million activity rows
```

## Contracts first

The interfaces between components were written before the implementations:

| Contract | File |
|---|---|
| tRPC procedures, zod in/out, access level | `packages/api/trpc-contract.ts`, `schemas.ts` |
| Daemon API and websocket protocol | `packages/api/openapi.yaml` |
| Daemon to panel API | `packages/api/panel-remote.yaml` |
| Template format | `templates/SCHEMA.md`, `packages/api/template-schema.ts` |
| Data model | `packages/db/schema.ts` |
| Caddy integration | `daemon/proxy/router.go` |
| Environment | `deploy/panel.env.example` |

Access levels (`public`, `pending`, `user`, `admin`) are declared per procedure and enforced centrally in the router builder.
Change a contract deliberately and in its own commit.

## Testing safely

Tests never touch a real installation. Every Docker object they create carries `panel.test=true` and a unique run label, they use random free ports and
temporary directories, and they clean up only their own objects. Use `panel.test` and `node1.test` as domains; never hardcode a real one.

## How it was built

Most of the code was written by Claude Code agents working in parallel, each in its own git worktree and branch (daemon, panel API, panel UI, web hosting, templates and
ops, and later feature agents). An orchestrating session wrote the contracts first, reviewed and merged green branches and ran the integration tests after
each merge. The rules those agents followed are in [`CLAUDE.md`](../CLAUDE.md) (in Dutch), the original design is in [`ontwerp.md`](ontwerp.md) (internal, Dutch)
and a security review is in [`security-review.md`](security-review.md). Humans review and decide; contributions from humans are just as welcome.

## Rename to Harbor Panel

Up to 0.8.x the project was called BSSG Panel (repository `St3v3-B/BSSG-Panel`, images `ghcr.io/st3v3-b/bssg-panel-<name>`
and `ghcr.io/st3v3-b/bssg-php`). From 0.9.0 it is Harbor Panel: repository `St3v3-B/Harbor-Panel`, images
`ghcr.io/st3v3-b/harbor-panel-<name>` and `ghcr.io/st3v3-b/harbor-php`, release identity
`https://github.com/St3v3-B/Harbor-Panel/.github/workflows/release.yml@refs/heads/main`. GitHub redirects the old repository
URLs (git, web, API and `raw.githubusercontent.com`), but nothing relies on that alone:

| What | Old installs (0.8.x) | How it moves over |
|---|---|---|
| Release signature | signed by BSSG-Panel | `install.sh` tries the exact identities of `release_signer_identities <version>`: Harbor-Panel always, BSSG-Panel only for releases up to 0.8.x. Never a wildcard on owner, repository, workflow or branch. `release.yml` refuses to run while the repository is still called BSSG-Panel. |
| Images in `panel.env` | `PANEL_IMAGE_PREFIX=ghcr.io/st3v3-b/bssg-panel-`, `PANEL_IMAGE_TAG=0.8.x` | `install.sh` writes both from the release it installs (`<PANEL_IMAGE_REGISTRY>/harbor-panel-`). `rebrand-migrate.sh` also rewrites exactly the old default prefix (not a custom one, and not while the tag is still a 0.8.x release, whose images only exist under the old name). Until 1.0 `release.yml` also tags every release under the old names (same digest) and `php-images.yml` publishes `bssg-php` next to `harbor-php`. |
| Git remote of the checkout | `origin https://github.com/St3v3-B/BSSG-Panel.git` | `install.sh`, `upgrade.sh` and `get.sh` set it to the new URL, only when it is exactly the old one (https with or without `.git`, or `git@github.com:`); a fork or mirror stays. |
| Update check (Admin > Updates) | asks `api.github.com/repos/<owner/name from origin>` | 0.8.0 asks the old name until its first update; GitHub answers with a redirect, which `fetch` follows. After the update the remote, and so the API path, is the new name. |
| Checkout directory | `/opt/bssg-panel` (get.sh) | stays where it is: `PANEL_REPO_DIR` in `panel.env` points to it, and `get.sh` uses `/opt/bssg-panel` when it exists and `/opt/harbor-panel` does not. New installs use `/opt/harbor-panel`. |
| Panel name, MOTD text | `Panel` / `BSSG Panel`, "Hosted on BSSG Panel" | once at the first start (`rebrand_harbor` in `settings`): exactly the old default becomes the new one; a name or text the admin chose stays. |
| Remote nodes | daemon from the panel, Caddy `bssg-panel-caddy:0.8.x` | the daemon updates itself from the panel (`/join/daemon/<arch>`, no GitHub involved); `join.sh` writes the new Caddy image name the next time it runs. The old Caddy image keeps working until then. |

**The first update from 0.8.0 to 0.9.0**, in-app (Admin > Updates) or with `deploy/upgrade.sh`: the panel asks the GitHub API
under the old name (redirected) whether `v0.9.0` has `SHA256SUMS` and its signature; the daemon starts the *old* `upgrade.sh`
of the 0.8.0 checkout, which fetches from the old URL (redirected) and moves the checkout to the 0.9.0 release commit. From
there everything is new code: the new `install.sh` sets the remote to the new URL, verifies the release with the Harbor-Panel
identity, pulls `harbor-panel-<name>:0.9.0`, compares the digests with `IMAGES` and writes the new prefix and tag to
`panel.env`. A failed health check rolls back to 0.8.0 with the old `install.sh` (old names, old identity: those releases
and images stay where they are). `curl …/get.sh | sudo bash` on an installed panel takes the same route (it starts
`upgrade.sh` in the checkout of `PANEL_REPO_DIR`).

**Order for the maintainer**: merge the rename to `main` first (no `VERSION.md` change, so no release); then rename the
repository on GitHub (`St3v3-B/BSSG-Panel` to `St3v3-B/Harbor-Panel`); then make the new GHCR packages public once they exist
(`harbor-php` after the first `php-images.yml` run, `harbor-panel-*` after the first release); then raise `VERSION.md` to
0.9.0, which releases from the renamed repository and therefore signs with the new identity; then update installations.
Remove the legacy image step in `release.yml` and `php-images.yml`, `LEGACY_*` in `deploy/rebrand-migrate.sh` and this
table after 1.0.

### Why "panel" is still used internally

The rename changes what people see and where things come from, not the names an installation is built on. These stay, on
purpose, because existing installations, backups, remote nodes and customers' DNS depend on them:

- Docker labels (`panel.managed`, `panel.instance`, `panel.role`, `panel.server_uuid`, `panel.test`), container names
  (`panel-web`, `panel-mariadb`, `panel-pdns`, `panel-<uuid>`, …), networks and volumes;
- paths (`/etc/panel`, `/var/lib/panel`, `/run/panel`), the systemd unit and binary `panel-daemon`;
- environment variables (`PANEL_*`, `NODE_*`, `DAEMON_*`, …), the session cookie `panel_session`, `localStorage` keys
  (`panel.*`, `panel_accent`, `panel_theme`), the database, its tables and settings keys;
- package names (`@panel/*`, Go module `panel/daemon`): internal only;
- wire values that older daemons and other systems still send or expect: the TXT record `_bssg-verify.<domain>` with value
  `bssg-verify=<token>` (customers already have it in their DNS), `server_icon: bssg` in the daemon API, the backup manifest
  kind `bssg-panel-backup` and the Grafana dashboard uid `bssg-panel` (imported dashboards keep working).

