#!/usr/bin/env bash
# Tests for the output (deploy/lib/progress.sh) of install.sh and join.sh, and of the helper itself: numbered steps per
# route, the header, the end box, the three looks (fancy on a UTF-8 terminal with colour; ASCII with NO_COLOR, without
# UTF-8 or without a terminal, no escape codes without a terminal), the 80-column limit, the questions (in a pseudo
# terminal: deploy/test/pty-run.py) with validation and asking again, the DNS warning (fake getent), the live status line
# and its heartbeat (paused during a question), image pulls with retries (fake pull command, fake ip), IPv4 only (and the
# fallback without an IPv4 route), no curl without -4, waiting for the apt/dpkg lock (fake fuser/pgrep/apt-get on PATH),
# Ctrl+C (SIGINT to the process group of a dry-run, then running it again), a failure with the error box and the end of the
# log, and the copies embedded in get.sh and join.sh.
# get.sh (numbering through install.sh, apt lock in a container): deploy/test-get.sh; upgrade.sh: deploy/test-upgrade.sh;
# the pull fallback per image in install.sh: deploy/test-prebuilt.sh.
# Only --dry-run, fake commands and temporary directories: touches nothing on the system (no apt, no Docker objects, no
# routes: the fake ip only logs).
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
unset NO_COLOR HARBOR_PG_LOG HARBOR_PG_LOGGING HARBOR_PG_TTY HARBOR_PG_COLOR HARBOR_PG_FANCY HARBOR_PG_COLS HARBOR_PG_STATE \
  HARBOR_PG_HEADER HARBOR_PG_DEPTH HARBOR_PG_OFFSET HARBOR_PG_TOTAL HARBOR_PG_T0 HARBOR_NET4 HARBOR_NET_WHY HARBOR_IPV6 HARBOR_PUBLIC_IP
# A UTF-8 locale for the checks (grep, wc); without a terminal the scripts still use the plain look, the terminal tests
# choose their locale themselves.
export LC_ALL=C.UTF-8 LANG=C.UTF-8
FAILS=0
ok()   { printf '  ok   %s\n' "$*"; }
bad()  { printf '  FAIL %s\n' "$*" >&2; FAILS=$((FAILS + 1)); }
check() { local name="$1"; shift; if "$@"; then ok "$name"; else bad "$name"; fi; }
has()  { grep -q -- "$1" "$2"; }
hasnt() { ! grep -q -- "$1" "$2"; }
ESC=$'\e' CR=$'\r'
no_escapes() { ! grep -q "[$ESC$CR]" "$1"; }
ascii_only() { ! LC_ALL=C grep -q '[^[:print:][:space:]'"$ESC"']' "$1"; }
# steps <file> <N> [indent]: the step headers are exactly [1/N] .. [N/N], in order.
steps() {
  local got want="" i
  got="$(grep -o "^${3:-}\[[0-9]*/[0-9]*\]" "$1" | sed 's/^ *//' | tr -d '[]' | tr '\n' ' ')"
  for ((i = 1; i <= $2; i++)); do want+="$i/$2 "; done
  [ "$got" = "$want" ] || { echo "    steps in $1: '$got', expected '$want'" >&2; return 1; }
}
# The text on the screen without escape codes; \r starts a new line (status lines).
plain() { python3 -I -c 'import re,sys; t=open(sys.argv[1],encoding="utf-8",errors="replace").read(); t=re.sub(r"\x1b\[[0-9;?]*[A-Za-z]","",t); sys.stdout.write(t.replace("\r\n","\n").replace("\r","\n"))' "$1"; }
# Widest line on the screen (characters), lines starting with [dry-run] (raw commands of the dry-run) not counted.
widest() { plain "$1" | grep -v '^\[dry-run\]' | python3 -I -c 'import sys; print(max([len(l.rstrip("\n")) for l in sys.stdin] + [0]))'; }
# The screen text with wrapped lines joined (for sentences that the fancy look wraps).
joined() { plain "$1" | sed 's/^ *//' | tr '\n' ' ' | tr -s ' '; }
PTY=(python3 -I "$SRC/deploy/test/pty-run.py")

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

echo "== install.sh: numbered steps per route (no terminal: plain ASCII)"
inst full "${inst_env[@]}" -- --daemon-bin "$BIN_STUB"; rc=$?
check "full panel: exit 0" test "$rc" = 0
check "full panel: steps [1/8] .. [8/8]" steps "$W/full.out" 8
check "every step ends with ok and a duration" test "$(grep -c '^  ok [0-9]* s$' "$W/full.out")" = 8
check "header: one plain line with version, the log file, the network" \
  bash -c "grep -q '^Harbor Panel [0-9.]*.* - installer$' '$W/full.out' && grep -q '^Full output: $W/full/var/log/harbor-panel-install.log$' '$W/full.out' && grep -q '^Network: ' '$W/full.out'"
check "end box (ASCII): done in, panel URL, wizard, commands, log file" \
  bash -c "grep -q '^+- ok Dry run finished in [0-9]* s -*+$' '$W/full.out' && grep -q '^| Panel  *https://panel.test  *|$' '$W/full.out' \
    && grep -q 'Installation wizard: https://panel.test/setup' '$W/full.out' && grep -q '^| Status  *systemctl status panel-daemon' '$W/full.out' \
    && grep -q '^| Upgrade  *sudo ' '$W/full.out' && grep -q '^| Log  *$W/full/' '$W/full.out' && grep -q '^+-*+$' '$W/full.out'"
