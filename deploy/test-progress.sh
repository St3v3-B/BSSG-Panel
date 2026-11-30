#!/usr/bin/env bash
# Tests for the progress output (deploy/lib/progress.sh) of install.sh and join.sh, and of the helper itself: numbered steps
# per route, no escape codes without a terminal (colours only on one, never with NO_COLOR), the live status line and its
# heartbeat, waiting for the apt/dpkg lock (fake fuser/pgrep/apt-get on PATH), Ctrl+C (SIGINT to the process group of a
# dry-run, then running it again), a failure with the end of the log, and the copies embedded in get.sh and join.sh.
# get.sh (numbering through install.sh, apt lock in a container): deploy/test-get.sh; upgrade.sh: deploy/test-upgrade.sh.
# Only --dry-run, fake commands and temporary directories: touches nothing on the system (no apt, no Docker objects).
#
#   deploy/test-progress.sh     (also from deploy/test.sh)
set -uo pipefail
SRC="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
W="$(mktemp -d -t panel-progress-test-XXXXXX)"
SRV_PID=""
cleanup() { [ -n "$SRV_PID" ] && kill "$SRV_PID" 2>/dev/null; if [ "${KEEP_WORK:-0}" = 1 ]; then echo "work dir kept: $W"; else rm -rf "$W"; fi; }
trap cleanup EXIT
# No network check for the harbor-panel organisation (deploy/rebrand-migrate.sh).
export PANEL_REBRAND_ORG_REACHABLE=0
unset NO_COLOR HARBOR_PG_LOG HARBOR_PG_TTY HARBOR_PG_COLOR HARBOR_PG_DEPTH HARBOR_PG_OFFSET HARBOR_PG_TOTAL HARBOR_PG_T0
FAILS=0
ok()   { printf '  ok   %s\n' "$*"; }
bad()  { printf '  FAIL %s\n' "$*" >&2; FAILS=$((FAILS + 1)); }
check() { local name="$1"; shift; if "$@"; then ok "$name"; else bad "$name"; fi; }
has()  { grep -q -- "$1" "$2"; }
hasnt() { ! grep -q -- "$1" "$2"; }
ESC=$'\e' CR=$'\r'
no_escapes() { ! grep -q "[$ESC$CR]" "$1"; }
# steps <file> <N> [indent]: the step headers are exactly [1/N] .. [N/N], in order.
steps() {
  local got want="" i
  got="$(grep -o "^${3:-}\[[0-9]*/[0-9]*\]" "$1" | sed 's/^ *//' | tr -d '[]' | tr '\n' ' ')"
  for ((i = 1; i <= $2; i++)); do want+="$i/$2 "; done
  [ "$got" = "$want" ] || { echo "    steps in $1: '$got', expected '$want'" >&2; return 1; }
}

