#!/usr/bin/env bash
# Turns the own DNS server (compose profile "dns": PowerDNS + dnsdist) on or off on the panel machine. Used by the
# daemon (POST /api/pdns/enable|disable, from Admin > Settings > DNS server) and by hand:
#
#   sudo deploy/dns-primary.sh enable    # COMPOSE_PROFILES += dns in panel.env, pull + start pdns and dnsdist (port 53 UDP+TCP)
#   sudo deploy/dns-primary.sh disable   # COMPOSE_PROFILES -= dns, stop both (zones stay in the database pdns)
#   sudo deploy/dns-primary.sh status    # docker compose ps of the DNS services
#
# The panel creates the database pdns and its user before it asks the daemon to enable (ensurePdnsDatabase); by hand,
# enable first in the panel or restart the panel once after setting the variables. The images are upstream images pinned
# by digest in docker-compose.yml (nothing is built). Infra containers are never recreated here (--no-deps).
#
# Not deploy/dns.sh: that one is the secondary nameserver of a node (Knot DNS, docker-compose.node.yml).
#
# Exit codes: 0 ok, 2 usage, 3 not configured (PDNS_API_KEY or PDNS_DB_PASSWORD empty),
# 4 port 53 is in use by something else, 1 other errors.
# Environment: PANEL_ENV_FILE (default /etc/panel/panel.env), DNS_DRY_RUN=1 (print the commands only).
set -euo pipefail

DEPLOY="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ENV_FILE="${PANEL_ENV_FILE:-/etc/panel/panel.env}"
DNS_SERVICES=(pdns dnsdist)

die() { echo "dns-primary.sh: $*" >&2; exit 1; }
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

PROFILES="$(envval COMPOSE_PROFILES)"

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
  local files=(-f "$DEPLOY/docker-compose.yml")
  [ "$(envval HTTP_MODE)" = npm ] && files+=(-f "$DEPLOY/docker-compose.npm.yml")
  local unsets; mapfile -t unsets < <(envfile_unsets)
  run env "${unsets[@]}" PANEL_ENV_FILE="$ENV_FILE" COMPOSE_PROFILES="$PROFILES" docker compose --env-file "$ENV_FILE" "${files[@]}" "$@"
}

# Writes COMPOSE_PROFILES=<list> into the env file (atomically, mode 600; adds the line when missing).
write_profiles() {
  local tmp
  if [ "${DNS_DRY_RUN:-0}" = 1 ]; then echo "[dry-run] COMPOSE_PROFILES=$1 in $ENV_FILE"; return; fi
  tmp="$(mktemp "$(dirname "$ENV_FILE")/.panel.env.XXXXXX")"
  chmod 600 "$tmp"
  if grep -q '^COMPOSE_PROFILES=' "$ENV_FILE"; then
    sed "s/^COMPOSE_PROFILES=.*/COMPOSE_PROFILES=$1/" "$ENV_FILE" > "$tmp"
  else
    { cat "$ENV_FILE"; printf 'COMPOSE_PROFILES=%s\n' "$1"; } > "$tmp"
  fi
  chown --reference="$ENV_FILE" "$tmp" 2>/dev/null || true
  mv -f "$tmp" "$ENV_FILE"
}

# Sets KEY=VALUE in the env file (replaces the line or appends it; atomically, mode 600).
set_envval() {
  local tmp
  if [ "${DNS_DRY_RUN:-0}" = 1 ]; then echo "[dry-run] $1=$2 in $ENV_FILE"; return; fi
  tmp="$(mktemp "$(dirname "$ENV_FILE")/.panel.env.XXXXXX")"
  if grep -q "^$1=" "$ENV_FILE"; then sed "s|^$1=.*|$1=$2|" "$ENV_FILE" > "$tmp"; else cat "$ENV_FILE" > "$tmp"; printf '%s=%s\n' "$1" "$2" >> "$tmp"; fi
  chmod 600 "$tmp"; mv -f "$tmp" "$ENV_FILE"
}

profiles_without_dns() {
  local p out=()
  for p in ${PROFILES//,/ }; do [ "$p" = dns ] || out+=("$p"); done
  local IFS=,; printf '%s' "${out[*]}"
}

# 0 when something other than our own dnsdist listens on port 53 of the bind address (e.g. systemd-resolved, a
# local resolver). Only checked for 0.0.0.0 / the given address; skipped in a dry run or without ss.
port53_taken() {
  [ "${DNS_DRY_RUN:-0}" = 1 ] && return 1
  command -v ss >/dev/null 2>&1 || return 1
  docker ps --filter name=^panel-dnsdist$ --filter status=running -q 2>/dev/null | grep . >/dev/null && return 1
  local addr="${1:-0.0.0.0}" line
  while read -r line; do
    case "$line" in
      *"127.0.0.53:53"*|*"127.0.0.54:53"*) [ "$addr" = 0.0.0.0 ] && return 0 ;;
      *"$addr:53"*|*"0.0.0.0:53"*|*"*:53"*) return 0 ;;
    esac
  done < <(ss -Hlnu 2>/dev/null; ss -Hlnt 2>/dev/null)
  return 1
}

case "${1:-}" in
  enable)
    if [ -z "$(envval PDNS_API_KEY)" ] || [ -z "$(envval PDNS_DB_PASSWORD)" ]; then
      echo "dns-primary.sh: dns_not_configured: PDNS_API_KEY and PDNS_DB_PASSWORD must be set in $ENV_FILE" >&2
      exit 3
    fi
    # systemd-resolved holds 127.0.0.53:53, so 0.0.0.0:53 cannot be published: listen on the public IPv4 instead.
    if [ -z "$(envval DNS_BIND_ADDR)" ] && port53_taken 0.0.0.0; then
      ip4="$(envval DNS_PRIMARY_IPV4)"; ip4="${ip4:-$(envval NODE_PUBLIC_IP)}"; ip4="${ip4:-$(envval MAIL_PUBLIC_IPV4)}"
      if [ -n "$ip4" ]; then
        echo "dns-primary.sh: port 53 is in use on this machine (systemd-resolved?): listening on $ip4:53 only (DNS_BIND_ADDR)" >&2
        set_envval DNS_BIND_ADDR "$ip4"
      fi
    fi
    if port53_taken "$(envval DNS_BIND_ADDR)"; then
      echo "dns-primary.sh: port_53_in_use: another service listens on port 53 (often systemd-resolved on 127.0.0.53); set DNS_BIND_ADDR to the public IP in $ENV_FILE" >&2
      exit 4
    fi
    PROFILES="$(profiles_without_dns)"; PROFILES="${PROFILES:+$PROFILES,}dns"
    write_profiles "$PROFILES"
    compose pull --quiet "${DNS_SERVICES[@]}" || echo "dns-primary.sh: pull failed; using the local images if present" >&2
    compose up -d --no-build --no-deps "${DNS_SERVICES[@]}"
    ;;
  disable)
    PROFILES="$(profiles_without_dns)"
    write_profiles "$PROFILES"
    compose --profile dns stop "${DNS_SERVICES[@]}"
    ;;
  status)
    PROFILES="${PROFILES:+$PROFILES,}dns"
    compose ps -a "${DNS_SERVICES[@]}"
    ;;
  *)
    echo "usage: dns-primary.sh enable|disable|status" >&2; exit 2 ;;
esac