check "end box: exactly 80 columns" test "$(grep '^[+|]' "$W/full.out" | awk '{ if (length($0) != 80) bad=1 } END { print bad+0 }')" = 0
check "log file under the dry-run root, mode 600, with the steps and the [dry-run] lines" \
  bash -c "f='$W/full/var/log/harbor-panel-install.log'; [ \"\$(stat -c %a \"\$f\")\" = 600 ] && grep -q '^\[8/8\] Starting the daemon' \"\$f\" && grep -q '^\[dry-run\] systemctl restart' \"\$f\""
check "no escape codes or carriage returns without a terminal (output and log)" \
  bash -c "! grep -q '[$ESC$CR]' '$W/full.out' && ! grep -q '[$ESC$CR]' '$W/full/var/log/harbor-panel-install.log'"
check "no terminal: ASCII only" ascii_only "$W/full.out"
check "secrets summarised in one line, the names only in the log" \
  bash -c "grep -q '^  ok [0-9]* secrets generated (stored in $W/full/etc/panel/panel.env, mode 600)$' '$W/full.out' \
    && ! grep -q 'PANEL_ENCRYPTION_KEY' '$W/full.out' && grep -q 'generated: .*PANEL_ENCRYPTION_KEY' '$W/full/var/log/harbor-panel-install.log'"
inst nostart "${inst_env[@]}" -- --daemon-bin "$BIN_STUB" --no-start
check "--no-start: still 8 steps, the last 4 skipped" bash -c "$(declare -f steps); steps '$W/nostart.out' 8 && [ \"\$(grep -c 'skipped (--no-start)' '$W/nostart.out')\" = 4 ]"
inst node "${node_env[@]}" -- --daemon-bin "$BIN_STUB" --node-only
check "--node-only: steps [1/7] .. [7/7]" steps "$W/node.out" 7
check "--node-only: end box with the node" bash -c "grep -q '^+- ok Dry run finished' '$W/node.out' && grep -q '^| Node  *node2.test' '$W/node.out'"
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
inst nohdr "${inst_env[@]}" HARBOR_PG_HEADER=1 -- --daemon-bin "$BIN_STUB"
check "header only once (a parent printed it)" hasnt "^Harbor Panel" "$W/nohdr.out"

echo "== terminal: the fancy look (colour + UTF-8), its fallbacks, the live status line, 80 columns"
cat > "$W/helper.sh" <<EOF
set -euo pipefail
source "$SRC/deploy/lib/progress.sh"
pg_init 2 "\$1" helper-test
pg_header installer 9.8.7 beta
pg_step "Something slow"
pg_say "route: prebuilt release 9.8.7 (images ghcr.io/harbor-panel/harbor-panel-<name>:9.8.7, daemon from https://github.com/harbor-panel/Harbor-Panel/releases/download/v9.8.7, checked against the signed SHA256SUMS)"
pg_run "slow thing" sleep "\${SLOW:-3}"
pg_warn "a warning that is long enough to need more than one line on a terminal of eighty columns, so it has to wrap"
pg_step "Done"
pg_finish "Helper" "Panel       https://panel.test" "Setup code  ABCD-EFGH" "Upgrade     sudo /opt/harbor-panel/deploy/upgrade.sh --a-very-long-option-to-force-wrapping-of-this-line-in-the-box"
EOF
HARBOR_PG_FORCE_TTY=1 LANG=C.UTF-8 SLOW=2 bash "$W/helper.sh" "$W/tty.log" > "$W/tty.out" 2>&1
plain "$W/tty.out" > "$W/tty.txt"
check "fancy: the anchor, name, version and stage in the accent colour" \
  bash -c "grep -q '${ESC}\[36m   ---+---' '$W/tty.out' && grep -q 'Harbor Panel.*9.8.7.*beta' '$W/tty.out' && grep -q '${ESC}\[36m.*\\\\  |  /' '$W/tty.out'"
check "fancy: step headers '◆ Step 1/2 · Something slow'" has '^◆ Step 1/2 · Something slow$' "$W/tty.txt"
check "fancy: step end '✓ <title>' with the duration right-aligned in column 80" \
  bash -c "grep -qE '^  ✓ Something slow +[0-9] s$' '$W/tty.txt' && [ \"\$(grep -E '^  ✓ Something slow' '$W/tty.txt' | head -1 | wc -m)\" = 81 ]"
check "fancy: status line updated in place with \\r, a spinner and the clock" \
  bash -c "grep -q \"${CR}    .*[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏].* slow thing … .*0:0[0-9]\" '$W/tty.out'"
check "fancy: end box with box-drawing characters" \
  bash -c "grep -q '^╭─ ✓ Helper in [0-9] s ─*╮$' '$W/tty.txt' && grep -q '^│ Setup code  ABCD-EFGH  *│$' '$W/tty.txt' && grep -q '^╰─*╯$' '$W/tty.txt'"
check "fancy: a wrapped box value stays in its column" has '^│             .*wrapping' "$W/tty.txt"
check "fancy: nothing wider than 80 columns (long route, warning, box)" test "$(widest "$W/tty.out")" -le 80
check "fancy: the log has no escape codes and no spinner frames" bash -c "! grep -q '[$ESC$CR⠋⠙⠹]' '$W/tty.log'"
HARBOR_PG_FORCE_TTY=1 HARBOR_PG_COLS=60 LANG=C.UTF-8 SLOW=1 bash "$W/helper.sh" "$W/narrow.log" > "$W/narrow.out" 2>&1
check "fancy, terminal of 60 columns: nothing wider than 60" test "$(widest "$W/narrow.out")" -le 60
NO_COLOR=1 HARBOR_PG_FORCE_TTY=1 LANG=C.UTF-8 SLOW=1 bash "$W/helper.sh" "$W/nocolor.log" > "$W/nocolor.out" 2>&1
check "NO_COLOR: no colour codes (only the line clearing of the status line), ASCII only" \
  bash -c "! grep -q '${ESC}\[[0-9;]*m' '$W/nocolor.out' && grep -q '${CR}' '$W/nocolor.out' && ! LC_ALL=C grep -q '[^[:print:][:space:]$ESC]' '$W/nocolor.out'"
