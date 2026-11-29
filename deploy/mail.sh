#!/usr/bin/env bash
# Turns the mail stack (compose profile "mail") on or off on the panel machine. Used by the daemon
# (POST /api/mail/enable|disable|reload) and by hand:
#
#   sudo deploy/mail.sh enable    # COMPOSE_PROFILES += mail in panel.env, build (release: pull) + start the mail containers,
#                                 # recreate Caddy when its mail site changed (certificate for MAIL_HOSTNAME)
#   sudo deploy/mail.sh disable   # COMPOSE_PROFILES -= mail, stop the mail containers (data stays in the volumes)
#   sudo deploy/mail.sh reload    # new certificate/DKIM key: mail-reload in postfix, dovecot and rspamd
#   sudo deploy/mail.sh status    # docker compose ps of the mail services
#   sudo deploy/mail.sh dav-enable   # COMPOSE_PROFILES += mail-dav, build + start Radicale (calendars/contacts)
#   sudo deploy/mail.sh dav-disable  # COMPOSE_PROFILES -= mail-dav, stop Radicale (data stays in panel-mail-dav)
#
# COMPOSE_PROFILES in panel.env is the switch that survives upgrades: install.sh/upgrade.sh start "mail" again
# only when it is listed there (and MAIL_HOSTNAME is set). Infra containers are never recreated here (--no-deps).
#
# Exit codes: 0 ok, 2 usage, 3 not configured (MAIL_HOSTNAME or MAIL_DB_PASSWORD empty), 1 other errors.
# Environment: PANEL_ENV_FILE (default /etc/panel/panel.env), MAIL_DRY_RUN=1 (print the commands only).
set -euo pipefail

DEPLOY="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ENV_FILE="${PANEL_ENV_FILE:-/etc/panel/panel.env}"
MAIL_SERVICES=(mail-redis unbound clamav rspamd dovecot postfix)
RELOAD_CONTAINERS=(panel-postfix panel-dovecot panel-rspamd)

die() { echo "mail.sh: $*" >&2; exit 1; }
[ -r "$ENV_FILE" ] || die "cannot read $ENV_FILE"

envval() { # last value of KEY in the env file, without surrounding quotes
  local v
  v="$(sed -n "s/^$1=//p" "$ENV_FILE" | tail -1)"
  v="${v%\"}"; v="${v#\"}"; v="${v%\'}"; v="${v#\'}"
  printf '%s' "$v"
}

run() {
  if [ "${MAIL_DRY_RUN:-0}" = 1 ]; then printf '[dry-run]'; printf ' %q' "$@"; printf '\n'; else "$@"; fi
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

# 0 when the prebuilt mail images are present (compose does not fail on every pull error of a service with build:).
prebuilt_present() { # [services, default the mail stack]
  [ "${MAIL_DRY_RUN:-0}" = 1 ] && return 0
  local s
  for s in ${1:-postfix dovecot rspamd unbound}; do
    docker image inspect "$(envval PANEL_IMAGE_PREFIX)$s:$(envval PANEL_IMAGE_TAG)" >/dev/null 2>&1 || return 1
  done
}

# Writes COMPOSE_PROFILES=<list> into the env file (atomically, mode 600; adds the line when missing).
write_profiles() {
  local tmp
  if [ "${MAIL_DRY_RUN:-0}" = 1 ]; then echo "[dry-run] COMPOSE_PROFILES=$1 in $ENV_FILE"; return; fi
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

profiles_without_mail() { # [profile, default mail]
  local p out=() drop="${1:-mail}"
  for p in ${PROFILES//,/ }; do [ "$p" = "$drop" ] || out+=("$p"); done
  local IFS=,; printf '%s' "${out[*]}"
}

case "${1:-}" in
  enable)
    host="$(envval MAIL_HOSTNAME)"
    if [ -z "$host" ] || [ -z "$(envval MAIL_DB_PASSWORD)" ]; then
      echo "mail.sh: mail_not_configured: MAIL_HOSTNAME and MAIL_DB_PASSWORD must be set in $ENV_FILE" >&2
      exit 3
    fi
    PROFILES="$(profiles_without_mail)"; PROFILES="${PROFILES:+$PROFILES,}mail"
    write_profiles "$PROFILES"
    # Release install (install.sh set PANEL_IMAGE_TAG): pull the prebuilt mail images of that release; when that
    # fails (not published, no network) build them locally as before (they then carry the release name).
    build=--build
    if [ -n "$(envval PANEL_IMAGE_TAG)" ] && [ -n "$(envval PANEL_IMAGE_PREFIX)" ]; then
      if compose pull --quiet postfix dovecot rspamd unbound && prebuilt_present; then build=--no-build
      else echo "mail.sh: could not pull the prebuilt mail images; building them locally" >&2; fi
    fi
    compose up -d "$build" --no-deps "${MAIL_SERVICES[@]}"
    # Caddy gets MAIL_HOSTNAME/MAIL_CADDY from compose; only recreated when that changed.
    compose up -d --no-deps --no-build caddy
    ;;
  disable)
    PROFILES="$(profiles_without_mail)"
    write_profiles "$PROFILES"
    compose --profile mail stop "${MAIL_SERVICES[@]}"
    ;;
  reload)
    for c in "${RELOAD_CONTAINERS[@]}"; do run docker exec "$c" mail-reload; done
    ;;
  dav-enable)
    if [ -z "$(envval MAIL_HOSTNAME)" ]; then
      echo "mail.sh: mail_not_configured: MAIL_HOSTNAME must be set in $ENV_FILE" >&2
      exit 3
    fi
    PROFILES="$(profiles_without_mail mail-dav)"; PROFILES="${PROFILES:+$PROFILES,}mail-dav"
    write_profiles "$PROFILES"
    # Release install: the prebuilt Radicale image of that release, otherwise build it locally (like enable).
    build=--build
    if [ -n "$(envval PANEL_IMAGE_TAG)" ] && [ -n "$(envval PANEL_IMAGE_PREFIX)" ]; then
      if compose pull --quiet radicale && prebuilt_present radicale; then build=--no-build
      else echo "mail.sh: could not pull the prebuilt Radicale image; building it locally" >&2; fi
    fi
    compose up -d "$build" --no-deps radicale
    ;;
  dav-disable)
    PROFILES="$(profiles_without_mail mail-dav)"
    write_profiles "$PROFILES"
    compose --profile mail-dav stop radicale
    ;;
  status)
    PROFILES="${PROFILES:+$PROFILES,}mail"
    compose ps -a "${MAIL_SERVICES[@]}"
    ;;
  *)
    echo "usage: mail.sh enable|disable|reload|status|dav-enable|dav-disable" >&2; exit 2 ;;
esac
