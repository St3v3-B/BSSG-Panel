#!/usr/bin/env bash
# Updates a remote node (daemon + Caddy, installed by deploy/join/join.sh) to a panel release, on the node itself.
#
# Started by the daemon (POST /api/node-update, daemon/internal/nodeupdate) as its own systemd unit (systemd-run), so a
# restart of panel-daemon does not stop it; or by hand through `curl -fsSL <panel>/join | sudo bash -s -- --update <version>`
# (join.sh runs it in the foreground). It ships in the node files of the panel (/join/files.tar.gz) together with
# deploy/lib/release-verify.sh and deploy/rebrand-migrate.sh.
#
#   node-update.sh --to VERSION [--commit SHA] [--from SHA] [--files DIR] [--state-dir DIR] [--log FILE]
#                  [--timeout SECONDS] [--panel-url URL]
#
# Steps (status in <state dir>/status.json: state running|success|failed|rolled_back, step, from, to, error):
#   1. verify   SHA256SUMS of release v<VERSION> with its cosign signature (same identities and pinned cosign as
#               install.sh: release_signer_identities, deploy/lib/release-verify.sh), the daemon binary against it, and the
#               prebuilt Caddy image (compose profile caddy) against the signed digest in IMAGES.
#               PANEL_VERIFY (panel.env): empty = require for the daemon, warn for the images (as install.sh). warn/off and
#               no release: the daemon of the panel (/join/daemon/<arch>, sha256 from the panel) instead; an image that
#               fails with warn keeps the current Caddy image.
#   2. backup   binary, systemd unit, panel.env and the node files to <state dir>/rollback
#   3. apply    node files (--files: the extracted files.tar.gz of the panel), unit, binary, PANEL_IMAGE_TAG
#   4. restart  systemctl restart panel-daemon (KillMode=process: game servers keep running; the new daemon adopts their
#               containers), docker compose up -d --no-deps for the Caddy service (MariaDB is not touched)
#   5. health   the new daemon answers GET /api/system on 127.0.0.1:$DAEMON_PORT with the commit of the new binary within
#               --timeout seconds (default 120); otherwise everything from step 2 goes back (state rolled_back).
#
# Paths (tests only, with NODE_UPDATE_TEST=1): PANEL_ENV_FILE, NODE_UPDATE_BIN, NODE_UPDATE_UNIT, PANEL_RELEASE_BASE_URL,
# PANEL_VERIFY_TEST_KEY, NODE_UPDATE_NO_SYSTEMD=1 (skip daemon-reload). Docker and systemctl come from PATH.
set -Eeuo pipefail

SELF_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
TO="" COMMIT="" FROM="" FILES="" STATE_DIR="" LOG="" TIMEOUT=120 PANEL_URL_ARG=""
usage() { sed -n '2,30p' "$0" | sed 's/^# \{0,1\}//'; }
while [ $# -gt 0 ]; do
  case "$1" in
    --to) TO="${2:-}"; shift ;;
    --commit) COMMIT="${2:-}"; shift ;;
    --from) FROM="${2:-}"; shift ;;
    --files) FILES="${2:-}"; shift ;;
    --state-dir) STATE_DIR="${2:-}"; shift ;;
    --log) LOG="${2:-}"; shift ;;
    --timeout) TIMEOUT="${2:-}"; shift ;;
    --panel-url) PANEL_URL_ARG="${2:-}"; shift ;;
    -h|--help) usage; exit 0 ;;
    *) echo "unknown option: $1" >&2; exit 2 ;;
  esac
  shift