check "NO_COLOR: plain header line and an ASCII box" bash -c "grep -q '^Harbor Panel 9.8.7 (beta) - installer' '$W/nocolor.out' && grep -q '^+- ok Helper in ' '$W/nocolor.out'"
HARBOR_PG_FORCE_TTY=1 LC_ALL=C LANG=C SLOW=2 bash "$W/helper.sh" "$W/ascii.log" > "$W/ascii.out" 2>&1
check "terminal without a UTF-8 locale: colours, but ASCII symbols and box" \
  bash -c "grep -q '${ESC}\[1m\[1/2\]' '$W/ascii.out' && grep -q '^${ESC}\[32m+- ' '$W/ascii.out' && ! LC_ALL=C grep -q '[^[:print:][:space:]$ESC]' '$W/ascii.out' && grep -q \"${CR}  ${ESC}\\[33m[|/-]${ESC}\\[0m slow thing \\.\\.\\. 0:0[0-9]\" '$W/ascii.out'"
HARBOR_PG_HEARTBEAT=1 SLOW=3 bash "$W/helper.sh" "$W/hb.log" > "$W/hb.out" 2>&1
check "no terminal: a plain '... still busy' line per heartbeat, no escape codes" \
  bash -c "[ \"\$(grep -c '^  \.\.\. still busy: slow thing (0:0[0-9])$' '$W/hb.out')\" -ge 2 ] && ! grep -q '[$ESC$CR]' '$W/hb.out'"
check "no terminal: the item ends with ok and its duration" has "^  ok slow thing - [0-9] s$" "$W/hb.out"
check "no terminal: ASCII only" ascii_only "$W/hb.out"
env HARBOR_PG_FORCE_TTY=1 LANG=C.UTF-8 "${inst_env[@]}" bash "$SRC/deploy/install.sh" --dry-run --non-interactive --root "$W/fancyinst" --daemon-bin "$BIN_STUB" > "$W/fancyinst.out" 2>&1
plain "$W/fancyinst.out" > "$W/fancyinst.txt"
check "install.sh on a terminal: header with the anchor, 8 fancy steps, the end box" \
  bash -c "grep -q '^   ---+---    Harbor Panel' '$W/fancyinst.txt' && [ \"\$(grep -c '^◆ Step [1-8]/8 · ' '$W/fancyinst.txt')\" = 8 ] && grep -q '^╭─ ✓ Dry run finished in ' '$W/fancyinst.txt'"
check "install.sh on a terminal: nothing wider than 80 columns (besides the raw [dry-run] commands)" test "$(widest "$W/fancyinst.out")" -le 80

echo "== questions in a terminal (pty): bugs 1-3, validation, asking again, the DNS warning"
# Fake resolver: panel.test points elsewhere, node1.test to this server, panel2.test does not resolve.
mkdir -p "$W/dns"
cat > "$W/dns/getent" <<'EOF'
#!/bin/sh
case "$2" in
  panel.test) echo "198.51.100.7    STREAM panel.test" ;;
  node1.test) echo "203.0.113.10    STREAM node1.test" ;;
  *) exit 2 ;;
esac
EOF
chmod +x "$W/dns/getent"
QENV=(PATH="$W/dns:$PATH" LANG=C.UTF-8 TERM=xterm PANEL_PREBUILT=0 HARBOR_PUBLIC_IP=203.0.113.10)
# --early: Enter pressed while the installer still works (typeahead): must not answer the first question.
env "${QENV[@]}" "${PTY[@]}" --out "$W/q.out" --early '\n' \
  'expect=Panel domain.*›' 'send=Bad Domain\n' 'expect=Panel domain.*›' 'send=panel.test\n' \
  'expect=anyway\?.*›' 'send=y\n' 'expect=Node domain.*›' 'send=\n' 'expect=Node domain.*›' 'send=node1.test\n' \
  'expect=Encrypt.*›' 'send=me@panel.test\n' -- bash "$SRC/deploy/install.sh" --dry-run --root "$W/q" --daemon-bin "$BIN_STUB"; rc=$?
plain "$W/q.out" > "$W/q.txt"
check "interactive dry-run in a terminal: exit 0, panel.env has the answers" \
  bash -c "[ $rc = 0 ] && grep -qx 'PANEL_DOMAIN=panel.test' '$W/q/etc/panel/panel.env' && grep -qx 'NODE_DOMAIN=node1.test' '$W/q/etc/panel/panel.env' && grep -qx 'ACME_EMAIL=me@panel.test' '$W/q/etc/panel/panel.env'"
check "bug 1: the first question only after step 1 is closed and step 2 started" \
  python3 -I -c 'import sys; t=open(sys.argv[1]).read(); a=t.find("✓ Checking requirements"); b=t.find("◆ Step 2/8"); q=t.find("? Panel domain"); sys.exit(0 if -1 < a < b < q else 1)' "$W/q.txt"
