#!/usr/bin/env bash
# Tests for get.sh (install with one command) in a bare Debian container with fake systemctl, docker and apt-get on
# PATH. The repo comes from a snapshot of this working tree (PANEL_GIT_URL = local path in the container); get.sh is
# piped in as with `curl … | sudo bash` and passes `--dry-run --non-interactive` on to deploy/install.sh.
# Touches nothing on the host: everything happens in one container with panel.test=true + its own panel.instance.
#
#   deploy/test-get.sh          # GET_TEST_IMAGE=debian:stable-slim (default)
set -uo pipefail
SRC="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
INSTANCE="ci-housekeeping-$$"
IMAGE="${GET_TEST_IMAGE:-debian:stable-slim}"
W="$(mktemp -d -t panel-get-test-XXXXXX)"
C="panel-get-test-$$"
FAILS=0
ok()   { printf '  ok   %s\n' "$*"; }
bad()  { printf '  FAIL %s\n' "$*" >&2; FAILS=$((FAILS + 1)); }
check() { local name="$1"; shift; if "$@"; then ok "$name"; else bad "$name"; fi; }
cleanup() {
  local ids
  ids="$(docker ps -aq --filter label=panel.test=true --filter "label=panel.instance=$INSTANCE")"
  # shellcheck disable=SC2086 # several ids
  [ -z "$ids" ] || docker rm -f -v $ids >/dev/null
  rm -rf "$W"
}
trap cleanup EXIT

# ---------------------------------------------------------------- snapshot of the working tree (committed + modified + new)
echo "== shellcheck"
check "get.sh and deploy/test-get.sh" docker run --rm --label panel.test=true --label "panel.instance=$INSTANCE" \
  -v "$SRC:/r:ro" koalaman/shellcheck:v0.12.0 -x /r/get.sh /r/deploy/test-get.sh

mkdir -p "$W/snap"
# Files deleted in the working tree are still listed by ls-files; skip them.
(cd "$SRC" && git ls-files -co --exclude-standard -z | while IFS= read -r -d '' f; do [ ! -e "$f" ] || printf '%s\0' "$f"; done \
  | tar --null -T - -cf - | tar -xf - -C "$W/snap")
mkdir -p "$W/stubs"
cat > "$W/stubs/systemctl" <<'STUB'
#!/bin/sh
echo "systemctl $*" >> /tmp/stub.log
STUB
cat > "$W/stubs/docker" <<'STUB'
#!/bin/sh
# Fake docker: logs every call; nothing exists (volume/container inspect fails, ps lists nothing).
echo "docker $*" >> /tmp/stub.log
case "$1 ${2:-}" in
  "volume inspect"|"inspect "*|"info "*) exit 1 ;;
esac
exit 0
STUB
cat > "$W/stubs/apt-get" <<'STUB'
#!/bin/sh
echo "apt-get $*" >> /tmp/stub.log
STUB
# Fake apt/dpkg lock (deploy/lib/progress.sh asks fuser, then pgrep for unattended-upgrade): busy while the counter in
# /tmp/fuser-busy is above 0, each call counts down.
cat > "$W/stubs/fuser" <<'STUB'
#!/bin/sh
[ -f /tmp/fuser-busy ] || exit 1
n="$(cat /tmp/fuser-busy)"; [ "$n" -gt 0 ] || exit 1
echo $((n - 1)) > /tmp/fuser-busy; echo "fuser busy" >> /tmp/stub.log; exit 0
STUB
cat > "$W/stubs/pgrep" <<'STUB'
#!/bin/sh
case "$*" in *unattended-upgrade*) [ -f /tmp/fuser-busy ] && [ "$(cat /tmp/fuser-busy)" -gt 0 ] && exit 0 ;; esac
exit 1
STUB
# Fake git: clone and fetch must go over IPv4 (--ipv4); with FAKE_NO_V4=1 (no IPv4 route) they must not ask for it.
# Violations go to /tmp/git.bad and fail; everything else runs the real git.
cat > "$W/stubs/git" <<'STUB'
#!/bin/sh
sub=""; v4=0
for a in "$@"; do case "$a" in clone|fetch) [ -n "$sub" ] || sub="$a" ;; --ipv4) v4=1 ;; esac; done
if [ -n "$sub" ]; then
  if [ "${FAKE_NO_V4:-0}" = 1 ] && [ "$v4" = 1 ]; then echo "git --ipv4 without IPv4: $*" >> /tmp/git.bad; exit 1; fi
  if [ "${FAKE_NO_V4:-0}" != 1 ] && [ "$v4" = 0 ]; then echo "git $sub without --ipv4: $*" >> /tmp/git.bad; exit 1; fi
