#!/usr/bin/env bash
# Harbor Panel installeren met één commando:
#
#   curl -fsSL https://raw.githubusercontent.com/harbor-panel/Harbor-Panel/main/get.sh | sudo bash
#
# Opties na `bash -s --` gaan door naar deploy/install.sh, bv. een remote node:
#   curl -fsSL .../get.sh | sudo bash -s -- --node-only --panel-url https://panel.example.com \
#     --node-domain node2.example.com --node-token <token> --acme-email admin@example.com --non-interactive
#
# Machine kapot? Een panelbackup terugzetten op een nieuwe machine (docs/disaster-recovery.md):
#   curl -fsSL .../get.sh | sudo bash -s -- --restore /root/panel-backup-20261129-030000.tar.zst.age
#   curl -fsSL .../get.sh | sudo DR_PASSWORD=... bash -s -- --restore sftp://backup@192.0.2.10/panel/<bestand> --key-file /root/key.txt
# (install.sh --restore start deploy/panel-restore.sh; de herstelsleutel wordt gevraagd als --key-file ontbreekt).
#
# Wat het doet: controleert root en Linux, installeert ontbrekende basispakketten (git, curl, openssl) en Docker
# (via https://get.docker.com; INSTALL_DOCKER=0 om dat te weigeren), haalt de repo op in $PANEL_DIR (een bestaande
# checkout wordt bijgewerkt, nooit over lokale wijzigingen heen) en start deploy/install.sh. De vragen van de
# installer komen van de terminal (/dev/tty), ook als dit script via een pipe binnenkomt. Staat het panel er al
# (/etc/panel/panel.env) en zijn er geen opties, dan draait het deploy/upgrade.sh in de bestaande checkout.
#
# Voortgang (deploy/lib/progress.sh, hieronder ingebed): genummerde stappen die doorlopen in install.sh/upgrade.sh, een
# statusregel bij lange stappen, wachten op apt (unattended-upgrades) en alle ruwe uitvoer in HARBOR_INSTALL_LOG
# (standaard /var/log/harbor-panel-install.log). Ctrl+C laat geen halve checkout achter; opnieuw draaien is veilig.
#
# Versie: zonder PANEL_REF de nieuwste release op main (de laatste commit op main die VERSION.md wijzigde, dezelfde die
# upgrade.sh installeert). Op een release haalt install.sh kant-en-klare images en de daemon-binary in plaats van alles
# te bouwen (zie docs/installation.md). PANEL_REF=main = de nieuwste commit van main (wordt lokaal gebouwd).
#
# Omgeving: PANEL_DIR (standaard /opt/harbor-panel; een bestaande checkout van vóór de naamswijziging in /opt/bssg-panel
# wordt gewoon verder gebruikt), PANEL_GIT_URL (standaard de GitHub-repo harbor-panel/Harbor-Panel; zolang die nog niet
# bestaat, vóór de overdracht vanaf St3v3-B, St3v3-B/Harbor-Panel), PANEL_REF (branch; leeg = nieuwste release op main),
# INSTALL_DOCKER (1/0, standaard 1), HARBOR_INSTALL_LOG, HARBOR_APT_WAIT (seconden wachten op apt, standaard 1200).
# Alleen voor tests: PANEL_REBRAND_ORG_REACHABLE=1|0 (zie deploy/rebrand-migrate.sh).
#
# The whole script is one function (main, called on the last line): `curl | bash` reads it completely before anything
# runs, so a cut-off download runs nothing and switching stdin to the terminal cannot feed it the rest of the script.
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
  local label="$1" t0 el i=0 next hb="${HARBOR_PG_HEARTBEAT:-20}" c sfd=""   # c: the clock, always m:ss ("0:35")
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

LEGACY_PANEL_DIR=/opt/bssg-panel # standaard t/m 0.8.x (BSSG Panel)
# Repo-URL's (deploy/rebrand-migrate.sh): de organisatie (vanaf 0.9.2), St3v3-B/Harbor-Panel (0.9.0-0.9.1, na de
# overdracht doorgestuurd) en St3v3-B/BSSG-Panel (t/m 0.8.x).
ORG_GIT_URL=https://github.com/harbor-panel/Harbor-Panel.git
USER_GIT_URL=https://github.com/St3v3-B/Harbor-Panel.git
LEGACY_GIT_URL=https://github.com/St3v3-B/BSSG-Panel.git
ENV_FILE=/etc/panel/panel.env