BIN_STUB="$W/panel-daemon-stub"; printf '#!/bin/sh\nexit 0\n' > "$BIN_STUB"; chmod +x "$BIN_STUB"
inst_env=(PANEL_DOMAIN=panel.test NODE_DOMAIN=node1.test ACME_EMAIL=it@panel.test PANEL_PREBUILT=0)
node_env=(PANEL_URL=https://panel.test NODE_DOMAIN=node2.test NODE_TOKEN="$(printf 'a%.0s' {1..40})" ACME_EMAIL=it@panel.test PANEL_PREBUILT=0)
inst() { # inst <name> [VAR=value ...] -- [install.sh arguments]: dry-run into $W/<name>, output in $W/<name>.out
  local name="$1" vars=(); shift
  while [ $# -gt 0 ] && [ "$1" != -- ]; do vars+=("$1"); shift; done
  shift
  env "${vars[@]}" bash "$SRC/deploy/install.sh" --dry-run --non-interactive --root "$W/$name" "$@" > "$W/$name.out" 2>&1
}

echo "== copies in get.sh and join.sh"
check "get.sh and join.sh embed deploy/lib/progress.sh unchanged" bash "$SRC/deploy/lib/embed-progress.sh" --check

echo "== install.sh: numbered steps per route"
inst full "${inst_env[@]}" -- --daemon-bin "$BIN_STUB"; rc=$?
check "full panel: exit 0" test "$rc" = 0
check "full panel: steps [1/8] .. [8/8]" steps "$W/full.out" 8
check "every step ends with ✓ and a duration" test "$(grep -c '^  ✓ [0-9]* s$' "$W/full.out")" = 8
check "summary: done, duration, panel URL, setup step, log file" \
  bash -c "grep -q '^✓ Dry run finished in [0-9]* s\.$' '$W/full.out' && grep -q 'panel:   https://panel.test$' '$W/full.out' \
    && grep -q 'Installation wizard: https://panel.test/setup' '$W/full.out' && grep -q 'Full output: $W/full/var/log/harbor-panel-install.log$' '$W/full.out'"
check "log file under the dry-run root, mode 600, with the steps and the [dry-run] lines" \
  bash -c "f='$W/full/var/log/harbor-panel-install.log'; [ \"\$(stat -c %a \"\$f\")\" = 600 ] && grep -q '^\[8/8\] Starting the daemon' \"\$f\" && grep -q '^\[dry-run\] systemctl restart' \"\$f\""
check "no escape codes or carriage returns without a terminal (output and log)" \
  bash -c "! grep -q '[$ESC$CR]' '$W/full.out' && ! grep -q '[$ESC$CR]' '$W/full/var/log/harbor-panel-install.log'"
inst nostart "${inst_env[@]}" -- --daemon-bin "$BIN_STUB" --no-start
check "--no-start: still 8 steps, the last 4 skipped" bash -c "$(declare -f steps); steps '$W/nostart.out' 8 && [ \"\$(grep -c 'skipped (--no-start)' '$W/nostart.out')\" = 4 ]"
inst node "${node_env[@]}" -- --daemon-bin "$BIN_STUB" --node-only
check "--node-only: steps [1/7] .. [7/7]" steps "$W/node.out" 7
inst dnsonly "${node_env[@]}" -- --daemon-bin "$BIN_STUB" --node-only --dns-only
check "--node-only --dns-only: steps [1/5] .. [5/5]" steps "$W/dnsonly.out" 5
inst again "${inst_env[@]}" -- --daemon-bin "$BIN_STUB"
inst again "${inst_env[@]}" -- --daemon-bin "$BIN_STUB"
check "second run: same steps, log appended (two runs)" \
  bash -c "$(declare -f steps); steps '$W/again.out' 8 && [ \"\$(grep -c '^===== install.sh' '$W/again/var/log/harbor-panel-install.log')\" = 2 ]"
# Continued numbering (as get.sh starts it): offset 3 of 11.
inst cont "${inst_env[@]}" HARBOR_PG_OFFSET=3 HARBOR_PG_TOTAL=11 -- --daemon-bin "$BIN_STUB"
check "started by get.sh: steps continue at [4/11] .. [11/11]" \
  test "$(grep -o '^\[[0-9]*/[0-9]*\]' "$W/cont.out" | tr '\n' ' ')" = "[4/11] [5/11] [6/11] [7/11] [8/11] [9/11] [10/11] [11/11] "

echo "== terminal: colours and the live status line"
cat > "$W/helper.sh" <<EOF
set -euo pipefail
source "$SRC/deploy/lib/progress.sh"
pg_init 2 "\$1" helper-test
pg_step "Something slow"
pg_run "slow thing" sleep "\${SLOW:-3}"
pg_step "Done"
pg_finish "Helper"
EOF
HARBOR_PG_FORCE_TTY=1 SLOW=2 bash "$W/helper.sh" "$W/tty.log" > "$W/tty.out" 2>&1
check "terminal: bold/green codes" has "${ESC}\[1m\[1/2\]" "$W/tty.out"
check "terminal: status line updated in place with \\r, a spinner and the clock" \
  bash -c "grep -q \"${CR}  .*[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏].* slow thing … 0:0[0-9]\" '$W/tty.out'"
check "terminal: the log has no escape codes and no spinner frames" bash -c "! grep -q '[$ESC$CR⠋⠙⠹]' '$W/tty.log'"
NO_COLOR=1 HARBOR_PG_FORCE_TTY=1 SLOW=1 bash "$W/helper.sh" "$W/nocolor.log" > "$W/nocolor.out" 2>&1
check "NO_COLOR: no colour codes (only the line clearing of the status line)" \
  bash -c "! grep -q '${ESC}\[[0-9;]*m' '$W/nocolor.out' && grep -q '${CR}' '$W/nocolor.out'"
HARBOR_PG_HEARTBEAT=1 SLOW=3 bash "$W/helper.sh" "$W/hb.log" > "$W/hb.out" 2>&1
check "no terminal: a plain '… still busy' line per heartbeat, no escape codes" \
  bash -c "[ \"\$(grep -c '^  … still busy: slow thing (0:0[0-9])$' '$W/hb.out')\" -ge 2 ] && ! grep -q '[$ESC$CR]' '$W/hb.out'"
check "no terminal: the item ends with ✓ and its duration" has "^  ✓ slow thing · [0-9] s$" "$W/hb.out"

echo "== apt/dpkg lock (fake fuser, pgrep, apt-get and dpkg)"
mkdir -p "$W/fake"
cat > "$W/fake/fuser" <<'EOF'
#!/bin/sh
# Busy while the counter in $FAKE_LOCK is above 0 (each call counts down).
[ -f "$FAKE_LOCK" ] || exit 1
n="$(cat "$FAKE_LOCK")"; [ "$n" -gt 0 ] || exit 1
echo $((n - 1)) > "$FAKE_LOCK"; exit 0
EOF
cat > "$W/fake/pgrep" <<'EOF'
#!/bin/sh
case "$*" in *unattended-upgrade*) [ -f "$FAKE_LOCK" ] && [ "$(cat "$FAKE_LOCK")" -gt 0 ] && exit 0 ;; esac
exit 1
EOF
# shellcheck disable=SC2016 # the fake commands expand $* and $FAKE_CALLS themselves
printf '#!/bin/sh\necho "apt-get $*" >> "$FAKE_CALLS"\n' > "$W/fake/apt-get"
# shellcheck disable=SC2016
printf '#!/bin/sh\necho "dpkg $*" >> "$FAKE_CALLS"\n' > "$W/fake/dpkg"
chmod +x "$W/fake/"*
cat > "$W/apt.sh" <<EOF
set -euo pipefail
source "$SRC/deploy/lib/progress.sh"
pg_init 1 "\$1" apt-test
pg_step "Packages"
pg_apt "installing curl" install -y -qq curl || exit 7
pg_finish "Apt test"
EOF
aptrun() { # aptrun <name> <busy count> [VAR=value ...]
  local name="$1" n="$2"; shift 2
  echo "$n" > "$W/$name.lock"; : > "$W/$name.calls"
  env PATH="$W/fake:$PATH" FAKE_LOCK="$W/$name.lock" FAKE_CALLS="$W/$name.calls" HARBOR_PG_POLL=0.2 HARBOR_DPKG_UPDATES="$W/none" "$@" \
    bash "$W/apt.sh" "$W/$name.log" > "$W/$name.out" 2>&1
}
aptrun aptwait 4; rc=$?
check "lock taken by unattended-upgrades: explained, waited, then apt-get" \
  bash -c "[ $rc = 0 ] && grep -q 'Ubuntu is installing updates in the background (unattended-upgrades); waiting until apt is free' '$W/aptwait.out' \
    && grep -q '✓ apt is free' '$W/aptwait.out' && grep -q '^apt-get install -o DPkg::Lock::Timeout=1200 -y -qq curl$' '$W/aptwait.calls'"
check "apt-get only after the lock was free" test "$(cat "$W/aptwait.lock")" = 0
aptrun aptfree 0
check "free lock: no waiting message" bash -c "! grep -q 'waiting until apt' '$W/aptfree.out' && grep -q '✓ installing curl' '$W/aptfree.out'"
aptrun apttimeout 100000 HARBOR_APT_WAIT=1; rc=$?
check "still locked after HARBOR_APT_WAIT: clear error, what to do, apt-get not run" \
  bash -c "[ $rc = 7 ] && grep -q 'apt is still busy after 1 s' '$W/apttimeout.out' && grep -q 'reboot the machine, then run this again' '$W/apttimeout.out' \
    && grep -q 'HARBOR_APT_WAIT' '$W/apttimeout.out' && [ ! -s '$W/apttimeout.calls' ]"
mkdir -p "$W/updates"; touch "$W/updates/0001"
echo 0 > "$W/aptrepair.lock"; : > "$W/aptrepair.calls"
PATH="$W/fake:$PATH" FAKE_LOCK="$W/aptrepair.lock" FAKE_CALLS="$W/aptrepair.calls" HARBOR_DPKG_UPDATES="$W/updates" \
  bash "$W/apt.sh" "$W/aptrepair.log" > "$W/aptrepair.out" 2>&1
check "interrupted dpkg run: dpkg --configure -a before apt-get" \
  test "$(tr '\n' '|' < "$W/aptrepair.calls")" = "dpkg --configure -a|apt-get install -o DPkg::Lock::Timeout=1200 -y -qq curl|"

echo "== Ctrl+C during a dry-run, then running it again"
mkdir -p "$W/slow"
cat > "$W/slow/docker" <<'EOF'
#!/bin/sh
# Fake docker for install.sh --dry-run: `compose config --services` hangs (the step to interrupt), nothing exists.
case "$*" in
  *"config --services"*) [ -n "${SLOW_DOCKER:-}" ] && { echo started > "$SLOW_DOCKER"; sleep 60; } ; exit 0 ;;
  "volume inspect"*|"inspect "*) exit 1 ;;
