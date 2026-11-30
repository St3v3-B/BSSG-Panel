#!/usr/bin/env bash
# Installeert het panel op deze machine vanuit een checkout van de repo.
#
#   sudo deploy/install.sh                      # interactief
#   sudo PANEL_DOMAIN=... deploy/install.sh --non-interactive
#   deploy/install.sh --dry-run [--root DIR]    # schrijft alleen naar DIR (standaard mktemp)
#
# Remote node (daemon + Caddy + eigen MariaDB, geen panel/Postgres/Redis):
#   sudo PANEL_URL=https://panel.example.com NODE_DOMAIN=node2.example.com NODE_TOKEN=... \
#     ACME_EMAIL=admin@example.com deploy/install.sh --node-only --non-interactive
#   (of met flags: --panel-url --node-domain --node-token --acme-email --daemon-port --sftp-port)
#
# Stappen: checking requirements, /etc/panel/panel.env schrijven (bestaande waarden blijven,
# sleutels worden één keer generated, chmod 600), daemon bouwen en installeren
# (/usr/local/bin/panel-daemon), systemd-unit installeren en (her)starten, en
# `docker compose up -d --build`. Opnieuw draaien is veilig.
#
# Waarden: bij --non-interactive uit omgevingsvariabelen met dezelfde naam als in
# panel.env (een gezette variabele wint van de bestaande waarde); anders vraagt het script,
# met de bestaande waarde als standaard.
#
# Kant-en-klaar (release) of zelf bouwen: staat de checkout precies op een release (tag v<versie uit VERSION.md>
# wijst naar HEAD, geen lokale wijzigingen aan getrackte bestanden) en is PANEL_PREBUILT niet 0, dan haalt het script
# de images <PANEL_IMAGE_REGISTRY>/harbor-panel-<naam>:<versie> (docker compose pull, daarna up --no-build) en de
# daemon-binary van de GitHub-release (gecontroleerd met SHA256SUMS, waarvan de cosign-handtekening van de
# release-workflow wordt geverifieerd; de images tegen de ondertekende digests in IMAGES, zie PANEL_VERIFY). Mislukt een
# download of pull, dan valt alleen dat onderdeel terug op zelf bouwen (met een waarschuwing). Anders: alles lokaal bouwen zoals voorheen. --dry-run toont de
# gekozen route. Alleen voor tests: PANEL_RELEASE_BASE_URL (in plaats van de GitHub-downloads) en, alleen bij
# --dry-run, PANEL_TEST_PULL_FAIL=1 (doet alsof de pull mislukt), PANEL_VERIFY_TEST_KEY (cosign-sleutel in plaats van
# keyless) en PANEL_TEST_IMAGE_DIGESTS (digests van de "gepullde" images).
#
# Voortgang (deploy/lib/progress.sh): genummerde stappen (volledig panel 8, --node-only 7, --node-only --dns-only 5; via
# get.sh lopen de nummers door), een statusregel bij lange stappen (daemon, images, opstarten, health check) en alle ruwe
# uitvoer in HARBOR_INSTALL_LOG (standaard /var/log/harbor-panel-install.log; --dry-run: <root>/var/log/...). Bij een fout
# de laatste regels van het log; Ctrl+C ruimt tijdelijke bestanden op en zegt bij welke stap het stopte.
set -euo pipefail

REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
DEPLOY="$REPO/deploy"
EXAMPLE="$DEPLOY/panel.env.example"
UNIT_SRC="$DEPLOY/systemd/panel-daemon.service"
COMPOSE_FILE="$DEPLOY/docker-compose.yml"
# shellcheck source=/deploy/lib/progress.sh
source "$DEPLOY/lib/progress.sh"

DRY_RUN=0
NON_INTERACTIVE=0
ROOT=""
DAEMON_BIN_SRC="${PANEL_DAEMON_BIN:-}"
# Image settings for compose are chosen by this script (choose_route), never taken from the environment.
unset PANEL_IMAGE_PREFIX PANEL_IMAGE_TAG
SKIP_START=0
NODE_ONLY=0
DNS_ONLY=0
SET_EMERGENCY=0
DISABLE_EMERGENCY=0
RESET_SETUP_CODE=0
DAEMON_TO=""

# Herstelroute (disaster recovery): `install.sh --restore <locatie> [opties van panel-restore.sh]` zet een panelbackup
# terug op deze machine (get.sh --restore komt hier ook langs). Zie deploy/panel-restore.sh en docs/disaster-recovery.md.
for a in "$@"; do
  case "$a" in
    --restore|--restore=*)
      args=()
      while [ $# -gt 0 ]; do
        case "$1" in
          --restore) args+=(--from "${2:?--restore needs a path or URL}"); shift ;;
          --restore=*) args+=(--from "${1#--restore=}") ;;
          *) args+=("$1") ;;
        esac
        shift
      done
      exec "$DEPLOY/panel-restore.sh" "${args[@]}"
      ;;
  esac
done

usage() {
  cat <<'EOF'
Usage: install.sh [options]
  --non-interactive   no prompts; values from the environment (PANEL_DOMAIN, NODE_DOMAIN, ...)
  --dry-run           change nothing on the system: write to --root (default a
                      temporary directory), print docker/systemctl commands instead of running them
  --root DIR          (only with --dry-run) target directory instead of /
  --daemon-bin PATH   use a prebuilt panel-daemon instead of building with Go
                      (wins over the download of a release; see PANEL_PREBUILT)
  --no-start          do not (re)start the unit and compose
  --set-emergency-password
                      set the password + TOTP of the emergency account (for when Discord is down) in the
                      running panel container; prints a QR code once. Changes nothing else.
  --disable-emergency turn the emergency account off (password and TOTP removed, account blocked, sessions
                      ended) in the running panel container. Changes nothing else.
  --daemon-to PATH    only get the panel-daemon of this checkout (release download or build) and write it to PATH;
                      changes nothing else (deploy/panel-restore.sh uses this on a new machine)
  --restore LOCATION  restore a panel backup on this machine instead of a new installation (all other options go to
                      deploy/panel-restore.sh, e.g. --key-file, --force); see docs/disaster-recovery.md
  --reset-setup-code  print a new setup code for the installation wizard (https://$PANEL_DOMAIN/setup); only while
                      the wizard is not finished. Changes nothing else.
  --node-only         install a remote node only: daemon + systemd unit + Caddy + its own MariaDB (docker-compose.node.yml).
                      Needs PANEL_URL, NODE_DOMAIN, NODE_TOKEN, ACME_EMAIL (environment or the flags below)
  --panel-url URL, --node-domain HOST, --node-token TOKEN, --acme-email MAIL, --daemon-port N,
  --sftp-port N       same as the environment variables of the same name
  --dns-secondary     (--node-only) also run a secondary nameserver on this node (Knot DNS, port 53 UDP/TCP): the daemon
                      enrolls the node with the panel, which creates its TSIG key; zones come from the primary on the
                      panel machine. Can also be switched on later: Admin > Nodes > node > DNS
  --dns-only          (--node-only) a machine that is only a DNS server: the daemon (NODE_ROLE=dns) and Knot DNS, no Caddy,
                      MariaDB, relay/NPM or SFTP for servers. The panel never places servers on it. The daemon serves https on
                      DAEMON_TLS_PORT (default 8443). Run install.sh --node-only again without --dns-only to make it a full node
  --ipv6 ADDR         (--node-only) public IPv6 address of this node (NODE_PUBLIC_IPV6, for its NS record)
  --http-mode M       HTTP_MODE: direct (Caddy on ports 80/443) or npm (behind Nginx Proxy Manager: Caddy HTTP-only on
                      NPM_CADDY_ADDR; set NPM itself in the panel, Admin > Nodes); with --node-only also relay
  --npm-url URL, --npm-email MAIL, --npm-password PW
                      (panel machine, --http-mode npm) first NPM login for the panel, so it can create its own proxy
                      hosts before anyone can log in; imported once into Admin > Nodes (NPM_URL/NPM_EMAIL/NPM_PASSWORD)
  -h, --help          this help
Prebuilt: on a checkout that is exactly a release (tag v<VERSION.md> on HEAD, no local changes) the images
  (PANEL_IMAGE_REGISTRY, default ghcr.io/harbor-panel; releases up to 0.9.1 come from ghcr.io/st3v3-b) and the daemon
  of that release are downloaded instead of built;
  whatever fails is built locally. PANEL_PREBUILT=0 always builds. --dry-run prints the chosen route.
  Signatures (cosign, keyless): PANEL_VERIFY=require|warn|off; empty = require for the daemon (a failed check stops),
  warn for the images (a failed check builds them locally). Unverified release artifacts are never used, except with off.
EOF
}

while [ $# -gt 0 ]; do
  case "$1" in
    --non-interactive) NON_INTERACTIVE=1 ;;
    --dry-run) DRY_RUN=1 ;;
    --root) ROOT="${2:?--root needs a directory}"; shift ;;
    --root=*) ROOT="${1#--root=}" ;;
    --daemon-bin) DAEMON_BIN_SRC="${2:?--daemon-bin needs a path}"; shift ;;
    --daemon-bin=*) DAEMON_BIN_SRC="${1#--daemon-bin=}" ;;
    --no-start) SKIP_START=1 ;;
    --node-only) NODE_ONLY=1 ;;
    --set-emergency-password) SET_EMERGENCY=1 ;;
    --disable-emergency) DISABLE_EMERGENCY=1 ;;
    --reset-setup-code) RESET_SETUP_CODE=1 ;;
    --daemon-to) DAEMON_TO="${2:?--daemon-to needs a path}"; shift ;;
    --panel-url) export PANEL_URL="${2:?--panel-url needs a value}"; shift ;;
    --node-domain) export NODE_DOMAIN="${2:?--node-domain needs a value}"; shift ;;
    --node-token) export NODE_TOKEN="${2:?--node-token needs a value}"; shift ;;
    --acme-email) export ACME_EMAIL="${2:?--acme-email needs a value}"; shift ;;
    --daemon-port) export DAEMON_PORT="${2:?--daemon-port needs a value}"; shift ;;
    --sftp-port) export SFTP_PORT="${2:?--sftp-port needs a value}"; shift ;;
    --dns-secondary) export DNS_SECONDARY=1 ;;
    --dns-only) DNS_ONLY=1 ;;
    --ipv6) export NODE_PUBLIC_IPV6="${2:?--ipv6 needs an address}"; shift ;;
    --http-mode) export HTTP_MODE="${2:?--http-mode needs direct, relay or npm}"; shift ;;
    --npm-url) export NPM_URL="${2:?--npm-url needs a URL}"; shift ;;
    --npm-email) export NPM_EMAIL="${2:?--npm-email needs a value}"; shift ;;
    --npm-password) export NPM_PASSWORD="${2:?--npm-password needs a value}"; shift ;;
    -h|--help) usage; exit 0 ;;
    *) echo "unknown option: $1" >&2; usage >&2; exit 2 ;;
  esac
  shift
done

[ "$NODE_ONLY" = 1 ] && COMPOSE_FILE="$DEPLOY/docker-compose.node.yml"
if [ "$DNS_ONLY" = 1 ]; then
  [ "$NODE_ONLY" = 1 ] || { echo "error: --dns-only needs --node-only" >&2; exit 2; }
  export DNS_SECONDARY=1
fi

log()  { pg_say "$*"; }
warn() { pg_warn "$*"; }
die()  { pg_die "$*"; }

if [ "$DRY_RUN" = 1 ]; then
  [ -n "$ROOT" ] || ROOT="$(mktemp -d -t panel-install-XXXXXX)"
  mkdir -p "$ROOT"
  ROOT="$(cd "$ROOT" && pwd)"
elif [ -n "$ROOT" ]; then
  die "--root can only be used together with --dry-run"
fi

ENV_FILE="$ROOT/etc/panel/panel.env"
INSTALL_LOG="${HARBOR_INSTALL_LOG:-$ROOT/var/log/harbor-panel-install.log}"
PG_ABORT_HINT="Running the installer again is safe: it keeps panel.env and continues where it can."
UNIT_DST="$ROOT/etc/systemd/system/panel-daemon.service"
BIN_DST="$ROOT/usr/local/bin/panel-daemon"

# Voert een systeemcommando uit, of print het in dry-run.
run() {
  if [ "$DRY_RUN" = 1 ]; then
    printf '[dry-run]'; printf ' %q' "$@"; printf '\n'
  else
    "$@"
  fi
}