check "bug 1: the Enter typed ahead did not answer the first question" \
  python3 -I -c 'import sys; t=open(sys.argv[1]).read(); q=t.find("? Panel domain"); sys.exit(0 if t.count("an answer is needed") == 1 and t.find("✗", q) > t.find("Bad Domain") else 1)' "$W/q.txt"
check "bug 2: answer, error under it on its own line, then the same question again on a new line" \
  python3 -I -c 'import re,sys; t=open(sys.argv[1]).read(); sys.exit(0 if re.search(r"\? Panel domain e\.g\. panel\.example\.com › Bad Domain\n    ✗ not a valid domain \(lowercase[^\n]*\n(      [^\n]*\n)?  \? Panel domain e\.g\. panel\.example\.com › panel\.test\n", t) else 1)' "$W/q.txt"
check "the question, its hint and the wrong answers make way for one answer line" \
  bash -c "grep -q '${ESC}\[6A${CR}${ESC}\[J  ${ESC}\[32m✓${ESC}\[0m Panel domain ${ESC}\[2m·${ESC}\[0m panel.test' '$W/q.out'"
check "the public IP of the server is shown" has "This server's public IPv4 address: 203.0.113.10" "$W/q.txt"
joined "$W/q.out" > "$W/q.joined"
check "DNS: a yellow warning when the domain points elsewhere" \
  bash -c "grep -qF \"! panel.test points to 198.51.100.7, not to this server (203.0.113.10). Let's Encrypt will fail until it does.\" '$W/q.joined' && grep -q '${ESC}\[33mpanel.test points to' '$W/q.out'"
check "DNS: confirmed when it points here" has "✓ node1.test points to this server (203.0.113.10)" "$W/q.txt"
check "bug 3: no spinner or line clearing while a question waits" \
  python3 -I -c 'import sys; t=open(sys.argv[1],encoding="utf-8").read(); s=t.find("? Panel domain"); e=t.find("Email for Let"); seg=t[s:e]; sys.exit(1 if any(c in seg for c in "⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏") or "\r\x1b[K" in seg else 0)' "$W/q.out"
check "questions and answers in the log, in order after the step header" \
  bash -c "f='$W/q/var/log/harbor-panel-install.log'; grep -q '^  ok Panel domain: panel.test$' \"\$f\" && grep -q '^  ! not a valid domain' \"\$f\" && [ \"\$(grep -n 'Step 2/8' \"\$f\" | cut -d: -f1)\" -lt \"\$(grep -n 'ok Panel domain' \"\$f\" | cut -d: -f1)\" ]"
check "questions: nothing wider than 80 columns" test "$(widest "$W/q.out")" -le 80
# The node token is a secret: hidden while typing, never in the output or the log.
env "${QENV[@]}" "${PTY[@]}" --out "$W/qs.out" 'expect=Panel URL.*›' 'send=https://panel.test\n' 'expect=Node domain.*›' 'send=node1.test\n' \
  'expect=Node token.*›' "send=$(printf 'b%.0s' {1..40})\n" 'expect=Encrypt.*›' 'send=me@panel.test\n' \
  -- bash "$SRC/deploy/install.sh" --node-only --dry-run --root "$W/qs" --daemon-bin "$BIN_STUB"; rc=$?
check "secret question: exit 0, stored, never shown or logged" \
  bash -c "[ $rc = 0 ] && grep -qx \"NODE_TOKEN=$(printf 'b%.0s' {1..40})\" '$W/qs/etc/panel/panel.env' && ! grep -q bbbbbbbbbb '$W/qs.out' && ! grep -q bbbbbbbbbb '$W/qs/var/log/harbor-panel-install.log' && grep -q 'Node token.*(hidden, 40 characters)' '$W/qs.out'"

echo "== questions without a terminal (answers from a pipe): plain lines, 'no' asks the domain again"
printf 'panel.test\nn\npanel2.test\n\nnode1.test\nnot-an-email\nme@panel.test\n' \
  | env "${QENV[@]}" bash "$SRC/deploy/install.sh" --dry-run --root "$W/qp" --daemon-bin "$BIN_STUB" > "$W/qp.out" 2>&1; rc=$?
check "exit 0, panel.env has the second domain" bash -c "[ $rc = 0 ] && grep -qx 'PANEL_DOMAIN=panel2.test' '$W/qp/etc/panel/panel.env'"
check "plain: the DNS warning on one line" has "^  ! panel.test points to 198.51.100.7, not to this server (203.0.113.10). Let's Encrypt will fail until it does.$" "$W/qp.out"
check "plain: 'n' asks again, with the last answer as default" has "? Panel domain \[panel.test\] > " "$W/qp.out"
check "plain: a domain without DNS: 'does not resolve yet', Enter goes on" has "panel2.test does not resolve yet: create an A record panel2.test -> 203.0.113.10" "$W/qp.out"
check "plain: validation message on its own line, then the question again" \
  bash -c "grep -q '^  ! not a valid email address$' '$W/qp.out' && [ \"\$(grep -c '? Email for Let.s Encrypt' '$W/qp.out')\" = 2 ]"
check "plain: answer lines, ASCII only, no escape codes" \
  bash -c "grep -q '^  ok Panel domain: panel2.test$' '$W/qp.out' && ! grep -q '[$ESC$CR]' '$W/qp.out' && ! LC_ALL=C grep -q '[^[:print:][:space:]]' '$W/qp.out'"
printf '' | env "${QENV[@]}" bash "$SRC/deploy/install.sh" --dry-run --root "$W/qe" --daemon-bin "$BIN_STUB" > "$W/qe.out" 2>&1; rc=$?
check "end of input: stops with a clear message (no endless loop)" bash -c "[ $rc = 1 ] && grep -q 'no answer for \"Panel domain\" (end of input)' '$W/qe.out'"

