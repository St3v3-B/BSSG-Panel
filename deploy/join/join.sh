#!/usr/bin/env bash
# Node join script of the panel. Served by the panel at /join; it contains no secrets.
#
#   curl -fsSL __PANEL_URL__/join | sudo bash -s -- <join-code>
#
# The join code is single use and valid for one hour (Admin > Nodes > Add node). The script exchanges it over HTTPS
# for the node token and configuration, installs Docker if needed, downloads the daemon binary (sha256-verified)
# from the panel, installs the systemd unit, starts MariaDB (and Caddy when the node supports domains), and
# reports progress to the panel.
#
# Options: --yes (no questions), --no-ufw, --dry-run (writes only under --root, prints system commands),
#   --root DIR, --ip IPV4 (skip detection), --panel-url URL, --no-public-http, --uninstall [--purge]
#   --http-mode relay|direct|npm (no join code: switch an installed node between Caddy on its own 80/443, HTTP(S) via a relay
#   node, and behind Nginx Proxy Manager; with a join code: direct or npm overrides what the panel says)
#
# HTTP(S) via a relay node (Admin > Nodes > HTTP(S) entry): the panel answers http_mode=relay. Caddy on this node then
# publishes no ports at all (80/443 may be taken by other software); the daemon keeps an outgoing tunnel to the relay node,
# which serves the node domain and the websites of this node and gets their certificates. The node domain must point to
# the relay node (dns_ip). Game ports and SFTP stay on this machine.
#
# Behind Nginx Proxy Manager (Admin > Nodes > this node > Nginx Proxy Manager, or --http-mode npm): NPM keeps ports 80/443
# and the certificates. Caddy runs without TLS and publishes port 80 only on NPM_CADDY_ADDR (default <docker0 IP>:8081);
# the daemon creates the proxy hosts in NPM with the login set in the panel. The NPM password never goes into panel.env.
#
# Secondary nameserver (--dns-secondary, or later in Admin > Nodes > this node > DNS): the daemon enrolls the node with
# the panel, which creates its TSIG key and NS hostname; the daemon then runs Knot DNS (compose profile dns) on port
# 53 UDP/TCP and takes the zones over from the primary on the panel machine (catalog zone + AXFR/IXFR with TSIG).
#
# Progress (deploy/lib/progress.sh, embedded below): 9 numbered steps, a status line while Docker is installed and while
# DNS, images and the certificate are awaited, waiting for apt (unattended-upgrades), all raw output in
# /var/log/harbor-panel-join.log (HARBOR_JOIN_LOG; --dry-run: under --root), its last lines on a failure.
# The embedded deploy/lib/progress.sh: functions called through traps and pg_run/pg_wait (indirectly).
# shellcheck disable=SC2329,SC2034
set -euo pipefail

# ---- BEGIN deploy/lib/progress.sh (a copy: edit deploy/lib/progress.sh, then run deploy/lib/embed-progress.sh) ----
# shellcheck shell=bash
# Functions are called through traps and pg_run/pg_wait (indirectly); PG_RC/PG_ABORTED are read by cleanup commands.
# shellcheck disable=SC2329,SC2034
# Progress output for the installer scripts: get.sh, deploy/install.sh, deploy/upgrade.sh and deploy/join/join.sh.
#
# Numbered steps ("[3/11] Docker" ... "✓ 42 s"), a live status line for long work without output of its own (a spinner
# with the elapsed time on a terminal, a plain "… still busy" line every 20 s otherwise), waiting for the apt/dpkg lock,
# one log file with all raw output, a clear message on Ctrl+C and the last lines of the log on a failure. Colours only on
# a terminal and never with NO_COLOR.
#
# get.sh and deploy/join/join.sh are served on their own (curl | bash, /join), so they carry a verbatim copy of this
# file between the "BEGIN/END deploy/lib/progress.sh" markers: deploy/lib/embed-progress.sh copies it there and
# deploy/test.sh checks that the copies are identical. Edit this file, then run deploy/lib/embed-progress.sh.
#
# Use:
#   pg_init <steps> [log file] [name]   once; <steps> = the number of pg_step calls of this route (0 = no numbers)
#   pg_step "Title"                     starts the next step (closes the previous one with ✓ and its duration)
#   pg_ok [note] / pg_skip [why]        closes the current step: ✓ / skipped
#   pg_say "text"                       a line under the current step
#   pg_run "label" cmd ...              runs cmd with its output into the log only, with the live status line;
#                                       prints "✓ label · 12 s" or "✗ label: exit 2 · 3 s" and returns cmd's status
#   pg_busy "label" cmd ...             runs cmd in this shell (it may set variables) with the live status line and
#                                       shows its output afterwards
#   pg_wait "label" <seconds> cmd ...   repeats cmd until it succeeds (status line meanwhile); 1 after <seconds>
#   pg_spin_start "label" / pg_spin_stop  only the status line, around anything else (also inside $(...))
#   pg_apt "label" <apt-get args>       apt-get after waiting for the apt/dpkg lock (unattended-upgrades) and repairing an
#                                       interrupted dpkg run; pg_apt_wait only waits
#   pg_cleanup_add cmd ...              runs cmd at exit (also after Ctrl+C), e.g. removing a temporary file; it can
#                                       read PG_RC (exit status) and PG_ABORTED (1 after Ctrl+C or a signal)
#   pg_finish "Installed"               "✓ Installed in 6:42" + the log file (at the outer level only)
# A failing command still stops the script as before (set -e, die); the exit handler then marks the step with ✗ and
# shows the last lines of the log. Prompts: `read -p ... 2>&6` (fd 6 is the terminal side; see below).
#
# Between scripts (environment, set by this file): HARBOR_PG_LOG (the log file that is already being written: a child
# appends to it instead of starting its own), HARBOR_PG_TTY/HARBOR_PG_COLOR (decided once, at the outer level, where
# stdout is still the terminal), HARBOR_PG_T0 (start time), HARBOR_PG_DEPTH (nested script: its steps are indented),
# HARBOR_PG_OFFSET/HARBOR_PG_TOTAL (get.sh continues its numbering in install.sh/upgrade.sh). fd 6 is the terminal side
# (status line, heartbeat, prompts), inherited by children.
# Settings: NO_COLOR, HARBOR_APT_WAIT (seconds to wait for apt, default 1200). Only for tests: HARBOR_PG_FORCE_TTY=1,
# HARBOR_PG_HEARTBEAT (seconds, default 20), HARBOR_PG_POLL (seconds between checks, default 2), HARBOR_DPKG_UPDATES.

PG_INIT=0 PG_TOTAL=0 PG_I=0 PG_OFFSET=0 PG_TITLE="" PG_OPEN=0 PG_T0=0 PG_STEP_T0=0 PG_LOG="" PG_NAME=installer
PG_TTY=0 PG_DEPTH=0 PG_INDENT="" PG_SPIN_PID="" PG_ABORTED=0 PG_IN_CHILD=0 PG_TAIL=1 PG_BUSY_TMP="" PG_SAVED_OUT="" PG_SAVED_ERR=""
PG_ABORT_HINT="Running it again is safe: it continues where it can."
PG_B="" PG_G="" PG_R="" PG_Y="" PG_D="" PG_RST=""
PG_CLEANUP=() PG_LOGGERS=() PG_NORMAL_OUT="" PG_NORMAL_ERR=""

pg__now() { printf '%(%s)T' -1; }
# Duration for a finished step: "42 s", "1:23", "1:02:03".
pg_dur() {
  local s="$1"
  if [ "$s" -lt 60 ]; then printf '%d s' "$s"
  elif [ "$s" -lt 3600 ]; then printf '%d:%02d' $((s / 60)) $((s % 60))
  else printf '%d:%02d:%02d' $((s / 3600)) $((s % 3600 / 60)) $((s % 60)); fi
}
# Clock for the live status line: always m:ss ("0:35", "12:04").
pg__clock() { printf '%d:%02d' $(($1 / 60)) $(($1 % 60)); }