fi
exec /usr/bin/git "$@"
STUB
# Fake ip: an IPv4 default route unless FAKE_NO_V4=1.
cat > "$W/stubs/ip" <<'STUB'
#!/bin/sh
case "$*" in "-4 route show default") [ "${FAKE_NO_V4:-0}" = 1 ] || echo "default via 192.0.2.1 dev eth0" ;; esac
exit 0
STUB
chmod +x "$W/stubs/"*

# ---------------------------------------------------------------- container
echo "== container ($IMAGE)"
docker run -d --name "$C" --label panel.test=true --label "panel.instance=$INSTANCE" \
  -v "$W/snap:/mnt/snap:ro" -v "$W/stubs:/mnt/stubs:ro" -v "$SRC/get.sh:/mnt/get.sh:ro" \
  "$IMAGE" sleep infinity >/dev/null || { echo "docker run failed" >&2; exit 1; }
# Real git (get.sh clones with it); curl and openssl stay missing so get.sh installs them through the fake apt-get.
if ! docker exec "$C" sh -c 'apt-get update -qq && DEBIAN_FRONTEND=noninteractive apt-get install -y -qq --no-install-recommends git >/dev/null' >"$W/apt.out" 2>&1; then
  cat "$W/apt.out" >&2; echo "installing git in the container failed" >&2; exit 1
fi
# Origin repo owned by root (as on a server), one commit with the snapshot.
docker exec "$C" sh -ec '
  git config --global user.name t; git config --global user.email t@panel.test; git config --global init.defaultBranch main
  cp -r /mnt/snap /srv/work && cd /srv/work && git init -q && git add -A && git commit -q -m v1
  git clone -q --bare /srv/work /srv/origin.git' || { echo "creating the origin repo failed" >&2; exit 1; }

# get <user> [VAR=value ...]: runs get.sh like `curl … | sudo bash -s -- --dry-run --non-interactive`.
# PANEL_REBRAND_ORG_REACHABLE=0: no network check for the harbor-panel organisation (get.sh, deploy/rebrand-migrate.sh).
ENVV=(PATH=/mnt/stubs:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin PANEL_GIT_URL=/srv/origin.git
      PANEL_DOMAIN=panel.test NODE_DOMAIN=node1.test ACME_EMAIL=admin@panel.test PANEL_REBRAND_ORG_REACHABLE=0)