echo "== bug 3: the status line and heartbeat of a parent pause during a question (also a hidden one)"
cat > "$W/child.sh" <<EOF
set -euo pipefail
source "$SRC/deploy/lib/progress.sh"
pg_init 0 "" child
pg_ask v "Secret" -s
printf 'got=%s\n' "\$v" > "$W/child.got"
EOF
cat > "$W/parent.sh" <<EOF
set -euo pipefail
source "$SRC/deploy/lib/progress.sh"
pg_init 1 "\$1" parent
pg_step "Work with a question in it"
pg_spin_start "outer work"
sleep "\${BEFORE:-1.2}"
bash "$W/child.sh"
sleep 1.2
pg_spin_stop
pg_finish "Parent"
EOF
env LANG=C.UTF-8 TERM=xterm "${PTY[@]}" --out "$W/pause.out" 'expect=Secret.*›' 'sleep=1.5' 'send=hunter2\n' -- bash "$W/parent.sh" "$W/pause.log"
check "parent spinner ran before the question" python3 -I -c 'import sys; t=open(sys.argv[1],encoding="utf-8").read(); sys.exit(0 if any(c in t[:t.find("? Secret")] for c in "⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏") else 1)' "$W/pause.out"
check "no spinner frame or line clearing while the hidden question waits" \
  python3 -I -c 'import sys; t=open(sys.argv[1],encoding="utf-8").read(); s=t.find("? Secret"); e=t.find("Secret", s+3); seg=t[s:e] if e > s else t[s:]; sys.exit(1 if any(c in seg for c in "⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏") or "\r\x1b[K" in seg else 0)' "$W/pause.out"
check "the answer reached the child, not shown" bash -c "grep -qx 'got=hunter2' '$W/child.got' && ! grep -q hunter2 '$W/pause.out'"
check "the parent spinner continues after the question" python3 -I -c 'import sys; t=open(sys.argv[1],encoding="utf-8").read(); i=t.find("hidden, 7 characters"); sys.exit(0 if i > 0 and any(c in t[i:] for c in "⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏") else 1)' "$W/pause.out"
( sleep 3.5; echo hunter2 ) | env HARBOR_PG_HEARTBEAT=1 BEFORE=2.5 bash "$W/parent.sh" "$W/pause2.log" > "$W/pause2.out" 2>&1
check "no terminal: heartbeat before the question, none while it waits" \
  python3 -I -c 'import sys; t=open(sys.argv[1]).read(); s=t.find("? Secret"); e=t.find("ok Secret"); sys.exit(0 if "still busy" in t[:s] and s < e and "still busy" not in t[s:e] else 1)' "$W/pause2.out"

echo "== image pulls: retries on network errors, IPv6 blocked for the retry, definite errors not retried"
mkdir -p "$W/net"
# Fake pull: fails <N> times (FAKE_FAILS) with FAKE_ERR, then succeeds; counts the calls in FAKE_COUNT.
cat > "$W/net/fakepull" <<'EOF'
#!/bin/sh
n=$(cat "$FAKE_COUNT" 2>/dev/null || echo 0); n=$((n + 1)); echo "$n" > "$FAKE_COUNT"
if [ "$n" -le "$FAKE_FAILS" ]; then echo "$FAKE_ERR"; exit 1; fi
echo "pulled"
EOF
# Fake ip: logs route changes; `ip -4 route show default` answers per FAKE_V4ROUTE (1: a default route, 0: none).
cat > "$W/net/ip" <<'EOF'
#!/bin/sh
echo "ip $*" >> "${FAKE_IP_LOG:-/dev/null}"
case "$*" in "-4 route show default") [ "${FAKE_V4ROUTE:-1}" = 1 ] && echo "default via 192.0.2.1 dev eth0" ;; esac
exit 0
EOF
chmod +x "$W/net/fakepull" "$W/net/ip"
cat > "$W/pull.sh" <<EOF
set -euo pipefail
source "$SRC/deploy/lib/progress.sh"
pg_init 1 "\$1" pull-test
pg_step "Images"
pg_pull "harbor-panel-phpmyadmin:0.9.2" "" "$W/net/fakepull" || echo "pull-failed why=\$PG_PULL_WHY v6=\$PG_PULL_V6"
pg_finish "Pull test"
EOF
RESET='failed to copy: read tcp [2a02:db8::5]:59826->[2606:50c0:8000::154]:443: read: connection reset by peer'
pullrun() { # pullrun <name> <fails> <error>
  rm -f "$W/$1.count"; : > "$W/$1.ip"
  env PATH="$W/net:$PATH" FAKE_COUNT="$W/$1.count" FAKE_FAILS="$2" FAKE_ERR="$3" FAKE_IP_LOG="$W/$1.ip" HARBOR_PULL_BACKOFF="0 0 0" \
    bash "$W/pull.sh" "$W/$1.log" > "$W/$1.out" 2>&1
}
pullrun reset 1 "$RESET"
check "connection reset: retried once, then pulled (2 calls)" \
  bash -c "[ \"\$(cat '$W/reset.count')\" = 2 ] && grep -q '^  retry harbor-panel-phpmyadmin: network error, retrying (1/3)$' '$W/reset.out' && grep -q '^  ok harbor-panel-phpmyadmin:0.9.2 - [0-9] s$' '$W/reset.out'"
