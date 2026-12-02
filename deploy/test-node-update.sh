#!/usr/bin/env bash
# Tests for deploy/node-update.sh (remote node update) without touching the machine: everything under a temporary
# directory (NODE_UPDATE_TEST=1: binary, unit and panel.env paths), fake `docker` and `systemctl` on PATH (they only log),
# a fake release server and a fake daemon /api/system on 127.0.0.1 (python http.server). The fake "daemon binary" is a
# shell script; the fake `systemctl restart panel-daemon` publishes what the installed binary says as /api/system.
# Signatures: the pinned cosign (cached by deploy/test-prebuilt.sh in ~/.cache/panel-test) with a test key pair; without
# it the signature cases are skipped and the rest runs with PANEL_VERIFY=off.
#
#   deploy/test-node-update.sh     (make node-update-test, part of make check)
set -uo pipefail
SRC="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
W="$(mktemp -d -t panel-node-update-test-XXXXXX)"
SRV_PID=""
cleanup() { [ -n "$SRV_PID" ] && kill "$SRV_PID" 2>/dev/null; if [ "${KEEP_WORK:-0}" = 1 ]; then echo "work dir kept: $W"; else rm -rf "$W"; fi; }
trap cleanup EXIT
FAILS=0
ok()   { printf '  ok   %s\n' "$*"; }
bad()  { printf '  FAIL %s\n' "$*" >&2; FAILS=$((FAILS + 1)); }
check() { local name="$1"; shift; if "$@"; then ok "$name"; else bad "$name"; fi; }
has()  { grep -q -- "$1" "$2"; }
hasnt() { ! grep -q -- "$1" "$2"; }

V=9.8.7
OLD_C=1111111111111111111111111111111111111111
NEW_C=2222222222222222222222222222222222222222
case "$(uname -m)" in aarch64|arm64) ARCH=arm64 ;; *) ARCH=amd64 ;; esac

# Node files as the panel serves them (files.tar.gz, extracted), with the helper itself.
NF="$W/nodefiles"
mkdir -p "$NF/lib"
cp "$SRC/deploy/docker-compose.node.yml" "$NF/"
cp -a "$SRC/deploy/systemd" "$NF/systemd"
cp "$SRC/deploy/node-update.sh" "$SRC/deploy/rebrand-migrate.sh" "$NF/"
cp "$SRC/deploy/lib/release-verify.sh" "$NF/lib/"
echo "# new" >> "$NF/docker-compose.node.yml"

# cosign (pinned version, cached by test-prebuilt.sh or downloaded here).
CV="$(sed -n 's/^COSIGN_VERSION=//p' "$SRC/deploy/lib/release-verify.sh")"
CSUM="$(sed -n "s/^COSIGN_SHA256_${ARCH^^}=//p" "$SRC/deploy/lib/release-verify.sh")"
COSIGN="${XDG_CACHE_HOME:-$HOME/.cache}/panel-test/cosign-$CV-$ARCH"
if ! { [ -f "$COSIGN" ] && [ "$(sha256sum "$COSIGN" | awk '{print $1}')" = "$CSUM" ]; }; then
  mkdir -p "$(dirname "$COSIGN")"
  curl -fsSL -m 300 -o "$COSIGN.tmp" "https://github.com/sigstore/cosign/releases/download/$CV/cosign-linux-$ARCH" 2>/dev/null \
    && [ "$(sha256sum "$COSIGN.tmp" | awk '{print $1}')" = "$CSUM" ] && chmod 755 "$COSIGN.tmp" && mv -f "$COSIGN.tmp" "$COSIGN"
  rm -f "$COSIGN.tmp"