pg_init() { # <steps> [log file] [name]
  PG_NAME="${3:-installer}"
  PG_OFFSET="${HARBOR_PG_OFFSET:-0}"
  PG_TOTAL=$((PG_OFFSET + $1))
  unset HARBOR_PG_OFFSET HARBOR_PG_TOTAL
  PG_DEPTH="${HARBOR_PG_DEPTH:-0}"
  unset HARBOR_PG_DEPTH
  PG_INDENT=""; local d; for ((d = 0; d < PG_DEPTH; d++)); do PG_INDENT+="    "; done
  PG_T0="${HARBOR_PG_T0:-$(pg__now)}"; export HARBOR_PG_T0="$PG_T0"
  # Terminal or not: decided once at the outer level (a child's stdout is the log pipe).
  if [ -z "${HARBOR_PG_TTY:-}" ] || ! { : >&6; } 2>/dev/null; then
    HARBOR_PG_TTY=0
    if [ "${HARBOR_PG_FORCE_TTY:-0}" = 1 ] || [ -t 1 ]; then HARBOR_PG_TTY=1; fi
    HARBOR_PG_COLOR=0
    if [ "$HARBOR_PG_TTY" = 1 ] && [ -z "${NO_COLOR:-}" ] && [ "${TERM:-}" != dumb ]; then HARBOR_PG_COLOR=1; fi
    exec 6>&1
    export HARBOR_PG_TTY HARBOR_PG_COLOR
  fi
  PG_TTY="$HARBOR_PG_TTY"
  if [ "${HARBOR_PG_COLOR:-0}" = 1 ]; then
    PG_B=$'\033[1m' PG_G=$'\033[32m' PG_R=$'\033[31m' PG_Y=$'\033[33m' PG_D=$'\033[2m' PG_RST=$'\033[0m'
  fi
  PG_INIT=1
  if [ -n "${HARBOR_PG_LOG:-}" ]; then PG_LOG="$HARBOR_PG_LOG"
  elif [ -n "${2:-}" ]; then pg_log_start "$2"; fi
  # The normal stdout/stderr, for the exit handler: a script can end (die) inside pg_run/pg_busy, whose output is
  # redirected at that moment.
  [ -n "$PG_NORMAL_OUT" ] || exec {PG_NORMAL_OUT}>&1 {PG_NORMAL_ERR}>&2
  trap 'pg__on_signal INT 130' INT
  trap 'pg__on_signal TERM 143' TERM
  trap 'pg__on_signal HUP 129' HUP
  trap 'pg__on_exit' EXIT
}

# Copies one stream line by line to where it went before and, without colour codes, to the log. Ignores Ctrl+C, so the
# "aborted" message still reaches the log; ends when every writer has closed the pipe.
pg__logger() { # <log file>
  trap '' INT TERM HUP
  local l re=$'\e''\[[0-9;?]*[A-Za-z]'
  while IFS= read -r l || [ -n "$l" ]; do
    printf '%s\n' "$l"
    while [[ "$l" =~ $re ]]; do l="${l/"${BASH_REMATCH[0]}"/}"; done
    printf '%s\n' "${l//$'\r'/}" >> "$1"
  done
}

# Starts writing all output (stdout and stderr) to <log file> as well. Also when a parent already logs elsewhere
# (upgrade.sh started by get.sh): both logs then get this script's output.
pg_log_start() { # <log file>
  local f="$1"
  [ "${#PG_LOGGERS[@]}" = 0 ] || return 0
  mkdir -p "$(dirname "$f")" 2>/dev/null || true
  if ! { : >> "$f"; } 2>/dev/null; then pg_say "${PG_Y}note:${PG_RST} cannot write $f; no log file"; return 0; fi
  chmod 600 "$f" 2>/dev/null || true
  printf '\n===== %s, %s (%s) =====\n' "$PG_NAME" "$(date '+%Y-%m-%d %H:%M:%S %Z')" "$(uname -n 2>/dev/null)" >> "$f"
  PG_LOG="$f"; export HARBOR_PG_LOG="$f"
  exec {PG_SAVED_OUT}>&1 {PG_SAVED_ERR}>&2
  exec > >(pg__logger "$f"); PG_LOGGERS+=("$!")
  exec 2> >(pg__logger "$f" >&2); PG_LOGGERS+=("$!")
  if [ -n "$PG_NORMAL_OUT" ]; then exec {PG_NORMAL_OUT}>&- {PG_NORMAL_ERR}>&-; exec {PG_NORMAL_OUT}>&1 {PG_NORMAL_ERR}>&2; fi
}

pg__line() { printf '%s%s\n' "$PG_INDENT" "$*"; }
pg_say() { pg__line "  $*"; }

pg_step() { # <title>
  pg_ok ""
  PG_I=$((PG_I + 1)); PG_TITLE="$1"; PG_STEP_T0="$(pg__now)"; PG_OPEN=1
  if [ "$PG_TOTAL" -gt 0 ]; then pg__line "${PG_B}[$((PG_OFFSET + PG_I))/$PG_TOTAL]${PG_RST} ${PG_B}$1${PG_RST}"
  else pg__line "${PG_B}==> $1${PG_RST}"; fi
}
pg_ok() { # [note]
  [ "$PG_OPEN" = 1 ] || return 0
  PG_OPEN=0
  pg__line "  ${PG_G}✓${PG_RST} ${1:+$1 · }$(pg_dur $(($(pg__now) - PG_STEP_T0)))"
}
pg_skip() { # [why]
  [ "$PG_OPEN" = 1 ] || return 0
  PG_OPEN=0
  pg__line "  ${PG_D}– skipped${1:+ ($1)}${PG_RST}"
}
pg_fail() { # <reason>
  [ "$PG_OPEN" = 1 ] || return 0
  PG_OPEN=0
  pg__line "  ${PG_R}✗${PG_RST} ${1:-failed} · $(pg_dur $(($(pg__now) - PG_STEP_T0)))"
}
# "[3/11] Docker" for messages: the step that is running now.
pg_where() { if [ "$PG_TOTAL" -gt 0 ] && [ "$PG_I" -gt 0 ]; then printf 'step %d/%d (%s)' $((PG_OFFSET + PG_I)) "$PG_TOTAL" "$PG_TITLE"; elif [ -n "$PG_TITLE" ]; then printf '%s' "$PG_TITLE"; fi; }

# ---------------------------------------------------------------- live status line
pg__spinner() { # <label>
  local label="$1" t0 el i=0 next hb="${HARBOR_PG_HEARTBEAT:-20}" c sfd=""
  local frames=(⠋ ⠙ ⠹ ⠸ ⠼ ⠴ ⠦ ⠧ ⠇ ⠏)
  # Sleep without an external `sleep`: a killed spinner must not leave a process behind that holds the script's file
  # descriptors (upgrade.sh's flock, the log pipes). `read -t` on a pipe nobody writes to.
  exec {sfd}<> <(:) 2>/dev/null || sfd=""
  pg__nap() { if [ -n "$sfd" ]; then read -r -t "$1" -u "$sfd" _ || true; else sleep "$1"; fi; }
  t0="$(pg__now)"; next="$hb"
  if [ "$PG_TTY" = 1 ]; then
    pg__nap 0.3
    while :; do
      el=$(($(pg__now) - t0)); printf -v c '%d:%02d' $((el / 60)) $((el % 60))
      printf '\r%s  %s%s%s %s … %s\033[K' "$PG_INDENT" "$PG_Y" "${frames[i % 10]}" "$PG_RST" "$label" "$c" >&6
      i=$((i + 1)); pg__nap 0.12
    done
  else
    while :; do
      pg__nap 1
      el=$(($(pg__now) - t0))
      if [ "$el" -ge "$next" ]; then
        printf -v c '%d:%02d' $((el / 60)) $((el % 60))
        printf '%s  … still busy: %s (%s)\n' "$PG_INDENT" "$label" "$c" >&6
        next=$((next + hb))
      fi
    done
  fi
}
pg_spin_start() { # <label>
  pg_spin_stop
  [ "$PG_INIT" = 1 ] || return 0
  local label="$1"
  [ "${#label}" -le 70 ] || label="${label:0:67}..."
  ( trap - INT TERM HUP EXIT; pg__spinner "$label" ) </dev/null >/dev/null 2>&1 &
  PG_SPIN_PID=$!
}
pg_spin_stop() {
  [ -n "$PG_SPIN_PID" ] || return 0
  kill "$PG_SPIN_PID" 2>/dev/null || true
  wait "$PG_SPIN_PID" 2>/dev/null || true
  PG_SPIN_PID=""
  if [ "$PG_TTY" = 1 ]; then printf '\r\033[K' >&6; fi
  return 0
}

pg_run() { # <label> <cmd ...>
  local label="$1" t0 rc=0 out tmp=""; shift
  t0="$(pg__now)"
  if [ -n "$PG_LOG" ]; then out="$PG_LOG"; printf -- '--- %s: %s\n' "$label" "$*" >> "$out"
  else tmp="$(mktemp)"; out="$tmp"; fi
  pg_spin_start "$label"
  "$@" >> "$out" 2>&1 </dev/null || rc=$?
  pg_spin_stop
  if [ "$rc" = 0 ]; then pg_say "${PG_G}✓${PG_RST} $label · $(pg_dur $(($(pg__now) - t0)))"
  else
    pg_say "${PG_R}✗${PG_RST} $label: exit $rc · $(pg_dur $(($(pg__now) - t0)))"
    if [ -n "$tmp" ]; then tail -n 20 "$tmp" | sed "s/^/$PG_INDENT    | /" >&2; fi
  fi
  [ -z "$tmp" ] || rm -f "$tmp"
  return "$rc"
}