log() { pg_say "$*"; }
die() { printf '%serror:%s %s\n' "$PG_R" "$PG_RST" "$*" >&2; exit 1; }

# Number of steps install.sh shows for these options (keep in sync with the pg_init calls in deploy/install.sh;
# deploy/test-get.sh checks that the numbering ends at [N/N]). 0 = a mode without steps (restore, emergency, ...).
install_steps() {
  local a node=0 dns=0
  for a in "$@"; do
    case "$a" in
      --restore|--restore=*|--set-emergency-password|--disable-emergency|--reset-setup-code|--daemon-to|--daemon-to=*|-h|--help) echo 0; return ;;
      --node-only) node=1 ;;
      --dns-only) dns=1 ;;
    esac
  done
  if [ "$node" = 1 ] && [ "$dns" = 1 ]; then echo 5; elif [ "$node" = 1 ]; then echo 7; else echo 8; fi
}
UPGRADE_STEPS=4 # deploy/upgrade.sh

pkg_install() {
  if command -v apt-get >/dev/null; then
    pg_apt "updating the package lists (apt-get update)" update -qq || return 1
    pg_apt "installing $*" install -y -qq "$@"
  elif command -v dnf >/dev/null; then pg_run "installing $* (dnf)" dnf install -y -q "$@"
  elif command -v yum >/dev/null; then pg_run "installing $* (yum)" yum install -y -q "$@"
  elif command -v zypper >/dev/null; then pg_run "installing $* (zypper)" zypper --non-interactive install "$@"
  else die "install these packages first: $*"; fi
}

# get.docker.com downloaded first (a failed download is not run half), then run; it uses apt itself.
docker_install() {
  local f rc=0
  f="$(mktemp)"
  curl -fsSL -m 120 -o "$f" https://get.docker.com || { rm -f "$f"; return 1; }
  sh "$f" || rc=$?
  rm -f "$f"
  return "$rc"
}

# Does the repository of the organisation exist yet (anonymous, short)? Before the transfer it does not; then the clone and
# the remote use St3v3-B/Harbor-Panel, which GitHub redirects after the transfer.
org_reachable() {
  case "${PANEL_REBRAND_ORG_REACHABLE:-}" in 1) return 0 ;; 0) return 1 ;; esac
  GIT_TERMINAL_PROMPT=0 GIT_ASKPASS=/bin/true timeout 20 git -c credential.helper= ls-remote --exit-code "$ORG_GIT_URL" HEAD >/dev/null 2>&1
}

# Without PANEL_REF: move the checkout to the latest release on the branch (last first-parent commit that changed
# VERSION.md), but never backwards past $1 (the commit the checkout was at before updating).
release_checkout() {
  [ "$RELEASE_ONLY" = 1 ] || return 0
  local rel
  rel="$(git -C "$PANEL_DIR" log -1 --first-parent --format=%H HEAD -- VERSION.md 2>/dev/null || true)"
  [ -n "$rel" ] && [ "$rel" != "$(git -C "$PANEL_DIR" rev-parse HEAD)" ] || return 0
  if [ -n "${1:-}" ] && ! git -C "$PANEL_DIR" merge-base --is-ancestor "$1" "$rel"; then return 0; fi
  log "using the latest release ($(git -C "$PANEL_DIR" log -1 --format=%h "$rel"); set PANEL_REF=main for the newest commit)"
  git -C "$PANEL_DIR" reset -q --hard "$rel"
}