fi
SIGN=0; [ -x "$COSIGN" ] && SIGN=1
[ "$SIGN" = 1 ] || echo "  SKIP cosign $CV not available (no network?): signature checks skipped, PANEL_VERIFY=off"
export COSIGN_PASSWORD=""
mkdir -p "$W/cosign-home"
cs() { HOME="$W/cosign-home" "$COSIGN" "$@"; }
[ "$SIGN" = 0 ] || (cd "$W" && cs generate-key-pair --output-key-prefix test >/dev/null 2>&1) || { echo "FAIL cosign generate-key-pair" >&2; exit 1; }
sign() { [ "$SIGN" = 1 ] || return 0; cs sign-blob --key "$W/test.key" --use-signing-config=false --tlog-upload=false --yes --bundle "$1/SHA256SUMS.sigstore.json" "$1/SHA256SUMS" >/dev/null 2>&1; }

fake_daemon() { # <commit> [reported commit]: a "daemon binary" that answers `version`, `commit` and `json` (its /api/system)
  cat <<EOS
#!/bin/sh
case "\$1" in version) echo 0.1.0-dev ;; commit) echo $1 ;; json) echo '{"version":"0.1.0-dev","commit":"${2:-$1}"}' ;; esac
EOS
}
CADDY_DIGEST="sha256:$(printf caddy | sha256sum | awk '{print $1}')"
release() { # <dir> <daemon commit> [commit it reports]
  mkdir -p "$1"
  fake_daemon "$2" "${3:-}" > "$1/panel-daemon-linux-$ARCH"
  printf 'caddy ghcr.io/harbor-panel/harbor-panel-caddy@%s\n' "$CADDY_DIGEST" > "$1/IMAGES"
  (cd "$1" && sha256sum "panel-daemon-linux-$ARCH" IMAGES > SHA256SUMS)
  sign "$1"
}
release "$W/srv/good/v$V" "$NEW_C"
release "$W/srv/badcommit/v$V" "$NEW_C" "3333333333333333333333333333333333333333"
release "$W/srv/tampered/v$V" "$NEW_C"; printf '%064d  extra\n' 1 >> "$W/srv/tampered/v$V/SHA256SUMS"
mkdir -p "$W/srv/api"
PORT="$(python3 -c 'import socket;s=socket.socket();s.bind(("127.0.0.1",0));print(s.getsockname()[1])')"
python3 -I -m http.server "$PORT" --bind 127.0.0.1 --directory "$W/srv" >/dev/null 2>&1 &
SRV_PID=$!
BASE="http://127.0.0.1:$PORT"
for _ in $(seq 1 50); do curl -fs -o /dev/null "$BASE/good/v$V/SHA256SUMS" && break; sleep 0.1; done

# Fake docker and systemctl: log every call; restart publishes the installed binary's /api/system.
mkdir -p "$W/bin"
cat > "$W/bin/docker" <<EOF
#!/usr/bin/env bash
echo "docker \$*" >> "\$CASE/docker.log"
case " \$* " in
  *" image inspect "*) echo "ghcr.io/harbor-panel/harbor-panel-caddy@\${FAKE_CADDY_DIGEST:-$CADDY_DIGEST}" ;;
  *" pull "*) [ "\${FAKE_PULL_FAIL:-0}" = 1 ] && exit 1 ;;
esac
exit 0
EOF
cat > "$W/bin/systemctl" <<EOF
#!/usr/bin/env bash
echo "systemctl \$*" >> "\$CASE/systemctl.log"
if [ "\$1" = restart ]; then rm -f "$W/srv/api/system"; [ "\${FAKE_DAEMON_DOWN:-0}" = 1 ] && [ "\$(cat "\$NODE_UPDATE_BIN")" != "\$(cat "\$CASE/old-bin")" ] && exit 0; "\$NODE_UPDATE_BIN" json > "$W/srv/api/system"; fi
exit 0
EOF
chmod +x "$W/bin/docker" "$W/bin/systemctl"
export PATH="$W/bin:$PATH"