check "the failing IPv6 address (not the local one) was blocked for the retry, and unblocked at the end" \
  bash -c "grep -qx 'ip -6 route add unreachable 2606:50c0:8000::154/128' '$W/reset.ip' && grep -qx 'ip -6 route del unreachable 2606:50c0:8000::154/128' '$W/reset.ip' && ! grep -q 2a02:db8::5 '$W/reset.ip'"
check "the raw error of each attempt is in the log" bash -c "[ \"\$(grep -c 'connection reset by peer' '$W/reset.log')\" = 1 ]"
pullrun always 9 "$RESET"
check "network error 4 times: 3 retries, then failed with the reason and over-IPv6 flag" \
  bash -c "[ \"\$(cat '$W/always.count')\" = 4 ] && grep -q 'retrying (3/3)' '$W/always.out' && grep -q '^  FAIL harbor-panel-phpmyadmin:0.9.2: network error - ' '$W/always.out' && grep -q 'pull-failed why=network v6=1' '$W/always.out'"
pullrun missing 9 'Error response from daemon: manifest unknown'
check "manifest unknown: not retried, 'not published for this release'" \
  bash -c "[ \"\$(cat '$W/missing.count')\" = 1 ] && grep -q 'FAIL harbor-panel-phpmyadmin:0.9.2: not published for this release' '$W/missing.out' && grep -q 'why=missing v6=0' '$W/missing.out'"
pullrun denied 9 'Error response from daemon: denied: requested access to the resource is denied'
check "denied: not retried, 'no access'" bash -c "[ \"\$(cat '$W/denied.count')\" = 1 ] && grep -q 'why=denied' '$W/denied.out' && grep -q 'no access' '$W/denied.out'"
pullrun limit 1 'toomanyrequests: retry-after: 1s'
check "toomanyrequests: retried" bash -c "[ \"\$(cat '$W/limit.count')\" = 2 ] && grep -q '^  ok harbor-panel-phpmyadmin' '$W/limit.out'"
pullrun v4 1 'Get "https://ghcr.io/v2/": dial tcp 140.82.121.34:443: i/o timeout'
check "IPv4 timeout: retried, no route blocked" bash -c "[ \"\$(cat '$W/v4.count')\" = 2 ] && ! grep -q 'route add' '$W/v4.ip'"
: > "$W/v6off.ip"
env PATH="$W/net:$PATH" FAKE_COUNT="$W/v6off.count" FAKE_FAILS=1 FAKE_ERR="$RESET" FAKE_IP_LOG="$W/v6off.ip" HARBOR_PULL_BACKOFF="0" HARBOR_IPV6=1 \
  bash "$W/pull.sh" "$W/v6off.log" > "$W/v6off.out" 2>&1
check "HARBOR_IPV6=1: retried without blocking IPv6" bash -c "grep -q '^  ok harbor-panel-phpmyadmin' '$W/v6off.out' && ! grep -q 'route add' '$W/v6off.ip'"

echo "== network: IPv4 only, HARBOR_IPV6=1, fallback without an IPv4 route"
cat > "$W/net.sh" <<EOF
source "$SRC/deploy/lib/progress.sh"
printf '%s|%s|%s|%s|%s\n' "\${PG_CURL[*]}" "\${PG_GIT4[*]:-}" "\${PG_APT4[*]:-}" "\$HARBOR_NET4" "\$HARBOR_NET_WHY"
pg_init 0 "" net
pg_header test
EOF
check "IPv4 route: curl -4, git --ipv4, apt ForceIPv4" \
  test "$(env PATH="$W/net:$PATH" FAKE_V4ROUTE=1 bash "$W/net.sh" | head -1)" = "curl -4|--ipv4|-o Acquire::ForceIPv4=true|1|"
check "no IPv4 route: dual-stack, with the reason in the header" \
  bash -c "out=\"\$(env PATH='$W/net:$PATH' FAKE_V4ROUTE=0 bash '$W/net.sh')\"; [ \"\$(head -1 <<<\"\$out\")\" = 'curl|||0|no IPv4 default route' ] && grep -q '^Network: IPv4 and IPv6 (no IPv4 default route)$' <<<\"\$out\""
check "HARBOR_IPV6=1: dual-stack" test "$(env PATH="$W/net:$PATH" HARBOR_IPV6=1 bash "$W/net.sh" | head -1)" = "curl|||0|HARBOR_IPV6=1"
# A fake curl that refuses to run without -4 (and one that refuses -4 when there is no IPv4 route).
mkdir -p "$W/curl4"
cat > "$W/curl4/curl" <<EOF
#!/bin/sh
case " \$* " in *" -4 "*) [ "\${FAKE_NO_V4:-0}" = 1 ] && { echo "curl -4 without IPv4: \$*" >> "$W/curl4.bad"; exit 7; } ;;
  *) [ "\${FAKE_NO_V4:-0}" = 1 ] || { echo "curl without -4: \$*" >> "$W/curl4.bad"; exit 7; } ;; esac