update_checkout() {
  log "updating $PANEL_DIR"
  local before cur new
  before="$(git -C "$PANEL_DIR" rev-parse HEAD)"
  if ! git -C "$PANEL_DIR" diff --quiet || ! git -C "$PANEL_DIR" diff --cached --quiet; then
    die "$PANEL_DIR has local changes; commit or remove them first"
  fi
  # Naamswijziging en overdracht (deploy/rebrand-migrate.sh): een origin die precies een oude repo-URL is gaat naar die
  # van de organisatie, zodra die bestaat (anders BSSG-Panel naar St3v3-B/Harbor-Panel). GitHub stuurt de oude ook door;
  # elke andere remote (fork, mirror) blijft staan.
  cur="$(git -C "$PANEL_DIR" config --get remote.origin.url 2>/dev/null || true)"
  case "$cur" in
    "$LEGACY_GIT_URL"|"$USER_GIT_URL")
      new="$USER_GIT_URL"; if org_reachable; then new="$ORG_GIT_URL"; fi
      if [ "$new" != "$cur" ]; then
        log "repository moved: origin -> $new"
        git -C "$PANEL_DIR" remote set-url origin "$new"
      fi ;;
  esac
  pg_run "fetching $PANEL_REF" git -C "$PANEL_DIR" fetch -q origin "$PANEL_REF" || die "could not fetch $PANEL_REF from $(git -C "$PANEL_DIR" config --get remote.origin.url)"
  git -C "$PANEL_DIR" checkout -q "$PANEL_REF" 2>/dev/null || git -C "$PANEL_DIR" checkout -q -b "$PANEL_REF" FETCH_HEAD
  git -C "$PANEL_DIR" merge -q --ff-only FETCH_HEAD || die "$PANEL_DIR cannot be fast-forwarded to $PANEL_REF"
  git -C "$PANEL_DIR" fetch -q --tags origin 2>/dev/null || true
  release_checkout "$before"
}

# Clone into a temporary directory next to PANEL_DIR and move it into place when complete: Ctrl+C during the clone
# leaves no half checkout (which the next run would refuse as "local changes").
fresh_clone() {
  if [ "$GIT_URL_SET" = 0 ] && ! org_reachable; then PANEL_GIT_URL="$USER_GIT_URL"; fi
  log "downloading Harbor Panel to $PANEL_DIR"
  local parent tmp
  parent="$(dirname "$PANEL_DIR")"
  mkdir -p "$parent"
  tmp="$parent/.$(basename "$PANEL_DIR").clone.$$"
  rm -rf "$tmp"; pg_cleanup_add rm -rf "$tmp"
  pg_run "git clone $PANEL_GIT_URL" git clone -q --branch "$PANEL_REF" "$PANEL_GIT_URL" "$tmp" || die "could not clone $PANEL_GIT_URL ($PANEL_REF)"
  [ ! -d "$PANEL_DIR" ] || rmdir "$PANEL_DIR"   # empty (checked before)
  mv "$tmp" "$PANEL_DIR"
  release_checkout
}

# 0 when this process is in the foreground process group of its terminal (or that cannot be determined).
tty_foreground() {
  local pg tp
  pg="$(ps -o pgid= -p $$ 2>/dev/null | tr -d ' ')"
  tp="$(ps -o tpgid= -p $$ 2>/dev/null | tr -d ' ')"
  [ -z "$pg" ] || [ -z "$tp" ] || [ "$tp" = "-1" ] || [ "$pg" = "$tp" ]
}
GET_SH_URL="https://raw.githubusercontent.com/harbor-panel/Harbor-Panel/main/get.sh"