# One node per case: /etc/panel/panel.env, /usr/local/bin/panel-daemon, the unit and /opt/panel-node under $CASE.
setup() { # <name> [extra env lines...]
  CASE="$W/$1"; export CASE
  mkdir -p "$CASE/etc" "$CASE/opt/panel-node/caddy" "$CASE/data"
  : > "$CASE/docker.log"
  cp "$SRC/deploy/docker-compose.node.yml" "$CASE/opt/panel-node/"
  echo old > "$CASE/opt/panel-node/caddy/marker"
  fake_daemon "$OLD_C" > "$CASE/panel-daemon"; chmod 755 "$CASE/panel-daemon"; cp "$CASE/panel-daemon" "$CASE/old-bin"
  echo "# old unit" > "$CASE/panel-daemon.service"
  { echo "NODE_TOKEN=tok"; echo "DAEMON_PORT=$PORT"; echo "DATA_DIR=$CASE/data"; echo "NODE_COMPOSE_DIR=$CASE/opt/panel-node"
    echo "PANEL_URL=$BASE/panel"; echo "NODE_ROLE=full"; echo "CADDY_ADMIN_URL=unix:///run/panel/caddy-admin.sock"; echo "HTTP_MODE=direct"
    echo "PANEL_IMAGE_REGISTRY=ghcr.io/harbor-panel"; echo "PANEL_IMAGE_PREFIX=ghcr.io/harbor-panel/harbor-panel-"; echo "PANEL_IMAGE_TAG=9.8.6"
    for l in "${@:2}"; do echo "$l"; done; } > "$CASE/etc/panel.env"
  cp "$CASE/etc/panel.env" "$CASE/env.before"
  "$CASE/panel-daemon" json > "$W/srv/api/system"
}
run() { # <release variant> [env...]: runs the helper as the daemon starts it
  local rel="$1"; shift
  local sig=(PANEL_VERIFY=off)
  [ "$SIGN" = 1 ] && sig=(PANEL_COSIGN="$COSIGN" PANEL_VERIFY_TEST_KEY="$W/test.pub")
  env NODE_UPDATE_TEST=1 NODE_UPDATE_NO_SYSTEMD=1 PANEL_ENV_FILE="$CASE/etc/panel.env" NODE_UPDATE_BIN="$CASE/panel-daemon" \
    NODE_UPDATE_UNIT="$CASE/panel-daemon.service" PANEL_RELEASE_BASE_URL="$BASE/$rel" "${sig[@]}" "$@" \
    bash "$NF/node-update.sh" --to "$V" --commit "$NEW_C" --files "$NF" --state-dir "$CASE/state" --log "$CASE/update.log" --timeout 10
}
state() { sed -n 's/.*"state":"\([a-z_]*\)".*/\1/p' "$CASE/state/status.json"; }
envv() { sed -n "s/^$1=//p" "$CASE/etc/panel.env" | tail -1; }

echo "== success: verified daemon and Caddy image, node files, restart, health"
setup ok
run good; rc=$?
check "exit 0" test "$rc" = 0
check "state success" test "$(state)" = success
check "new binary installed" grep -q "$NEW_C" "$CASE/panel-daemon"
check "node files updated" has "# new" "$CASE/opt/panel-node/docker-compose.node.yml"
check "unit installed from the node files" hasnt "# old unit" "$CASE/panel-daemon.service"
check "PANEL_IMAGE_TAG -> $V" test "$(envv PANEL_IMAGE_TAG)" = "$V"
check "panel.env keeps the token" test "$(envv NODE_TOKEN)" = tok
check "daemon restarted" has "systemctl restart panel-daemon.service" "$CASE/systemctl.log"
check "Caddy pulled" has "docker pull --quiet ghcr.io/harbor-panel/harbor-panel-caddy:$V" "$CASE/docker.log"
check "only Caddy recreated (--no-deps)" has "compose .* up -d --no-deps --no-build caddy" "$CASE/docker.log"
check "no container stopped or removed" hasnt " stop \| rm \| down\| kill " "$CASE/docker.log"
check "rollback copy removed" test ! -e "$CASE/state/rollback"
[ "$SIGN" = 1 ] && check "signature checked" has "signature of SHA256SUMS OK (test-key)" "$CASE/update.log"
check "from = old commit" grep -q "\"from\":\"$OLD_C\"" "$CASE/state/status.json"