esac
exit 0
EOF
chmod +x "$W/slow/docker"
(
  set -m   # the dry-run gets its own process group, like a command in a terminal
  env PATH="$W/slow:$PATH" SLOW_DOCKER="$W/slow.started" "${inst_env[@]}" \
    bash "$SRC/deploy/install.sh" --dry-run --non-interactive --root "$W/int" --daemon-bin "$BIN_STUB" > "$W/int.out" 2>&1 &
  pid=$!
  for _ in $(seq 1 100); do [ -f "$W/slow.started" ] && break; sleep 0.1; done
  kill -INT -- -"$pid"
  wait "$pid"; echo "$?" > "$W/int.rc"
)
check "interrupted: exit 130" test "$(cat "$W/int.rc")" = 130
check "message: where it stopped and that running again is safe" \
  has "^Aborted at step 5/8 (Images (built on this machine))\. Running the installer again is safe" "$W/int.out"
check "message: the log file" has "^Full output: $W/int/var/log/harbor-panel-install.log$" "$W/int.out"
check "the log has the message too" has "Aborted at step 5/8" "$W/int/var/log/harbor-panel-install.log"
check "no error output or log tail after Ctrl+C" bash -c "! grep -q -e 'Last 20 lines' -e '✗' '$W/int.out'"
check "no temporary files left (panel.env, daemon)" test -z "$(find "$W/int" -name '.panel.env.*' -o -name '.panel-daemon.*')"
check "the fake docker was stopped as well" bash -c "! pgrep -f '$W/slo[w]/docker' >/dev/null"
cp "$W/int/etc/panel/panel.env" "$W/int.env"
env PATH="$W/slow:$PATH" "${inst_env[@]}" bash "$SRC/deploy/install.sh" --dry-run --non-interactive --root "$W/int" --daemon-bin "$BIN_STUB" > "$W/int2.out" 2>&1; rc=$?
check "running it again: exit 0, all 8 steps" bash -c "$(declare -f steps); [ $rc = 0 ] && steps '$W/int2.out' 8"
check "running it again: panel.env kept (values and secrets)" cmp -s <(grep -v '^# /etc/panel' "$W/int.env") <(grep -v '^# /etc/panel' "$W/int/etc/panel/panel.env")

