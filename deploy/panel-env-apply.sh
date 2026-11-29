#!/usr/bin/env bash
# Applies panel.env keys that the panel changed (installation wizard, Admin > Settings). The daemon writes the file
# (PUT /api/panel-env, allowlisted keys only) and starts this script detached with the changed keys:
#
#   systemd-run --unit panel-env-apply-<ts> --setenv=PANEL_ENV_FILE=... deploy/panel-env-apply.sh MAIL_HOSTNAME ...
#
# What it does (same compose invocation as install.sh / mail.sh; infra is only recreated, never removed):
#   - panel:  always recreated (it reads panel.env at container creation)
#   - caddy:  when MAIL_HOSTNAME or ACME_EMAIL changed (certificate for the mail host, Let's Encrypt account)
#   - mail stack (only when COMPOSE_PROFILES contains "mail" and MAIL_HOSTNAME is set): postfix/dovecot/rspamd
#     recreated when a MAIL_* key changed, then mail-reload
#   - daemon: restarted when ACME_EMAIL changed and it serves its own TLS port (DAEMON_TLS_PORT > 0)
#
# Environment: PANEL_ENV_FILE (default /etc/panel/panel.env), PANEL_ENV_APPLY_DRY_RUN=1 (print the commands only),
# PANEL_ENV_APPLY_DELAY (seconds to wait first, default 2, so the HTTP answer reaches the panel before it restarts).
set -euo pipefail

DEPLOY="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ENV_FILE="${PANEL_ENV_FILE:-/etc/panel/panel.env}"
DRY="${PANEL_ENV_APPLY_DRY_RUN:-0}"

die() { echo "panel-env-apply.sh: $*" >&2; exit 1; }
[ -r "$ENV_FILE" ] || die "cannot read $ENV_FILE"
[ $# -gt 0 ] || die "usage: panel-env-apply.sh KEY..."

envval() { # last value of KEY in the env file, without surrounding quotes
  local v
  v="$(sed -n "s/^$1=//p" "$ENV_FILE" | tail -1)"
  v="${v%\"}"; v="${v#\"}"; v="${v%\'}"; v="${v#\'}"
  printf '%s' "$v"
}

run() {
  if [ "$DRY" = 1 ]; then printf '[dry-run]'; printf ' %q' "$@"; printf '\n'; else "$@"; fi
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

changed=" $* "
has() { [[ "$changed" == *" $1 "* ]]; }
mail_changed=0
for k in MAIL_HOSTNAME MAIL_PUBLIC_IPV4 MAIL_PUBLIC_IPV6; do has "$k" && mail_changed=1; done

[ "$DRY" = 1 ] || sleep "${PANEL_ENV_APPLY_DELAY:-2}"

services=(panel)
if has MAIL_HOSTNAME || has ACME_EMAIL; then services+=(caddy); fi
echo "panel-env-apply.sh: changed:$changed-> recreating ${services[*]}"
compose up -d --no-deps --no-build "${services[@]}"

if [ "$mail_changed" = 1 ] && [[ ",$PROFILES," == *",mail,"* ]]; then
  if [ -n "$(envval MAIL_HOSTNAME)" ]; then
    compose up -d --no-deps --no-build postfix dovecot rspamd
    for c in panel-postfix panel-dovecot panel-rspamd; do run docker exec "$c" mail-reload || true; done
  else
    echo "panel-env-apply.sh: MAIL_HOSTNAME is empty while the mail stack is on; turn it off with deploy/mail.sh disable" >&2
  fi
fi

tls_port="$(envval DAEMON_TLS_PORT)"
if has ACME_EMAIL && [ -n "$tls_port" ] && [ "$tls_port" != 0 ]; then
  run systemctl restart panel-daemon.service
fi
echo "panel-env-apply.sh: done"