echo "== the new daemon reports another commit: rollback"
setup badcommit
run badcommit; rc=$?
check "exit 1" test "$rc" = 1
check "state rolled_back" test "$(state)" = rolled_back
check "old binary back" cmp -s "$CASE/panel-daemon" "$CASE/old-bin"
check "panel.env back" cmp -s "$CASE/etc/panel.env" "$CASE/env.before"
check "node files back" hasnt "# new" "$CASE/opt/panel-node/docker-compose.node.yml"
check "old unit back" has "# old unit" "$CASE/panel-daemon.service"
check "daemon restarted twice" test "$(grep -c 'restart panel-daemon' "$CASE/systemctl.log")" = 2
check "error names the commit" grep -q "did not come online with commit" "$CASE/state/status.json"

echo "== the new daemon does not come up: rollback"
setup down
FAKE_DAEMON_DOWN=1 run good; rc=$?
check "state rolled_back" test "$(state)" = rolled_back
check "old binary back" cmp -s "$CASE/panel-daemon" "$CASE/old-bin"
check "old daemon answers again" grep -q "$OLD_C" "$W/srv/api/system"

if [ "$SIGN" = 1 ]; then
  echo "== tampered SHA256SUMS: refused (require), nothing changed"
  setup tampered
  run tampered; rc=$?
  check "state failed" test "$(state)" = failed
  check "binary unchanged" cmp -s "$CASE/panel-daemon" "$CASE/old-bin"
  check "no restart" test ! -s "$CASE/systemctl.log"
  check "says why" grep -q "failed verification" "$CASE/state/status.json"

  echo "== tampered, PANEL_VERIFY=warn: daemon from the panel, Caddy kept"
  setup tamperedwarn PANEL_VERIFY=warn
  mkdir -p "$W/srv/panel/join/daemon"; cp "$W/srv/good/v$V/panel-daemon-linux-$ARCH" "$W/srv/panel/join/daemon/$ARCH"
  sha256sum "$W/srv/panel/join/daemon/$ARCH" | awk '{print $1}' > "$W/srv/panel/join/daemon/$ARCH.sha256"
  run tampered; rc=$?
  check "state success" test "$(state)" = success
  check "daemon from the panel" has "daemon binary OK from the panel" "$CASE/update.log"
  check "Caddy tag kept" test "$(envv PANEL_IMAGE_TAG)" = 9.8.6

  echo "== Caddy image with another digest: kept (warn), refused (require)"
  setup digestwarn
  FAKE_CADDY_DIGEST="sha256:$(printf evil | sha256sum | awk '{print $1}')" run good; rc=$?
  check "warn: success" test "$(state)" = success
  check "warn: Caddy tag kept" test "$(envv PANEL_IMAGE_TAG)" = 9.8.6
  setup digestreq PANEL_VERIFY=require
  FAKE_CADDY_DIGEST="sha256:$(printf evil | sha256sum | awk '{print $1}')" run good; rc=$?
  check "require: failed" test "$(state)" = failed
  check "require: binary unchanged" cmp -s "$CASE/panel-daemon" "$CASE/old-bin"
fi

echo "== a DNS-only node: no Caddy"
setup dnsonly NODE_ROLE=dns
run good; rc=$?
check "state success" test "$(state)" = success
check "no compose call" hasnt "compose" "$CASE/docker.log"

echo "== bad arguments and a node from a checkout"
setup args
# shellcheck disable=SC2016 # $1 expands in the child shell
check "--to must be a version" bash -c '! NODE_UPDATE_TEST=1 bash "$1" --to latest 2>/dev/null' _ "$NF/node-update.sh"
mkdir -p "$CASE/opt/.git"
run good; rc=$?
check "checkout: failed" test "$(state)" = failed
check "checkout: says upgrade.sh" grep -q "upgrade.sh" "$CASE/state/status.json"

echo
if [ "$FAILS" -gt 0 ]; then echo "test-node-update: $FAILS failure(s)"; exit 1; fi
echo "test-node-update: all green"
