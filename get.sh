#!/usr/bin/env bash
# Harbor Panel installeren met één commando:
#
#   curl -fsSL https://raw.githubusercontent.com/harbor-panel/Harbor-Panel/main/get.sh | sudo bash
#
# Opties na `bash -s --` gaan door naar deploy/install.sh, bv. een remote node:
#   curl -fsSL .../get.sh | sudo bash -s -- --node-only --panel-url https://panel.example.com \
#     --node-domain node2.example.com --node-token <token> --acme-email admin@example.com --non-interactive
#
# Machine kapot? Een panelbackup terugzetten op een nieuwe machine (docs/disaster-recovery.md):
#   curl -fsSL .../get.sh | sudo bash -s -- --restore /root/panel-backup-20261129-030000.tar.zst.age
#   curl -fsSL .../get.sh | sudo DR_PASSWORD=... bash -s -- --restore sftp://backup@192.0.2.10/panel/<bestand> --key-file /root/key.txt
# (install.sh --restore start deploy/panel-restore.sh; de herstelsleutel wordt gevraagd als --key-file ontbreekt).
#
# Wat het doet: controleert root en Linux, installeert ontbrekende basispakketten (git, curl, openssl) en Docker
# (via https://get.docker.com; INSTALL_DOCKER=0 om dat te weigeren), haalt de repo op in $PANEL_DIR (een bestaande
# checkout wordt bijgewerkt, nooit over lokale wijzigingen heen) en start deploy/install.sh. De vragen van de
# installer komen van de terminal (/dev/tty), ook als dit script via een pipe binnenkomt. Staat het panel er al
# (/etc/panel/panel.env) en zijn er geen opties, dan draait het deploy/upgrade.sh in de bestaande checkout.
#
# Versie: zonder PANEL_REF de nieuwste release op main (de laatste commit op main die VERSION.md wijzigde, dezelfde die
# upgrade.sh installeert). Op een release haalt install.sh kant-en-klare images en de daemon-binary in plaats van alles
# te bouwen (zie docs/installation.md). PANEL_REF=main = de nieuwste commit van main (wordt lokaal gebouwd).
#
# Omgeving: PANEL_DIR (standaard /opt/harbor-panel; een bestaande checkout van vóór de naamswijziging in /opt/bssg-panel
# wordt gewoon verder gebruikt), PANEL_GIT_URL (standaard de GitHub-repo harbor-panel/Harbor-Panel; zolang die nog niet
# bestaat, vóór de overdracht vanaf St3v3-B, St3v3-B/Harbor-Panel), PANEL_REF (branch; leeg = nieuwste release op main),
# INSTALL_DOCKER (1/0, standaard 1). Alleen voor tests: PANEL_REBRAND_ORG_REACHABLE=1|0 (zie deploy/rebrand-migrate.sh).
set -euo pipefail

LEGACY_PANEL_DIR=/opt/bssg-panel # standaard t/m 0.8.x (BSSG Panel)
if [ -z "${PANEL_DIR:-}" ]; then
  PANEL_DIR=/opt/harbor-panel
  if [ ! -e "$PANEL_DIR" ] && [ -d "$LEGACY_PANEL_DIR/.git" ]; then PANEL_DIR="$LEGACY_PANEL_DIR"; fi
fi
# Repo-URL's (deploy/rebrand-migrate.sh): de organisatie (vanaf 0.9.2), St3v3-B/Harbor-Panel (0.9.0-0.9.1, na de
# overdracht doorgestuurd) en St3v3-B/BSSG-Panel (t/m 0.8.x).
ORG_GIT_URL=https://github.com/harbor-panel/Harbor-Panel.git
USER_GIT_URL=https://github.com/St3v3-B/Harbor-Panel.git
LEGACY_GIT_URL=https://github.com/St3v3-B/BSSG-Panel.git
GIT_URL_SET=0; [ -z "${PANEL_GIT_URL:-}" ] || GIT_URL_SET=1
PANEL_GIT_URL="${PANEL_GIT_URL:-$ORG_GIT_URL}"
RELEASE_ONLY=0; [ -n "${PANEL_REF:-}" ] || RELEASE_ONLY=1
PANEL_REF="${PANEL_REF:-main}"
INSTALL_DOCKER="${INSTALL_DOCKER:-1}"
ENV_FILE=/etc/panel/panel.env

if [ -t 1 ]; then B=$'\033[1m' R=$'\033[31m' N=$'\033[0m'; else B="" R="" N=""; fi
log() { printf '%s==>%s %s\n' "$B" "$N" "$*"; }
die() { printf '%serror:%s %s\n' "$R" "$N" "$*" >&2; exit 1; }

[ "$(uname -s)" = Linux ] || die "Harbor Panel runs on Linux (Debian/Ubuntu recommended)"
[ "$(id -u)" = 0 ] || die "run as root: curl -fsSL https://raw.githubusercontent.com/harbor-panel/Harbor-Panel/main/get.sh | sudo bash"
command -v systemctl >/dev/null || die "systemd is required"

pkg_install() {
  if command -v apt-get >/dev/null; then
    DEBIAN_FRONTEND=noninteractive apt-get update -qq && DEBIAN_FRONTEND=noninteractive apt-get install -y -qq "$@" >/dev/null
  elif command -v dnf >/dev/null; then dnf install -y -q "$@"
  elif command -v yum >/dev/null; then yum install -y -q "$@"
  elif command -v zypper >/dev/null; then zypper --non-interactive install "$@"
  else die "install these packages first: $*"; fi
}