main() {
  if [ -z "${PANEL_DIR:-}" ]; then
    PANEL_DIR=/opt/harbor-panel
    if [ ! -e "$PANEL_DIR" ] && [ -d "$LEGACY_PANEL_DIR/.git" ]; then PANEL_DIR="$LEGACY_PANEL_DIR"; fi
  fi
  GIT_URL_SET=0; [ -z "${PANEL_GIT_URL:-}" ] || GIT_URL_SET=1
  PANEL_GIT_URL="${PANEL_GIT_URL:-$ORG_GIT_URL}"
  RELEASE_ONLY=0; [ -n "${PANEL_REF:-}" ] || RELEASE_ONLY=1
  PANEL_REF="${PANEL_REF:-main}"
  INSTALL_DOCKER="${INSTALL_DOCKER:-1}"

  [ "$(uname -s)" = Linux ] || die "Harbor Panel runs on Linux (Debian/Ubuntu recommended)"
  [ "$(id -u)" = 0 ] || die "run as root: curl -fsSL https://raw.githubusercontent.com/harbor-panel/Harbor-Panel/main/get.sh | sudo bash"
  command -v systemctl >/dev/null || die "systemd is required"

  # Already installed and no options: upgrade in the checkout the panel was installed from (upgrade.sh fetches
  # origin/main itself, checks the health and rolls back on a failure).
  local repo="" upgrade=0 total
  if [ -f "$ENV_FILE" ] && [ $# -eq 0 ]; then
    upgrade=1
    repo="$(sed -n 's/^PANEL_REPO_DIR=//p' "$ENV_FILE" | tail -1)"
    [ -n "$repo" ] && [ -d "$repo/.git" ] || repo="$PANEL_DIR"
    [ -x "$repo/deploy/upgrade.sh" ] || die "Harbor Panel is installed ($ENV_FILE) but its checkout was not found; set PANEL_DIR"
    # An upgrade.sh from before the progress output prints its own lines.
    total=2; grep -q pg_init "$repo/deploy/upgrade.sh" && total=$((2 + UPGRADE_STEPS))
  else
    total=$((3 + $(install_steps "$@")))
  fi

  pg_init "$total" "${HARBOR_INSTALL_LOG:-/var/log/harbor-panel-install.log}" get.sh
  PG_ABORT_HINT="Running get.sh again is safe: it continues where it can."
  printf '%sHarbor Panel installer%s\n' "$PG_B" "$PG_RST"
  printf 'Full output: %s\n\n' "$PG_LOG"

  pg_step "Base packages (git, curl, openssl)"
  local missing=() c
  for c in git curl openssl; do command -v "$c" >/dev/null || missing+=("$c"); done
  if [ ${#missing[@]} -gt 0 ]; then
    pkg_install "${missing[@]}" || die "could not install ${missing[*]}"
    pg_ok
  else
    pg_ok "already installed"
  fi

  pg_step "Docker"
  if command -v docker >/dev/null; then
    pg_ok "already installed ($(docker --version 2>/dev/null | sed -n 's/^Docker version \([^,]*\).*/\1/p'))"
  else
    [ "$INSTALL_DOCKER" = 1 ] || die "docker is missing (https://docs.docker.com/engine/install/)"
    pg_apt_wait || die "apt is busy; Docker was not installed"
    pg_apt_repair || die "could not repair the package database (dpkg --configure -a)"
    if ! pg_run "installing Docker (get.docker.com, usually 1-3 minutes)" docker_install; then
      # Most often apt was taken again in between (unattended-upgrades): wait and try once more.
      pg_apt_wait || die "apt is busy; Docker was not installed"
      pg_run "installing Docker, second attempt" docker_install || die "could not install Docker (get.docker.com); see the log"
    fi
    pg_run "starting Docker (systemctl enable --now docker)" systemctl enable --now docker || true
    pg_ok
  fi
  docker compose version >/dev/null 2>&1 || die "the Docker Compose plugin is missing (docker compose)"

  if [ "$upgrade" = 1 ]; then
    log "Harbor Panel is already installed: upgrading $repo"
    PG_TAIL=0   # upgrade.sh shows the end of its own log
    pg_continue $((total - 2)) "$repo/deploy/upgrade.sh"
    return
  fi

  pg_step "Downloading Harbor Panel"
  if [ -d "$PANEL_DIR/.git" ]; then
    update_checkout
  elif [ -e "$PANEL_DIR" ] && [ -n "$(ls -A "$PANEL_DIR" 2>/dev/null)" ]; then
    die "$PANEL_DIR exists and is not a git checkout; choose another PANEL_DIR"
  else
    fresh_clone
  fi
  cd "$PANEL_DIR"
  log "version $(git rev-parse --short HEAD)"

  # De installer stelt vragen: lees ze van de terminal, ook als dit script via `curl | bash` binnenkomt.
  local interactive=1 a
  for a in "$@"; do [ "$a" = --non-interactive ] && interactive=0; done
  if [ "$interactive" = 1 ] && [ ! -t 0 ]; then
    if { : </dev/tty; } 2>/dev/null; then exec </dev/tty
    else die "no terminal for the installer's questions: add --non-interactive and the values as variables (see docs/installation.md)"; fi
    # `curl … | sudo bash` with sudo-rs (Ubuntu 25.10+) runs us outside the terminal's foreground process group: the
    # first question would stop the installer without a word (SIGTTIN). Say so instead of hanging.
    if ! tty_foreground; then
      die "this terminal does not let the installer ask questions (curl | sudo bash with a newer sudo). Run it like this instead:
    sudo bash -c \"\$(curl -fsSL $GET_SH_URL)\"
  or, without questions: curl -fsSL $GET_SH_URL | sudo PANEL_DOMAIN=… NODE_DOMAIN=… ACME_EMAIL=… bash -s -- --non-interactive"
    fi
  fi

  # A release from before the progress output (install.sh without pg_init) prints its own lines.
  local n; n="$(install_steps "$@")"
  grep -q pg_init deploy/install.sh || n=0
  pg_continue "$n" deploy/install.sh "$@"
}

main "$@"; exit $?