pg_busy() { # <label> <cmd ...>
  local label="$1" rc=0; shift
  PG_BUSY_TMP="$(mktemp)"
  pg_spin_start "$label"
  "$@" > "$PG_BUSY_TMP" 2>&1 </dev/null || rc=$?
  pg_spin_stop
  cat "$PG_BUSY_TMP"; rm -f "$PG_BUSY_TMP"; PG_BUSY_TMP=""
  return "$rc"
}

pg_wait() { # <label> <seconds> <cmd ...>
  local label="$1" max="$2" t0 rc=1; shift 2
  t0="$(pg__now)"
  pg_spin_start "$label"
  while :; do
    if "$@" >> "${PG_LOG:-/dev/null}" 2>&1 </dev/null; then rc=0; break; fi
    [ $(($(pg__now) - t0)) -lt "$max" ] || break
    sleep "${HARBOR_PG_POLL:-2}"
  done
  pg_spin_stop
  return "$rc"
}

# ---------------------------------------------------------------- apt/dpkg lock
PG_APT_LOCKS=(/var/lib/dpkg/lock-frontend /var/lib/dpkg/lock /var/lib/apt/lists/lock /var/cache/apt/archives/lock)
# 0 while another process holds the apt/dpkg lock: fuser, else lsof, else a running apt/dpkg/unattended-upgrade process.
pg__apt_busy() {
  if command -v fuser >/dev/null 2>&1; then fuser "${PG_APT_LOCKS[@]}" >/dev/null 2>&1; return
  elif command -v lsof >/dev/null 2>&1; then lsof "${PG_APT_LOCKS[@]}" >/dev/null 2>&1; return; fi
  command -v pgrep >/dev/null 2>&1 || return 1
  pgrep -x 'apt|apt-get|aptitude|dpkg' >/dev/null 2>&1 || pg__unattended
}
pg__apt_free() { ! pg__apt_busy; }
# unattended-upgrade itself, not its unattended-upgrade-shutdown helper that runs all the time.
pg__unattended() { command -v pgrep >/dev/null 2>&1 && pgrep -f '/unattended-upgrade( |$)' >/dev/null 2>&1; }

pg_apt_wait() {
  command -v apt-get >/dev/null 2>&1 || return 0
  pg__apt_busy || return 0
  local max="${HARBOR_APT_WAIT:-1200}" t0
  t0="$(pg__now)"
  if pg__unattended; then pg_say "Ubuntu is installing updates in the background (unattended-upgrades); waiting until apt is free."
  else pg_say "Another package manager (apt or dpkg) is running; waiting until apt is free."; fi
  if pg_wait "waiting until apt is free" "$max" pg__apt_free; then
    pg_say "${PG_G}✓${PG_RST} apt is free · $(pg_dur $(($(pg__now) - t0)))"
    return 0
  fi
  pg_say "${PG_R}✗${PG_RST} apt is still busy after $(pg_dur "$max")."
  pg_say "Let the updates finish (see: ps aux | grep -E 'apt|dpkg|unattended'), or reboot the machine, then run this again."
  pg_say "To wait longer: HARBOR_APT_WAIT=<seconds> (default 1200)."
  return 1
}
# A dpkg run that was interrupted (Ctrl+C, reboot) blocks every apt-get until `dpkg --configure -a`.
pg_apt_repair() {
  local d="${HARBOR_DPKG_UPDATES:-/var/lib/dpkg/updates}"
  command -v dpkg >/dev/null 2>&1 || return 0
  [ -n "$(ls -A "$d" 2>/dev/null)" ] || return 0
  pg_apt_wait || return 1
  pg_run "finishing an interrupted package installation (dpkg --configure -a)" env DEBIAN_FRONTEND=noninteractive dpkg --configure -a
}
pg_apt() { # <label> <apt-get command> [args ...]
  local label="$1" cmd="$2"; shift 2
  pg_apt_wait || return 1
  pg_apt_repair || return 1
  pg_run "$label" env DEBIAN_FRONTEND=noninteractive apt-get "$cmd" -o "DPkg::Lock::Timeout=${HARBOR_APT_WAIT:-1200}" "$@"
}

# ---------------------------------------------------------------- children, end, Ctrl+C, failures
pg_cleanup_add() { local q; printf -v q '%q ' "$@"; PG_CLEANUP+=("$q"); }

# Runs a script that continues this numbering (get.sh -> install.sh/upgrade.sh): its first step is the next number.
pg_continue() { # <steps of the child> <cmd ...>
  local n="$1" rc=0; shift
  pg_ok ""
  # n = 0: a child without steps (restore, ...); a script it starts in turn numbers on its own.
  [ "$n" = 0 ] || export HARBOR_PG_OFFSET=$((PG_OFFSET + PG_I)) HARBOR_PG_TOTAL=$((PG_OFFSET + PG_I + n))
  # Ctrl+C: a child with steps says itself where it stopped; for one without, this script does.
  PG_IN_CHILD=1; [ "$n" != 0 ] || PG_IN_CHILD=0
  "$@" || rc=$?
  PG_IN_CHILD=0
  unset HARBOR_PG_OFFSET HARBOR_PG_TOTAL
  return "$rc"
}
# Runs a script whose steps belong to the current step (upgrade.sh -> install.sh): indented, own numbering.
pg_nested() { # <cmd ...>
  local rc=0
  export HARBOR_PG_DEPTH=$((PG_DEPTH + 1))
  PG_IN_CHILD=1; "$@" || rc=$?; PG_IN_CHILD=0
  unset HARBOR_PG_DEPTH
  return "$rc"
}

pg_finish() { # <what, e.g. "Harbor Panel is installed">
  pg_ok ""
  [ "$PG_DEPTH" = 0 ] || return 0
  printf '\n%s%s✓ %s in %s.%s\n' "$PG_INDENT" "$PG_G$PG_B" "$1" "$(pg_dur $(($(pg__now) - PG_T0)))" "$PG_RST"
  [ -z "$PG_LOG" ] || pg__line "  Full output: $PG_LOG"
}

pg__on_signal() { # <name> <exit status>
  trap '' INT TERM HUP
  PG_ABORTED=1
  pg_spin_stop
  if [ "$PG_IN_CHILD" = 1 ]; then exit "$2"; fi   # the child script has said where it stopped
  local where at=" at"; where="$(pg_where)"
  [ "$PG_OPEN" = 1 ] || at=" after"   # between steps (or in a child without steps)
  if [ "$1" = INT ]; then printf '\n%s%sAborted%s%s. %s\n' "$PG_INDENT" "$PG_R$PG_B" "$PG_RST" "${where:+$at $where}" "$PG_ABORT_HINT"
  else printf '\n%s%sStopped (SIG%s)%s%s. %s\n' "$PG_INDENT" "$PG_R$PG_B" "$1" "$PG_RST" "${where:+$at $where}" "$PG_ABORT_HINT"; fi
  if [ -n "$PG_LOG" ] && [ "$PG_DEPTH" = 0 ]; then pg__line "Full output: $PG_LOG"; fi
  exit "$2"
}

PG_RC=0
pg__on_exit() {
  local rc=$? c i
  PG_RC="$rc"   # for the pg_cleanup_add commands
  set +e
  if [ -n "$PG_NORMAL_OUT" ]; then exec 1>&"$PG_NORMAL_OUT" 2>&"$PG_NORMAL_ERR"; exec {PG_NORMAL_OUT}>&- {PG_NORMAL_ERR}>&-; fi
  pg_spin_stop
  # Output of a pg_busy command that ended the script (die): show it.
  if [ -n "$PG_BUSY_TMP" ]; then cat "$PG_BUSY_TMP" 2>/dev/null; rm -f "$PG_BUSY_TMP"; PG_BUSY_TMP=""; fi
  if [ "$rc" != 0 ] && [ "$PG_ABORTED" = 0 ]; then pg_fail "failed (exit $rc)"; fi
  for c in "${PG_CLEANUP[@]}"; do eval "$c" || true; done
  [ "${#PG_LOGGERS[@]}" -gt 0 ] || return 0
  # Back to the original stdout/stderr, then let the loggers finish the log.
  exec 1>&"$PG_SAVED_OUT" 2>&"$PG_SAVED_ERR"
  for i in $(seq 1 100); do
    kill -0 "${PG_LOGGERS[0]}" 2>/dev/null || kill -0 "${PG_LOGGERS[1]}" 2>/dev/null || break
    sleep 0.05
  done
  if [ "$rc" != 0 ] && [ "$PG_ABORTED" = 0 ] && [ "$PG_TAIL" = 1 ] && [ -s "$PG_LOG" ]; then
    # This run's part of the log. With raw command output in it, its last lines say more than the error message;
    # without (a wrong value, a refused check), the message above is all there is.
    local run
    run="$(awk '/^===== /{n=NR} END{print n+0}' "$PG_LOG")"
    if tail -n +"$((run + 1))" "$PG_LOG" | grep -q '^--- '; then
      printf '\n%sLast 20 lines of %s:%s\n' "$PG_B" "$PG_LOG" "$PG_RST" >&2
      tail -n +"$((run + 1))" "$PG_LOG" | tail -n 20 | sed 's/^/  | /' >&2
      printf 'See the last lines: tail -50 %s\n' "$PG_LOG" >&2
    else
      printf 'Full output: %s\n' "$PG_LOG" >&2
    fi
  fi
  return 0
}
# ---- END deploy/lib/progress.sh ----