done
[[ "$TO" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || { echo "--to must be a version (MAJOR.MINOR.PATCH)" >&2; exit 2; }
[ -z "$COMMIT" ] || [[ "$COMMIT" =~ ^[0-9a-f]{7,40}$ ]] || { echo "--commit must be a hex commit" >&2; exit 2; }
[ -z "$FROM" ] || [[ "$FROM" =~ ^[0-9a-f]{7,40}$ ]] || FROM=""
[[ "$TIMEOUT" =~ ^[0-9]{1,4}$ ]] && [ "$TIMEOUT" -ge 10 ] || { echo "--timeout must be 10-9999 seconds" >&2; exit 2; }

TEST="${NODE_UPDATE_TEST:-0}"
if [ "$TEST" != 1 ]; then
  [ "$(id -u)" = 0 ] || { echo "run as root" >&2; exit 1; }
  unset NODE_UPDATE_BIN NODE_UPDATE_UNIT PANEL_RELEASE_BASE_URL PANEL_VERIFY_TEST_KEY NODE_UPDATE_NO_SYSTEMD
fi
ENV_FILE="${PANEL_ENV_FILE:-/etc/panel/panel.env}"
BIN="${NODE_UPDATE_BIN:-/usr/local/bin/panel-daemon}"
UNIT_DST="${NODE_UPDATE_UNIT:-/etc/systemd/system/panel-daemon.service}"
[ -f "$ENV_FILE" ] || { echo "$ENV_FILE is missing" >&2; exit 1; }
envget() { sed -n "s/^$1=//p" "$ENV_FILE" | tail -1; }
DATA_DIR="$(envget DATA_DIR)"; DATA_DIR="${DATA_DIR:-/var/lib/panel}"
INSTALL_DIR="$(envget NODE_COMPOSE_DIR)"; INSTALL_DIR="${INSTALL_DIR:-/opt/panel-node}"
STATE_DIR="${STATE_DIR:-$DATA_DIR/node-update}"
mkdir -p "$STATE_DIR"; chmod 700 "$STATE_DIR"
[ -z "$LOG" ] || exec >>"$LOG" 2>&1

# shellcheck source=/deploy/rebrand-migrate.sh
source "$SELF_DIR/rebrand-migrate.sh"
# shellcheck source=/deploy/lib/release-verify.sh
source "$SELF_DIR/lib/release-verify.sh"
PG_CURL=(curl)
[ "${HARBOR_IPV6:-0}" = 1 ] || PG_CURL=(curl -4)
[ "$TEST" = 1 ] && PG_CURL=(curl)

ts() { date -u +%Y-%m-%dT%H:%M:%SZ; }
log() { printf '%s %s\n' "$(ts)" "$*"; }
STARTED="$(ts)" STEP="start" STATE=running ERR=""
jstr() { local s; s="$(printf '%s' "$1" | tr -d '\000-\010\013-\037')"; s="${s//\\/\\\\}"; s="${s//\"/\\\"}"; s="${s//$'\n'/\\n}"; s="${s//$'\t'/\\t}"; printf '"%s"' "$s"; }
write_status() {
  local fin=null tmp
  [ "$STATE" = running ] || fin="$(jstr "$(ts)")"
  tmp="$(mktemp "$STATE_DIR/.status.XXXXXX")"
  printf '{"state":%s,"from":%s,"to":%s,"commit":%s,"step":%s,"started":%s,"finished":%s,"error":%s,"pid":%s}\n' \
    "$(jstr "$STATE")" "$(jstr "$FROM")" "$(jstr "$TO")" "$(jstr "$COMMIT")" "$(jstr "$STEP")" "$(jstr "$STARTED")" "$fin" \
    "$([ -n "$ERR" ] && jstr "$ERR" || echo null)" "$$" > "$tmp"
  mv -f "$tmp" "$STATE_DIR/status.json"
}
step() { STEP="$1"; log "== $1"; write_status; }
finish() { STATE="$1" ERR="${2:-}"; write_status; log "== result: $1${2:+ ($2)}"; }
fail() { finish failed "$1"; exit 1; }
WORK=""
APPLIED=0
# Unexpected error: before the switch nothing changed yet (failed), after it everything goes back (rolled_back).
# shellcheck disable=SC2329 # called through the EXIT trap
on_exit() {
  local rc=$?
  trap - EXIT
  if [ "$STATE" = running ]; then
    if [ "$APPLIED" = 1 ]; then rollback "unexpected error in step $STEP (exit $rc)"; else finish failed "unexpected error in step $STEP (exit $rc)"; fi
  fi
  [ -z "$WORK" ] || rm -rf "$WORK"
  exit "$rc"
}
trap on_exit EXIT

exec 9>"$STATE_DIR/lock"
flock -n 9 || { echo "another node update is running" >&2; exit 1; }

log "node update to $TO${COMMIT:+ (commit $COMMIT)} on $(hostname 2>/dev/null || echo ?)"
write_status

# ------------------------------------------------------------------ checks
step check
NODE_TOKEN="$(envget NODE_TOKEN)"
DAEMON_PORT="$(envget DAEMON_PORT)"; DAEMON_PORT="${DAEMON_PORT:-8443}"
[ -n "$NODE_TOKEN" ] || fail "NODE_TOKEN is missing in $ENV_FILE"
[ -f "$INSTALL_DIR/docker-compose.node.yml" ] || fail "no node files in $INSTALL_DIR (not a node installed by join.sh)"
if [ -d "$INSTALL_DIR/../.git" ]; then fail "this node runs from a checkout ($INSTALL_DIR): update it with deploy/upgrade.sh there"; fi
ARCH="$(host_arch)" || fail "unsupported architecture $(uname -m)"
system_json() { "${PG_CURL[@]}" -fsS -m 5 -H "Authorization: Bearer $NODE_TOKEN" "http://127.0.0.1:$DAEMON_PORT/api/system" 2>/dev/null; }
commit_of() { local j="$1" c; c="$(sed -n 's/.*"commit": *"\([0-9a-f]\{7,40\}\)".*/\1/p' <<<"$j" | head -1)"; [ -n "$c" ] || c="$(sed -n 's/.*"version": *"[^"]*-\([0-9a-f]\{7,40\}\)".*/\1/p' <<<"$j" | head -1)"; printf '%s' "$c"; }
if [ -z "$FROM" ]; then FROM="$(commit_of "$(system_json || true)")"; fi
log "current daemon commit: ${FROM:-unknown}"
VERIFY="${PANEL_VERIFY:-$(envget PANEL_VERIFY)}"
case "$VERIFY" in ""|require|warn|off) ;; *) fail "PANEL_VERIFY=$VERIFY is not require, warn or off" ;; esac
VERIFY_DAEMON=require VERIFY_IMAGES=warn
[ -z "$VERIFY" ] || VERIFY_DAEMON="$VERIFY" VERIFY_IMAGES="$VERIFY"
log "signature check (PANEL_VERIFY): daemon $VERIFY_DAEMON, images $VERIFY_IMAGES"
PANEL_URL="${PANEL_URL_ARG:-$(envget PANEL_URL)}"
ROLE="$(envget NODE_ROLE)"
PROFILE=""
if [ "$ROLE" != dns ] && [ -n "$(envget CADDY_ADMIN_URL)" ]; then
  case "$(envget HTTP_MODE)" in relay) PROFILE=caddy-relay ;; npm) PROFILE=caddy-npm ;; *) PROFILE=caddy ;; esac