echo "== failure: the step gets ✗, the end of the log is shown"
mkdir -p "$W/badgo"
printf '#!/bin/sh\necho "compile error: daemon/x.go:1: boom"\nexit 2\n' > "$W/badgo/go"; chmod +x "$W/badgo/go"
env PATH="$W/badgo:$PATH" "${inst_env[@]}" bash "$SRC/deploy/install.sh" --dry-run --non-interactive --root "$W/fail" > "$W/fail.out" 2>&1; rc=$?
check "exit 1" test "$rc" = 1
check "the build item and the step are marked ✗" \
  bash -c "grep -q '✗ building panel-daemon (go build, 1-3 minutes): exit 2' '$W/fail.out' && grep -q '^  ✗ failed (exit 1)' '$W/fail.out'"
check "the error message" has "^error: go build of the daemon failed" "$W/fail.out"
check "the last lines of the log, with the raw output of the command" \
  bash -c "grep -q '^Last 20 lines of $W/fail/var/log/harbor-panel-install.log:' '$W/fail.out' && grep -q '^  | compile error: daemon/x.go:1: boom' '$W/fail.out'"
check "where to read more: tail -50 <log>" has "tail -50 $W/fail/var/log/harbor-panel-install.log" "$W/fail.out"
check "no later steps after the failure" hasnt "\[4/8\]" "$W/fail.out"
inst badval "${inst_env[@]}" PANEL_DOMAIN='bad domain' -- --daemon-bin "$BIN_STUB"; rc=$?
check "a wrong value: the error and the log file, no log tail (nothing ran)" \
  bash -c "[ $rc = 1 ] && grep -q 'PANEL_DOMAIN: not a valid domain' '$W/badval.out' && ! grep -q 'Last 20 lines' '$W/badval.out' && grep -q '^Full output: ' '$W/badval.out'"