PANEL_URL="${PANEL_URL:-__PANEL_URL__}"
YES=0; DRY_RUN=0; ROOT=""; UFW="ask"; FORCE_IP=""; UNINSTALL=0; PURGE=0; CODE=""; NO_PUBLIC_HTTP=0; SET_MODE=""; NPM_ADDR=""; DNS_SEC=0; FORCE_IP6=""; DNS_ONLY=0; TO_FULL=0
SKIP_WAIT="${JOIN_SKIP_WAIT:-0}"   # tests: no DNS/certificate waiting

usage() {
  cat <<'USAGE'
Usage: join.sh [options] <join-code>
       join.sh --uninstall [--purge]
  --yes            no questions (install Docker, open ufw ports)
  --no-ufw         do not touch the firewall
  --dry-run        change nothing on the system: write under --root (default: temporary directory), print commands
  --root DIR       (with --dry-run) target directory instead of /
  --ip IPV4        public IPv4 address (default: detected)
  --panel-url URL  panel URL (default: where this script came from)
  --no-public-http this machine cannot use ports 80/443: require HTTP(S) via a relay node (set in the panel first)
  --http-mode M    without a join code: switch this installed node to M (relay: Caddy without public ports; direct: Caddy on
                   80/443; npm: behind Nginx Proxy Manager, Caddy HTTP-only on NPM_CADDY_ADDR). With a join code: direct or npm
                   instead of the mode set in the panel
  --npm-caddy-addr HOST:PORT  (npm) where Caddy listens and NPM reaches it (default: the docker0 address, port 8081)
  --dns-secondary  also run a secondary nameserver here (Knot DNS on port 53 UDP/TCP; zones from the panel's primary).
                   Can also be switched on later in the panel: Admin > Nodes > this node > DNS
  --dns-only       this machine is only a DNS server (the node must be "Only DNS" in the panel): the daemon in DNS-only
                   mode (NODE_ROLE=dns) and Knot DNS; no Caddy, MariaDB, relay/NPM or SFTP. The panel never places servers here
  --full-node      without a join code: turn an installed DNS-only node into a full node (Caddy on 80/443, MariaDB, SFTP)
  --ipv6 IPV6      (with --dns-secondary) public IPv6 address for the NS record (default: detected, may be empty)
  --uninstall      remove the daemon, the node containers and the unit (keeps /etc/panel and the data volumes unless --purge)
USAGE
}

while [ $# -gt 0 ]; do
  case "$1" in
    --yes|-y) YES=1 ;;
    --no-ufw) UFW="no" ;;
    --dry-run) DRY_RUN=1 ;;
    --root) ROOT="${2:?--root needs a directory}"; shift ;;
    --ip) FORCE_IP="${2:?--ip needs an address}"; shift ;;
    --panel-url) PANEL_URL="${2:?--panel-url needs a URL}"; shift ;;
    --no-public-http) NO_PUBLIC_HTTP=1 ;;
    --http-mode) SET_MODE="${2:?--http-mode needs relay, direct or npm}"; shift ;;
    --npm-caddy-addr) NPM_ADDR="${2:?--npm-caddy-addr needs host:port}"; shift ;;
    --dns-secondary) DNS_SEC=1 ;;
    --dns-only) DNS_ONLY=1; DNS_SEC=1 ;;
    --full-node) TO_FULL=1; SET_MODE=direct ;;
    --ipv6) FORCE_IP6="${2:?--ipv6 needs an address}"; shift ;;
    --uninstall) UNINSTALL=1 ;;
    --purge) PURGE=1 ;;
    -h|--help) usage; exit 0 ;;
    -*) echo "unknown option: $1" >&2; usage >&2; exit 2 ;;
    *) CODE="$1" ;;
  esac
  shift
done

log()  { pg_say "$*"; }
warn() { printf 'warning: %s\n' "$*" >&2; }
TOKEN=""
progress() { # progress <state> [message]; never fatal
  [ -n "$TOKEN" ] || return 0
  curl -fsS -m 10 -X POST "$PANEL_URL/api/join/progress" -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
    -d "{\"state\":\"$1\",\"message\":\"$(printf '%s' "${2:-}" | tr -d '"\\\n' | cut -c1-300)\"}" >/dev/null 2>&1 || true
}
die() { printf '%serror:%s %s\n' "$PG_R" "$PG_RST" "$*" >&2; progress failed "$*"; exit 1; }

# Met een join-code is --http-mode een keuze voor de join (direct of npm), geen omzetting van een geïnstalleerde node.
JOIN_MODE=""
if [ -n "$CODE" ] && [ -n "$SET_MODE" ]; then
  case "$SET_MODE" in direct|npm) JOIN_MODE="$SET_MODE"; SET_MODE="" ;; *) die "with a join code, --http-mode must be direct or npm (relay is chosen in the panel)" ;; esac
fi
[ -z "$NPM_ADDR" ] || [[ "$NPM_ADDR" =~ ^[A-Za-z0-9.-]+:[0-9]{1,5}$ ]] || die "--npm-caddy-addr must be host:port"
[ -n "${SET_MODE:-}" ] || case "$PANEL_URL" in __PANEL_""URL__*) die "unknown panel URL: pass --panel-url" ;; esac
[ -n "$SET_MODE" ] || [[ "$PANEL_URL" =~ ^https?://[A-Za-z0-9.-]+(:[0-9]{1,5})?$ ]] || die "invalid panel URL: $PANEL_URL"

if [ "$DRY_RUN" = 1 ]; then
  [ -n "$ROOT" ] || ROOT="$(mktemp -d -t panel-join-XXXXXX)"
  mkdir -p "$ROOT"; ROOT="$(cd "$ROOT" && pwd)"
elif [ -n "$ROOT" ]; then
  die "--root can only be used with --dry-run"
fi

# Progress and the log file: 9 steps for a join, none for --uninstall and --http-mode/--full-node.
JOIN_STEPS=0; [ "$UNINSTALL" = 1 ] || [ -n "$SET_MODE" ] || JOIN_STEPS=9
pg_init "$JOIN_STEPS" "${HARBOR_JOIN_LOG:-$ROOT/var/log/harbor-panel-join.log}" join.sh
PG_ABORT_HINT="Running the join command again is safe (the join code is still unused)."
# Ctrl+C after the code was exchanged: tell the panel, so Admin > Nodes does not wait for nothing.
on_abort() { [ "$PG_ABORTED" = 1 ] && progress failed "aborted on the node (Ctrl+C) at $(pg_where)"; return 0; }
pg_cleanup_add on_abort

run() { if [ "$DRY_RUN" = 1 ]; then printf '[dry-run]'; printf ' %q' "$@"; printf '\n'; else "$@"; fi; }
fetch_verified() { # fetch_verified <url> <dest> <sha256-url>
  local want got
  want="$(curl -fsS -m 30 "$3" | awk '{print $1}')" || die "could not fetch $3"
  [[ "$want" =~ ^[0-9a-f]{64}$ ]] || die "the panel served an invalid checksum ($3)"
  curl -fsS -m 600 -o "$2" "$1" || die "download of $1 failed"
  got="$(sha256sum "$2" | awk '{print $1}')"
  [ "$got" = "$want" ] || { rm -f "$2"; die "sha256 mismatch for $1"; }
}

# Questions: from the terminal (stdin is the script when piped from curl). --yes answers yes.
confirm() {
  [ "$YES" = 1 ] && return 0
  if [ -r /dev/tty ] && [ -w /dev/tty ]; then
    local a; read -r -p "$1 [y/N] " a </dev/tty >/dev/tty 2>&1 || return 1
    [[ "$a" =~ ^[Yy] ]]
  else
    return 1
  fi
}

INSTALL_DIR="$ROOT/opt/panel-node"
ENV_FILE="$ROOT/etc/panel/panel.env"
UNIT_DST="$ROOT/etc/systemd/system/panel-daemon.service"
BIN_DST="$ROOT/usr/local/bin/panel-daemon"
MARKER="# managed by the panel join script"

# ------------------------------------------------------------------ uninstall
if [ "$UNINSTALL" = 1 ]; then
  [ "$DRY_RUN" = 1 ] || [ "$(id -u)" = 0 ] || die "run as root (sudo)"
  if [ "$DRY_RUN" = 0 ] && command -v docker >/dev/null && docker ps -a --format '{{.Names}}' | grep -qx panel-web; then
    die "this machine runs the panel itself (container panel-web): refusing to uninstall"
  fi
  { [ -f "$ENV_FILE" ] && grep -q "^$MARKER" "$ENV_FILE"; } || die "$ENV_FILE is missing or was not written by the join script: refusing to uninstall"
  log "removing the node (daemon, Caddy, MariaDB containers)"
  down_args=(down); [ "$PURGE" = 1 ] && down_args+=(-v)
  if [ -f "$INSTALL_DIR/docker-compose.node.yml" ]; then run env PANEL_ENV_FILE="$ENV_FILE" COMPOSE_PROFILES=caddy,caddy-relay,caddy-npm,dns docker compose --env-file "$ENV_FILE" -f "$INSTALL_DIR/docker-compose.node.yml" "${down_args[@]}"; fi
  run systemctl disable --now panel-daemon.service || true
  run rm -f "$UNIT_DST" "$BIN_DST"
  run systemctl daemon-reload
  if [ "$PURGE" = 1 ]; then run rm -rf "$ROOT/etc/panel" "$INSTALL_DIR" "$ROOT/var/lib/panel"; else log "kept $ROOT/etc/panel, $INSTALL_DIR and the data in /var/lib/panel (use --purge to remove them)"; fi
  log "node removed. Delete the node in the panel (Admin > Nodes) if you have not done so."
  exit 0
fi

# Compose-profiel bij een HTTP-modus: direct = Caddy op 80/443, relay = Caddy zonder publieke poorten, npm = Caddy
# HTTP-only op NPM_CADDY_ADDR achter Nginx Proxy Manager.
profile_for() { case "$1" in relay) echo caddy-relay ;; npm) echo caddy-npm ;; *) echo caddy ;; esac; }
ALL_PROFILES=(caddy caddy-relay caddy-npm)