fi

# ------------------------------------------------------------------ verify
step verify
WORK="$(mktemp -d "$STATE_DIR/.work.XXXXXX")"
REL_URL="${PANEL_RELEASE_BASE_URL:-$(release_download_base "$TO")}/v$TO"
REL=unavailable REL_WHY="" SUMS=""
if "${PG_CURL[@]}" -fsSL -m 30 -o "$WORK/SHA256SUMS" "$REL_URL/SHA256SUMS" 2>/dev/null; then
  SUMS="$(cat "$WORK/SHA256SUMS")"
  if [ "$VERIFY_DAEMON" = off ] && [ "$VERIFY_IMAGES" = off ]; then REL=unsigned
  elif ! "${PG_CURL[@]}" -fsSL -m 30 -o "$WORK/SHA256SUMS.sigstore.json" "$REL_URL/SHA256SUMS.sigstore.json" 2>/dev/null; then
    REL=failed REL_WHY="release v$TO has no signature ($REL_URL/SHA256SUMS.sigstore.json is missing)"
  elif ! get_cosign "$DATA_DIR/tools"; then
    REL=failed REL_WHY="cannot check the signature: $COSIGN_WHY"
  elif signer="$(cosign_verify_sums "$TO" "$WORK")"; then
    REL=ok; log "signature of SHA256SUMS OK (${signer})"
  else
    REL=failed REL_WHY="the signature of SHA256SUMS of release v$TO is not valid ($signer)"
  fi