# Git-versie van deze checkout: in de panel-image (build args) en in de daemon (ldflags).
export_version() {
  PANEL_COMMIT="$(git -C "$REPO" -c safe.directory="$REPO" rev-parse HEAD 2>/dev/null || echo unknown)"
  PANEL_COMMIT_DATE="$(git -C "$REPO" -c safe.directory="$REPO" log -1 --format=%cI 2>/dev/null || true)"
  PANEL_COMMIT_MESSAGE="$(git -C "$REPO" -c safe.directory="$REPO" log -1 --format=%s 2>/dev/null | head -c 200 || true)"
  PANEL_COMMIT_NUMBER="$(git -C "$REPO" -c safe.directory="$REPO" rev-list --count HEAD 2>/dev/null || true)"
  # Versie: de eerste regel van VERSION.md met alleen MAJOR.MINOR.PATCH (Admin > Settings > Updates).
  PANEL_VERSION="$(sed -n 's/^[[:space:]]*v\{0,1\}\([0-9]\{1,\}\.[0-9]\{1,\}\.[0-9]\{1,\}\)[[:space:]]*$/\1/p' "$REPO/VERSION.md" 2>/dev/null | head -1 || true)"
  # Label naast de versie (bv. "beta"): de eerste regel van STAGE die geen commentaar is; leeg = geen label.
  PANEL_STAGE="$(sed -n 's/^[[:space:]]*\([a-z][a-z0-9.-]\{0,15\}\)[[:space:]]*$/\1/p' "$REPO/STAGE" 2>/dev/null | head -1 || true)"
  export PANEL_COMMIT PANEL_COMMIT_DATE PANEL_COMMIT_MESSAGE PANEL_COMMIT_NUMBER PANEL_VERSION PANEL_STAGE
}
export_version

# Rename to Harbor Panel and move to the harbor-panel organisation (deploy/rebrand-migrate.sh): signer identities, image
# registry and download URL per release, and the git remote of this checkout goes to the new repository URL when it is
# exactly an old one (the organisation's only once that repository answers; dry-run: only printed). Also reached on the
# first update from an older release, where the old upgrade.sh moves the checkout and then runs this (new) install.sh.
# shellcheck source=/deploy/rebrand-migrate.sh
source "$DEPLOY/rebrand-migrate.sh"
if [ "$DRY_RUN" = 1 ]; then rebrand_migrate_remote "$REPO" 1 || true
else rebrand_migrate_remote "$REPO" 0 || warn "could not update the git remote of $REPO to github.com/$HARBOR_GITHUB_REPO (GitHub redirects the old URL)"; fi

# ---------------------------------------------------------------- prebuilt release or local build
# Per release (release_download_base): up to 0.9.1 St3v3-B/Harbor-Panel (GitHub redirects it after the transfer), later
# harbor-panel/Harbor-Panel. Set again by choose_route for the release it picks.
RELEASE_BASE_URL="${PANEL_RELEASE_BASE_URL:-$(release_download_base "$PANEL_VERSION")}"
ROUTE=build      # build | prebuilt
ROUTE_WHY=""     # why build (for the log)
RELEASE=""       # version of the prebuilt release
IMAGE_PREFIX=""  # <registry>/harbor-panel-
IMAGE_REGISTRY="" # registry of the prebuilt release (release_image_registry: a default registry follows the release)
git_() { git -C "$REPO" -c safe.directory="$REPO" "$@"; }

# 0 when HEAD is exactly release v$PANEL_VERSION (tag v<version> points to HEAD, no local changes); otherwise prints why.
release_check() {
  local tag sha
  [ -n "$PANEL_VERSION" ] || { echo "no version in VERSION.md"; return 1; }
  [ "$PANEL_COMMIT" != unknown ] || { echo "not a git checkout"; return 1; }
  [ -z "$(git_ status --porcelain --untracked-files=no 2>/dev/null)" ] || { echo "the checkout has local changes"; return 1; }
  tag="v$PANEL_VERSION"
  sha="$(git_ rev-parse -q --verify "refs/tags/$tag^{commit}" 2>/dev/null || true)"
  if [ -z "$sha" ] && git_ remote get-url origin >/dev/null 2>&1; then
    # Tag not fetched (yet): ask origin, read-only and briefly. For an annotated tag the peeled (^{}) line wins.
    # git ls-remote has no --ipv4 (clone and fetch have): this one may go over IPv6 (docs/installation.md).
    sha="$(GIT_TERMINAL_PROMPT=0 timeout 20 git -C "$REPO" -c safe.directory="$REPO" ls-remote origin "refs/tags/$tag" "refs/tags/$tag^{}" 2>/dev/null \
      | awk '$2 ~ /\^\{\}$/ {p=$1} $2 !~ /\^\{\}$/ && t == "" {t=$1} END {print (p != "" ? p : t)}' || true)"
  fi
  [ -n "$sha" ] || { echo "no tag $tag (not a release)"; return 1; }
  [ "$sha" = "$PANEL_COMMIT" ] || { printf 'HEAD %.8s is not release %s (%.8s)\n' "$PANEL_COMMIT" "$tag" "$sha"; return 1; }
}

# Chooses the route once, after read_existing (PANEL_PREBUILT and PANEL_IMAGE_REGISTRY: environment > panel.env > example).
choose_route() {
  local pre reg err
  pre="${PANEL_PREBUILT:-${OLD[PANEL_PREBUILT]:-}}"
  reg="${PANEL_IMAGE_REGISTRY:-${OLD[PANEL_IMAGE_REGISTRY]:-$(example_default PANEL_IMAGE_REGISTRY)}}"
  err=$(validate PANEL_PREBUILT "$pre") || die "PANEL_PREBUILT: $err"
  err=$(validate PANEL_IMAGE_REGISTRY "$reg") || die "PANEL_IMAGE_REGISTRY: $err"
  choose_verify
  ROUTE=build
  if [ "$pre" = 0 ]; then ROUTE_WHY="PANEL_PREBUILT=0"
  elif ROUTE_WHY="$(release_check)"; then
    ROUTE=prebuilt RELEASE="$PANEL_VERSION"
    # ghcr.io/st3v3-b and ghcr.io/harbor-panel are both "the default": releases up to 0.9.1 exist only under st3v3-b,
    # later ones only under harbor-panel. A custom registry (mirror) stays.
    IMAGE_REGISTRY="$(release_image_registry "${reg%/}" "$RELEASE")" IMAGE_PREFIX="${IMAGE_REGISTRY%/}/harbor-panel-"
    RELEASE_BASE_URL="${PANEL_RELEASE_BASE_URL:-$(release_download_base "$RELEASE")}"
  fi
  if [ "$ROUTE" = prebuilt ] && [ "$PG_FANCY" = 1 ]; then
    # On a terminal one short line; the details in the log.
    local signed="signed"; [ "$VERIFY_DAEMON" = off ] && [ "$VERIFY_IMAGES" = off ] && signed="signatures not checked (PANEL_VERIFY=off)"
    log "Route: prebuilt release $RELEASE $PG_DOT $signed"
    pg_log "  route: prebuilt release $RELEASE (images ${IMAGE_PREFIX}<name>:$RELEASE, daemon from $RELEASE_BASE_URL/v$RELEASE)"
    pg_log "  signature check (PANEL_VERIFY): daemon $VERIFY_DAEMON, images $VERIFY_IMAGES"
  elif [ "$ROUTE" = prebuilt ]; then
    log "route: prebuilt release $RELEASE (images ${IMAGE_PREFIX}<name>:$RELEASE, daemon from $RELEASE_BASE_URL/v$RELEASE)"
    log "signature check (PANEL_VERIFY): daemon $VERIFY_DAEMON, images $VERIFY_IMAGES"
  else
    log "route: build locally ($ROUTE_WHY)"
  fi
}

# Image settings for compose in panel.env: empty = locally built panel-<name>:local.
apply_route() {
  if [ "$ROUTE" = prebuilt ]; then VAL[PANEL_IMAGE_PREFIX]="$IMAGE_PREFIX" VAL[PANEL_IMAGE_TAG]="$RELEASE" VAL[PANEL_IMAGE_REGISTRY]="$IMAGE_REGISTRY"
  else VAL[PANEL_IMAGE_PREFIX]="" VAL[PANEL_IMAGE_TAG]=""; fi
}

host_arch() { case "$(uname -m)" in x86_64|amd64) echo amd64 ;; aarch64|arm64) echo arm64 ;; *) return 1 ;; esac; }
sha256_of() { sha256sum "$1" | awk '{print $1}'; }

# ---------------------------------------------------------------- signatures (cosign, docs/development.md)
# The release workflow signs SHA256SUMS keyless (GitHub OIDC, Sigstore) as SHA256SUMS.sigstore.json. SHA256SUMS lists the
# daemon binaries and IMAGES (the digest of every image of the release), so one verified signature covers all of them.
# PANEL_VERIFY (environment > panel.env): require | warn | off for both; empty = require for the daemon, warn for the
# images. require: a failed check stops the installation; warn: the release artifact is not used, it is built locally with
# a warning; off: no signature check (the daemon is still checked against SHA256SUMS).
COSIGN_VERSION=v3.1.4
COSIGN_SHA256_AMD64=424e2c97d0b45fd7a6b608a87f090f35633f4c23ece5f092d48bba11aaf4bbfa
COSIGN_SHA256_ARM64=ade83b7aac62e131cacfe96d958948b2150cc9efec46a570a2649b8e27dedad2
COSIGN_BASE_URL="${PANEL_COSIGN_BASE_URL:-https://github.com/sigstore/cosign/releases/download}"
# Who may sign a release: release_signer_identities in rebrand-migrate.sh (exact identities of release.yml on main).
SIGNER_ISSUER="$RELEASE_SIGNER_ISSUER"
VERIFY_DAEMON=require
VERIFY_IMAGES=warn
COSIGN=""        # path of the cosign binary once found
COSIGN_WHY=""
REL_STATE=""     # "" (not checked yet) | ok | unsigned (only with PANEL_VERIFY=off) | unavailable | failed
REL_WHY=""       # why not ok
REL_SUMS=""      # content of SHA256SUMS (after the checks)
REL_IMAGES=""    # content of IMAGES when it matches SHA256SUMS
REL_IMAGES_WHY=""

# PANEL_VERIFY: environment > panel.env. Only for tests and only with --dry-run: PANEL_VERIFY_TEST_KEY (a cosign public
# key instead of the keyless identity of the release workflow).
choose_verify() {
  local v="${PANEL_VERIFY:-${OLD[PANEL_VERIFY]:-}}" err
  err=$(validate PANEL_VERIFY "$v") || die "PANEL_VERIFY: $err"
  if [ -n "$v" ]; then VERIFY_DAEMON="$v" VERIFY_IMAGES="$v"; fi
  if [ -n "${PANEL_VERIFY_TEST_KEY:-}" ] && [ "$DRY_RUN" = 0 ]; then die "PANEL_VERIFY_TEST_KEY is only for tests (--dry-run)"; fi
}

# Puts a usable cosign $COSIGN_VERSION in COSIGN: PANEL_COSIGN (an explicit binary, e.g. offline), else the cached copy in
# $DATA_DIR/tools or a cosign on PATH with exactly the pinned checksum, else a download of the pinned version (checked
# against the pinned checksum). Sets COSIGN_WHY on failure (main shell, not in $(...)).
get_cosign() {
  [ -n "$COSIGN" ] && return 0
  local arch want dir f tmp p got
  if [ -n "${PANEL_COSIGN:-}" ]; then
    [ -x "$PANEL_COSIGN" ] || { COSIGN_WHY="PANEL_COSIGN=$PANEL_COSIGN is not an executable file"; return 1; }
    COSIGN="$PANEL_COSIGN"; return 0
  fi
  arch="$(host_arch)" || { COSIGN_WHY="no cosign for $(uname -m)"; return 1; }
  if [ "$arch" = amd64 ]; then want="$COSIGN_SHA256_AMD64"; else want="$COSIGN_SHA256_ARM64"; fi
  dir="$ROOT${VAL[DATA_DIR]:-${OLD[DATA_DIR]:-/var/lib/panel}}/tools"
  f="$dir/cosign-$COSIGN_VERSION"
  if [ -f "$f" ] && [ "$(sha256_of "$f")" = "$want" ]; then COSIGN="$f"; return 0; fi
  p="$(command -v cosign 2>/dev/null || true)"
  if [ -n "$p" ] && [ "$(sha256_of "$p")" = "$want" ]; then COSIGN="$p"; return 0; fi
  if ! mkdir -p "$dir" || ! chmod 700 "$dir"; then COSIGN_WHY="cannot create $dir"; return 1; fi
  tmp="$(mktemp "$dir/.cosign.XXXXXX")"
  log "downloading cosign $COSIGN_VERSION ($COSIGN_BASE_URL, pinned checksum) to check the signatures"
  if ! "${PG_CURL[@]}" -fsSL -m 600 -o "$tmp" "$COSIGN_BASE_URL/$COSIGN_VERSION/cosign-linux-$arch" 2>/dev/null; then
    rm -f "$tmp"; COSIGN_WHY="could not download cosign $COSIGN_VERSION from $COSIGN_BASE_URL"; return 1
  fi
  got="$(sha256_of "$tmp")"
  [ "$got" = "$want" ] || { rm -f "$tmp"; COSIGN_WHY="checksum mismatch for cosign $COSIGN_VERSION (pinned: $want, downloaded: $got)"; return 1; }
  chmod 755 "$tmp"; mv -f "$tmp" "$f"; COSIGN="$f"
}