# Prebuilt Caddy image (only the "caddy" profile builds one): when the panel's node files come from a release (release.env
# in files.tar.gz, only in images built by the release workflow) and PANEL_PREBUILT is not 0, compose uses
# <PANEL_IMAGE_REGISTRY>/harbor-panel-caddy:<version>. A failed pull builds it here as before (panel-caddy:local).
envget() { [ -f "$ENV_FILE" ] && sed -n "s/^$1=//p" "$ENV_FILE" | tail -1; return 0; }
release_image_lines() { # PANEL_PREBUILT/PANEL_IMAGE_* lines for the env file
  local rel pre reg
  rel="$(sed -n 's/^PANEL_RELEASE=\([0-9]\{1,\}\.[0-9]\{1,\}\.[0-9]\{1,\}\)$/\1/p' "$INSTALL_DIR/release.env" 2>/dev/null | head -1 || true)"
  pre="${PANEL_PREBUILT:-$(envget PANEL_PREBUILT)}"
  reg="${PANEL_IMAGE_REGISTRY:-$(envget PANEL_IMAGE_REGISTRY)}"; reg="${reg:-ghcr.io/harbor-panel}"
  if ! [[ "$reg" =~ ^[a-z0-9.-]+(:[0-9]{1,5})?(/[a-z0-9._-]+)*$ ]]; then warn "invalid PANEL_IMAGE_REGISTRY $reg: using ghcr.io/harbor-panel"; reg=ghcr.io/harbor-panel; fi
  # The default registry follows the release (deploy/rebrand-migrate.sh, release_image_registry): up to 0.9.1 the images
  # exist only under ghcr.io/st3v3-b, later ones only under ghcr.io/harbor-panel. A custom registry (mirror) stays.
  case "${reg%/}" in
    ghcr.io/st3v3-b|ghcr.io/harbor-panel)
      reg=ghcr.io/harbor-panel
      if [ -n "$rel" ] && [ "$(printf '%s\n0.9.1\n' "$rel" | sort -V | head -1)" = "$rel" ]; then reg=ghcr.io/st3v3-b; fi ;;
  esac
  [[ "$pre" =~ ^(|0|1|auto)$ ]] || pre=""
  echo "PANEL_PREBUILT=$pre"
  echo "PANEL_IMAGE_REGISTRY=$reg"
  if [ -n "$rel" ] && [ "$pre" != 0 ]; then echo "PANEL_IMAGE_PREFIX=${reg%/}/harbor-panel-"; echo "PANEL_IMAGE_TAG=$rel"; fi
}
node_compose() { PANEL_ENV_FILE="$ENV_FILE" COMPOSE_PROFILES="$1" docker compose --env-file "$ENV_FILE" -f "$INSTALL_DIR/docker-compose.node.yml" "${@:2}"; }
node_up() { # node_up <profile>: pull + up --no-build when panel.env names a prebuilt Caddy, else (or when that fails) up --build
  local prefix tag
  prefix="$(envget PANEL_IMAGE_PREFIX)"; tag="$(envget PANEL_IMAGE_TAG)"
  if [ "$1" = caddy ] && [ -n "$prefix" ] && [ -n "$tag" ]; then
    if [ "$DRY_RUN" = 1 ]; then
      printf '[dry-run] COMPOSE_PROFILES=%s docker compose --env-file %q -f %q pull caddy (%s)\n' "$1" "$ENV_FILE" "$INSTALL_DIR/docker-compose.node.yml" "${prefix}caddy:$tag"
      printf '[dry-run] COMPOSE_PROFILES=%s docker compose --env-file %q -f %q up -d --no-build\n' "$1" "$ENV_FILE" "$INSTALL_DIR/docker-compose.node.yml"
      return 0
    fi
    if pg_run "harbor-panel-caddy:$tag" node_compose "$1" pull --quiet caddy && docker image inspect "${prefix}caddy:$tag" >/dev/null 2>&1; then
      pg_run "mariadb:11" node_compose "$1" pull --quiet mariadb || true
      pg_run "starting the containers (docker compose up -d --no-build)" node_compose "$1" up -d --no-build || die "docker compose up failed"
      return
    fi
    warn "could not pull ${prefix}caddy:$tag (not published yet, package not public, or no network): building Caddy locally"
    sed -i '/^PANEL_IMAGE_PREFIX=/d; /^PANEL_IMAGE_TAG=/d' "$ENV_FILE"
  fi
  if [ "$DRY_RUN" = 1 ]; then
    printf '[dry-run] COMPOSE_PROFILES=%s docker compose --env-file %q -f %q up -d --build\n' "$1" "$ENV_FILE" "$INSTALL_DIR/docker-compose.node.yml"
  else
    if [ "$1" = caddy ]; then
      log "building Caddy locally: this takes 2-5 minutes"
      pg_run "building caddy" node_compose "$1" build caddy || die "docker compose build caddy failed"
    fi
    pg_run "mariadb:11" node_compose "$1" pull --quiet mariadb || true
    pg_run "starting the containers (docker compose up -d --build)" node_compose "$1" up -d --build || die "docker compose up failed"
  fi
}
# Standaardadres voor Caddy achter NPM: het docker0-adres (bereikbaar voor NPM als container en op de host), poort 8081.
default_npm_addr() {
  local ip=""
  command -v ip >/dev/null && ip="$(ip -4 -o addr show docker0 2>/dev/null | awk '{print $4}' | cut -d/ -f1 | head -1)"
  echo "${ip:-172.17.0.1}:8081"
}