else
  REL_WHY="could not download $REL_URL/SHA256SUMS"
fi
[ -z "$REL_WHY" ] || log "release: $REL_WHY"

NEW_BIN="$WORK/panel-daemon"
daemon_from_release() {
  local want got
  want="$(awk -v f="panel-daemon-linux-$ARCH" '$2 == f || $2 == "*" f {print $1; exit}' <<<"$SUMS")"
  [[ "$want" =~ ^[0-9a-f]{64}$ ]] || { REL_WHY="no checksum for panel-daemon-linux-$ARCH in SHA256SUMS"; return 1; }
  "${PG_CURL[@]}" -fsSL -m 600 -o "$NEW_BIN" "$REL_URL/panel-daemon-linux-$ARCH" 2>/dev/null || { REL_WHY="could not download $REL_URL/panel-daemon-linux-$ARCH"; return 1; }
  got="$(sha256_of "$NEW_BIN")"
  [ "$got" = "$want" ] || { REL_WHY="checksum mismatch for panel-daemon-linux-$ARCH (SHA256SUMS: $want, downloaded: $got)"; return 1; }
}
daemon_from_panel() {
  local want got
  [ -n "$PANEL_URL" ] || return 1
  want="$("${PG_CURL[@]}" -fsSL -m 30 "$PANEL_URL/join/daemon/$ARCH.sha256" 2>/dev/null | awk '{print $1; exit}')" || return 1
  [[ "$want" =~ ^[0-9a-f]{64}$ ]] || return 1
  "${PG_CURL[@]}" -fsSL -m 600 -o "$NEW_BIN" "$PANEL_URL/join/daemon/$ARCH" 2>/dev/null || return 1
  got="$(sha256_of "$NEW_BIN")"; [ "$got" = "$want" ]
}
DAEMON_SRC=""
if { [ "$REL" = ok ] || [ "$REL" = unsigned ] || { [ "$REL" = failed ] && [ "$VERIFY_DAEMON" = off ]; }; } && daemon_from_release; then
  DAEMON_SRC="release v$TO"
elif [ "$VERIFY_DAEMON" = require ]; then
  fail "the daemon of release v$TO failed verification: ${REL_WHY:-unknown}. Nothing was changed (PANEL_VERIFY=require)"
elif daemon_from_panel; then
  DAEMON_SRC="the panel ($PANEL_URL/join/daemon/$ARCH, PANEL_VERIFY=$VERIFY_DAEMON: ${REL_WHY:-no release})"
else
  fail "no daemon binary: ${REL_WHY:-no release} and the panel did not serve one"
fi
chmod 755 "$NEW_BIN"
"$NEW_BIN" version >/dev/null 2>&1 || fail "the downloaded daemon does not run on this machine"
# The health check waits for the commit the new binary was built from (`panel-daemon commit`); --commit (the commit of
# the panel) only when the binary does not know its own (a development build).
NEW_COMMIT="$("$NEW_BIN" commit 2>/dev/null | head -1 || true)"
[[ "$NEW_COMMIT" =~ ^[0-9a-f]{7,40}$ ]] && EXPECT="$NEW_COMMIT" || EXPECT="$COMMIT"
[ -z "$COMMIT" ] || [ "$EXPECT" = "$COMMIT" ] || [[ "$COMMIT" == "$EXPECT"* ]] || [[ "$EXPECT" == "$COMMIT"* ]] || log "note: the release daemon has commit $EXPECT, the panel runs $COMMIT"
log "daemon binary OK from $DAEMON_SRC"