# Downloads and checks SHA256SUMS of release $RELEASE (once; results in REL_*). Must run in the main shell, not in $(...).
verify_release() {
  [ -n "$REL_STATE" ] && return 0
  local url="$RELEASE_BASE_URL/v$RELEASE" d want args=()
  command -v curl >/dev/null || { REL_STATE=unavailable REL_WHY="curl is missing"; return 0; }
  command -v sha256sum >/dev/null || { REL_STATE=unavailable REL_WHY="sha256sum is missing"; return 0; }
  d="$(mktemp -d -t panel-release-XXXXXX)"
  if ! "${PG_CURL[@]}" -fsSL -m 30 -o "$d/SHA256SUMS" "$url/SHA256SUMS" 2>/dev/null; then
    rm -rf "$d"; REL_STATE=unavailable REL_WHY="could not download $url/SHA256SUMS"; return 0
  fi
  if [ "$VERIFY_DAEMON" = off ] && [ "$VERIFY_IMAGES" = off ]; then
    REL_STATE=unsigned REL_WHY="PANEL_VERIFY=off"
  elif ! "${PG_CURL[@]}" -fsSL -m 30 -o "$d/SHA256SUMS.sigstore.json" "$url/SHA256SUMS.sigstore.json" 2>/dev/null; then
    REL_STATE=failed REL_WHY="release v$RELEASE has no signature ($url/SHA256SUMS.sigstore.json is missing)"
  elif ! get_cosign; then
    REL_STATE=failed REL_WHY="cannot check the signature: $COSIGN_WHY"
  else
    # Keyless: each allowed identity in turn (exact, see release_signer_identities: harbor-panel/Harbor-Panel, plus
    # St3v3-B/Harbor-Panel up to 0.9.1 and St3v3-B/BSSG-Panel up to 0.8.x); the first that verifies wins.
    local ids=() id signer=""
    if [ -n "${PANEL_VERIFY_TEST_KEY:-}" ]; then ids=(test-key)
    else mapfile -t ids < <(release_signer_identities "$RELEASE"); fi
    : > "$d/cosign.log"
    for id in "${ids[@]}"; do
      if [ "$id" = test-key ]; then args=(--key "$PANEL_VERIFY_TEST_KEY" --insecure-ignore-tlog=true)
      else args=(--certificate-identity "$id" --certificate-oidc-issuer "$SIGNER_ISSUER"); fi
      if "$COSIGN" verify-blob "${args[@]}" --bundle "$d/SHA256SUMS.sigstore.json" "$d/SHA256SUMS" >>"$d/cosign.log" 2>&1; then signer="$id"; break; fi
    done
    if [ -n "$signer" ]; then
      REL_STATE=ok
      if [ "$signer" = test-key ]; then log "signature of SHA256SUMS OK (test key)"
      else log "signature of SHA256SUMS OK (keyless, $signer)"; fi
    else
      REL_STATE=failed REL_WHY="the signature of SHA256SUMS of release v$RELEASE is not valid ($(grep -v '^WARNING' "$d/cosign.log" | tail -1))"
    fi
  fi
  REL_SUMS="$(cat "$d/SHA256SUMS")"
  # IMAGES: "<name> <registry>/harbor-panel-<name>@sha256:<digest>" per line, itself listed in SHA256SUMS.
  want="$(awk '$2 == "IMAGES" || $2 == "*IMAGES" {print $1; exit}' <<<"$REL_SUMS")"
  if ! [[ "$want" =~ ^[0-9a-f]{64}$ ]]; then REL_IMAGES_WHY="SHA256SUMS of release v$RELEASE lists no IMAGES"
  elif ! "${PG_CURL[@]}" -fsSL -m 30 -o "$d/IMAGES" "$url/IMAGES" 2>/dev/null; then REL_IMAGES_WHY="could not download $url/IMAGES"
  elif [ "$(sha256_of "$d/IMAGES")" != "$want" ]; then REL_IMAGES_WHY="IMAGES of release v$RELEASE does not match SHA256SUMS"
  else REL_IMAGES="$(cat "$d/IMAGES")"; fi
  rm -rf "$d"
}

# Downloads panel-daemon-linux-<arch> of release $RELEASE to $1 and checks it against SHA256SUMS (after verify_release).
# Prints why on failure; 1 = not available (build it), 2 = failed a check (PANEL_VERIFY decides).
download_daemon() {
  local dst="$1" arch url want got
  arch="$(host_arch)" || { echo "no prebuilt daemon for $(uname -m)"; return 1; }
  url="$RELEASE_BASE_URL/v$RELEASE"
  case "$REL_STATE" in
    unavailable) echo "$REL_WHY"; return 1 ;;
    failed) [ "$VERIFY_DAEMON" = off ] || { echo "$REL_WHY"; return 2; } ;;
  esac
  want="$(awk -v f="panel-daemon-linux-$arch" '$2 == f || $2 == "*" f {print $1; exit}' <<<"$REL_SUMS")"
  [[ "$want" =~ ^[0-9a-f]{64}$ ]] || { echo "no checksum for panel-daemon-linux-$arch in SHA256SUMS"; return 1; }
  "${PG_CURL[@]}" -fsSL -m 600 -o "$dst" "$url/panel-daemon-linux-$arch" 2>/dev/null || { echo "could not download $url/panel-daemon-linux-$arch"; return 1; }
  got="$(sha256_of "$dst")"
  if [ "$got" != "$want" ]; then
    : > "$dst"
    echo "checksum mismatch for panel-daemon-linux-$arch (SHA256SUMS: $want, downloaded: $got)"
    [ "$VERIFY_DAEMON" = off ] && return 1
    return 2
  fi
}

# Digest (sha256:...) under which image $1:$2 was pulled (RepoDigests); empty when unknown. Only for tests and only with
# --dry-run: PANEL_TEST_IMAGE_DIGESTS (a file with "<name> sha256:<digest>" lines) stands in for the pulled images.
local_digest() {
  local repo="$1" tag="$2" name="${1##*/}"
  name="${name#harbor-panel-}"; name="${name#bssg-panel-}" # bssg-panel-*: images of releases up to 0.8.x
  if [ "$DRY_RUN" = 1 ]; then
    [ -n "${PANEL_TEST_IMAGE_DIGESTS:-}" ] && awk -v n="$name" '$1 == n {print $2; exit}' "$PANEL_TEST_IMAGE_DIGESTS"
    return 0
  fi
  docker image inspect --format '{{range .RepoDigests}}{{println .}}{{end}}' "$repo:$tag" 2>/dev/null | sed -n "s|^$repo@||p" | head -1
}

# Checks the pulled images against the signed IMAGES of the release (after verify_release); prints why on failure.
# The digest is compared, not the registry: a mirror (PANEL_IMAGE_REGISTRY) that copied the images by digest also passes.
verify_images() {
  local svcs=() s want got
  [ "$VERIFY_IMAGES" = off ] && return 0
  [ "$REL_STATE" = ok ] || { echo "${REL_WHY:-SHA256SUMS of release v$RELEASE not checked}"; return 1; }
  [ -n "$REL_IMAGES" ] || { echo "$REL_IMAGES_WHY"; return 1; }
  read -ra svcs <<<"$(own_services | tr '\n' ' ')"
  for s in "${svcs[@]}"; do
    # Built here because its pull failed: nothing to compare (route_summary and the log say "built locally").
    [[ " ${LOCAL_SVCS[*]} " == *" $s "* ]] && continue
    [ "$s" = panel ] && s=web
    want="$(awk -v n="$s" '$1 == n {print $2; exit}' <<<"$REL_IMAGES")"; want="${want##*@}"
    [[ "$want" =~ ^sha256:[0-9a-f]{64}$ ]] || { echo "IMAGES of release v$RELEASE has no digest for $s"; return 1; }
    if [ "$DRY_RUN" = 1 ] && [ -z "${PANEL_TEST_IMAGE_DIGESTS:-}" ]; then continue; fi
    got="$(local_digest "$IMAGE_PREFIX$s" "$RELEASE")"
    [ "$got" = "$want" ] || { echo "image $IMAGE_PREFIX$s:$RELEASE has digest ${got:-unknown}, the release signed $want"; return 1; }
  done
  return 0
}

# Services with a build: section that run with the current profiles (only those are pulled; postgres, redis, mariadb and
# caddy:2 keep their normal compose behaviour).
own_services() {
  local profiles
  profiles=",$(compose_profiles "$(caddy_profile)"),"
  if [ "$NODE_ONLY" = 1 ]; then
    [[ "$profiles" == *,caddy,* ]] && echo caddy
  else
    echo panel phpmyadmin caddy
    [[ "$profiles" == *,mail,* ]] && echo postfix dovecot rspamd unbound
    [[ "$profiles" == *,mail-dav,* ]] && echo radicale
  fi
  return 0
}

# Pulls the prebuilt images one by one (a line with ✓ and the size per image; the raw output goes to the log), each with
# retries on network errors (pg_pull), and checks that they are really there (compose does not fail on every pull error
# of a service with build:). A service whose image cannot be pulled goes into LOCAL_SVCS (built here under the release
# name, see build_local) with its reason in LOCAL_WHY. 0 = at least one image pulled (or nothing to pull).
# Dry-run prints the pull; only for tests: PANEL_TEST_PULL_FAIL=1 (pretends every pull failed), PANEL_TEST_PULL=1 (runs the
# pulls through `docker` on PATH, a fake one).
LOCAL_SVCS=() LOCAL_WHY=()
pull_images() {
  local svcs=() s img pulled=0
  LOCAL_SVCS=() LOCAL_WHY=()
  read -ra svcs <<<"$(own_services | tr '\n' ' ')"
  [ "${#svcs[@]}" -gt 0 ] || return 0
  if [ "$DRY_RUN" = 1 ] && [ "${PANEL_TEST_PULL:-0}" != 1 ]; then
    printf '[dry-run] PANEL_IMAGE_PREFIX=%q PANEL_IMAGE_TAG=%q docker compose ... pull %s\n' "$IMAGE_PREFIX" "$RELEASE" "${svcs[*]}"
    if [ "${PANEL_TEST_PULL_FAIL:-0}" = 1 ]; then
      echo "[dry-run] PANEL_TEST_PULL_FAIL=1: pretending the pull failed"
      LOCAL_SVCS=("${svcs[@]}"); for s in "${svcs[@]}"; do LOCAL_WHY+=(network); done
      return 1
    fi
    return 0
  fi
  [ "$HARBOR_NET4" = 1 ] && log "Docker picks IPv4 or IPv6 for a pull itself; a pull that fails over IPv6 is tried again over IPv4"
  for s in "${svcs[@]}"; do
    img="$s"; [ "$s" = panel ] && img=web
    if pg_pull "harbor-panel-$img:$RELEASE" "$IMAGE_PREFIX$img:$RELEASE" compose pull --quiet "$s" \
       && docker image inspect "$IMAGE_PREFIX$img:$RELEASE" >/dev/null 2>&1; then
      pulled=1
    else
      [ -n "$PG_PULL_WHY" ] || { PG_PULL_WHY=missing; log "$IMAGE_PREFIX$img:$RELEASE is missing after the pull"; }
      LOCAL_SVCS+=("$s") LOCAL_WHY+=("$PG_PULL_WHY")
      ipv6_hint "harbor-panel-$img"
    fi
  done
  [ "$pulled" = 1 ]
}

# After a pull that failed over IPv6 every time: does IPv4 reach the registry? Then say so, with a tip.
registry_v4_ok() { # <host>
  case "${PANEL_TEST_V4_REACH:-}" in 1) return 0 ;; 0) return 1 ;; esac
  local code
  code="$(curl -4 -sS -m 5 -o /dev/null -w '%{http_code}' "https://$1/v2/" 2>/dev/null || true)"
  [ -n "$code" ] && [ "$code" != 000 ]
}
ipv6_hint() { # <image name>
  [ "$PG_PULL_WHY" = network ] && [ "$PG_PULL_V6" = 1 ] || return 0
  local host="${IMAGE_REGISTRY%%/*}"
  registry_v4_ok "$host" || return 0
  warn "every pull of $1 went over IPv6 (${PG_PULL_V6ADDR% }) and failed, while IPv4 reaches $host: the IPv6 route of this machine to the registry looks broken. Tip: check it with 'curl -6 -sI https://$host/v2/'; or turn IPv6 off for a moment (sysctl -w net.ipv6.conf.all.disable_ipv6=1), run the installer again and turn it back on (=0)."
}

# The reason of a pull that failed, for a warning: "network error", "not published for this release", ...
local_why_text() { # <kind ...>
  local k out="" seen=" "
  for k in "$@"; do [[ "$seen" == *" $k "* ]] && continue; seen+="$k "; out+="${out:+, }$(pg_pull_reason "$k")"; done
  printf '%s' "$out"
}