# ------------------------------------------------------------------ switch the HTTP mode of an installed node
if [ -n "$SET_MODE" ]; then
  case "$SET_MODE" in relay|direct|npm) ;; *) die "--http-mode must be relay, direct or npm" ;; esac
  [ "$DRY_RUN" = 1 ] || [ "$(id -u)" = 0 ] || die "run as root (sudo)"
  { [ -f "$ENV_FILE" ] && grep -q "^$MARKER" "$ENV_FILE"; } || die "$ENV_FILE is missing or was not written by the join script"
  IS_DNS_ONLY=0; [ "$(envget NODE_ROLE)" = dns ] && IS_DNS_ONLY=1
  [ "$IS_DNS_ONLY" = 0 ] || [ "$TO_FULL" = 1 ] || die "this is a DNS-only node (no Caddy): use --full-node to make it a full node first"
  [ "$TO_FULL" = 0 ] || [ "$IS_DNS_ONLY" = 1 ] || die "--full-node: this node is not a DNS-only node"
  [ "$TO_FULL" = 1 ] || grep -q '^CADDY_ADMIN_URL=' "$ENV_FILE" || die "this node has no domain support (no Caddy); enable domains in the panel and join again"
  log "switching this node to HTTP mode: $SET_MODE"
  # Eerst daemon en node-bestanden van het panel verversen: een node van vóór de relay-functie mist anders
  # het compose-profiel caddy-relay en de relay-client in de daemon.
  MODE_URL="$PANEL_URL"
  [[ "$MODE_URL" =~ ^https?://[A-Za-z0-9.-]+(:[0-9]{1,5})?$ ]] || MODE_URL="$(sed -n 's/^PANEL_URL=//p' "$ENV_FILE" | head -1)"
  case "$(uname -m)" in x86_64|amd64) M_ARCH=amd64 ;; aarch64|arm64) M_ARCH=arm64 ;; *) M_ARCH="" ;; esac
  if [ "$DRY_RUN" = 0 ] && [ -n "$M_ARCH" ] && [[ "$MODE_URL" =~ ^https?://[A-Za-z0-9.-]+(:[0-9]{1,5})?$ ]]; then
    TMP="$(mktemp -d)"; pg_cleanup_add rm -rf "$TMP"
    fetch_verified "$MODE_URL/join/daemon/$M_ARCH" "$TMP/panel-daemon" "$MODE_URL/join/daemon/$M_ARCH.sha256"
    fetch_verified "$MODE_URL/join/files.tar.gz" "$TMP/files.tar.gz" "$MODE_URL/join/files.tar.gz.sha256"
    chmod 755 "$TMP/panel-daemon" && mv -f "$TMP/panel-daemon" "$BIN_DST"
    rm -f "$INSTALL_DIR/release.env"
    tar -xzf "$TMP/files.tar.gz" -C "$INSTALL_DIR"
    install -m 0644 "$INSTALL_DIR/systemd/panel-daemon.service" "$UNIT_DST"
    systemctl daemon-reload
    log "daemon and node files updated from $MODE_URL"
  elif [ "$DRY_RUN" = 0 ]; then
    warn "could not determine the panel URL or architecture: keeping the installed daemon and node files"
  fi
  ENV_TMP="$(mktemp "$(dirname "$ENV_FILE")/.panel.env.XXXXXX")"; chmod 600 "$ENV_TMP"
  OLD_NPM_ADDR="$(sed -n 's/^NPM_CADDY_ADDR=//p' "$ENV_FILE" | head -1)"
  NPM_ADDR="${NPM_ADDR:-${OLD_NPM_ADDR:-$(default_npm_addr)}}"
  { grep -v '^HTTP_MODE=\|^NPM_CADDY_ADDR=\|^PANEL_PREBUILT=\|^PANEL_IMAGE_\|^NODE_ROLE=\|^CADDY_ADMIN_URL=\|^CADDY_TLS_ADDR=\|^CADDY_CONTAINER=' "$ENV_FILE"; echo "HTTP_MODE=$SET_MODE"; if [ "$SET_MODE" = npm ] || [ -n "$OLD_NPM_ADDR" ]; then echo "NPM_CADDY_ADDR=$NPM_ADDR"; fi; release_image_lines
    # Altijd Caddy (ook na --full-node: de DNS-only node had geen Caddy); NODE_ROLE=full.
    echo "NODE_ROLE=full"; echo "CADDY_ADMIN_URL=unix:///run/panel/caddy-admin.sock"; echo "CADDY_TLS_ADDR=127.0.0.1:443"; echo "CADDY_CONTAINER=panel-caddy"; } > "$ENV_TMP"
  mv -f "$ENV_TMP" "$ENV_FILE"
  new="$(profile_for "$SET_MODE")"
  # De andere Caddy-services (zelfde containernaam) eerst weg, dan de juiste starten.
  for old in "${ALL_PROFILES[@]}"; do
    [ "$old" = "$new" ] && continue
    run env PANEL_ENV_FILE="$ENV_FILE" COMPOSE_PROFILES="$old" docker compose --env-file "$ENV_FILE" -f "$INSTALL_DIR/docker-compose.node.yml" rm -sf "$old"
  done
  node_up "$new"
  run systemctl restart panel-daemon.service
  if [ "$TO_FULL" = 1 ]; then
    log "done: this is now a full node (Caddy on 80/443, MariaDB, SFTP). The panel switches the node to a full node at the next hello of the daemon; enable domain support for it in Admin > Nodes if you want websites here"
  elif [ "$SET_MODE" = relay ]; then
    log "done: ports 80/443 of this machine are free again; HTTP(S) runs through the relay node chosen in the panel"
  elif [ "$SET_MODE" = npm ]; then
    log "done: Caddy listens without TLS on $NPM_ADDR; Nginx Proxy Manager keeps ports 80/443. Set the NPM login in the panel (Admin > Nodes > this node > Nginx Proxy Manager); the daemon then creates the proxy hosts"
  else
    log "done: Caddy listens on 80/443 again; point the DNS records of this node back to this machine (the panel shows them)"
  fi
  exit 0
fi

[ -n "$CODE" ] || { usage >&2; exit 2; }

# ------------------------------------------------------------------ preflight
pg_step "Checking this machine"
[ "$DRY_RUN" = 1 ] || [ "$(id -u)" = 0 ] || die "run as root (sudo)"
[ "$(uname -s)" = Linux ] || die "Linux is required"
case "$(uname -m)" in x86_64|amd64) ARCH=amd64 ;; aarch64|arm64) ARCH=arm64 ;; *) die "unsupported architecture $(uname -m) (amd64 and arm64 only)" ;; esac
command -v curl >/dev/null || die "curl is missing"
command -v sha256sum >/dev/null || die "sha256sum is missing"
if [ "$DRY_RUN" = 0 ]; then command -v systemctl >/dev/null || die "systemd (systemctl) is required"; fi
if [ -r /etc/os-release ]; then
  # shellcheck disable=SC1091
  . /etc/os-release
  log "OS: ${PRETTY_NAME:-unknown}, $ARCH"
fi

detect_ip() {
  local u ip
  for u in https://api.ipify.org https://ipv4.icanhazip.com https://ifconfig.me/ip; do
    ip="$(curl -4 -fsS -m 8 "$u" 2>/dev/null | tr -d '[:space:]')" || continue
    [[ "$ip" =~ ^([0-9]{1,3}\.){3}[0-9]{1,3}$ ]] && { echo "$ip"; return 0; }
  done
  return 1
}
IP="$FORCE_IP"
[ -n "$IP" ] || IP="$(detect_ip)" || die "could not detect the public IPv4 address (pass --ip)"
[[ "$IP" =~ ^([0-9]{1,3}\.){3}[0-9]{1,3}$ ]] || die "invalid IPv4 address: $IP"
log "public IPv4: $IP"
IP6=""
if [ "$DNS_SEC" = 1 ]; then
  IP6="$FORCE_IP6"
  if [ -z "$IP6" ] && [ "$DRY_RUN" = 0 ]; then
    IP6="$(curl -6 -fsS -m 8 https://api6.ipify.org 2>/dev/null | tr -d '[:space:]')" || IP6=""
  fi
  [ -z "$IP6" ] || [[ "$IP6" =~ ^[0-9A-Fa-f:]{2,39}$ ]] || die "invalid IPv6 address: $IP6"
  log "secondary nameserver: yes (public IPv6: ${IP6:-none})"
fi

# ------------------------------------------------------------------ exchange the code
pg_step "Join code"
jget() { grep -o "\"$1\":\(\"[^\"]*\"\|[0-9a-z]*\)" <<<"$2" | head -1 | sed 's/^[^:]*://; s/^"//; s/"$//' || true; }
log "exchanging the join code with $PANEL_URL"
PG_ABORT_HINT="The join code is used up now: create a new one in Admin > Nodes and run that join command; that is safe (settings and the MariaDB password on this machine are kept)."
RESP="$(curl -fsS -m 30 -X POST "$PANEL_URL/api/join/exchange" -H 'Content-Type: application/json' -d "{\"code\":\"$CODE\",\"ip\":\"$IP\"}")" \
  || die "the panel did not accept the join code (invalid, expired or already used: create a new one in Admin > Nodes)"
