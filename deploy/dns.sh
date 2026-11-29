#!/usr/bin/env bash
# Secondary nameserver of a node (Knot DNS, compose profile "dns" in docker-compose.node.yml). Used by the daemon
# (it writes $DATA_DIR/dns/knot.conf with the settings from the panel first) and by hand:
#
#   sudo dns.sh enable    # start (or recreate) the Knot container; needs knot.conf (exit 3 without it)
#   sudo dns.sh disable   # stop and remove the container (zone data stays in the volume panel-knot-data)
#   sudo dns.sh reload    # knotc reload (after a new knot.conf)
#   sudo dns.sh status    # docker compose ps + knotc zone-status
#
# The daemon is the switch: it starts the service when the panel has the node as nameserver and stops it when that is
# turned off (Admin > Nodes > node > DNS). The container has restart: unless-stopped, so it survives reboots.
# Only the knot service is touched (--no-deps); Caddy and MariaDB of the node are never recreated here.
#
# Lives next to docker-compose.node.yml: /opt/panel-node (join.sh) or deploy/ in a checkout (install.sh --node-only).
# Exit codes: 0 ok, 2 usage, 3 no knot.conf, 1 other errors.
# Environment: PANEL_ENV_FILE (default /etc/panel/panel.env), DNS_CONF_DIR (default $DATA_DIR/dns),
#   DNS_CONTAINER (default panel-knot), DNS_DRY_RUN=1 (print the commands only).
set -euo pipefail

DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
COMPOSE_FILE="$DIR/docker-compose.node.yml"
ENV_FILE="${PANEL_ENV_FILE:-/etc/panel/panel.env}"

die() { echo "dns.sh: $*" >&2; exit 1; }
[ -f "$COMPOSE_FILE" ] || die "missing $COMPOSE_FILE"
[ -r "$ENV_FILE" ] || die "cannot read $ENV_FILE"

envval() { # last value of KEY in the env file, without surrounding quotes
  local v
  v="$(sed -n "s/^$1=//p" "$ENV_FILE" | tail -1)"
  v="${v%\"}"; v="${v#\"}"; v="${v%\'}"; v="${v#\'}"
  printf '%s' "$v"
}
run() {
  if [ "${DNS_DRY_RUN:-0}" = 1 ]; then printf '[dry-run]'; printf ' %q' "$@"; printf '\n'; else "$@"; fi
}

DATA_DIR="$(envval DATA_DIR)"; DATA_DIR="${DATA_DIR:-/var/lib/panel}"
CONF_DIR="${DNS_CONF_DIR:-$DATA_DIR/dns}"
CONTAINER="${DNS_CONTAINER:-$(envval DNS_CONTAINER)}"; CONTAINER="${CONTAINER:-panel-knot}"

# Only the dns profile: COMPOSE_PROFILES from the env file (caddy, ...) must not start or stop anything else here.
# The daemon starts these scripts with panel.env in its own environment (systemd EnvironmentFile), loaded when the
# daemon started. Docker Compose prefers the process environment over --env-file, so a value changed in panel.env
# afterwards (e.g. DNS_BIND_ADDR) would silently lose to the stale copy. Drop every key of the env file from the
# environment first; compose then reads the current values from --env-file.
envfile_unsets() {
  local k
  while IFS= read -r k; do
    printf -- '-u\n%s\n' "$k"
  done < <(sed -nE 's/^[[:space:]]*(export[[:space:]]+)?([A-Za-z_][A-Za-z0-9_]*)=.*/\2/p' "$ENV_FILE" | sort -u)
}

compose() {
  local unsets; mapfile -t unsets < <(envfile_unsets)
  run env "${unsets[@]}" PANEL_ENV_FILE="$ENV_FILE" COMPOSE_PROFILES=dns DATA_DIR="$DATA_DIR" DNS_CONTAINER="$CONTAINER" \
    docker compose --env-file "$ENV_FILE" -f "$COMPOSE_FILE" "$@"
}

case "${1:-}" in
  enable)
    [ -f "$CONF_DIR/knot.conf" ] || { echo "dns.sh: $CONF_DIR/knot.conf is missing (the daemon writes it with the settings from the panel)" >&2; exit 3; }
    compose up -d --no-deps --force-recreate knot
    ;;
  disable)
    compose rm -sf knot
    ;;
  reload)
    run docker exec -u 53:53 "$CONTAINER" knotc -s /rundir/knot.sock reload
    ;;
  status)
    compose ps knot
    run docker exec -u 53:53 "$CONTAINER" knotc -s /rundir/knot.sock zone-status || true
    ;;
  *)
    echo "usage: dns.sh enable|disable|reload|status" >&2
    exit 2
    ;;
esac