# Build route: the own images one by one, each with its status line (the raw build output goes to the log).
build_images() {
  local svcs=() s
  read -ra svcs <<<"$(own_services | tr '\n' ' ')"
  [ "${#svcs[@]}" -gt 0 ] || return 0
  if [ "$DRY_RUN" = 1 ]; then
    for s in "${svcs[@]}"; do printf '[dry-run] docker compose ... build %s\n' "$s"; done
    return 0
  fi
  log "building the images locally: this takes 5-15 minutes (less when they were built before)"
  for s in "${svcs[@]}"; do
    pg_run "building $s" compose build "$s" || die "docker compose build $s failed"
  done
}
# Prebuilt route, some pulls failed: only those images are built here, under the name of the release image (compose
# builds to the image: name), so `up --no-build` finds them. The pulled images are used as they are.
build_local() {
  local i s
  for i in "${!LOCAL_SVCS[@]}"; do
    s="${LOCAL_SVCS[$i]}"
    if [ "$DRY_RUN" = 1 ]; then printf '[dry-run] docker compose ... build %s (pull failed: %s)\n' "$s" "$(pg_pull_reason "${LOCAL_WHY[$i]}")"; continue; fi
    pg_run "building $s locally (pull failed: $(pg_pull_reason "${LOCAL_WHY[$i]}"))" compose build "$s" || die "docker compose build $s failed"
  done
}

# Images of the other services (postgres, redis, mariadb, ...): one line each, retried on network errors. A failed pull
# only warns; docker compose up tries again.
pull_other_images() {
  local own s others=()
  own=" $(own_services | tr '\n' ' ') "
  while IFS= read -r s; do
    [ -n "$s" ] && [[ "$own" != *" $s "* ]] && others+=("$s")
  done < <(compose config --services 2>/dev/null || true)
  [ "${#others[@]}" -gt 0 ] || return 0
  if [ "$DRY_RUN" = 1 ]; then printf '[dry-run] docker compose pull --quiet %s (the other images)\n' "${others[*]}"; return 0; fi
  for s in "${others[@]}"; do
    pg_pull "$s" "" compose pull --quiet "$s" || warn "could not pull the image of $s now ($(pg_pull_reason "$PG_PULL_WHY")); docker compose up tries again"
  done
}

# Pull or check failed for all images: back to locally built images (panel.env rewritten, so later compose calls agree).
# $1 = "pull" or the reason the check failed.
fallback_to_build() {
  if [ "${1:-}" = pull ]; then
    warn "could not pull the prebuilt images ${IMAGE_PREFIX}*:$RELEASE ($(local_why_text "${LOCAL_WHY[@]}")): building them locally instead"
    ROUTE_WHY="pull failed: $(local_why_text "${LOCAL_WHY[@]}")"
  else
    warn "the prebuilt images ${IMAGE_PREFIX}*:$RELEASE failed verification: $1. NOT using them (PANEL_VERIFY=$VERIFY_IMAGES); building them locally instead"
    ROUTE_WHY="verification failed"
  fi
  LOCAL_SVCS=() LOCAL_WHY=()
  ROUTE=build
  apply_route
  if [ "$NODE_ONLY" = 1 ]; then write_node_env; else write_env; fi
}

route_summary() {
  if [ "$ROUTE" = prebuilt ]; then
    printf 'prebuilt %s<name>:%s' "$IMAGE_PREFIX" "$RELEASE"
    [ "${#LOCAL_SVCS[@]}" = 0 ] || printf ' (built locally: %s)' "${LOCAL_SVCS[*]}"
    echo
  else echo "built locally (${ROUTE_WHY})"; fi
}

# The images for the stack: prebuilt = pull (with retries) + signature check of the pulled images; an image that cannot
# be pulled is built here (only that one; when none could be pulled, all are built as before). Build route = build here.
# Then the images of the other services. Prints the commands in dry-run.
prepare_images() {
  if [ "$ROUTE" = prebuilt ]; then
    local why
    if ! pull_images; then fallback_to_build pull
    else
      if [ "${#LOCAL_SVCS[@]}" -gt 0 ]; then
        warn "could not pull ${LOCAL_SVCS[*]} ($(local_why_text "${LOCAL_WHY[@]}")): building only that locally; the other images of release $RELEASE are used"
      fi
      pg_busy "checking the image signatures" verify_release
      if why="$(verify_images)"; then
        if [ "$VERIFY_IMAGES" = off ]; then warn "image signatures not checked (PANEL_VERIFY=off)"
        elif [ "$DRY_RUN" = 1 ] && [ -z "${PANEL_TEST_IMAGE_DIGESTS:-}" ]; then
          printf '[dry-run] IMAGES of release %s signed and complete; compare the digests of the pulled images with it\n' "$RELEASE"
        else log "images of release $RELEASE match the signed IMAGES (digest)${LOCAL_SVCS[*]:+; built locally (not checked): ${LOCAL_SVCS[*]}}"; fi
      elif [ "$VERIFY_IMAGES" = require ]; then
        die "the prebuilt images of release $RELEASE failed verification: $why. They are not started (PANEL_VERIFY=require); PANEL_VERIFY=warn builds them locally instead."
      else
        fallback_to_build "$why"
      fi
      [ "$ROUTE" = prebuilt ] && build_local
    fi
  fi
  [ "$ROUTE" = build ] && build_images
  pull_other_images
}

# Brings the stack up (after prepare_images): prebuilt = up --no-build, build = up --build (the images were just built,
# so this only checks the build cache). Prints the command in dry-run.
compose_start() {
  local args=(up -d --build)
  [ "$ROUTE" = prebuilt ] && args=(up -d --no-build)
  if [ "$DRY_RUN" = 1 ]; then
    compose config -q && log "docker compose config: OK"
    printf '[dry-run] PANEL_ENV_FILE=%q docker compose --env-file %q -f %q %s\n' "$ENV_FILE" "$ENV_FILE" "$COMPOSE_FILE" "${args[*]}"
  else
    pg_run "starting the containers (docker compose ${args[*]})" compose "${args[@]}" || die "docker compose ${args[*]} failed"
  fi
}

compose() {
  # De node-compose heeft Caddy achter het profiel "caddy" (eigen 80/443), "caddy-relay" (HTTP_MODE=relay: geen
  # publieke poorten, HTTP(S) via een andere node) of "caddy-npm" (HTTP_MODE=npm: achter Nginx Proxy Manager);
  # install.sh --node-only wil altijd een van de drie. Op de panel-machine voegt HTTP_MODE=npm docker-compose.npm.yml toe.
  local mode="${VAL[HTTP_MODE]:-${HTTP_MODE:-direct}}" files=(-f "$COMPOSE_FILE")
  [ "$NODE_ONLY" = 0 ] && [ "$mode" = npm ] && files+=(-f "$DEPLOY/docker-compose.npm.yml")
  PANEL_ENV_FILE="$ENV_FILE" COMPOSE_PROFILES="$(compose_profiles "$(caddy_profile)")" docker compose --env-file "$ENV_FILE" "${files[@]}" "$@"
}

# Caddy profile of a node for its HTTP_MODE.
caddy_profile() {
  case "${VAL[HTTP_MODE]:-${HTTP_MODE:-direct}}" in relay) echo caddy-relay ;; npm) echo caddy-npm ;; *) echo caddy ;; esac
}