missing=()
for c in git curl openssl; do command -v "$c" >/dev/null || missing+=("$c"); done
if [ ${#missing[@]} -gt 0 ]; then
  log "installing ${missing[*]}"
  pkg_install "${missing[@]}"
fi

if ! command -v docker >/dev/null; then
  [ "$INSTALL_DOCKER" = 1 ] || die "docker is missing (https://docs.docker.com/engine/install/)"
  log "installing Docker (get.docker.com)"
  curl -fsSL https://get.docker.com | sh >/dev/null
  systemctl enable --now docker >/dev/null 2>&1 || true
fi
docker compose version >/dev/null 2>&1 || die "the Docker Compose plugin is missing (docker compose)"

# Does the repository of the organisation exist yet (anonymous, short)? Before the transfer it does not; then the clone and
# the remote use St3v3-B/Harbor-Panel, which GitHub redirects after the transfer.
org_reachable() {
  case "${PANEL_REBRAND_ORG_REACHABLE:-}" in 1) return 0 ;; 0) return 1 ;; esac
  GIT_TERMINAL_PROMPT=0 GIT_ASKPASS=/bin/true timeout 20 git -c credential.helper= ls-remote --exit-code "$ORG_GIT_URL" HEAD >/dev/null 2>&1
}

# Al geïnstalleerd en geen opties: upgraden in de checkout waaruit het panel geïnstalleerd is (upgrade.sh haalt zelf
# origin/main op, test de gezondheid en rolt terug bij een fout).
if [ -f "$ENV_FILE" ] && [ $# -eq 0 ]; then
  repo="$(sed -n 's/^PANEL_REPO_DIR=//p' "$ENV_FILE" | tail -1)"
  [ -n "$repo" ] && [ -d "$repo/.git" ] || repo="$PANEL_DIR"
  [ -x "$repo/deploy/upgrade.sh" ] || die "Harbor Panel is installed ($ENV_FILE) but its checkout was not found; set PANEL_DIR"
  log "Harbor Panel is already installed: upgrading $repo"
  exec "$repo/deploy/upgrade.sh"
fi

# Without PANEL_REF: move the checkout to the latest release on the branch (last first-parent commit that changed
# VERSION.md), but never backwards past $1 (the commit the checkout was at before updating).
release_checkout() {
  [ "$RELEASE_ONLY" = 1 ] || return 0
  local rel
  rel="$(git -C "$PANEL_DIR" log -1 --first-parent --format=%H HEAD -- VERSION.md 2>/dev/null || true)"
  [ -n "$rel" ] && [ "$rel" != "$(git -C "$PANEL_DIR" rev-parse HEAD)" ] || return 0
  if [ -n "${1:-}" ] && ! git -C "$PANEL_DIR" merge-base --is-ancestor "$1" "$rel"; then return 0; fi
  log "using the latest release ($(git -C "$PANEL_DIR" log -1 --format=%h "$rel"); set PANEL_REF=main for the newest commit)"
  git -C "$PANEL_DIR" reset -q --hard "$rel"
}

if [ -d "$PANEL_DIR/.git" ]; then
  log "updating $PANEL_DIR"
  before="$(git -C "$PANEL_DIR" rev-parse HEAD)"
  if ! git -C "$PANEL_DIR" diff --quiet || ! git -C "$PANEL_DIR" diff --cached --quiet; then
    die "$PANEL_DIR has local changes; commit or remove them first"
  fi
  # Naamswijziging en overdracht (deploy/rebrand-migrate.sh): een origin die precies een oude repo-URL is gaat naar die
  # van de organisatie, zodra die bestaat (anders BSSG-Panel naar St3v3-B/Harbor-Panel). GitHub stuurt de oude ook door;
  # elke andere remote (fork, mirror) blijft staan.
  cur="$(git -C "$PANEL_DIR" config --get remote.origin.url 2>/dev/null || true)"
  case "$cur" in
    "$LEGACY_GIT_URL"|"$USER_GIT_URL")
      new="$USER_GIT_URL"; if org_reachable; then new="$ORG_GIT_URL"; fi
      if [ "$new" != "$cur" ]; then
        log "repository moved: origin -> $new"
        git -C "$PANEL_DIR" remote set-url origin "$new"
      fi ;;
  esac
  git -C "$PANEL_DIR" fetch -q origin "$PANEL_REF"
  git -C "$PANEL_DIR" checkout -q "$PANEL_REF" 2>/dev/null || git -C "$PANEL_DIR" checkout -q -b "$PANEL_REF" FETCH_HEAD
  git -C "$PANEL_DIR" merge -q --ff-only FETCH_HEAD || die "$PANEL_DIR cannot be fast-forwarded to $PANEL_REF"
  git -C "$PANEL_DIR" fetch -q --tags origin 2>/dev/null || true
  release_checkout "$before"
elif [ -e "$PANEL_DIR" ] && [ -n "$(ls -A "$PANEL_DIR" 2>/dev/null)" ]; then
  die "$PANEL_DIR exists and is not a git checkout; choose another PANEL_DIR"
else
  if [ "$GIT_URL_SET" = 0 ] && ! org_reachable; then PANEL_GIT_URL="$USER_GIT_URL"; fi
  log "downloading Harbor Panel to $PANEL_DIR"
  git clone -q --branch "$PANEL_REF" "$PANEL_GIT_URL" "$PANEL_DIR"
  release_checkout
fi
cd "$PANEL_DIR"
log "version $(git rev-parse --short HEAD)"

# De installer stelt vragen: lees ze van de terminal, ook als dit script via `curl | bash` binnenkomt.
interactive=1
for a in "$@"; do [ "$a" = --non-interactive ] && interactive=0; done
if [ "$interactive" = 1 ] && [ ! -t 0 ]; then
  if { : </dev/tty; } 2>/dev/null; then exec </dev/tty
  else die "no terminal for the installer's questions: add --non-interactive and the values as variables (see docs/installation.md)"; fi
fi

exec deploy/install.sh "$@"