echo "curl \$*" >> "$W/curl4.calls"
exit 22
EOF
chmod +x "$W/curl4/curl"
cat > "$W/curlcalls.sh" <<EOF
source "$SRC/deploy/lib/progress.sh"
"\${PG_CURL[@]}" -fsS -m 1 https://panel.test/x || true
EOF
rm -f "$W/curl4.bad"; env PATH="$W/curl4:$W/net:$PATH" FAKE_V4ROUTE=1 bash "$W/curlcalls.sh"
env PATH="$W/curl4:$W/net:$PATH" FAKE_V4ROUTE=0 FAKE_NO_V4=1 bash "$W/curlcalls.sh"
check "PG_CURL: -4 with an IPv4 route, without -4 when there is none (fake curl)" bash -c "[ ! -e '$W/curl4.bad' ] && [ \"\$(wc -l < '$W/curl4.calls')\" = 2 ]"
# Every curl call of the installer goes over IPv4: "${PG_CURL[@]}" or an explicit -4/-6. Exceptions, with their reason:
#   deploy/panel-backup.sh: printed instructions (heredoc text), not a call;
#   deploy/join/join.sh: the local check of our own Caddy on NPM_CADDY_ADDR (an address, no name lookup);
#   get.sh: the command line in a message (sudo bash -c "$(curl ...)", "(curl | sudo bash with a newer sudo)").
# shellcheck disable=SC2016 # literal command text to filter out, not expanded
bare="$(cd "$SRC" && grep -nE '(^|[;&|(!]|\$\(|\bthen|\bdo|\belse)\s*curl\s' get.sh deploy/*.sh deploy/join/join.sh deploy/lib/*.sh deploy/images/*/*.sh deploy/dns/*.sh 2>/dev/null \
  | grep -vE 'curl -[46]\b' | grep -vE '^[^:]+:[0-9]+:\s*#' | grep -vE '^deploy/test' \
  | grep -vE '^deploy/panel-backup\.sh:[0-9]+:  curl -fsSL https://raw\.githubusercontent\.com/.*/get\.sh \| sudo bash -s -- --restore' \
  | grep -vF 'sudo bash -c \"\$(curl -fsSL $GET_SH_URL)\"' \
  | grep -vF '"http://$addr/.well-known/panel-node/join-local-check-0000"' \
  | grep -vF '(curl | sudo bash with a newer sudo)' || true)"
check "no curl without -4 in get.sh and deploy/ (besides the listed exceptions)" test -z "$bare"
[ -z "$bare" ] || printf '    %s\n' "$bare" >&2
check "git clone/fetch with --ipv4 (get.sh, upgrade.sh)" \
  bash -c "cd '$SRC' && [ -z \"\$(grep -nE 'git( -C [^ ]+)? (clone|fetch) ' get.sh deploy/upgrade.sh | grep -v 'PG_GIT4' | grep -vE ':\s*#' | grep -v '(git fetch origin)')\" ]"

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
APTLINE='apt-get install -o DPkg::Lock::Timeout=1200 -o Acquire::ForceIPv4=true -y -qq curl'
aptrun() { # aptrun <name> <busy count> [VAR=value ...]
  local name="$1" n="$2"; shift 2
  echo "$n" > "$W/$name.lock"; : > "$W/$name.calls"
  env PATH="$W/fake:$W/net:$PATH" FAKE_LOCK="$W/$name.lock" FAKE_CALLS="$W/$name.calls" HARBOR_PG_POLL=0.2 HARBOR_DPKG_UPDATES="$W/none" "$@" \
    bash "$W/apt.sh" "$W/$name.log" > "$W/$name.out" 2>&1
}
aptrun aptwait 4; rc=$?
check "lock taken by unattended-upgrades: explained, waited, then apt-get (over IPv4)" \
  bash -c "[ $rc = 0 ] && grep -q 'Ubuntu is installing updates in the background (unattended-upgrades); waiting until apt is free' '$W/aptwait.out' \
    && grep -q 'ok apt is free' '$W/aptwait.out' && grep -qx '$APTLINE' '$W/aptwait.calls'"
check "apt-get only after the lock was free" test "$(cat "$W/aptwait.lock")" = 0
aptrun aptfree 0
check "free lock: no waiting message" bash -c "! grep -q 'waiting until apt' '$W/aptfree.out' && grep -q 'ok installing curl' '$W/aptfree.out'"
aptrun apttimeout 100000 HARBOR_APT_WAIT=1; rc=$?
check "still locked after HARBOR_APT_WAIT: clear error, what to do, apt-get not run" \
  bash -c "[ $rc = 7 ] && grep -q 'apt is still busy after 1 s' '$W/apttimeout.out' && grep -q 'reboot the machine, then run this again' '$W/apttimeout.out' \
    && grep -q 'HARBOR_APT_WAIT' '$W/apttimeout.out' && [ ! -s '$W/apttimeout.calls' ]"
mkdir -p "$W/updates"; touch "$W/updates/0001"
echo 0 > "$W/aptrepair.lock"; : > "$W/aptrepair.calls"
PATH="$W/fake:$W/net:$PATH" FAKE_LOCK="$W/aptrepair.lock" FAKE_CALLS="$W/aptrepair.calls" HARBOR_DPKG_UPDATES="$W/updates" \
  bash "$W/apt.sh" "$W/aptrepair.log" > "$W/aptrepair.out" 2>&1
check "interrupted dpkg run: dpkg --configure -a before apt-get" \
  test "$(tr '\n' '|' < "$W/aptrepair.calls")" = "dpkg --configure -a|$APTLINE|"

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
check "no error output or log tail after Ctrl+C" bash -c "! grep -q -e 'Last 20 lines' -e 'FAIL' '$W/int.out'"
check "no temporary files left (panel.env, daemon)" test -z "$(find "$W/int" -name '.panel.env.*' -o -name '.panel-daemon.*')"
check "the fake docker was stopped as well" bash -c "! pgrep -f '$W/slo[w]/docker' >/dev/null"
cp "$W/int/etc/panel/panel.env" "$W/int.env"
env PATH="$W/slow:$PATH" "${inst_env[@]}" bash "$SRC/deploy/install.sh" --dry-run --non-interactive --root "$W/int" --daemon-bin "$BIN_STUB" > "$W/int2.out" 2>&1; rc=$?
check "running it again: exit 0, all 8 steps" bash -c "$(declare -f steps); [ $rc = 0 ] && steps '$W/int2.out' 8"
check "running it again: panel.env kept (values and secrets)" cmp -s <(grep -v '^# /etc/panel' "$W/int.env") <(grep -v '^# /etc/panel' "$W/int/etc/panel/panel.env")