# Profiles for compose: the explicit environment wins (tests); otherwise COMPOSE_PROFILES from panel.env (the
# panel machine: "mail" when the mail module is on, see deploy/mail.sh) plus the Caddy profile of a node.
# "mail" and "mail-dav" (Radicale) only with a MAIL_HOSTNAME, so a stale value never starts a mail stack that cannot work;
# "dns" (own DNS server, deploy/dns-primary.sh) only with a PDNS_API_KEY.
compose_profiles() { # caddy-profile
  if [ -n "${COMPOSE_PROFILES:-}" ]; then printf '%s' "$COMPOSE_PROFILES"; return; fi
  local p out=() saved="${VAL[COMPOSE_PROFILES]:-${OLD[COMPOSE_PROFILES]:-}}" host="${VAL[MAIL_HOSTNAME]:-${OLD[MAIL_HOSTNAME]:-}}"
  [ "$NODE_ONLY" = 1 ] && out+=("$1")
  if [ "$NODE_ONLY" = 0 ]; then
    for p in ${saved//,/ }; do
      [ "$p" = mail ] && [ -z "$host" ] && { warn "COMPOSE_PROFILES contains mail but MAIL_HOSTNAME is empty: mail stack not started"; continue; }
      [ "$p" = mail-dav ] && [ -z "$host" ] && { warn "COMPOSE_PROFILES contains mail-dav but MAIL_HOSTNAME is empty: calendars/contacts not started"; continue; }
      [ "$p" = dns ] && [ -z "${VAL[PDNS_API_KEY]:-${OLD[PDNS_API_KEY]:-}}" ] && { warn "COMPOSE_PROFILES contains dns but PDNS_API_KEY is empty: own DNS not started"; continue; }
      out+=("$p")
    done
  fi
  local IFS=,; printf '%s' "${out[*]}"
}

# ---------------------------------------------------------------- vereisten
check_requirements() {
  if [ "$DRY_RUN" = 0 ] && [ "$(id -u)" != 0 ]; then die "run as root (sudo)"; fi
  command -v docker >/dev/null || die "docker is missing (https://docs.docker.com/engine/install/)"
  docker compose version >/dev/null 2>&1 || die "docker compose (v2 plugin) is missing"
  if [ "$DRY_RUN" = 0 ]; then
    docker info >/dev/null 2>&1 || die "docker is not running or not reachable"
    command -v systemctl >/dev/null || die "systemd (systemctl) is missing"
  fi
  [ -f "$REPO/deploy/caddy/Caddyfile" ] || warn "deploy/caddy/Caddyfile is still missing (comes from web-hosting)"
}

# Go is only needed to build the daemon (after choose_route: the prebuilt route downloads it).
check_go() {
  if [ -n "$DAEMON_BIN_SRC" ]; then
    [ -x "$DAEMON_BIN_SRC" ] || die "--daemon-bin $DAEMON_BIN_SRC is not an executable file"
  elif ! command -v go >/dev/null; then
    if [ "$ROUTE" = prebuilt ]; then
      log "go is missing: the daemon comes from release $RELEASE (or is built in a golang container if that fails)"
    elif [ "$NODE_ONLY" = 1 ] && [ "$DRY_RUN" = 0 ]; then
      log "go is missing: the daemon is built in a golang container"
    elif [ "$DRY_RUN" = 1 ]; then
      warn "go is missing; skipping the daemon build (dry-run)"
    else
      die "go is missing: install Go 1.26+ or pass --daemon-bin PATH"
    fi
  fi
}

# ---------------------------------------------------------------- env-bestand
declare -A VAL=()   # gekozen waarden
declare -A OLD=()   # waarden uit het bestaande bestand
OLD_ORDER=()

random_b64() {
  if command -v openssl >/dev/null; then openssl rand -base64 32
  else head -c 32 /dev/urandom | base64 | tr -d '\n'; fi
}
random_hex() {
  if command -v openssl >/dev/null; then openssl rand -hex "$1"
  else head -c "$1" /dev/urandom | od -An -tx1 | tr -d ' \n'; fi
}

read_existing() {
  [ -f "$ENV_FILE" ] || return 0
  log "found existing $ENV_FILE; keeping its values"
  local line key val
  while IFS= read -r line || [ -n "$line" ]; do
    [[ "$line" =~ ^[[:space:]]*([A-Z_][A-Z0-9_]*)=(.*)$ ]] || continue
    key="${BASH_REMATCH[1]}"; val="${BASH_REMATCH[2]}"
    # Eventuele omringende quotes weghalen.
    if [[ "$val" =~ ^\"(.*)\"$ ]] || [[ "$val" =~ ^\'(.*)\'$ ]]; then val="${BASH_REMATCH[1]}"; fi
    [ -n "${OLD[$key]+x}" ] || OLD_ORDER+=("$key")
    OLD[$key]="$val"
  done < "$ENV_FILE"
  # Rename and move: an old default image prefix/registry becomes the default of the release in PANEL_IMAGE_TAG (a custom
  # one stays). install.sh writes them from the chosen route anyway (apply_route); this keeps every other reader of OLD
  # consistent.
  if [ -n "${OLD[PANEL_IMAGE_PREFIX]:-}" ]; then OLD[PANEL_IMAGE_PREFIX]="$(migrated_image_prefix "${OLD[PANEL_IMAGE_PREFIX]}" "${OLD[PANEL_IMAGE_TAG]:-}")"; fi
  if [ -n "${OLD[PANEL_IMAGE_REGISTRY]:-}" ]; then OLD[PANEL_IMAGE_REGISTRY]="$(migrated_image_registry "${OLD[PANEL_IMAGE_REGISTRY]}" "${OLD[PANEL_IMAGE_TAG]:-}")"; fi
}

# Standaard uit panel.env.example.
example_default() {
  sed -n "s/^$1=//p" "$EXAMPLE" | head -1
}

# Waarden mogen geen tekens bevatten die compose (interpolatie) of systemd anders lezen.
safe_value() { [[ "$1" != *[[:space:]\"\'\\\$\`]* ]]; }

validate() {
  local key="$1" v="$2"
  case "$key" in
    PANEL_DOMAIN|NODE_DOMAIN)
      [[ "$v" =~ ^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$ ]] || { echo "not a valid domain (lowercase letters, digits, dots and dashes, e.g. panel.example.com)"; return 1; } ;;
    ACME_EMAIL)
      [[ "$v" =~ ^[^@[:space:]]+@[^@[:space:]]+\.[^@[:space:]]+$ ]] || { echo "not a valid email address"; return 1; } ;;
    # Discord is optional: empty = set it up in the installation wizard (https://$PANEL_DOMAIN/setup).
    OWNER_DISCORD_ID)
      [ -z "$v" ] || [[ "$v" =~ ^[0-9]{15,21}$ ]] || { echo "Discord ID is 15-21 digits"; return 1; } ;;
    DISCORD_CLIENT_ID)
      [ -z "$v" ] || [[ "$v" =~ ^[0-9]{15,21}$|^[A-Za-z0-9_-]+$ ]] || { echo "invalid client ID"; return 1; } ;;
    DISCORD_CLIENT_SECRET|DISCORD_BOT_TOKEN)
      [ -z "$v" ] || [[ "$v" =~ ^[A-Za-z0-9._-]+$ ]] || { echo "invalid characters"; return 1; } ;;
    PANEL_ENCRYPTION_KEY)
      [ "$(printf '%s' "$v" | base64 -d 2>/dev/null | wc -c)" = 32 ] || { echo "must be 32 bytes of base64"; return 1; } ;;
    NODE_TOKEN)
      [[ "$v" =~ ^[A-Za-z0-9]{32,}$ ]] || { echo "at least 32 characters [A-Za-z0-9]"; return 1; } ;;
    DAEMON_TLS_PORT)
      [ -z "$v" ] || { [[ "$v" =~ ^[0-9]+$ ]] && [ "$v" -ge 1 ] && [ "$v" -le 65535 ]; } || { echo "not a port number"; return 1; } ;;
    DNS_SECONDARY)
      [ "$v" = 0 ] || [ "$v" = 1 ] || { echo "0 or 1"; return 1; } ;;
    DNS_BIND_ADDR)
      [ -z "$v" ] || [[ "$v" =~ ^([0-9]{1,3}\.){3}[0-9]{1,3}$ ]] || { echo "an IPv4 address of this machine (or empty = all)"; return 1; } ;;
    NODE_PUBLIC_IPV6)
      [ -z "$v" ] || [[ "$v" =~ ^[0-9A-Fa-f:]+$ && "$v" == *:* ]] || { echo "not an IPv6 address"; return 1; } ;;
    NODE_PUBLIC_IP)
      [ -z "$v" ] || [[ "$v" =~ ^([0-9]{1,3}\.){3}[0-9]{1,3}$ ]] || { echo "not an IPv4 address"; return 1; } ;;
    MARIADB_ROOT_PASSWORD)
      [[ "$v" =~ ^[A-Za-z0-9]{16,}$ ]] || { echo "at least 16 characters [A-Za-z0-9]"; return 1; } ;;
    PMA_SHARED_SECRET|PMA_BLOWFISH_SECRET)
      [[ "$v" =~ ^[A-Za-z0-9]{32,}$ ]] || { echo "at least 32 characters [A-Za-z0-9]"; return 1; } ;;
    MAIL_HOSTNAME)
      [ -z "$v" ] || [[ "$v" =~ ^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$ ]] || { echo "not a valid host name (lowercase), e.g. mail.example.com"; return 1; } ;;
    MAIL_DB_PASSWORD|MAIL_MASTER_PASSWORD)
      [[ "$v" =~ ^[A-Za-z0-9]{16,}$ ]] || { echo "at least 16 characters [A-Za-z0-9]"; return 1; } ;;
    PDNS_DB_PASSWORD)
      [[ "$v" =~ ^[A-Za-z0-9]{16,}$ ]] || { echo "at least 16 characters [A-Za-z0-9]"; return 1; } ;;
    PDNS_API_KEY)
      [[ "$v" =~ ^[A-Za-z0-9]{32,}$ ]] || { echo "at least 32 characters [A-Za-z0-9]"; return 1; } ;;
    DNS_PRIMARY_HOSTNAME)
      [ -z "$v" ] || [[ "$v" =~ ^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$ ]] || { echo "not a valid host name (lowercase), e.g. ns1.example.com"; return 1; } ;;
    MAIL_PUBLIC_IPV4)
      [ -z "$v" ] || [[ "$v" =~ ^([0-9]{1,3}\.){3}[0-9]{1,3}$ ]] || { echo "not an IPv4 address"; return 1; } ;;
    MAIL_PUBLIC_IPV6)
      [ -z "$v" ] || [[ "$v" =~ ^[0-9A-Fa-f:]+$ && "$v" == *:* ]] || { echo "not an IPv6 address"; return 1; } ;;
    COMPOSE_PROFILES)
      [[ "$v" =~ ^[a-z0-9_,-]*$ ]] || { echo "comma-separated profile names"; return 1; } ;;
    PANEL_URL)
      [[ "$v" =~ ^https?://[A-Za-z0-9.-]+(:[0-9]{1,5})?$ ]] || { echo "not a URL like https://panel.example.com (no path)"; return 1; } ;;
    HTTP_MODE)
      [ "$v" = direct ] || [ "$v" = relay ] || [ "$v" = npm ] || { echo "direct, relay or npm"; return 1; }
      [ "$v" != relay ] || [ "$NODE_ONLY" = 1 ] || { echo "relay is only for remote nodes (--node-only); the panel machine needs its own 80/443 or Nginx Proxy Manager (npm)"; return 1; } ;;
    NPM_CADDY_ADDR)
      [[ "$v" =~ ^[A-Za-z0-9.-]+:[0-9]{1,5}$ ]] || { echo "host:port, e.g. 172.17.0.1:8081"; return 1; } ;;
    NPM_URL)
      [ -z "$v" ] || [[ "$v" =~ ^https?://[A-Za-z0-9.-]+(:[0-9]{1,5})?$ ]] || { echo "a URL like http://127.0.0.1:81 (no path)"; return 1; } ;;
    PANEL_PREBUILT)
      [ -z "$v" ] || [ "$v" = 0 ] || [ "$v" = 1 ] || [ "$v" = auto ] || { echo "empty (auto), auto, 1 or 0"; return 1; } ;;
    PANEL_VERIFY)
      [ -z "$v" ] || [ "$v" = require ] || [ "$v" = warn ] || [ "$v" = off ] || { echo "empty (require for the daemon, warn for the images), require, warn or off"; return 1; } ;;
    PANEL_IMAGE_REGISTRY)
      [[ "$v" =~ ^[a-z0-9.-]+(:[0-9]{1,5})?(/[a-z0-9._-]+)*$ ]] || { echo "a registry with namespace, e.g. ghcr.io/harbor-panel (lowercase)"; return 1; } ;;
    PANEL_IMAGE_PREFIX)
      [ -z "$v" ] || [[ "$v" =~ ^[a-z0-9.-]+(:[0-9]{1,5})?(/[a-z0-9._-]+)*/[a-z0-9._-]*$ ]] || { echo "set by install.sh (registry/namespace/name prefix)"; return 1; } ;;
    PANEL_IMAGE_TAG)
      [ -z "$v" ] || [[ "$v" =~ ^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$ ]] || { echo "set by install.sh (an image tag)"; return 1; } ;;
    SFTP_PORT|DAEMON_PORT)
      [[ "$v" =~ ^[0-9]+$ ]] && [ "$v" -ge 1 ] && [ "$v" -le 65535 ] || { echo "not a port number"; return 1; } ;;
  esac
  safe_value "$v" || { echo "no spaces, quotes, \\, \$ of backticks"; return 1; }
}

# ask KEY "Label" [example] [hint] [secret]: environment > existing value (the default, Enter keeps it) > the question.
# The question itself: pg_ask (deploy/lib/progress.sh), validated with validate KEY; wrong answers are asked again.
ASK_KEY=""
ask_check() {
  [ -n "$1" ] || { echo "an answer is needed"; return 1; }
  validate "$ASK_KEY" "$1" || return 1
  if [ "$ASK_KEY" = NODE_DOMAIN ] && [ "$NODE_ONLY" = 0 ] && [ "$1" = "${VAL[PANEL_DOMAIN]:-}" ]; then
    echo "must differ from the panel domain (each gets its own certificate)"; return 1
  fi
}
ask() {
  local key="$1" label="$2" ex="${3:-}" hint="${4:-}" secret="${5:-}" current="" err v=""
  if [ -n "${!key+x}" ] && [ -n "${!key}" ]; then current="${!key}"
  elif [ -n "${OLD[$key]+x}" ]; then current="${OLD[$key]}"; fi
  case "$current" in *example.nl) current="" ;; esac

  if [ "$NON_INTERACTIVE" = 1 ]; then
    [ -n "$current" ] || die "$key is missing (set it in the environment)"
    ASK_KEY="$key"
    err=$(ask_check "$current") || die "$key: $err"
    VAL[$key]="$current"; return
  fi
  ASK_KEY="$key"
  local args=(-v ask_check)
  [ -z "$ex" ] || args+=(-e "$ex")
  [ -z "$hint" ] || args+=(-h "$hint")
  [ -z "$current" ] || args+=(-d "$current")
  [ -z "$secret" ] || args+=(-s)
  pg_ask v "$label" "${args[@]}" || die "no answer for \"$label\" (end of input); run with --non-interactive and $key=... instead"
  VAL[$key]="$v"
}

# ---------------------------------------------------------------- public IP and DNS of the domains
PUBLIC_IP=""
# The public IPv4 address of this machine: HARBOR_PUBLIC_IP, else asked from outside (not in a dry-run).
detect_public_ip() {
  if [ -n "${HARBOR_PUBLIC_IP:-}" ]; then printf '%s' "$HARBOR_PUBLIC_IP"; return 0; fi
  [ "$DRY_RUN" = 0 ] || return 0
  local u ip
  for u in https://api.ipify.org https://ipv4.icanhazip.com; do
    ip="$(curl -4 -fsS -m 5 "$u" 2>/dev/null | tr -d '[:space:]')" || continue
    [[ "$ip" =~ ^([0-9]{1,3}\.){3}[0-9]{1,3}$ ]] && { printf '%s' "$ip"; return 0; }
  done
  return 0
}
# IPv4 addresses a name resolves to (getent: /etc/hosts and DNS, like the rest of the system).
resolve_v4() { getent ahostsv4 "$1" 2>/dev/null | awk '{print $1}' | sort -u | tr '\n' ' ' | sed 's/ $//'; }
# Does <domain> point to this server? 0 = yes, or the user goes on anyway; 1 = ask the domain again.
dns_check() { # <domain>
  local d="$1" ips
  [ -n "$PUBLIC_IP" ] || return 0
  ips="$(resolve_v4 "$d")"
  if [[ " $ips " == *" $PUBLIC_IP "* ]]; then
    if [ "$NON_INTERACTIVE" = 0 ]; then pg_ask_say ok "$d points to this server ($PUBLIC_IP)"; else log "$d points to this server ($PUBLIC_IP)"; fi
    return 0
  fi
  local msg def
  if [ -z "$ips" ]; then
    msg="$d does not resolve yet: create an A record $d -> $PUBLIC_IP. Let's Encrypt will fail until it does." def=y
  else
    msg="$d points to ${ips// /, }, not to this server ($PUBLIC_IP). Let's Encrypt will fail until it does." def=n
  fi
  if [ "$NON_INTERACTIVE" = 1 ]; then warn "$msg"; return 0; fi
  pg_ask_say warn "$msg"
  pg_confirm "Continue with $d anyway?" "$def"
}
# ask for a domain, then check its DNS; "no" asks the domain again.
ask_domain() { # KEY "Label" example hint
  while :; do
    ask "$@"
    dns_check "${VAL[$1]}" && return 0
    [ "$NON_INTERACTIVE" = 0 ] || return 0
    printf -v "$1" %s "${VAL[$1]}"   # asked again with this answer as the default
  done
}
# Start of the questions: the public IP, then (interactive) the questions on their own lines.
begin_questions() {
  pg_spin_start "finding the public IP address of this server"
  PUBLIC_IP="$(detect_public_ip)"
  pg_spin_stop
  if [ "$NON_INTERACTIVE" = 1 ]; then
    [ -z "$PUBLIC_IP" ] || log "public IPv4 address of this server: $PUBLIC_IP"
    return 0
  fi
  pg_ask_begin
  if [ -n "$PUBLIC_IP" ]; then pg_ask_say dim "This server's public IPv4 address: $PUBLIC_IP"
  else pg_ask_say dim "The public IP address of this server is unknown; DNS is not checked."; fi
}
end_questions() { pg_ask_end; }

# Waarde die de installatiewizard ook kan zetten (Discord, eigenaar): omgeving > bestaand > leeg. Interactief wordt er
# niet naar gevraagd; de wizard (https://$PANEL_DOMAIN/setup) of Admin > Settings stelt het in.
wizard_value() {
  local key="$1" v="" err
  if [ -n "${!key+x}" ] && [ -n "${!key}" ]; then v="${!key}"
  elif [ -n "${OLD[$key]+x}" ]; then v="${OLD[$key]}"; fi
  err=$(validate "$key" "$v") || die "$key: $err"
  VAL[$key]="$v"
}