# Caddy (compose profile caddy only; relay/npm use caddy:2): the prebuilt image of the release, checked against IMAGES.
CADDY_IMG="" CADDY_ENV=()
compose() { PANEL_ENV_FILE="$ENV_FILE" COMPOSE_PROFILES="$PROFILE" docker compose --env-file "$ENV_FILE" -f "$INSTALL_DIR/docker-compose.node.yml" "$@"; }
if [ "$PROFILE" = caddy ] && [ -n "$(envget PANEL_IMAGE_PREFIX)" ] && [ "$(envget PANEL_PREBUILT)" != 0 ]; then
  reg="$(envget PANEL_IMAGE_REGISTRY)"; reg="$(release_image_registry "${reg:-ghcr.io/harbor-panel}" "$TO")"
  prefix="$(migrated_image_prefix "$(envget PANEL_IMAGE_PREFIX)" "$TO")"
  # A default prefix follows the registry of the release; a custom prefix (mirror) stays.
  case "$prefix" in ghcr.io/st3v3-b/harbor-panel-|ghcr.io/harbor-panel/harbor-panel-) prefix="${reg%/}/harbor-panel-" ;; esac
  img="${prefix}caddy:$TO"
  why=""
  if ! docker pull --quiet "$img" >/dev/null 2>&1; then why="could not pull $img"
  elif [ "$VERIFY_IMAGES" != off ]; then
    want=""
    if [ "$REL" != ok ]; then why="${REL_WHY:-SHA256SUMS of release v$TO not checked}"
    elif ! want_sum="$(awk '$2 == "IMAGES" || $2 == "*IMAGES" {print $1; exit}' <<<"$SUMS")" || ! [[ "$want_sum" =~ ^[0-9a-f]{64}$ ]]; then why="SHA256SUMS of release v$TO lists no IMAGES"
    elif ! "${PG_CURL[@]}" -fsSL -m 30 -o "$WORK/IMAGES" "$REL_URL/IMAGES" 2>/dev/null; then why="could not download $REL_URL/IMAGES"
    elif [ "$(sha256_of "$WORK/IMAGES")" != "$want_sum" ]; then why="IMAGES of release v$TO does not match SHA256SUMS"
    else
      want="$(awk '$1 == "caddy" {print $2; exit}' "$WORK/IMAGES")"; want="${want##*@}"
      got="$(docker image inspect --format '{{range .RepoDigests}}{{println .}}{{end}}' "$img" 2>/dev/null | sed -n 's|^.*@\(sha256:[0-9a-f]\{64\}\)$|\1|p' | grep -Fx -- "$want" | head -1 || true)"
      [[ "$want" =~ ^sha256:[0-9a-f]{64}$ ]] || why="IMAGES of release v$TO has no digest for caddy"
      [ -n "$why" ] || [ "$got" = "$want" ] || why="image $img does not have the signed digest $want"
    fi
  fi
  if [ -z "$why" ]; then
    CADDY_IMG="$img"; CADDY_ENV=("PANEL_IMAGE_REGISTRY=$reg" "PANEL_IMAGE_PREFIX=$prefix" "PANEL_IMAGE_TAG=$TO")
    log "Caddy image OK: $img"
  elif [ "$VERIFY_IMAGES" = require ]; then
    fail "the Caddy image of release v$TO failed verification: $why. Nothing was changed (PANEL_VERIFY=require)"
  else
    log "warning: $why; keeping the current Caddy image (PANEL_VERIFY=$VERIFY_IMAGES)"
  fi
fi
if [ -n "$FILES" ]; then
  [ -f "$FILES/docker-compose.node.yml" ] || fail "--files $FILES has no docker-compose.node.yml"
fi

# ------------------------------------------------------------------ backup
step backup
RB="$STATE_DIR/rollback"
rm -rf "$RB"; mkdir -p "$RB"
cp -a "$BIN" "$RB/panel-daemon"
[ -f "$UNIT_DST" ] && cp -a "$UNIT_DST" "$RB/panel-daemon.service"
cp -a "$ENV_FILE" "$RB/panel.env"
cp -a "$INSTALL_DIR" "$RB/node-files"
log "backup in $RB"