echo "== failure: the step gets FAIL/✗, the end of the log is shown, on a terminal an error box"
mkdir -p "$W/badgo"
printf '#!/bin/sh\necho "compile error: daemon/x.go:1: boom"\nexit 2\n' > "$W/badgo/go"; chmod +x "$W/badgo/go"
env PATH="$W/badgo:$PATH" "${inst_env[@]}" bash "$SRC/deploy/install.sh" --dry-run --non-interactive --root "$W/fail" > "$W/fail.out" 2>&1; rc=$?
check "exit 1" test "$rc" = 1
check "the build item and the step are marked FAIL" \
  bash -c "grep -q 'FAIL building panel-daemon (go build, 1-3 minutes): exit 2' '$W/fail.out' && grep -q '^  FAIL exit 1 - ' '$W/fail.out'"
check "the error message" has "^error: go build of the daemon failed" "$W/fail.out"
check "the last lines of the log, with the raw output of the command" \
  bash -c "grep -q '^Last 20 lines of $W/fail/var/log/harbor-panel-install.log:' '$W/fail.out' && grep -q '^  | compile error: daemon/x.go:1: boom' '$W/fail.out'"
check "where to read more: tail -50 <log>" has "tail -50 $W/fail/var/log/harbor-panel-install.log" "$W/fail.out"
check "no later steps after the failure" hasnt "\[4/8\]" "$W/fail.out"
env PATH="$W/badgo:$PATH" "${inst_env[@]}" HARBOR_PG_FORCE_TTY=1 LANG=C.UTF-8 bash "$SRC/deploy/install.sh" --dry-run --non-interactive --root "$W/failt" > "$W/failt.out" 2>&1
plain "$W/failt.out" > "$W/failt.txt"
check "terminal: red ✗ on the step, then an error box (last) with the error, what to do and the log" \
  bash -c "grep -q '^  ✗ Daemon (panel-daemon) · exit 1' '$W/failt.txt' && grep -q '^╭─ ✗ Failed at step 3/8 (Daemon (panel-daemon)) ─*╮$' '$W/failt.txt' \
    && grep -q '^│ go build of the daemon failed  *│$' '$W/failt.txt' && grep -q '^│ What to do: fix the cause above' '$W/failt.txt' \
    && grep -q '^│ Log  *$W/failt/' '$W/failt.txt' && tail -1 '$W/failt.txt' | grep -q '^╰──'  && grep -q '${ESC}\[31m╭' '$W/failt.out'"
check "terminal: the error box is in the log too" has "Failed at step 3/8" "$W/failt/var/log/harbor-panel-install.log"
check "terminal: nothing wider than 80 columns" test "$(widest "$W/failt.out")" -le 80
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
join() { # join <name> [VAR=value ...]
  local name="$1"; shift
  env JOIN_SKIP_WAIT=1 "$@" bash "$SRC/deploy/join/join.sh" --dry-run --yes --root "$W/$name" --ip 192.0.2.50 --panel-url "$PURL" code-1 > "$W/$name.out" 2>&1
}
join joinfull; rc=$?
check "join: exit 0, steps [1/9] .. [9/9]" bash -c "$(declare -f steps); [ $rc = 0 ] && steps '$W/joinfull.out' 9"
check "join: header 'Joining <panel> as a new node'" has "^Harbor Panel - Joining 127.0.0.1:[0-9]* as a new node$" "$W/joinfull.out"
check "join: the join code step names the node" has "^  ok as node node2.test - " "$W/joinfull.out"
check "join: log file under the dry-run root" has "^\[9/9\] Certificate" "$W/joinfull/var/log/harbor-panel-join.log"
check "join: end box with duration, node, panel and log" \
  bash -c "grep -q '^+- ok Node installed in [0-9]* s -' '$W/joinfull.out' && grep -q '^| Node  *https://node2.test ' '$W/joinfull.out' && grep -q '^| Log  *$W/joinfull/' '$W/joinfull.out'"
check "join: no escape codes without a terminal" no_escapes "$W/joinfull.out"
join joinfancy HARBOR_PG_FORCE_TTY=1 LANG=C.UTF-8
plain "$W/joinfancy.out" > "$W/joinfancy.txt"
check "join on a terminal: fancy header and box" \
  bash -c "grep -q 'Joining 127.0.0.1:[0-9]* as a new node' '$W/joinfancy.txt' && grep -q '^╭─ ✓ Node installed in ' '$W/joinfancy.txt'"
check "join on a terminal: nothing wider than 80 columns" test "$(widest "$W/joinfancy.out")" -le 80
echo dns > "$W/panel/role"
join joindns; rc=$?
check "join, DNS-only node: still 9 steps, images skipped" \
  bash -c "$(declare -f steps); [ $rc = 0 ] && steps '$W/joindns.out' 9 && grep -q 'skipped (DNS-only node)' '$W/joindns.out'"

echo
if [ "$FAILS" = 0 ]; then echo "test-progress: all green"; else echo "test-progress: $FAILS failure(s)" >&2; exit 1; fi