# Optionele waarde: omgeving > bestaand > standaard uit het voorbeeld.
keep_or_default() {
  local key="$1" v err
  if [ -n "${!key+x}" ] && [ -n "${!key}" ]; then v="${!key}"
  elif [ -n "${OLD[$key]+x}" ]; then v="${OLD[$key]}"
  else v="$(example_default "$key")"; fi
  err=$(validate "$key" "$v") || die "$key: $err"
  VAL[$key]="$v"
}

# Gegenereerde geheimen: omgeving > bestaand > nieuw.
keep_or_generate() {
  local key="$1" gen="$2" v err
  if [ -n "${!key+x}" ] && [ -n "${!key}" ]; then v="${!key}"
  elif [ -n "${OLD[$key]:-}" ]; then v="${OLD[$key]}"
  else v="$($gen)"; GENERATED+=("$key"); fi
  err=$(validate "$key" "$v") || die "$key: $err"
  VAL[$key]="$v"
}
# Secrets generated in this run: one line after writing panel.env instead of one per secret (the names in the log).
GENERATED=()
report_secrets() {
  [ "${#GENERATED[@]}" -gt 0 ] || return 0
  local n="${#GENERATED[@]}" w=secrets; [ "$n" = 1 ] && w=secret
  pg__item ok "$n $w generated (stored in $ENV_FILE, mode 600)"
  pg_log "  generated: ${GENERATED[*]}"
}

gen_encryption_key() { random_b64; }
gen_node_token() { random_hex 32; }
gen_pg_password() { random_hex 24; }
gen_pma_secret() { random_hex 32; }

collect_values() {
  begin_questions
  local ipt="this server"; [ -z "$PUBLIC_IP" ] || ipt="this server's IP $PUBLIC_IP"
  ask_domain PANEL_DOMAIN "Panel domain" panel.example.com "The address of the panel in the browser; its DNS A record must point to $ipt."
  ask_domain NODE_DOMAIN "Node domain" node1.example.com "The address of the daemon on this server (files, consoles, SFTP); also an A record to $ipt."
  ask ACME_EMAIL "Email for Let's Encrypt" admin@example.com "Only for notices about the certificates."
  end_questions
  # Admin account and Discord: the installation wizard sets them up (values from the environment still work).
  wizard_value OWNER_DISCORD_ID
  wizard_value DISCORD_CLIENT_ID
  wizard_value DISCORD_CLIENT_SECRET
  wizard_value DISCORD_BOT_TOKEN
  if [ -z "${VAL[OWNER_DISCORD_ID]}" ] && [ -z "${VAL[DISCORD_CLIENT_ID]}" ]; then
    log "admin account, Discord and features: set them up in the installation wizard (https://${VAL[PANEL_DOMAIN]}/setup) after the installation"
  fi

  keep_or_generate PANEL_ENCRYPTION_KEY gen_encryption_key
  keep_or_generate NODE_TOKEN gen_node_token

  # Postgres-wachtwoord: bij een nieuwe installatie willekeurig, met een passende DATABASE_URL.
  # Bij een bestaande installatie blijft het zoals het was (Postgres gebruikt het alleen bij init).
  if [ -z "${POSTGRES_PASSWORD:-}" ] && [ -z "${OLD[POSTGRES_PASSWORD]+x}" ]; then
    POSTGRES_PASSWORD="$(gen_pg_password)"; GENERATED+=(POSTGRES_PASSWORD)
    if docker volume inspect panel-postgres-data >/dev/null 2>&1; then
      warn "volume panel-postgres-data already exists: the new password only applies to an empty database"
    fi
  fi
  keep_or_default POSTGRES_PASSWORD
  if [ -z "${DATABASE_URL:-}" ] && [ -z "${OLD[DATABASE_URL]+x}" ]; then
    DATABASE_URL="postgres://panel:${VAL[POSTGRES_PASSWORD]}@postgres:5432/panel"
  fi

  # MariaDB-rootwachtwoord (klantdatabases): zelfde regels als Postgres. MARIADB_ROOT_PASSWORD
  # staat (nog) niet in panel.env.example; dan komt hij onder "overig" in panel.env.
  if [ -z "${MARIADB_ROOT_PASSWORD:-}" ] && [ -z "${OLD[MARIADB_ROOT_PASSWORD]:-}" ] \
     && docker volume inspect panel-mariadb-data >/dev/null 2>&1; then
    warn "volume panel-mariadb-data already exists: the new MariaDB password only applies to an empty database"
  fi
  keep_or_generate MARIADB_ROOT_PASSWORD gen_pg_password
  if ! grep -q '^MARIADB_ROOT_PASSWORD=' "$EXAMPLE" && [ -z "${OLD[MARIADB_ROOT_PASSWORD]+x}" ]; then
    OLD_ORDER+=(MARIADB_ROOT_PASSWORD)
  fi

  # phpMyAdmin (single sign-on): gedeeld geheim met het panel en blowfish-sleutel. Ook bij een upgrade
  # (install.sh --non-interactive) gegenereerd als ze nog ontbreken.
  keep_or_generate PMA_SHARED_SECRET gen_pma_secret
  keep_or_generate PMA_BLOWFISH_SECRET gen_pma_secret

  # Mail module: password of the read-only role mail_reader (the panel creates/updates the role at every start).
  # Also generated on an upgrade, and also when the mail module stays off (costs nothing).
  keep_or_generate MAIL_DB_PASSWORD gen_pg_password
  # Mail module: password of the Dovecot master user panel-webmail (webmail via the daemon).
  keep_or_generate MAIL_MASTER_PASSWORD gen_pg_password
  # Own DNS (docs/dns.md): API key of PowerDNS (internal network only) and the password of the database user pdns.
  # Generated also when own DNS stays off (costs nothing); the panel creates the database when DNS is switched on.
  keep_or_generate PDNS_API_KEY gen_pma_secret
  keep_or_generate PDNS_DB_PASSWORD gen_pg_password

  # De daemon bereikt het lokale panel rechtstreeks (127.0.0.1:3000 wordt door compose
  # gepubliceerd): geen afhankelijkheid van externe DNS of hairpin-NAT. Een gezette waarde blijft.
  if [ -z "${PANEL_URL:-}" ] && [ -z "${OLD[PANEL_URL]:-}" ]; then
    PANEL_URL="http://127.0.0.1:3000"
  fi
  # Caddy-koppeling: alleen standaardwaarden invullen als ze ontbreken (leeg = ontbreekt;
  # een lege CADDY_ADMIN_URL zou de daemon een fake router geven).
  local k
  for k in CADDY_ADMIN_URL CADDY_TLS_ADDR; do
    [ -n "${OLD[$k]:-}" ] || unset "OLD[$k]"
  done
  if [ -n "${OLD[CADDY_ADMIN_URL]:-}" ] && [[ "${OLD[CADDY_ADMIN_URL]}" == http://127.0.0.1:2019* ]]; then
    warn "CADDY_ADMIN_URL=${OLD[CADDY_ADMIN_URL]} is outdated; Caddy now listens on $(example_default CADDY_ADMIN_URL)"
  fi

  # De checkout waar install.sh draait: deploy/upgrade.sh en de "Update panel"-knop gebruiken die.
  VAL[PANEL_REPO_DIR]="$REPO"
  safe_value "$REPO" || warn "the path $REPO contains spaces or special characters; panel updates will not work"

  local key
  while IFS= read -r key; do
    [ -n "${VAL[$key]+x}" ] || keep_or_default "$key"
  done < <(sed -n 's/^\([A-Z_][A-Z0-9_]*\)=.*/\1/p' "$EXAMPLE")
  case "${VAL[MAIL_HOSTNAME]:-}" in
    "") ;; "${VAL[PANEL_DOMAIN]}"|"${VAL[NODE_DOMAIN]}") die "MAIL_HOSTNAME must differ from PANEL_DOMAIN and NODE_DOMAIN (own Caddy site)" ;;
  esac
  # Onbekende sleutels uit het bestaande bestand ook behouden.
  for key in "${OLD_ORDER[@]}"; do
    [ -n "${VAL[$key]+x}" ] || VAL[$key]="${OLD[$key]}"
  done
}