# ------------------------------------------------------------------ apply
reload_units() { [ "${NODE_UPDATE_NO_SYSTEMD:-0}" = 1 ] || systemctl daemon-reload; }
caddy_up() {
  [ -n "$PROFILE" ] || return 0
  local svc="$PROFILE"
  if [ "$PROFILE" = caddy ] && [ -z "$(envget PANEL_IMAGE_PREFIX)" ]; then compose build caddy || return 1; fi
  compose up -d --no-deps --no-build "$svc"
}
set_env() { # KEY=VALUE ...: replaces or appends, atomically, mode 600
  local tmp kv k
  tmp="$(mktemp "$(dirname "$ENV_FILE")/.panel.env.XXXXXX")"; chmod 600 "$tmp"
  cp "$ENV_FILE" "$tmp"
  for kv in "$@"; do
    k="${kv%%=*}"
    if grep -q "^$k=" "$tmp"; then sed -i "s|^$k=.*|${kv//|/\\|}|" "$tmp"; else printf '%s\n' "$kv" >> "$tmp"; fi
  done
  mv -f "$tmp" "$ENV_FILE"
}
rollback() {
  local why="$1"
  STEP=rollback; log "== rollback: $why"; write_status
  cp -a "$RB/panel-daemon" "$BIN.rollback" && mv -f "$BIN.rollback" "$BIN" || true
  [ -f "$RB/panel-daemon.service" ] && cp -a "$RB/panel-daemon.service" "$UNIT_DST" || true
  cp -a "$RB/panel.env" "$ENV_FILE" || true
  if [ -d "$RB/node-files" ]; then rm -rf "$INSTALL_DIR.failed"; mv "$INSTALL_DIR" "$INSTALL_DIR.failed" && cp -a "$RB/node-files" "$INSTALL_DIR" && rm -rf "$INSTALL_DIR.failed" || true; fi
  reload_units || true
  systemctl restart panel-daemon.service || true
  caddy_up || log "warning: could not start Caddy again after the rollback"
  if wait_healthy "$FROM" 60; then log "the old daemon runs again"; else log "warning: the old daemon did not answer within 60 s after the rollback"; fi
  finish rolled_back "$why"
  [ -z "$WORK" ] || rm -rf "$WORK"
  exit 1
}
wait_healthy() { # <commit or empty> <seconds>
  local want="$1" end=$((SECONDS + $2)) j c
  while [ "$SECONDS" -lt "$end" ]; do
    if j="$(system_json)"; then
      c="$(commit_of "$j")"
      if [ -z "$want" ]; then return 0; fi
      if [ -n "$c" ] && { [[ "$c" == "$want"* ]] || [[ "$want" == "$c"* ]]; }; then return 0; fi
    fi
    sleep 2
  done
  return 1
}

step apply
APPLIED=1
if [ -n "$FILES" ]; then
  rm -f "$INSTALL_DIR/release.env"
  cp -a "$FILES/." "$INSTALL_DIR/"
  [ ! -f "$INSTALL_DIR/systemd/panel-daemon.service" ] || install -m 0644 "$INSTALL_DIR/systemd/panel-daemon.service" "$UNIT_DST"
  log "node files updated in $INSTALL_DIR"
fi
[ "${#CADDY_ENV[@]}" -eq 0 ] || set_env "${CADDY_ENV[@]}"
cp -a "$NEW_BIN" "$BIN.new" && mv -f "$BIN.new" "$BIN"
log "daemon installed: $BIN"
reload_units

step restart
# KillMode=process: only the daemon process stops; the game containers keep running and the new daemon adopts them.
systemctl restart panel-daemon.service || rollback "systemctl restart panel-daemon failed"
if ! caddy_up; then rollback "could not start Caddy (${PROFILE})"; fi
[ -z "$CADDY_IMG" ] || log "Caddy runs $CADDY_IMG"

step health
if ! wait_healthy "$EXPECT" "$TIMEOUT"; then
  rollback "the new daemon did not come online${EXPECT:+ with commit ${EXPECT:0:12}} within $TIMEOUT s"
fi
log "the new daemon is online"
rm -rf "$RB"
finish success
exit 0