TOKEN="$(jget node_token "$RESP")"
NODE_DOMAIN="$(jget node_domain "$RESP")"
P_URL="$(jget panel_url "$RESP")"
ACME_EMAIL="$(jget acme_email "$RESP")"
DAEMON_PORT="$(jget daemon_port "$RESP")"
SFTP_PORT="$(jget sftp_port "$RESP")"
SUPPORTS="$(jget supports_domains "$RESP")"
PUBLIC_PORT="$(jget public_port "$RESP")"
DNS_MODE="$(jget dns_mode "$RESP")"
HTTP_MODE="$(jget http_mode "$RESP")"; [ -n "$HTTP_MODE" ] || HTTP_MODE=direct   # oudere panels: altijd direct
ROLE="$(jget node_role "$RESP")"; [ -n "$ROLE" ] || ROLE=full                     # oudere panels: altijd full
DNS_IP="$(jget dns_ip "$RESP")"; [ -n "$DNS_IP" ] || DNS_IP="$IP"
[[ "$TOKEN" =~ ^[A-Za-z0-9_-]{32,}$ ]] || { TOKEN=""; die "unexpected answer from the panel (token)"; }
[[ "$NODE_DOMAIN" =~ ^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$ ]] || die "unexpected answer from the panel (domain)"
[[ "$P_URL" =~ ^https?://[A-Za-z0-9.-]+(:[0-9]{1,5})?$ ]] || die "unexpected answer from the panel (panel_url)"
[[ "$ACME_EMAIL" =~ ^[^@[:space:]\"\'\\\$\`]+@[^@[:space:]\"\'\\\$\`]+$ ]] || die "unexpected answer from the panel (email)"
[[ "$DAEMON_PORT" =~ ^[0-9]{1,5}$ && "$SFTP_PORT" =~ ^[0-9]{1,5}$ && "$PUBLIC_PORT" =~ ^[0-9]{1,5}$ ]] || die "unexpected answer from the panel (ports)"
[ "$SUPPORTS" = true ] || [ "$SUPPORTS" = false ] || die "unexpected answer from the panel (supports_domains)"
[ "$ROLE" = full ] || [ "$ROLE" = dns ] || die "unexpected answer from the panel (node_role)"
if [ "$DNS_ONLY" = 1 ] && [ "$ROLE" != dns ]; then
  die "--dns-only: this node is a full node in the panel. Create it as \"Only DNS\" (Admin > Nodes > Add node) and use that join command"
fi
if [ "$ROLE" = dns ]; then
  # Alleen DNS: geen Caddy (de daemon serveert zelf https op public_port), geen relay/NPM, geen SFTP voor servers.
  DNS_ONLY=1; DNS_SEC=1; SUPPORTS=false; HTTP_MODE=direct; JOIN_MODE=""
fi
[ "$HTTP_MODE" = direct ] || [ "$HTTP_MODE" = relay ] || [ "$HTTP_MODE" = npm ] || die "unexpected answer from the panel (http_mode)"
if [ -n "$JOIN_MODE" ] && [ "$JOIN_MODE" != "$HTTP_MODE" ]; then
  [ "$HTTP_MODE" = relay ] && die "the panel set this node to run its HTTP(S) through a relay node; --http-mode $JOIN_MODE is not possible (change it in the panel first)"
  log "--http-mode $JOIN_MODE: using $JOIN_MODE instead of $HTTP_MODE (set in the panel)"
  HTTP_MODE="$JOIN_MODE"
fi
[ "$HTTP_MODE" != npm ] || [ "$SUPPORTS" = true ] || die "behind Nginx Proxy Manager the node needs domain support (enable it in the panel)"
[[ "$DNS_IP" =~ ^([0-9]{1,3}\.){3}[0-9]{1,3}$ ]] || die "unexpected answer from the panel (dns_ip)"
if [ "$NO_PUBLIC_HTTP" = 1 ] && [ "$HTTP_MODE" != relay ]; then
  die "--no-public-http: this node is not set to run its HTTP(S) through a relay node. Choose one in the panel (Admin > Nodes > this node > HTTP(S) entry) and run the join command again"
fi
log "node domain: $NODE_DOMAIN (domains: $SUPPORTS, public port $PUBLIC_PORT, DNS: $DNS_MODE, HTTP: $HTTP_MODE)"
[ "$HTTP_MODE" = relay ] && log "HTTP(S) via a relay node: no ports 80/443 needed here; $NODE_DOMAIN must point to $DNS_IP (the relay node)"
[ "$HTTP_MODE" = npm ] && log "behind Nginx Proxy Manager: NPM keeps ports 80/443; the panel creates the proxy hosts once the NPM login is set in Admin > Nodes"

# ------------------------------------------------------------------ Docker
pg_step "Docker"
progress docker "checking Docker"
docker_ok() { command -v docker >/dev/null && docker compose version >/dev/null 2>&1 && { [ "$DRY_RUN" = 1 ] || docker info >/dev/null 2>&1; }; }
# get.docker.com downloaded first (a failed download is not run half), then run; it uses apt itself.
docker_install() {
  local f rc=0
  f="$(mktemp)"
  curl -fsSL -m 120 -o "$f" https://get.docker.com || { rm -f "$f"; return 1; }
  sh "$f" || rc=$?
  rm -f "$f"
  return "$rc"
}
if ! docker_ok; then
  if confirm "Docker (with the compose plugin) is missing or not running. Install it with the official script (get.docker.com)?"; then
    progress docker "installing Docker"
    if [ "$DRY_RUN" = 1 ]; then echo "[dry-run] curl -fsSL https://get.docker.com | sh"
    else
      pg_apt_wait || die "apt is busy; Docker was not installed"
      pg_apt_repair || die "could not repair the package database (dpkg --configure -a)"
      if ! pg_run "installing Docker (get.docker.com, usually 1-3 minutes)" docker_install; then
        # Most often apt was taken again in between (unattended-upgrades): wait and try once more.
        pg_apt_wait || die "apt is busy; Docker was not installed"
        pg_run "installing Docker, second attempt" docker_install || die "could not install Docker (get.docker.com)"
      fi
      pg_run "starting Docker (systemctl enable --now docker)" systemctl enable --now docker || true
    fi
  else
    die "Docker is required (install it, or run again with --yes)"
  fi
  pg_ok
else
  pg_ok "already installed"
fi
[ "$DRY_RUN" = 1 ] || docker_ok || die "Docker is not usable after the installation"

# ------------------------------------------------------------------ DNS
pg_step "DNS ($NODE_DOMAIN -> $DNS_IP)"
progress dns "waiting until $NODE_DOMAIN resolves to $DNS_IP"
resolves() { getent ahostsv4 "$NODE_DOMAIN" 2>/dev/null | awk '{print $1}' | grep -qx "$DNS_IP"; }
if [ "$SKIP_WAIT" = 1 ] || [ "$DRY_RUN" = 1 ]; then
  log "(not waiting for DNS: $NODE_DOMAIN must point to $DNS_IP)"
  pg_skip "not waiting"
elif ! resolves; then
  if [ "$DNS_MODE" = cloudflare ]; then log "the panel created the DNS record; waiting for it to propagate"; else log "create this DNS record, I wait until it resolves:  $NODE_DOMAIN  A  $DNS_IP  (not proxied)"; fi
  pg_wait "waiting until $NODE_DOMAIN resolves to $DNS_IP (at most 30 minutes)" 1800 resolves \
    || die "$NODE_DOMAIN does not resolve to $DNS_IP after 30 minutes"
fi

# ------------------------------------------------------------------ files from the panel
pg_step "Daemon and node files from the panel"
progress download "downloading the daemon"
mkdir -p "$(dirname "$BIN_DST")" "$INSTALL_DIR" "$(dirname "$ENV_FILE")" "$(dirname "$UNIT_DST")"
TMP="$(mktemp -d)"; pg_cleanup_add rm -rf "$TMP"
fetch_verified "$PANEL_URL/join/daemon/$ARCH" "$TMP/panel-daemon" "$PANEL_URL/join/daemon/$ARCH.sha256"
chmod 755 "$TMP/panel-daemon"
mv -f "$TMP/panel-daemon" "$BIN_DST"
log "daemon installed: $BIN_DST"
fetch_verified "$PANEL_URL/join/files.tar.gz" "$TMP/files.tar.gz" "$PANEL_URL/join/files.tar.gz.sha256"
rm -f "$INSTALL_DIR/release.env"
tar -xzf "$TMP/files.tar.gz" -C "$INSTALL_DIR"
install -m 0644 "$INSTALL_DIR/systemd/panel-daemon.service" "$UNIT_DST"

# ------------------------------------------------------------------ env file (kept: MariaDB password)
pg_step "Configuration ($ENV_FILE)"
chmod 700 "$(dirname "$ENV_FILE")"
MARIADB_PW=""
if [ -f "$ENV_FILE" ]; then MARIADB_PW="$(sed -n 's/^MARIADB_ROOT_PASSWORD=//p' "$ENV_FILE" | head -1)"; fi
# Secondary nameserver: --dns-secondary, or kept from an earlier join. Port 53 on the host taken (systemd-resolved
# listens on 127.0.0.53:53): publish Knot on the public IPv4 only (DNS_BIND_ADDR).
[ "$(envget DNS_SECONDARY)" = 1 ] && DNS_SEC=1
[ -n "$IP6" ] || IP6="$(envget NODE_PUBLIC_IPV6)"
DNS_BIND="$(envget DNS_BIND_ADDR)"
if [ "$DNS_SEC" = 1 ] && [ -z "$DNS_BIND" ] && [ "$DRY_RUN" = 0 ] && command -v ss >/dev/null && ss -Hlnu 'sport = :53' 2>/dev/null | grep -q .; then
  DNS_BIND="$IP"; warn "port 53 is already in use on this machine (systemd-resolved?): the nameserver listens on $IP:53 only"
fi
if [ -z "$MARIADB_PW" ]; then
  if command -v openssl >/dev/null; then MARIADB_PW="$(openssl rand -hex 24)"; else MARIADB_PW="$(head -c 24 /dev/urandom | od -An -tx1 | tr -d ' \n')"; fi
fi
ENV_TMP="$(mktemp "$(dirname "$ENV_FILE")/.panel.env.XXXXXX")"; chmod 600 "$ENV_TMP"
pg_cleanup_add rm -f "$ENV_TMP"
{
  echo "$MARKER ($(date -u +%Y-%m-%dT%H:%M:%SZ))"
  echo "PANEL_URL=$P_URL"
  echo "NODE_DOMAIN=$NODE_DOMAIN"
  echo "NODE_TOKEN=$TOKEN"
  echo "ACME_EMAIL=$ACME_EMAIL"
  echo "DAEMON_PORT=$DAEMON_PORT"
  echo "SFTP_PORT=$SFTP_PORT"
  echo "DAEMON_SOCKET=/run/panel/daemon.sock"
  echo "DATA_DIR=/var/lib/panel"
  echo "PANEL_INSTANCE=main"
  echo "DOCKER_EXTRA_LABELS="
  echo "MARIADB_CONTAINER=panel-mariadb"
  echo "MARIADB_ROOT_PASSWORD=$MARIADB_PW"
  echo "NODE_PUBLIC_IP=$IP"
  echo "NODE_PUBLIC_IPV6=$IP6"
  # Where docker-compose.node.yml and dns.sh are (the daemon starts the secondary nameserver with dns.sh).
  echo "NODE_COMPOSE_DIR=/opt/panel-node"
  echo "DNS_SECONDARY=$DNS_SEC"
  if [ "$DNS_ONLY" = 1 ]; then echo "NODE_ROLE=dns"; else echo "NODE_ROLE=full"; fi
  [ -z "$DNS_BIND" ] || echo "DNS_BIND_ADDR=$DNS_BIND"
  release_image_lines
  if [ "$SUPPORTS" = true ]; then
    echo "CADDY_ADMIN_URL=unix:///run/panel/caddy-admin.sock"
    echo "CADDY_TLS_ADDR=127.0.0.1:443"
    echo "CADDY_CONTAINER=panel-caddy"
    # relay: Caddy zonder publieke poorten (compose-profiel caddy-relay); HTTP(S) via de tunnel naar de relay-node.
    # npm: Caddy HTTP-only op NPM_CADDY_ADDR achter Nginx Proxy Manager (compose-profiel caddy-npm).
    echo "HTTP_MODE=$HTTP_MODE"
    [ "$HTTP_MODE" = npm ] && echo "NPM_CADDY_ADDR=${NPM_ADDR:-$(default_npm_addr)}"
  else
    # No Caddy on 80/443: the daemon itself serves https for the node domain on this port (DNS-01 certificate via the panel).
    echo "DAEMON_TLS_PORT=$PUBLIC_PORT"
  fi
} > "$ENV_TMP"
mv -f "$ENV_TMP" "$ENV_FILE"
log "written: $ENV_FILE"

# ------------------------------------------------------------------ services
pg_step "Images and containers (Caddy, MariaDB)"
progress daemon "starting the services"
[ "$DRY_RUN" = 1 ] || mkdir -p /var/lib/panel
[ "$DRY_RUN" = 1 ] && mkdir -p "$ROOT/var/lib/panel"
PROFILE=""; [ "$SUPPORTS" = true ] && PROFILE="$(profile_for "$HTTP_MODE")"
if [ "$DNS_ONLY" = 1 ]; then
  # Geen Caddy en geen MariaDB: Knot start de daemon zelf (dns.sh) zodra het panel de node als nameserver heeft.
  log "DNS-only node: no Caddy and no MariaDB; the daemon starts Knot DNS itself"
  pg_skip "DNS-only node"
else
  if [ "$DRY_RUN" = 0 ]; then
    # Opnieuw joinen in een andere modus: de andere Caddy-services (zelfde containernaam) eerst weg.
    if [ "$SUPPORTS" = true ]; then for p in "${ALL_PROFILES[@]}"; do [ "$p" = "$PROFILE" ] || node_compose "$p" rm -sf "$p" >/dev/null 2>&1 || true; done; fi
  fi
  node_up "$PROFILE"
fi
pg_step "Starting the daemon"
run systemctl daemon-reload
run systemctl enable panel-daemon.service
run systemctl restart panel-daemon.service

# Firewall: only when ufw is active, and only after asking (or with --yes).
if [ "$UFW" != no ] && [ "$DRY_RUN" = 0 ] && command -v ufw >/dev/null && ufw status 2>/dev/null | grep -q '^Status: active'; then
  if [ "$DNS_ONLY" = 1 ]; then PORTS=("$PUBLIC_PORT/tcp")                               # alleen de daemon (https) + 53 hieronder
  elif [ "$HTTP_MODE" = relay ] || [ "$HTTP_MODE" = npm ]; then PORTS=("$SFTP_PORT/tcp")   # relay: uitgaand; npm: 80/443 zijn van NPM
  elif [ "$SUPPORTS" = true ]; then PORTS=(80/tcp 443/tcp 443/udp "$SFTP_PORT/tcp"); else PORTS=("$PUBLIC_PORT/tcp" "$SFTP_PORT/tcp"); fi
  [ "$DNS_SEC" = 1 ] && PORTS+=(53/udp 53/tcp)
  if confirm "ufw is active. Open ${PORTS[*]}?"; then for p in "${PORTS[@]}"; do ufw allow "$p" >/dev/null; done; else warn "ports not opened: ${PORTS[*]}"; fi
fi

# ------------------------------------------------------------------ certificate and ready
URL_HOST="$NODE_DOMAIN"; [ "$PUBLIC_PORT" = 443 ] || URL_HOST="$NODE_DOMAIN:$PUBLIC_PORT"
pg_step "Certificate (https://$URL_HOST)"
progress certificate "waiting for the certificate of $URL_HOST"
# The daemon answers (401 without token) over valid https (via the relay node in relay mode).
cert_ok() { [ "$(curl -s -o /dev/null -m 8 -w '%{http_code}' "https://$URL_HOST/api/system" || true)" = 401 ]; }
if [ "$SKIP_WAIT" = 1 ] || [ "$DRY_RUN" = 1 ]; then
  log "(not waiting for the certificate)"
  pg_skip "not waiting"
elif ! pg_wait "waiting for the certificate and the daemon (at most 10 minutes)" 600 cert_ok; then
  warn "https://$URL_HOST did not answer yet; the panel keeps waiting (certificate or firewall?)"
fi
progress ready "installed"
pg_finish "$([ "$DNS_ONLY" = 1 ] && echo "DNS-only node installed" || echo "Node installed")"

cat <<EOT
$([ "$DNS_ONLY" = 1 ] && echo "  The daemon and Knot DNS only; the panel never places servers here.")
  domain:   https://$URL_HOST
  env:      $ENV_FILE
  unit:     $UNIT_DST
  daemon:   $BIN_DST
  compose:  $INSTALL_DIR/docker-compose.node.yml
$([ "$DNS_ONLY" = 1 ] && printf 'Open %s/tcp (the daemon), 53/udp and 53/tcp. To make it a full node later: curl -fsSL %s/join | sudo bash -s -- --full-node' "$PUBLIC_PORT" "$P_URL" || echo "Open the game ports of this node (the allocation range from the panel) in your firewall.")$([ "$HTTP_MODE" = relay ] && printf '\nHTTP(S) runs through the relay node: ports 80/443 of this machine are not used. Game ports and SFTP (%s) stay here.' "$SFTP_PORT")$([ "$HTTP_MODE" = npm ] && printf '\nBehind Nginx Proxy Manager: Caddy listens on %s without TLS. Set the NPM login in the panel (Admin > Nodes > this node > Nginx Proxy Manager).' "$(sed -n 's/^NPM_CADDY_ADDR=//p' "$ENV_FILE")")
Follow the progress in the panel: Admin > Nodes.
EOT
if [ "$DNS_SEC" = 1 ]; then
  cat <<EOT
Secondary nameserver: the daemon enrolls this node with the panel and starts Knot DNS on port 53 (UDP and TCP).
  Firewall: allow 53/udp and 53/tcp from anywhere (resolvers all over the internet ask this server), also in the
  firewall of your provider. Outgoing TCP 53 to the panel machine is needed for the zone transfers.
  The panel checks port 53 from outside and shows the glue records: Admin > Nodes > this node > DNS.
EOT
fi
[ "$DRY_RUN" = 1 ] && echo "(dry-run: everything is under $ROOT)"
exit 0