write_env() {
  local dir tmp line key known=" "
  dir="$(dirname "$ENV_FILE")"
  mkdir -p "$dir"
  chmod 700 "$dir"
  tmp="$(mktemp "$dir/.panel.env.XXXXXX")"
  pg_cleanup_add rm -f "$tmp"   # Ctrl+C: no stray temporary files in /etc/panel
  chmod 600 "$tmp"
  {
    while IFS= read -r line || [ -n "$line" ]; do
      if [[ "$line" =~ ^([A-Z_][A-Z0-9_]*)= ]]; then
        key="${BASH_REMATCH[1]}"; known+="$key "
        printf '%s=%s\n' "$key" "${VAL[$key]}"
      elif [[ "$line" =~ ^#\ /etc/panel/panel.env ]]; then
        printf '# /etc/panel/panel.env — written by deploy/install.sh (%s).\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)"
      else
        printf '%s\n' "$line"
      fi
    done < "$EXAMPLE"
    local extra=0
    for key in "${OLD_ORDER[@]}"; do
      [[ "$known" == *" $key "* ]] && continue
      [ "$extra" = 1 ] || { printf '\n# --- other (not in panel.env.example) ---\n'; extra=1; }
      printf '%s=%s\n' "$key" "${VAL[$key]}"
    done
  } > "$tmp"
  if [ -f "$ENV_FILE" ] && cmp -s <(grep -v '^# /etc/panel' "$tmp") <(grep -v '^# /etc/panel' "$ENV_FILE"); then
    rm -f "$tmp"; chmod 600 "$ENV_FILE"; log "panel.env unchanged ($ENV_FILE)"
  else
    mv -f "$tmp" "$ENV_FILE"
    pg__item ok "written: $ENV_FILE (mode 600)"
  fi
  [ "$DRY_RUN" = 1 ] || chown root:root "$ENV_FILE" "$dir"
}

# ---------------------------------------------------------------- daemon
# Builds the daemon with Go into $1 (output in the log).
go_build_daemon() { (cd "$REPO/daemon" && CGO_ENABLED=0 go build -trimpath -ldflags "-s -w -X main.commit=$PANEL_COMMIT" -o "$1" ./cmd/panel-daemon); }
docker_build_daemon() {
  docker run --rm -v "$REPO/daemon":/src:ro -v "$(dirname "$1")":/out -w /src -e CGO_ENABLED=0 -e GOFLAGS=-buildvcs=false \
    golang:1.26 go build -trimpath -ldflags "-s -w -X main.commit=$PANEL_COMMIT" -o "/out/$(basename "$1")" ./cmd/panel-daemon
}

install_daemon() {
  local tmp
  mkdir -p "$(dirname "$BIN_DST")"
  tmp="$(mktemp "$(dirname "$BIN_DST")/.panel-daemon.XXXXXX")"
  pg_cleanup_add rm -f "$tmp"   # Ctrl+C: no half binary next to the daemon
  local why="" downloaded=0 rc
  if [ -z "$DAEMON_BIN_SRC" ] && [ "$ROUTE" = prebuilt ]; then
    log "downloading daemon of release $RELEASE ($RELEASE_BASE_URL/v$RELEASE, checked against the signed SHA256SUMS)"
    pg_busy "checking the signature of release $RELEASE" verify_release
    pg_spin_start "downloading panel-daemon $RELEASE"
    if why="$(download_daemon "$tmp")"; then downloaded=1; pg_spin_stop
    else
      rc=$?
      pg_spin_stop
      if [ "$rc" = 2 ] && [ "$VERIFY_DAEMON" = require ]; then
        rm -f "$tmp"
        die "the daemon of release $RELEASE failed verification: $why. It is not installed and nothing was (re)started. Check the release by hand (docs/development.md, \"Verifying a release\"); PANEL_VERIFY=warn builds the daemon from this checkout instead, PANEL_PREBUILT=0 builds everything."
      elif [ "$rc" = 2 ]; then
        warn "the daemon of release $RELEASE failed verification: $why. NOT using it (PANEL_VERIFY=$VERIFY_DAEMON); building the daemon from this checkout instead"
      else
        warn "prebuilt daemon not usable: $why; building the daemon instead"
      fi
    fi
  fi
  if [ "$downloaded" = 1 ]; then
    if [ "$REL_STATE" = ok ]; then log "daemon of release $RELEASE downloaded, checksum OK, SHA256SUMS signed by the release workflow"
    else warn "daemon of release $RELEASE downloaded, checksum OK, signature NOT checked ($REL_WHY)"; fi
  elif [ -n "$DAEMON_BIN_SRC" ]; then
    log "copying daemon from $DAEMON_BIN_SRC"
    cp "$DAEMON_BIN_SRC" "$tmp"
  elif command -v go >/dev/null; then
    log "building daemon (go build)"
    pg_run "building panel-daemon (go build, 1-3 minutes)" go_build_daemon "$tmp" || die "go build of the daemon failed"
  elif { [ "$NODE_ONLY" = 1 ] || [ "$ROUTE" = prebuilt ] || [ -n "$DAEMON_TO" ]; } && [ "$DRY_RUN" = 0 ]; then
    log "building daemon in a golang container (go is not installed)"
    pg_run "building panel-daemon in a golang container (2-5 minutes)" docker_build_daemon "$tmp" || die "building the daemon in a golang container failed"
  else
    rm -f "$tmp"; warn "daemon not built"; return 0
  fi
  chmod 755 "$tmp"
  # mv (rename) werkt ook als de oude binary nog draait.
  mv -f "$tmp" "$BIN_DST"
  log "daemon installed: $BIN_DST"
}

install_unit() {
  log "systemd-unit: $UNIT_DST"
  mkdir -p "$(dirname "$UNIT_DST")"
  if ! cmp -s "$UNIT_SRC" "$UNIT_DST" 2>/dev/null; then
    install -m 0644 "$UNIT_SRC" "$UNIT_DST"
    run systemctl daemon-reload
  fi
  # Map voor de daemon-data (DATA_DIR); de daemon maakt de submappen zelf.
  local data="${VAL[DATA_DIR]:-/var/lib/panel}"
  if [ "$DRY_RUN" = 1 ]; then mkdir -p "$ROOT$data"; elif [ ! -d "$data" ]; then mkdir -p "$data" && chmod 0711 "$data"; fi
}

# Wacht tot het panel (container panel-web) healthy is; anders een waarschuwing (de daemon herhaalt zijn hello toch).
panel_healthy() {
  local st
  st="$(docker inspect -f '{{if .State.Health}}{{.State.Health.Status}}{{else}}{{.State.Status}}{{end}}' panel-web 2>/dev/null || true)"
  case "$st" in healthy|running) return 0 ;; esac
  return 1
}
wait_panel_healthy() {
  if [ "$DRY_RUN" = 1 ]; then printf '[dry-run] wait until panel-web is healthy\n'; return 0; fi
  local t0; t0="$(pg__now)"
  if pg_wait "waiting until the panel answers (the first start migrates the database)" 180 panel_healthy; then
    log "panel-web is healthy after $(pg_dur $(($(pg__now) - t0)))"
  else
    warn "panel-web is not healthy after 3 minutes; restarting the daemon anyway (it repeats its hello every 5 minutes). Check: docker logs panel-web"
  fi
}

# Volgorde: eerst de compose-stack (panel) up en healthy, daarna de daemon (her)starten. Zo komt de hello van de
# daemon (met has_mariadb) bij het nieuwe panel aan, en niet bij het oude of nog niet draaiende.
# Steps 5-8 of the full panel (see main).
start_all() {
  if [ "$SKIP_START" = 1 ]; then
    log "--no-start: nothing started"
    local t
    for t in "Images" "Starting the panel stack" "Waiting for the panel to answer" "Starting the daemon"; do pg_step "$t"; pg_skip "--no-start"; done
    return
  fi
  if [ "$ROUTE" = prebuilt ]; then pg_step "Images of release $RELEASE"; else pg_step "Images (built on this machine)"; fi
  prepare_images
  pg_step "Starting the panel stack"
  if [ "$ROUTE" = prebuilt ]; then log "starting panel stack with the images of release $RELEASE (docker compose up -d --no-build)"
  else log "starting panel stack (docker compose up -d --build)"; fi
  compose_start
  pg_step "Waiting for the panel to answer"
  wait_panel_healthy
  pg_step "Starting the daemon"
  log "(re)starting daemon"
  run systemctl enable panel-daemon.service
  # Herstart laat game-containers draaien (zie de unit).
  run systemctl restart panel-daemon.service
}

# Alleen een waarschuwing: 80/443 bezet terwijl Caddy van het panel niet draait.
check_ports() {
  [ "$DRY_RUN" = 1 ] && return 0
  command -v ss >/dev/null || return 0
  docker ps -q --filter name=^panel-caddy$ | grep -q . && return 0
  local p
  [ "$NODE_ONLY" = 1 ] && [ "${VAL[HTTP_MODE]:-direct}" = relay ] && return 0   # relay: 80/443 mogen bezet zijn
  local web="80 443"; [ "${VAL[HTTP_MODE]:-direct}" = npm ] && web=""   # npm: 80/443 zijn van Nginx Proxy Manager
  for p in $web $([ "$NODE_ONLY" = 1 ] || echo 3000); do
    if ss -Hltn "sport = :$p" | grep -q .; then warn "port $p is already in use; Caddy/panel may fail to start"; fi
  done
}

# A note under the end box: wrapped to the screen on a terminal, as it is otherwise.
note() { if [ "$PG_FANCY" = 1 ]; then pg__wrap "$PG_INDENT  " "$PG_INDENT  " "$PG_W" "" "$*"; else printf '%s%s\n' "$PG_INDENT" "$*"; fi; }
# Useful commands in the end box (status, logs, upgrade).
box_commands() { # <lines array name>
  local -n _l="$1"
  _l+=("" "${PG_D}Status${PG_RST}      systemctl status panel-daemon"
       "            docker ps --filter label=panel.managed=true"
       "${PG_D}Logs${PG_RST}        journalctl -u panel-daemon -f")
  [ -z "${2:-}" ] || _l+=("            docker logs -f $2")
  _l+=(
       "${PG_D}Upgrade${PG_RST}     sudo $REPO/deploy/upgrade.sh")
}

summary() {
  local url="https://${VAL[PANEL_DOMAIN]}" lines=() code=""
  [ "$SKIP_START" = 1 ] || code="$(setup_code)"
  lines+=("${PG_D}Panel${PG_RST}       ${PG_B}$url${PG_RST}")
  if [ "$SKIP_START" = 1 ]; then :
  elif [ "$DRY_RUN" = 1 ]; then
    lines+=("${PG_D}Next${PG_RST}        Installation wizard: $url/setup (the setup code is printed here after a real installation)")
  elif [ -n "$code" ]; then
    lines+=("${PG_D}Setup code${PG_RST}  ${PG_B}${PG_C}$code${PG_RST}"
            "${PG_D}Next${PG_RST}        Open $url/setup and enter the setup code"
            "            ${PG_D}(a new code: sudo $REPO/deploy/install.sh --reset-setup-code)${PG_RST}")
  else
    lines+=("${PG_D}Next${PG_RST}        Open $url and sign in")
  fi
  box_commands lines panel-web
  lines+=("" "${PG_D}Images${PG_RST}      $(route_summary)" "${PG_D}Settings${PG_RST}    $ENV_FILE")
  if [ "$DRY_RUN" = 1 ]; then pg_finish "Dry run finished" "${lines[@]}"; else pg_finish "Harbor Panel is installed" "${lines[@]}"; fi
  printf '\n'
  note "DNS: A records for ${VAL[PANEL_DOMAIN]} and ${VAL[NODE_DOMAIN]} pointing to ${PUBLIC_IP:-${VAL[NODE_PUBLIC_IP]:-the public IP of this machine}}."
  note "Discord redirect URI: $url/api/auth/discord/callback"
  note "Files: unit $UNIT_DST, daemon $BIN_DST; MariaDB container ${VAL[MARIADB_CONTAINER]} (internal only; root password in $ENV_FILE, never sent to the panel)."
  if [ "${VAL[HTTP_MODE]:-direct}" = npm ]; then
    note "Behind Nginx Proxy Manager: Caddy listens without TLS on ${VAL[NPM_CADDY_ADDR]} (docker-compose.npm.yml)."
    if [ -n "${VAL[NPM_URL]:-}" ]; then note "The daemon creates the proxy hosts for ${VAL[PANEL_DOMAIN]} and ${VAL[NODE_DOMAIN]} in NPM (${VAL[NPM_URL]}) and requests their certificates."
    else note "Set NPM_URL, NPM_EMAIL and NPM_PASSWORD (or run again with --npm-url/--npm-email/--npm-password) so the panel can create its proxy hosts in NPM."; fi
    note "Afterwards the settings are in Admin > Nodes > ${VAL[NODE_DOMAIN]} > Nginx Proxy Manager."
  fi
  [ "$DRY_RUN" = 1 ] && note "(dry-run: everything is under $ROOT)"
  return 0
}

# Setup code of the installation wizard: the panel CLI makes a new one while the wizard is not finished (the
# previous one, also in the panel log, stops working). Prints nothing when the panel is already set up.
SETUP_CLI=(node apps/web/setup-cli.mjs code --if-setup)
setup_code() {
  if [ "$DRY_RUN" = 1 ]; then printf '[dry-run] docker exec panel-web %s\n' "${SETUP_CLI[*]}" >&2; return 0; fi
  docker exec panel-web "${SETUP_CLI[@]}" 2>/dev/null || true
}

reset_setup_code() {
  [ "$NODE_ONLY" = 1 ] && die "--reset-setup-code is for the panel host, not for --node-only"
  [ -f "$ENV_FILE" ] || die "$ENV_FILE not found: install the panel first"
  if [ "$DRY_RUN" = 1 ]; then
    printf '[dry-run] docker exec panel-web node apps/web/setup-cli.mjs code\n'
    return 0
  fi
  command -v docker >/dev/null || die "docker is missing"
  local code
  code="$(docker exec panel-web node apps/web/setup-cli.mjs code)" || die "no new setup code (is the panel running, and is the wizard not finished yet?)"
  printf 'Setup code: %s\nOpen https://%s/setup\n' "$code" "$(sed -n 's/^PANEL_DOMAIN=//p' "$ENV_FILE" | tail -1)"
}

# Steps of the full panel: 8 (get.sh counts on that number: install_steps there).
main() {
  pg_init 8 "$INSTALL_LOG" install.sh
  pg_header "installer" "$PANEL_VERSION" "$PANEL_STAGE"
  pg_step "Checking requirements"
  check_requirements
  read_existing
  pg_busy "checking for a prebuilt release" choose_route
  check_go
  pg_step "Configuration ($ENV_FILE)"
  collect_values
  apply_route
  check_ports
  write_env
  report_secrets
  pg_step "Daemon (panel-daemon)"
  install_daemon
  pg_step "systemd unit"
  install_unit
  start_all
  summary
}


# ---------------------------------------------------------------- node-only
NODE_KEYS=(PANEL_URL NODE_DOMAIN NODE_TOKEN ACME_EMAIL DAEMON_PORT SFTP_PORT DAEMON_SOCKET DATA_DIR
  CADDY_ADMIN_URL CADDY_TLS_ADDR CADDY_CONTAINER HTTP_MODE NPM_CADDY_ADDR PANEL_INSTANCE DOCKER_EXTRA_LABELS MARIADB_CONTAINER MARIADB_ROOT_PASSWORD
  NODE_PUBLIC_IP NODE_PUBLIC_IPV6 NODE_COMPOSE_DIR DNS_SECONDARY DNS_CONTAINER DNS_BIND_ADDR NODE_ROLE DAEMON_TLS_PORT
  PANEL_PREBUILT PANEL_VERIFY PANEL_IMAGE_REGISTRY PANEL_IMAGE_PREFIX PANEL_IMAGE_TAG)

collect_node_values() {
  begin_questions
  local ipt="this server"; [ -z "$PUBLIC_IP" ] || ipt="this server's IP $PUBLIC_IP"
  ask PANEL_URL "Panel URL" https://panel.example.com "The address of the panel this node joins (no path)."
  ask_domain NODE_DOMAIN "Node domain" node2.example.com "The address of this node; its DNS A record must point to $ipt (or to the relay node)."
  ask NODE_TOKEN "Node token" "" "From the panel: Admin > Nodes > Add node. Not shown while typing." secret
  ask ACME_EMAIL "Email for Let's Encrypt" admin@example.com "Only for notices about the certificates."
  end_questions
  local key
  for key in DAEMON_PORT SFTP_PORT DAEMON_SOCKET DATA_DIR CADDY_ADMIN_URL CADDY_TLS_ADDR CADDY_CONTAINER HTTP_MODE NPM_CADDY_ADDR PANEL_INSTANCE DOCKER_EXTRA_LABELS MARIADB_CONTAINER \
             PANEL_PREBUILT PANEL_VERIFY PANEL_IMAGE_REGISTRY PANEL_IMAGE_PREFIX PANEL_IMAGE_TAG; do
    keep_or_default "$key"
  done
  # Eigen MariaDB van de node: het rootwachtwoord wordt hier gegenereerd en blijft in dit bestand
  # (de daemon beheert de database ermee; het panel krijgt hem nooit).
  if [ -z "${MARIADB_ROOT_PASSWORD:-}" ] && [ -z "${OLD[MARIADB_ROOT_PASSWORD]:-}" ] \
     && docker volume inspect panel-mariadb-data >/dev/null 2>&1; then
    warn "volume panel-mariadb-data already exists: the new MariaDB password only applies to an empty database"
  fi
  keep_or_generate MARIADB_ROOT_PASSWORD gen_pg_password
  # Secundaire nameserver (--dns-secondary): de daemon start Knot met deploy/dns.sh uit deze checkout.
  for key in NODE_PUBLIC_IP NODE_PUBLIC_IPV6 DNS_SECONDARY DNS_CONTAINER DNS_BIND_ADDR; do keep_or_default "$key"; done
  VAL[NODE_COMPOSE_DIR]="$DEPLOY"
  # Rol: --dns-only = alleen DNS (daemon NODE_ROLE=dns + Knot); anders een volledige node. Een DNS-only node wordt zo
  # met een run zonder --dns-only een volledige node (Caddy, MariaDB, SFTP); het panel volgt via de hello van de daemon.
  if [ "$DNS_ONLY" = 1 ]; then
    VAL[NODE_ROLE]=dns
    VAL[CADDY_ADMIN_URL]=""   # geen Caddy: de daemon serveert zelf https op DAEMON_TLS_PORT
    VAL[HTTP_MODE]=direct
    VAL[DAEMON_TLS_PORT]="${DAEMON_TLS_PORT:-${OLD[DAEMON_TLS_PORT]:-8443}}"
  else
    VAL[NODE_ROLE]=full
    if [ "${OLD[NODE_ROLE]:-}" = dns ]; then
      log "this DNS-only node becomes a full node (Caddy, MariaDB, SFTP)"
      [ -n "${CADDY_ADMIN_URL:-}" ] || VAL[CADDY_ADMIN_URL]="$(example_default CADDY_ADMIN_URL)"
    fi
    VAL[DAEMON_TLS_PORT]="${DAEMON_TLS_PORT:-${OLD[DAEMON_TLS_PORT]:-}}"
  fi
  validate DAEMON_TLS_PORT "${VAL[DAEMON_TLS_PORT]}" >/dev/null || die "DAEMON_TLS_PORT: not a port number"
  if [ "${VAL[DNS_SECONDARY]}" = 1 ] && [ -z "${VAL[DNS_BIND_ADDR]}" ] && [ "$DRY_RUN" = 0 ] && command -v ss >/dev/null \
     && ss -Hlnu 'sport = :53' 2>/dev/null | grep -q .; then
    [ -n "${VAL[NODE_PUBLIC_IP]}" ] || die "port 53 is in use on this machine (systemd-resolved?): set NODE_PUBLIC_IP so the nameserver listens on that address only"
    VAL[DNS_BIND_ADDR]="${VAL[NODE_PUBLIC_IP]}"
    warn "port 53 is already in use on this machine: the nameserver listens on ${VAL[NODE_PUBLIC_IP]}:53 only (DNS_BIND_ADDR)"
  fi
  [ "${VAL[PANEL_INSTANCE]}" = main ] || warn "PANEL_INSTANCE=${VAL[PANEL_INSTANCE]} (normally main)"
}

write_node_env() {
  local dir tmp key
  dir="$(dirname "$ENV_FILE")"
  mkdir -p "$dir"; chmod 700 "$dir"
  tmp="$(mktemp "$dir/.panel.env.XXXXXX")"; chmod 600 "$tmp"
  pg_cleanup_add rm -f "$tmp"
  {
    printf '# /etc/panel/panel.env (remote node) - written by deploy/install.sh --node-only.\n'
    for key in "${NODE_KEYS[@]}"; do printf '%s=%s\n' "$key" "${VAL[$key]}"; done
    local extra=0
    for key in "${OLD_ORDER[@]}"; do
      [[ " ${NODE_KEYS[*]} " == *" $key "* ]] && continue
      [ "$extra" = 1 ] || { printf '\n# --- other ---\n'; extra=1; }
      printf '%s=%s\n' "$key" "${OLD[$key]}"
    done
  } > "$tmp"
  if [ -f "$ENV_FILE" ] && cmp -s <(grep -v '^# /etc/panel' "$tmp") <(grep -v '^# /etc/panel' "$ENV_FILE"); then
    rm -f "$tmp"; chmod 600 "$ENV_FILE"; log "panel.env unchanged ($ENV_FILE)"
  else
    mv -f "$tmp" "$ENV_FILE"
    pg__item ok "written: $ENV_FILE (mode 600)"
  fi
  [ "$DRY_RUN" = 1 ] || chown root:root "$ENV_FILE" "$dir"
}

# Steps 5-7 of a node (see node_main); a DNS-only node has only step 5.
start_node() {
  local dns=0 t; [ "${VAL[NODE_ROLE]}" = dns ] && dns=1
  if [ "$SKIP_START" = 1 ]; then
    log "--no-start: nothing started"
    for t in "Starting the daemon" "Images (Caddy, MariaDB)" "Starting Caddy and MariaDB"; do
      pg_step "$t"; pg_skip "--no-start"
      [ "$dns" = 0 ] || break
    done
    return
  fi
  pg_step "Starting the daemon"
  log "(re)starting daemon"
  run systemctl enable panel-daemon.service
  run systemctl restart panel-daemon.service
  if [ "$dns" = 1 ]; then
    # Geen Caddy en geen MariaDB; Knot start de daemon zelf (deploy/dns.sh) zodra het panel hem kent.
    log "DNS-only node: no Caddy, no MariaDB; the daemon starts Knot DNS (deploy/dns.sh) once the panel knows the node"
    if [ "$DRY_RUN" = 0 ] && command -v ufw >/dev/null && ufw status 2>/dev/null | grep -q '^Status: active'; then
      local p
      for p in 53/udp 53/tcp "${VAL[DAEMON_TLS_PORT]}/tcp"; do run ufw allow "$p" >/dev/null; done
    fi
    return
  fi
  if [ "$ROUTE" = prebuilt ]; then pg_step "Images (Caddy of release $RELEASE, MariaDB)"; else pg_step "Images (Caddy built on this machine, MariaDB)"; fi
  prepare_images
  pg_step "Starting Caddy and MariaDB"
  if [ "$ROUTE" = prebuilt ]; then log "starting Caddy + MariaDB with the images of release $RELEASE (docker compose up -d --no-build)"
  else log "starting Caddy + MariaDB (docker compose up -d --build)"; fi
  compose_start
  # Firewall: alleen als ufw actief is.
  if [ "$DRY_RUN" = 0 ] && command -v ufw >/dev/null && ufw status 2>/dev/null | grep -q '^Status: active'; then
    local p ports=(80/tcp 443/tcp 443/udp "${VAL[SFTP_PORT]}/tcp")
    [ "${VAL[HTTP_MODE]}" = relay ] && ports=("${VAL[SFTP_PORT]}/tcp")   # HTTP(S) gaat uitgaand naar de relay-node
    [ "${VAL[HTTP_MODE]}" = npm ] && ports=("${VAL[SFTP_PORT]}/tcp")     # 80/443 zijn van Nginx Proxy Manager
    [ "${VAL[DNS_SECONDARY]}" = 1 ] && ports+=(53/udp 53/tcp)            # secundaire nameserver
    for p in "${ports[@]}"; do run ufw allow "$p" >/dev/null; done
  fi
}

node_summary() {
  local lines=("${PG_D}Node${PG_RST}        ${PG_B}${VAL[NODE_DOMAIN]}${PG_RST} ${PG_D}(panel ${VAL[PANEL_URL]})${PG_RST}"
               "${PG_D}Next${PG_RST}        Check Admin > Nodes in the panel: the node should be online")
  box_commands lines
  lines+=("" "${PG_D}Images${PG_RST}      $(route_summary)" "${PG_D}Settings${PG_RST}    $ENV_FILE")
  if [ "$DRY_RUN" = 1 ]; then pg_finish "Dry run finished" "${lines[@]}"; else pg_finish "Node installed" "${lines[@]}"; fi
  printf '\n'
  note "Files: unit $UNIT_DST, daemon $BIN_DST; compose: PANEL_ENV_FILE=$ENV_FILE docker compose --env-file $ENV_FILE -f $COMPOSE_FILE ps"
  if [ "${VAL[NODE_ROLE]}" = dns ]; then
    note "DNS-only node: the daemon (NODE_ROLE=dns) and Knot DNS only. The panel never places servers or sites here."
    note "DNS: an A record for ${VAL[NODE_DOMAIN]} pointing to this machine. Open 53/udp, 53/tcp and ${VAL[DAEMON_TLS_PORT]}/tcp (the daemon, https for the panel)."
    note "In the panel the node must be a DNS-only node with port ${VAL[DAEMON_TLS_PORT]} (Admin > Nodes > Add node > Only DNS)."
    note "To make it a full node later: run install.sh --node-only again without --dns-only."
  elif [ "${VAL[HTTP_MODE]}" = npm ]; then
    note "Behind Nginx Proxy Manager: Caddy listens without TLS on ${VAL[NPM_CADDY_ADDR]}. Set NPM (URL, user, password) in the panel: Admin > Nodes > this node."
    note "DNS: an A record for ${VAL[NODE_DOMAIN]} pointing to this machine (NPM). Open ${VAL[SFTP_PORT]} (SFTP) and the game ports."
  elif [ "${VAL[HTTP_MODE]}" = relay ]; then
    note "HTTP(S) via a relay node (set in the panel: Admin > Nodes > HTTP(S) entry): ${VAL[NODE_DOMAIN]} must point to the relay node."
    note "Ports 80/443 are not used here; open ${VAL[SFTP_PORT]} (SFTP) and the game ports."
  else
    note "DNS: an A record for ${VAL[NODE_DOMAIN]} pointing to this machine. Open ports 80, 443 and ${VAL[SFTP_PORT]} (SFTP)."
  fi
  if [ "${VAL[DNS_SECONDARY]}" = 1 ]; then
    note "Secondary nameserver: the daemon enrolls this node with the panel and starts Knot DNS (deploy/dns.sh) on port 53."
    note "Firewall: allow 53/udp and 53/tcp from anywhere (also at your provider); the zone transfers go out over TCP 53 to the panel machine."
    note "Glue records and the port check: Admin > Nodes > this node > DNS."
  fi
  [ "$DRY_RUN" = 1 ] && note "(dry-run: everything is under $ROOT)"
  return 0
}

# Steps of a node: 7, a DNS-only node 5 (get.sh counts on these numbers: install_steps there).
node_main() {
  if [ "$DNS_ONLY" = 1 ]; then pg_init 5 "$INSTALL_LOG" "install.sh --node-only --dns-only"
  else pg_init 7 "$INSTALL_LOG" "install.sh --node-only"; fi
  pg_header "node installer" "$PANEL_VERSION" "$PANEL_STAGE"
  pg_step "Checking requirements"
  check_requirements
  read_existing
  pg_busy "checking for a prebuilt release" choose_route
  check_go
  pg_step "Configuration ($ENV_FILE)"
  collect_node_values
  apply_route
  check_ports
  write_node_env
  pg_step "Daemon (panel-daemon)"
  install_daemon
  pg_step "systemd unit"
  install_unit
  start_node
  node_summary
}

set_emergency_password() {
  [ "$NODE_ONLY" = 1 ] && die "--set-emergency-password is for the panel host, not for --node-only"
  [ -f "$ENV_FILE" ] || die "$ENV_FILE not found: install the panel first"
  command -v docker >/dev/null || die "docker is missing"
  if [ "$DRY_RUN" = 1 ]; then
    printf '[dry-run] docker exec -it panel-web node apps/web/emergency-cli.mjs\n'
    return 0
  fi
  log "setting the emergency account password (panel-web container)"
  docker exec -it panel-web node apps/web/emergency-cli.mjs
}

disable_emergency() {
  [ "$NODE_ONLY" = 1 ] && die "--disable-emergency is for the panel host, not for --node-only"
  [ -f "$ENV_FILE" ] || die "$ENV_FILE not found: install the panel first"
  command -v docker >/dev/null || die "docker is missing"
  if [ "$DRY_RUN" = 1 ]; then
    printf '[dry-run] docker exec panel-web node apps/web/emergency-cli.mjs --disable\n'
    return 0
  fi
  log "disabling the emergency account (panel-web container)"
  docker exec panel-web node apps/web/emergency-cli.mjs --disable
}

# Alleen de daemon-binary (voor deploy/panel-restore.sh op een nieuwe machine): geen panel.env, unit of stack.
daemon_to() {
  command -v docker >/dev/null || command -v go >/dev/null || [ -n "$DAEMON_BIN_SRC" ] || die "docker or go is needed to get the daemon"
  pg_init 0 "" "install.sh --daemon-to"
  read_existing
  choose_route
  BIN_DST="$DAEMON_TO"
  mkdir -p "$(dirname "$BIN_DST")"
  install_daemon
  [ -x "$BIN_DST" ] || die "the daemon could not be downloaded or built"
}

if [ "$SET_EMERGENCY" = 1 ] && [ "$DISABLE_EMERGENCY" = 1 ]; then die "use --set-emergency-password or --disable-emergency, not both"
elif [ -n "$DAEMON_TO" ]; then [ "$DRY_RUN" = 0 ] || die "--daemon-to cannot be combined with --dry-run"; daemon_to
elif [ "$SET_EMERGENCY" = 1 ]; then set_emergency_password
elif [ "$DISABLE_EMERGENCY" = 1 ]; then disable_emergency
elif [ "$RESET_SETUP_CODE" = 1 ]; then reset_setup_code
elif [ "$NODE_ONLY" = 1 ]; then node_main; else main; fi