echo "== join.sh: 9 steps against a fake panel"
mkdir -p "$W/panel/files/systemd" "$W/panel/join/daemon"
printf '[Unit]\nDescription=test\n' > "$W/panel/files/systemd/panel-daemon.service"
printf 'services: {}\n' > "$W/panel/files/docker-compose.node.yml"
tar -czf "$W/panel/join/files.tar.gz" -C "$W/panel/files" .
printf '#!/bin/sh\necho daemon\n' > "$W/panel/join/daemon/amd64"; cp "$W/panel/join/daemon/amd64" "$W/panel/join/daemon/arm64"
for f in "$W/panel/join/files.tar.gz" "$W/panel/join/daemon/amd64" "$W/panel/join/daemon/arm64"; do sha256sum "$f" | awk '{print $1 "  x"}' > "$f.sha256"; done
cat > "$W/panel.py" <<'EOF'
import json, os, sys
from http.server import HTTPServer, SimpleHTTPRequestHandler
root, portfile = sys.argv[1], sys.argv[2]
class H(SimpleHTTPRequestHandler):
    def __init__(self, *a, **k): super().__init__(*a, directory=root, **k)
    def log_message(self, *a): pass
    def do_POST(self):
        self.rfile.read(int(self.headers.get("content-length") or 0))
        if self.path == "/api/join/exchange":
            role = open(os.path.join(root, "role")).read().strip()
            b = json.dumps({"node_token": "t" * 43, "panel_url": "https://panel.test", "node_domain": "node2.test", "acme_email": "admin@panel.test",
                            "daemon_port": 8080, "sftp_port": 2022, "supports_domains": role == "full", "public_port": 443 if role == "full" else 8443,
                            "dns_mode": "manual", "node_role": role}, separators=(",", ":")).encode()
            self.send_response(200); self.send_header("content-type", "application/json"); self.send_header("content-length", str(len(b))); self.end_headers(); self.wfile.write(b)
        else:
            self.send_response(204); self.end_headers()
s = HTTPServer(("127.0.0.1", 0), H)
open(portfile, "w").write(str(s.server_port))
s.serve_forever()
EOF
echo full > "$W/panel/role"
python3 "$W/panel.py" "$W/panel" "$W/panel.port" & SRV_PID=$!
for _ in $(seq 1 50); do [ -s "$W/panel.port" ] && break; sleep 0.1; done
PURL="http://127.0.0.1:$(cat "$W/panel.port")"
join() { # join <name>
  JOIN_SKIP_WAIT=1 bash "$SRC/deploy/join/join.sh" --dry-run --yes --root "$W/$1" --ip 192.0.2.50 --panel-url "$PURL" code-1 > "$W/$1.out" 2>&1
}
join joinfull; rc=$?
check "join: exit 0, steps [1/9] .. [9/9]" bash -c "$(declare -f steps); [ $rc = 0 ] && steps '$W/joinfull.out' 9"
check "join: log file under the dry-run root" has "^\[9/9\] Certificate" "$W/joinfull/var/log/harbor-panel-join.log"
check "join: summary with duration and log" bash -c "grep -q '^✓ Node installed in [0-9]* s\.$' '$W/joinfull.out' && grep -q 'Full output: $W/joinfull/var/log/harbor-panel-join.log' '$W/joinfull.out'"
check "join: no escape codes without a terminal" no_escapes "$W/joinfull.out"
echo dns > "$W/panel/role"
join joindns; rc=$?
check "join, DNS-only node: still 9 steps, images skipped" \
  bash -c "$(declare -f steps); [ $rc = 0 ] && steps '$W/joindns.out' 9 && grep -q 'skipped (DNS-only node)' '$W/joindns.out'"

echo
if [ "$FAILS" = 0 ]; then echo "test-progress: all green"; else echo "test-progress: $FAILS failure(s)" >&2; exit 1; fi