get() { # out-file [VAR=value ...] [get.sh arguments ...]
  local out="$1" extra=(); shift
  while [ $# -gt 0 ] && [[ "$1" == *=* && "$1" != -* ]]; do extra+=("$1"); shift; done
  docker exec -i "$C" env -i "${ENVV[@]}" HOME=/root "${extra[@]}" bash -s -- "$@" < "$SRC/get.sh" >"$out" 2>&1
}
head_in() { docker exec "$C" git -C "${1:-/opt/harbor-panel}" rev-parse HEAD 2>/dev/null; }

echo "== first run: clone + install.sh --dry-run"
docker exec "$C" sh -c ': > /tmp/stub.log'
get "$W/run1" --dry-run --non-interactive; rc=$?
check "exit 0" test "$rc" = 0
check "clone into /opt/harbor-panel" grep -q "downloading Harbor Panel to /opt/harbor-panel" "$W/run1"
check "checkout at the origin commit" test "$(head_in)" = "$(head_in /srv/origin.git)"
check "missing curl/openssl installed via apt-get" docker exec "$C" grep -q "apt-get install .*curl openssl" /tmp/stub.log
check "install.sh ran (dry-run)" grep -q "dry-run: everything is under" "$W/run1"
check "install.sh wrote panel.env under its dry-run root" grep -q "PANEL_DOMAIN=panel.test" <(docker exec "$C" sh -c 'cat /tmp/panel-install-*/etc/panel/panel.env')
check "nothing written to /etc/panel" docker exec "$C" test ! -e /etc/panel
check "no docker/systemctl run for real (only stubs, no compose up)" bash -c "! docker exec '$C' grep -q 'compose .* up' /tmp/stub.log"
# Progress (deploy/lib/progress.sh): get.sh's 3 steps continue in install.sh's 8, without a terminal no escape codes.
steps() { # steps <file> <N>: the step headers are exactly [1/N] .. [N/N]
  local got want="" i
  got="$(grep -o '^\[[0-9]*/[0-9]*\]' "$1" | tr -d '[]' | tr '\n' ' ')"
  for ((i = 1; i <= $2; i++)); do want+="$i/$2 "; done
  [ "$got" = "$want" ] || { echo "    steps: '$got', expected '$want'" >&2; return 1; }
}
check "steps [1/11] .. [11/11] (get.sh 3, install.sh 8)" steps "$W/run1" 11
check "no escape codes or carriage returns (no terminal)" bash -c "! grep -q \$'[\\e\\r]' '$W/run1'"
check "full output in /var/log/harbor-panel-install.log (get.sh and install.sh)" \
  bash -c "docker exec '$C' sh -c 'grep -q \"^===== get.sh\" /var/log/harbor-panel-install.log && grep -q \"^\\[11/11\\] Starting the daemon\" /var/log/harbor-panel-install.log'"
check "header once (get.sh), end box: done in, log file" \
  bash -c "[ \"\$(grep -c '^Harbor Panel' '$W/run1')\" = 1 ] && grep -q '^Full output: /var/log/harbor-panel-install.log$' '$W/run1' \
    && grep -q '^+- ok Dry run finished in ' '$W/run1' && grep -q '^| Log  */var/log/harbor-panel-install.log  *|$' '$W/run1'"
check "IPv4: git clone with --ipv4 (fake git), the header says so" \
  bash -c "! docker exec '$C' test -e /tmp/git.bad && grep -q '^Network: IPv4 only' '$W/run1'"
[ "$FAILS" = 0 ] || { echo "--- output of the first run"; cat "$W/run1"; }

echo "== second run: update the existing checkout"
docker exec "$C" sh -ec 'cd /srv/work && echo update >> VERSION.md && git commit -q -am v2 && git push -q /srv/origin.git HEAD:main'
before="$(head_in)"
get "$W/run2" --dry-run --non-interactive; rc=$?
check "exit 0" test "$rc" = 0
check "log: updating" grep -q "updating /opt/harbor-panel" "$W/run2"
check "fast-forwarded to v2" test "$(head_in)" = "$(head_in /srv/origin.git)" -a "$(head_in)" != "$before"
check "install.sh ran again" grep -q "dry-run: everything is under" "$W/run2"
check "still on branch main" test "$(docker exec "$C" git -C /opt/harbor-panel symbolic-ref --short HEAD)" = main

echo "== no IPv4 route on the machine: dual-stack (git without --ipv4), with a note"
get "$W/run2v6" FAKE_NO_V4=1 --dry-run --non-interactive; rc=$?
check "exit 0, header: IPv4 and IPv6 (no IPv4 default route)" test "$rc" = 0 -a -n "$(grep '^Network: IPv4 and IPv6 (no IPv4 default route)$' "$W/run2v6")"
check "git fetch without --ipv4 (fake git refuses it here)" bash -c "! docker exec '$C' test -e /tmp/git.bad"
[ "$FAILS" = 0 ] || { echo "--- output"; cat "$W/run2v6"; docker exec "$C" cat /tmp/git.bad 2>/dev/null; }

echo "== apt locked by unattended-upgrades (fake fuser/pgrep): wait, explain, then apt-get"
docker exec "$C" sh -c 'echo 3 > /tmp/fuser-busy; : > /tmp/stub.log'
get "$W/runapt" HARBOR_PG_POLL=0.2 --dry-run --non-interactive; rc=$?
check "exit 0" test "$rc" = 0
check "explained" grep -q "Ubuntu is installing updates in the background (unattended-upgrades); waiting until apt is free" "$W/runapt"
check "waited until free, then installed" grep -q "ok apt is free" "$W/runapt"
# shellcheck disable=SC2016 # $p is for sed in the container
check "apt-get only after the lock was free" docker exec "$C" sh -c 'grep -q "fuser busy" /tmp/stub.log && grep -q "^apt-get install" /tmp/stub.log && ! sed -n "/^apt-get/,\$p" /tmp/stub.log | grep -q "fuser busy"'
docker exec "$C" sh -c 'echo 100000 > /tmp/fuser-busy; : > /tmp/stub.log'
get "$W/runapt2" HARBOR_PG_POLL=0.2 HARBOR_APT_WAIT=1 --dry-run --non-interactive; rc=$?
check "still locked after HARBOR_APT_WAIT: exit 1, what to do, no apt-get" \
  test "$rc" = 1 -a -n "$(grep "apt is still busy after 1 s" "$W/runapt2")" -a -z "$(docker exec "$C" grep apt-get /tmp/stub.log)"
docker exec "$C" rm -f /tmp/fuser-busy

echo "== remote node through get.sh: 3 + 7 steps"
get "$W/runnode" PANEL_URL=https://panel.test NODE_TOKEN="$(printf 'a%.0s' {1..40})" NODE_DOMAIN=node2.test --node-only --dry-run --non-interactive; rc=$?
check "exit 0, steps [1/10] .. [10/10]" steps "$W/runnode" 10

echo "== checkout from before the rename (/opt/bssg-panel) is used, no second clone"
docker exec "$C" mv /opt/harbor-panel /opt/bssg-panel
get "$W/run2b" --dry-run --non-interactive; rc=$?
check "exit 0" test "$rc" = 0
check "log: updating /opt/bssg-panel" grep -q "updating /opt/bssg-panel" "$W/run2b"
check "no new clone in /opt/harbor-panel" docker exec "$C" test ! -e /opt/harbor-panel
docker exec "$C" mv /opt/bssg-panel /opt/harbor-panel

echo "== move to the harbor-panel organisation: remote of the checkout and default clone URL"
ORG_URL=https://github.com/harbor-panel/Harbor-Panel.git USER_URL=https://github.com/St3v3-B/Harbor-Panel.git
OLD_URL=https://github.com/St3v3-B/BSSG-Panel.git FORK_URL=https://github.com/someone/Harbor-Panel.git
# No network: every GitHub URL leads to the local origin (as GitHub's redirect would); remote.origin.url stays literal.
for u in "$ORG_URL" "$USER_URL" "$OLD_URL" "$FORK_URL"; do docker exec "$C" git config --global --add url./srv/origin.git.insteadOf "$u"; done
origin_of() { docker exec "$C" git -C "${1:-/opt/harbor-panel}" config --get remote.origin.url; }
move() { # move <origin before> <organisation reachable 1|0> -> origin after a get.sh run
  docker exec "$C" git -C /opt/harbor-panel remote set-url origin "$1"
  get "$W/runm" PANEL_REBRAND_ORG_REACHABLE="$2" --dry-run --non-interactive || { cat "$W/runm" >&2; return 1; }
  origin_of
}
check "St3v3-B/Harbor-Panel, organisation answers -> organisation" test "$(move "$USER_URL" 1)" = "$ORG_URL"
check "BSSG-Panel, organisation answers -> organisation" test "$(move "$OLD_URL" 1)" = "$ORG_URL"
check "BSSG-Panel, organisation not there yet -> St3v3-B/Harbor-Panel" test "$(move "$OLD_URL" 0)" = "$USER_URL"
check "St3v3-B/Harbor-Panel, organisation not there yet -> stays" test "$(move "$USER_URL" 0)" = "$USER_URL"
check "fork remote stays" test "$(move "$FORK_URL" 1)" = "$FORK_URL"
docker exec "$C" git -C /opt/harbor-panel remote set-url origin /srv/origin.git
# Fresh clone without PANEL_GIT_URL: the organisation when it answers, St3v3-B/Harbor-Panel before the transfer.
clone_url() { # clone_url <organisation reachable 1|0> <dir> -> origin of the new clone
  docker exec "$C" rm -rf "$2"
  docker exec -i "$C" env -i "${ENVV[@]}" HOME=/root PANEL_GIT_URL= PANEL_DIR="$2" PANEL_REBRAND_ORG_REACHABLE="$1" \
    bash -s -- --dry-run --non-interactive < "$SRC/get.sh" >"$W/runc" 2>&1 || { cat "$W/runc" >&2; return 1; }
  origin_of "$2"
}
check "fresh clone, organisation answers: from $ORG_URL" test "$(clone_url 1 /srv/c1)" = "$ORG_URL"
check "fresh clone, organisation not there yet: from $USER_URL" test "$(clone_url 0 /srv/c2)" = "$USER_URL"
docker exec "$C" rm -rf /srv/c1 /srv/c2
docker exec "$C" git config --global --unset-all url./srv/origin.git.insteadOf

echo "== refuses without root"
docker exec "$C" sh -c 'useradd -m u 2>/dev/null || true'
docker exec -i -u u "$C" env -i "${ENVV[@]}" HOME=/home/u bash -s -- --dry-run --non-interactive < "$SRC/get.sh" >"$W/run3" 2>&1; rc=$?
check "exit 1" test "$rc" = 1
check "message: run as root" grep -q "run as root" "$W/run3"

echo "== refuses local changes in PANEL_DIR"
docker exec "$C" sh -c 'echo local >> /opt/harbor-panel/README.md'
before="$(head_in)"
get "$W/run4" --dry-run --non-interactive; rc=$?
check "exit 1" test "$rc" = 1
check "message: local changes" grep -q "has local changes" "$W/run4"
check "checkout not moved, change kept" test "$(head_in)" = "$before" -a -n "$(docker exec "$C" git -C /opt/harbor-panel status --porcelain)"
docker exec "$C" sh -c 'echo staged > /opt/harbor-panel/README.md && git -C /opt/harbor-panel add README.md'
get "$W/run4b" --dry-run --non-interactive; rc=$?
check "staged change: also refused" test "$rc" = 1 -a -n "$(grep "has local changes" "$W/run4b")"
docker exec "$C" git -C /opt/harbor-panel reset -q --hard

echo "== refuses a non-empty PANEL_DIR that is no checkout"
docker exec "$C" sh -c 'mkdir -p /srv/other && touch /srv/other/x'
get "$W/run5" PANEL_DIR=/srv/other --dry-run --non-interactive; rc=$?
check "exit 1 with message" test "$rc" = 1 -a -n "$(grep "is not a git checkout" "$W/run5")"

echo "== already installed and no options: upgrade route"
# Fake upgrade.sh in the checkout named in panel.env (only inside the container).
docker exec "$C" sh -ec '
  mkdir -p /etc/panel /srv/inst/deploy && git init -q /srv/inst
  printf "#!/bin/sh\necho fake-upgrade \$0 \$#\n" > /srv/inst/deploy/upgrade.sh && chmod +x /srv/inst/deploy/upgrade.sh
  printf "PANEL_DOMAIN=panel.test\nPANEL_REPO_DIR=/srv/inst\n" > /etc/panel/panel.env'
get "$W/run6"; rc=$?
check "exit 0" test "$rc" = 0
check "log: upgrading the checkout from panel.env" grep -q "already installed: upgrading /srv/inst" "$W/run6"
check "upgrade.sh ran without arguments" grep -q "^fake-upgrade .* 0$" "$W/run6"
check "install.sh not run" bash -c "! grep -q 'dry-run: everything is under' '$W/run6'"
get "$W/run7" --dry-run --non-interactive; rc=$?
check "with options: install route instead" test "$rc" = 0 -a -n "$(grep "dry-run: everything is under" "$W/run7")" -a -z "$(grep fake-upgrade "$W/run7")"
docker exec "$C" sh -c 'sed -i "s#^PANEL_REPO_DIR=.*#PANEL_REPO_DIR=/nope#" /etc/panel/panel.env'
get "$W/run8" PANEL_DIR=/srv/none; rc=$?
check "PANEL_REPO_DIR gone, no checkout in PANEL_DIR: refused" test "$rc" = 1 -a -n "$(grep "its checkout was not found" "$W/run8")"
docker exec "$C" sh -c 'sed -i "s#^PANEL_REPO_DIR=.*#PANEL_REPO_DIR=#" /etc/panel/panel.env'
get "$W/run9" PANEL_DIR=/srv/inst; rc=$?
check "no PANEL_REPO_DIR: upgrade.sh in PANEL_DIR" test "$rc" = 0 -a -n "$(grep "^fake-upgrade /srv/inst" "$W/run9")"

echo
if [ "$FAILS" = 0 ]; then echo "get.sh: all ok"; else echo "get.sh: $FAILS failed" >&2; exit 1; fi
