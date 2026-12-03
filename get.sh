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
# Output of the installer scripts: get.sh, deploy/install.sh, deploy/upgrade.sh and deploy/join/join.sh.
#
# A header (anchor, name, version), numbered steps ("◆ Step 3/11 · Docker" ... "✓ Docker  42 s"), a live status line for
# long work without output of its own (a spinner with the elapsed time on a terminal, a plain "... still busy" line every
# 20 s otherwise), questions ("? Panel domain › "), image pulls with retries, waiting for the apt/dpkg lock, one log file
# with all raw output, a clear message on Ctrl+C, an end box and, on a failure, an error box and the last lines of the log.
#
# Three looks, decided once at the outer level:
#   fancy  a terminal with colour and a UTF-8 locale: ✓ ✗ ◆ ⠋ ─ │ ╭ ╮ ╰ ╯, colours, long lines wrapped to <= 80 columns;
#   plain  everything else (no terminal, NO_COLOR, TERM=dumb, no UTF-8 locale): ASCII only ("[3/11] Docker", "ok 42 s",
#          "FAIL", "+---+" boxes), colours only on a terminal without NO_COLOR, no escape codes without a terminal.
#
# get.sh and deploy/join/join.sh are served on their own (curl | bash, /join), so they carry a verbatim copy of this
# file between the "BEGIN/END deploy/lib/progress.sh" markers: deploy/lib/embed-progress.sh copies it there and
# deploy/test.sh checks that the copies are identical. Edit this file, then run deploy/lib/embed-progress.sh.
#
# Use:
#   pg_init <steps> [log file] [name]   once; <steps> = the number of pg_step calls of this route (0 = no numbers)
#   pg_header <subtitle> [version] [stage]  the anchor + "Harbor Panel <version> <stage>" + the log file (outer level only)
#   pg_step "Title"                     starts the next step (closes the previous one with ✓ and its duration)
#   pg_ok [note] / pg_skip [why]        closes the current step: ✓ / skipped
#   pg_say "text"                       a detail line under the current step (wrapped, dimmed on a terminal)
#   pg_log "text"                       a line for the log file only
#   pg_warn "text" / pg_die "text"      a warning (stderr) / an error that ends the script (the error box shows it)
#   pg_run "label" cmd ...              runs cmd with its output into the log only, with the live status line;
#                                       prints "✓ label · 12 s" or "✗ label · exit 2" and returns cmd's status. A
#                                       function can set PG_NOTE (e.g. a size) to show it next to the label.
#   pg_pull "label" <image> cmd ...     pg_run for a docker pull: retried on network errors (backoff HARBOR_PULL_BACKOFF,
#                                       default "2 5 10"), sets PG_PULL_WHY (network|missing|denied|other) and PG_PULL_V6
#   pg_busy "label" cmd ...             runs cmd in this shell (it may set variables) with the live status line and
#                                       shows its output afterwards
#   pg_wait "label" <seconds> cmd ...   repeats cmd until it succeeds (status line meanwhile); 1 after <seconds>
#   pg_spin_start "label" / pg_spin_stop  only the status line, around anything else (also inside $(...))
#   pg_ask VAR "Label" [-e example] [-d default] [-h hint] [-s] [-v validator]
#                                       one question (see "Questions" below); pg_confirm "question" [y|n]
#   pg_ask_begin / pg_ask_end           around a group of questions (pg_ask does it itself for one)
#   pg_box ok|err|warn|info "title" [line ...]  a box of at most 80 columns
#   pg_apt "label" <apt-get args>       apt-get after waiting for the apt/dpkg lock (unattended-upgrades) and repairing an
#                                       interrupted dpkg run; pg_apt_wait only waits
#   pg_cleanup_add cmd ...              runs cmd at exit (also after Ctrl+C), e.g. removing a temporary file; it can
#                                       read PG_RC (exit status) and PG_ABORTED (1 after Ctrl+C or a signal)
#   pg_finish "Installed" [line ...]    the end box: "✓ Installed in 6 min 42 s", the lines, the log file (outer level)
# A failing command still stops the script as before (set -e, die); the exit handler then marks the step with ✗, shows
# the error box (what failed, what to do, the log) and the last lines of the log.
#
# Questions: never while a status line or a heartbeat runs, and never before the lines printed before them are on the
# screen. Ordinary output goes through the log pipe (a separate process, so it lags behind), questions straight to the
# terminal (fd 6); pg_ask_begin therefore stops the status line, waits until every log pipe has written out what it got
# (pg__sync: a marker line answered through a fifo), pauses every status line and heartbeat (also those of a parent
# script: the pause file HARBOR_PG_STATE/pause) and throws away keys typed before the question (typeahead). Prompt,
# validation message ("✗ not a valid domain", under the question) and the answer ("✓ Panel domain · panel.example.com")
# go to the terminal and, without secrets, to the log.
#
# Network: everything goes over IPv4 (PG_CURL=(curl -4), PG_GIT4=(--ipv4) for git clone/fetch, Acquire::ForceIPv4 for
# apt) unless HARBOR_IPV6=1 or the machine has no IPv4 default route (then dual-stack, with a note in the header).
# Docker chooses the address of a pull itself: pg_pull blocks an IPv6 address that failed with a temporary unreachable
# route (ip -6 route, removed again at the end, HARBOR_IP_CMD for tests) and tries again over IPv4.
#
# Between scripts (environment, set by this file): HARBOR_PG_LOG (the log file that is already being written: a child
# appends to it instead of starting its own), HARBOR_PG_LOGGING (a log pipe exists: pg_log/pg__sync markers reach it),
# HARBOR_PG_TTY/HARBOR_PG_COLOR/HARBOR_PG_FANCY/HARBOR_PG_COLS (decided once, at the outer level, where stdout is still
# the terminal), HARBOR_PG_STATE (a directory: the pause flag, the error and step of a failed child), HARBOR_PG_T0 (start
# time), HARBOR_PG_HEADER (header printed), HARBOR_PG_DEPTH (nested script: its steps are indented),
# HARBOR_PG_OFFSET/HARBOR_PG_TOTAL (get.sh continues its numbering in install.sh/upgrade.sh), HARBOR_NET4/HARBOR_NET_WHY.
# fd 6 is the terminal side (status line, heartbeat, questions), inherited by children.
# Settings: NO_COLOR, HARBOR_IPV6=1, HARBOR_APT_WAIT (seconds to wait for apt, default 1200). Only for tests:
# HARBOR_PG_FORCE_TTY=1, HARBOR_PG_COLS, HARBOR_PG_HEARTBEAT (seconds, default 20), HARBOR_PG_POLL (seconds between
# checks, default 2), HARBOR_DPKG_UPDATES, HARBOR_PULL_BACKOFF, HARBOR_IP_CMD.

PG_INIT=0 PG_TOTAL=0 PG_I=0 PG_OFFSET=0 PG_TITLE="" PG_OPEN=0 PG_T0=0 PG_STEP_T0=0 PG_LOG="" PG_NAME=installer
PG_TTY=0 PG_FANCY=0 PG_DEPTH=0 PG_INDENT="" PG_SPIN_PID="" PG_ABORTED=0 PG_IN_CHILD=0 PG_TAIL=1 PG_BUSY_TMP=""
PG_SAVED_OUT="" PG_SAVED_ERR="" PG_W=80 PG_COLS=80 PG_NOTE="" PG_OWN_STATE=0 PG_ASKING=0 PG_ASK_FD=0 PG_ASK_NONE=0 PG_FLUSHED=0
PG_ABORT_HINT="Running it again is safe: it continues where it can."
PG_B="" PG_G="" PG_R="" PG_Y="" PG_D="" PG_C="" PG_RST=""
PG_CLEANUP=() PG_LOGGERS=() PG_NORMAL_OUT="" PG_NORMAL_ERR="" PG_V6_BLOCKED=()
PG_PULL_WHY="" PG_PULL_V6=0 PG_PULL_V6ADDR=""

# Glyphs: ASCII until pg_init decides on the fancy look.
pg__glyphs() {
  if [ "$PG_FANCY" = 1 ]; then
    PG_OKS="✓" PG_XS="✗" PG_STEPS="◆" PG_DOT="·" PG_ELL="…" PG_ARR="→" PG_PR="›" PG_WARNS="!" PG_RETRY="↻" PG_SKIPS="–"
    PG_H="─" PG_V="│" PG_TL="╭" PG_TR="╮" PG_BL="╰" PG_BR="╯" PG_BULLET="•"
    PG_FRAMES=(⠋ ⠙ ⠹ ⠸ ⠼ ⠴ ⠦ ⠧ ⠇ ⠏)
  else
    PG_OKS="ok" PG_XS="FAIL" PG_STEPS="==>" PG_DOT="-" PG_ELL="..." PG_ARR="->" PG_PR=">" PG_WARNS="!" PG_RETRY="retry" PG_SKIPS="-"
    PG_H="-" PG_V="|" PG_TL="+" PG_TR="+" PG_BL="+" PG_BR="+" PG_BULLET="*"
    PG_FRAMES=('|' '/' '-' "\\")
  fi
}
pg__glyphs

pg__now() { printf '%(%s)T' -1; }
# Duration: "42 s", "4 min 12 s", "1 h 2 min".
pg_dur() {
  local s="$1"
  if [ "$s" -lt 60 ]; then printf '%d s' "$s"
  elif [ "$s" -lt 3600 ]; then
    if [ $((s % 60)) = 0 ]; then printf '%d min' $((s / 60)); else printf '%d min %d s' $((s / 60)) $((s % 60)); fi
  else printf '%d h %d min' $((s / 3600)) $((s % 3600 / 60)); fi
}

# ---------------------------------------------------------------- network: IPv4 unless HARBOR_IPV6=1 or no IPv4 route
pg__net_init() {
  if [ -z "${HARBOR_NET4:-}" ]; then
    HARBOR_NET4=1 HARBOR_NET_WHY=""
    if [ "${HARBOR_IPV6:-0}" = 1 ]; then HARBOR_NET4=0 HARBOR_NET_WHY="HARBOR_IPV6=1"
    elif command -v "${HARBOR_IP_CMD:-ip}" >/dev/null 2>&1 && [ -z "$("${HARBOR_IP_CMD:-ip}" -4 route show default 2>/dev/null)" ]; then
      HARBOR_NET4=0 HARBOR_NET_WHY="no IPv4 default route"
    fi
    export HARBOR_NET4 HARBOR_NET_WHY
  fi
  if [ "$HARBOR_NET4" = 1 ]; then PG_CURL=(curl -4) PG_GIT4=(--ipv4) PG_APT4=(-o Acquire::ForceIPv4=true)
  else PG_CURL=(curl) PG_GIT4=() PG_APT4=(); fi
}
pg__net_init
# "IPv4 only" / "IPv4 and IPv6 (why)", for the header.
pg_net_summary() {
  if [ "$HARBOR_NET4" = 1 ]; then printf 'IPv4 only (HARBOR_IPV6=1 allows IPv6)'
  else printf 'IPv4 and IPv6 (%s)' "$HARBOR_NET_WHY"; fi
}

pg__utf8() { local l="${LC_ALL:-${LC_CTYPE:-${LANG:-}}}"; shopt -s nocasematch; [[ "$l" == *utf-8* || "$l" == *utf8* ]]; local rc=$?; shopt -u nocasematch; return "$rc"; }

pg_init() { # <steps> [log file] [name]
  PG_NAME="${3:-installer}"
  PG_OFFSET="${HARBOR_PG_OFFSET:-0}"
  PG_TOTAL=$((PG_OFFSET + $1))
  unset HARBOR_PG_OFFSET HARBOR_PG_TOTAL
  PG_DEPTH="${HARBOR_PG_DEPTH:-0}"
  unset HARBOR_PG_DEPTH
  PG_INDENT=""; local d c; for ((d = 0; d < PG_DEPTH; d++)); do PG_INDENT+="    "; done
  PG_T0="${HARBOR_PG_T0:-$(pg__now)}"; export HARBOR_PG_T0="$PG_T0"
  # Terminal or not: decided once at the outer level (a child's stdout is the log pipe).
  if [ -z "${HARBOR_PG_TTY:-}" ] || ! { : >&6; } 2>/dev/null; then
    HARBOR_PG_TTY=0
    if [ "${HARBOR_PG_FORCE_TTY:-0}" = 1 ] || [ -t 1 ]; then HARBOR_PG_TTY=1; fi
    HARBOR_PG_COLOR=0 HARBOR_PG_FANCY=0
    if [ "$HARBOR_PG_TTY" = 1 ] && [ -z "${NO_COLOR:-}" ] && [ "${TERM:-}" != dumb ]; then HARBOR_PG_COLOR=1; fi
    if [ "$HARBOR_PG_COLOR" = 1 ] && pg__utf8; then HARBOR_PG_FANCY=1; fi
    c="${HARBOR_PG_COLS:-}"
    if [ -z "$c" ] && [ "$HARBOR_PG_TTY" = 1 ]; then c="$({ stty size </dev/tty; } 2>/dev/null | awk '{print $2}')" || c=""; fi
    [[ "$c" =~ ^[0-9]+$ ]] && [ "$c" -ge 20 ] || c=80
    HARBOR_PG_COLS="$c"
    exec 6>&1
    export HARBOR_PG_TTY HARBOR_PG_COLOR HARBOR_PG_FANCY HARBOR_PG_COLS
  fi
  PG_TTY="$HARBOR_PG_TTY" PG_FANCY="${HARBOR_PG_FANCY:-0}" PG_COLS="${HARBOR_PG_COLS:-80}"
  PG_W="$PG_COLS"; [ "$PG_W" -le 80 ] || PG_W=80
  pg__glyphs
  if [ "${HARBOR_PG_COLOR:-0}" = 1 ]; then
    PG_B=$'\033[1m' PG_G=$'\033[32m' PG_R=$'\033[31m' PG_Y=$'\033[33m' PG_D=$'\033[2m' PG_C=$'\033[36m' PG_RST=$'\033[0m'
  fi
  # Shared state of this run: the pause flag of the status lines and the error of a failed child.
  if [ -z "${HARBOR_PG_STATE:-}" ] || [ ! -d "$HARBOR_PG_STATE" ]; then
    HARBOR_PG_STATE="$(mktemp -d "${TMPDIR:-/tmp}/harbor-pg.XXXXXX" 2>/dev/null)" || HARBOR_PG_STATE=""
    export HARBOR_PG_STATE; PG_OWN_STATE=1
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
# "aborted" message still reaches the log; ends when every writer has closed the pipe. <up> = 1: its output goes into
# another log pipe (upgrade.sh started by get.sh), which answers the sync markers and also gets the log-only lines.
pg__logger() { # <log file> <up 0|1>
  trap '' INT TERM HUP
  local l f re=$'\e''\[[0-9;?]*[A-Za-z]'
  while IFS= read -r l || [ -n "$l" ]; do
    case "$l" in
      $'\036PGSYNC '*)
        if [ "$2" = 1 ]; then printf '%s\n' "$l"
        else f="${l#*PGSYNC }"; [ -p "$f" ] && printf 'x\n' > "$f" 2>/dev/null; fi
        continue ;;
      $'\037'*)
        l="${l#$'\037'}"; printf '%s\n' "$l" >> "$1"
        [ "$2" != 1 ] || printf '\037%s\n' "$l"
        continue ;;
    esac
    printf '%s\n' "$l"
    while [[ "$l" =~ $re ]]; do l="${l/"${BASH_REMATCH[0]}"/}"; done
    printf '%s\n' "${l//$'\r'/}" >> "$1"
  done
}

# Starts writing all output (stdout and stderr) to <log file> as well. Also when a parent already logs elsewhere
# (upgrade.sh started by get.sh): both logs then get this script's output.
pg_log_start() { # <log file>
  local f="$1" up=0
  [ "${#PG_LOGGERS[@]}" = 0 ] || return 0
  mkdir -p "$(dirname "$f")" 2>/dev/null || true
  if ! { : >> "$f"; } 2>/dev/null; then pg_say "${PG_Y}note:${PG_RST} cannot write $f; no log file"; return 0; fi
  chmod 600 "$f" 2>/dev/null || true
  printf '\n===== %s, %s (%s) =====\n' "$PG_NAME" "$(date '+%Y-%m-%d %H:%M:%S %Z')" "$(uname -n 2>/dev/null)" >> "$f"
  [ "${HARBOR_PG_LOGGING:-0}" = 1 ] && up=1
  PG_LOG="$f"; export HARBOR_PG_LOG="$f" HARBOR_PG_LOGGING=1
  exec {PG_SAVED_OUT}>&1 {PG_SAVED_ERR}>&2
  exec > >(pg__logger "$f" "$up"); PG_LOGGERS+=("$!")
  exec 2> >(pg__logger "$f" "$up" >&2); PG_LOGGERS+=("$!")
  if [ -n "$PG_NORMAL_OUT" ]; then exec {PG_NORMAL_OUT}>&- {PG_NORMAL_ERR}>&-; exec {PG_NORMAL_OUT}>&1 {PG_NORMAL_ERR}>&2; fi
}

# A line for the log file only (in order with the other output when a log pipe exists).
pg_log() {
  if [ "${HARBOR_PG_LOGGING:-0}" = 1 ] && [ -n "$PG_LOG" ]; then printf '\037%s\n' "$*"
  elif [ -n "$PG_LOG" ]; then printf '%s\n' "$*" >> "$PG_LOG" 2>/dev/null || true; fi
  return 0
}
# Waits until every log pipe has written out what it got so far (at most 3 s): then a line written straight to the
# terminal (fd 6) really comes after them.
pg__sync() {
  [ "${HARBOR_PG_LOGGING:-0}" = 1 ] || return 0
  local f fd n=0 a
  f="${HARBOR_PG_STATE:-${TMPDIR:-/tmp}}/sync.$$.$RANDOM"
  if ! mkfifo -m 600 "$f" 2>/dev/null; then sleep 0.3; return 0; fi
  exec {fd}<>"$f"
  printf '\036PGSYNC %s\n' "$f"
  printf '\036PGSYNC %s\n' "$f" >&2
  while [ "$n" -lt 2 ] && read -r -t 3 -u "$fd" a; do n=$((n + 1)); done
  exec {fd}<&-
  rm -f "$f"
  return 0
}

# ---------------------------------------------------------------- text helpers
PG_VLEN=0
pg__vlen() { local s="$1" re=$'\e''\[[0-9;?]*[A-Za-z]'; while [[ "$s" =~ $re ]]; do s="${s/"${BASH_REMATCH[0]}"/}"; done; PG_VLEN=${#s}; }
# Prints <text> wrapped to <width> columns: the first line after <prefix>, the others after <cont>. Escape codes count
# as zero width; a word longer than a line is cut. PG_WRAP_N = the number of lines. <style> wraps each line (colour).
PG_WRAP_N=0
pg__wrap() { # <prefix> <cont> <width> <style> <text>
  local p="$1" cont="$2" w="$3" st="$4" text="$5" line="" lw=0 word wl pw avail first=1 end=""
  [ -z "$st" ] || end="$PG_RST"
  PG_WRAP_N=0
  pg__vlen "$p"; pw=$PG_VLEN
  # Fits: as it is (keeps runs of spaces, e.g. aligned columns).
  pg__vlen "$text"
  if [ $((pw + PG_VLEN)) -le "$w" ]; then printf '%s%s%s%s
' "$p" "$st" "$text" "$end"; PG_WRAP_N=1; return 0; fi
  avail=$((w - pw)); [ "$avail" -ge 10 ] || avail=10
  local -a words
  read -ra words <<<"$text"
  [ "${#words[@]}" -gt 0 ] || { printf '%s\n' "$p"; PG_WRAP_N=1; return 0; }
  for word in "${words[@]}"; do
    pg__vlen "$word"; wl=$PG_VLEN
    while [ "$wl" -gt "$avail" ] && [ "$lw" = 0 ]; do
      printf '%s%s%s%s\n' "$p" "$st" "${word:0:$avail}" "$end"; PG_WRAP_N=$((PG_WRAP_N + 1))
      word="${word:$avail}"; wl=$((wl - avail))
      if [ "$first" = 1 ]; then first=0; p="$cont"; pg__vlen "$p"; avail=$((w - PG_VLEN)); [ "$avail" -ge 10 ] || avail=10; fi
    done
    # A word longer than a whole line (a path, a URL): fill this line with its start.
    if [ "$lw" -gt 0 ] && [ "$wl" -gt "$avail" ] && [ $((avail - lw - 1)) -ge 8 ]; then
      local sp=$((avail - lw - 1))
      printf '%s%s%s %s%s\n' "$p" "$st" "$line" "${word:0:$sp}" "$end"; PG_WRAP_N=$((PG_WRAP_N + 1)); line="" lw=0
      word="${word:$sp}"; wl=$((wl - sp))
      if [ "$first" = 1 ]; then first=0; p="$cont"; pg__vlen "$p"; avail=$((w - PG_VLEN)); [ "$avail" -ge 10 ] || avail=10; fi
      while [ "$wl" -gt "$avail" ]; do
        printf '%s%s%s%s\n' "$p" "$st" "${word:0:$avail}" "$end"; PG_WRAP_N=$((PG_WRAP_N + 1))
        word="${word:$avail}"; wl=$((wl - avail))
      done
    fi
    if [ "$lw" -gt 0 ] && [ $((lw + 1 + wl)) -gt "$avail" ]; then
      printf '%s%s%s%s\n' "$p" "$st" "$line" "$end"; PG_WRAP_N=$((PG_WRAP_N + 1)); line="" lw=0
      if [ "$first" = 1 ]; then first=0; p="$cont"; pg__vlen "$p"; avail=$((w - PG_VLEN)); [ "$avail" -ge 10 ] || avail=10; fi
      while [ "$wl" -gt "$avail" ]; do
        printf '%s%s%s%s\n' "$p" "$st" "${word:0:$avail}" "$end"; PG_WRAP_N=$((PG_WRAP_N + 1))
        word="${word:$avail}"; wl=$((wl - avail))
      done
    fi
    if [ "$lw" = 0 ]; then line="$word" lw=$wl; else line+=" $word"; lw=$((lw + 1 + wl)); fi
  done
  [ "$lw" = 0 ] || { printf '%s%s%s%s\n' "$p" "$st" "$line" "$end"; PG_WRAP_N=$((PG_WRAP_N + 1)); }
  return 0
}
# Cuts <text> (no escape codes) to <n> characters with "…".
pg__cut() { local t="$1" n="$2"; if [ "${#t}" -le "$n" ]; then printf '%s' "$t"; else printf '%s%s' "${t:0:$((n - ${#PG_ELL}))}" "$PG_ELL"; fi; }
# <left> and <right> on one line of PG_W columns, <right> right-aligned (fancy); plain: "<left> - <right>".
pg__lr() { # <left> <right>
  local l="$1" r="$2" pad
  if [ "$PG_FANCY" != 1 ]; then printf '%s%s\n' "$l" "${r:+ $PG_DOT $r}"; return; fi
  pg__vlen "$l"; pad=$PG_VLEN; pg__vlen "$r"; pad=$((PG_W - pad - PG_VLEN))
  [ "$pad" -ge 2 ] || pad=2
  printf '%s%*s%s%s%s\n' "$l" "$pad" "" "$PG_D" "$r" "$PG_RST"
}

pg__line() { printf '%s%s\n' "$PG_INDENT" "$*"; }
pg_say() {
  if [ "$PG_FANCY" = 1 ]; then pg__wrap "$PG_INDENT    " "$PG_INDENT      " "$PG_W" "$PG_D" "$*"
  else pg__line "  $*"; fi
}
pg_warn() {
  if [ "$PG_FANCY" = 1 ]; then pg__wrap "$PG_INDENT    ${PG_Y}${PG_B}${PG_WARNS}${PG_RST} " "$PG_INDENT      " "$PG_W" "$PG_Y" "$*" >&2
  else printf '%swarning:%s %s\n' "$PG_Y" "$PG_RST" "$*" >&2; fi
}
# The error that ends the script: plain "error: ..."; fancy: kept for the error box (and the log).
pg_die() {
  if [ -n "${HARBOR_PG_STATE:-}" ] && [ "$PG_INIT" = 1 ]; then
    printf '%s\n' "$*" > "$HARBOR_PG_STATE/error" 2>/dev/null || true
    pg_where > "$HARBOR_PG_STATE/where" 2>/dev/null || true
  fi
  if [ "$PG_FANCY" = 1 ] && [ -n "${HARBOR_PG_STATE:-}" ]; then pg_log "error: $*"
  else printf '%serror:%s %s\n' "$PG_R" "$PG_RST" "$*" >&2; fi
  exit 1
}

# ---------------------------------------------------------------- header and steps
# The anchor of the Harbor logo, 5 lines.
PG_LOGO=('      O' '   ---+---' '      |' '   \  |  /' "    '-+-'")
pg_header() { # <subtitle> [version] [stage]
  [ "$PG_DEPTH" = 0 ] && [ "${HARBOR_PG_HEADER:-0}" != 1 ] || return 0
  export HARBOR_PG_HEADER=1
  local sub="$1" ver="${2:-}" stage="${3:-}" i right
  if [ "$PG_FANCY" = 1 ]; then
    printf '\n'
    for i in 0 1 2 3 4; do
      right=""
      case "$i" in
        1) right="${PG_B}Harbor Panel${PG_RST}${ver:+ ${PG_C}$ver${PG_RST}}${stage:+  ${PG_Y}$stage${PG_RST}}" ;;
        2) right="$sub" ;;
      esac
      printf '%s%-14s%s%s\n' "$PG_C" "${PG_LOGO[$i]}" "$PG_RST" "$right"
    done
    printf '\n'
    [ -z "$PG_LOG" ] || pg__wrap "  Log      " "           " "$PG_W" "$PG_D" "$PG_LOG"
    pg__wrap "  Network  " "           " "$PG_W" "$PG_D" "$(pg_net_summary)"
  else
    printf '%sHarbor Panel%s%s%s - %s\n' "$PG_B" "${ver:+ $ver}" "${stage:+ ($stage)}" "$PG_RST" "$sub"
    [ -z "$PG_LOG" ] || printf 'Full output: %s\n' "$PG_LOG"
    printf 'Network: %s\n' "$(pg_net_summary)"
  fi
  return 0
}

pg_step() { # <title>
  pg_ok ""
  PG_I=$((PG_I + 1)); PG_TITLE="$1"; PG_STEP_T0="$(pg__now)"; PG_OPEN=1
  if [ "$PG_FANCY" = 1 ]; then
    local head t
    if [ "$PG_TOTAL" -gt 0 ]; then head="Step $((PG_OFFSET + PG_I))/$PG_TOTAL $PG_DOT "; else head=""; fi
    pg__vlen "$PG_INDENT$head"; t="$(pg__cut "$1" $((PG_W - PG_VLEN - 2)))"
    printf '\n%s%s%s%s %s%s%s%s\n' "$PG_INDENT" "$PG_C" "$PG_STEPS" "$PG_RST" "$PG_D" "$head" "$PG_RST" "$PG_B$t$PG_RST"
  elif [ "$PG_TOTAL" -gt 0 ]; then pg__line "${PG_B}[$((PG_OFFSET + PG_I))/$PG_TOTAL]${PG_RST} ${PG_B}$1${PG_RST}"
  else pg__line "${PG_B}==> $1${PG_RST}"; fi
}
pg_ok() { # [note]
  [ "$PG_OPEN" = 1 ] || return 0
  PG_OPEN=0
  local d; d="$(pg_dur $(($(pg__now) - PG_STEP_T0)))"
  if [ "$PG_FANCY" = 1 ]; then
    local room=$((PG_W - ${#PG_INDENT} - 8 - ${#d})) t n="${1:-}"
    [ ${#n} -le $((room / 2)) ] || n="$(pg__cut "$n" $((room / 2)))"
    local extra=0; [ -z "$n" ] || extra=$((${#n} + 3))
    t="$(pg__cut "$PG_TITLE" $((room - extra)))"
    pg__lr "$PG_INDENT  ${PG_G}${PG_OKS}${PG_RST} $t${n:+ ${PG_D}$PG_DOT $n${PG_RST}}" "$d"
  else pg__line "  ${PG_G}${PG_OKS}${PG_RST} ${1:+$1 $PG_DOT }$d"; fi
}
pg_skip() { # [why]
  [ "$PG_OPEN" = 1 ] || return 0
  PG_OPEN=0
  if [ "$PG_FANCY" = 1 ]; then pg__line "  ${PG_D}${PG_SKIPS} $PG_TITLE $PG_DOT skipped${1:+ ($1)}${PG_RST}"
  else pg__line "  ${PG_D}- skipped${1:+ ($1)}${PG_RST}"; fi
}
pg_fail() { # <reason>
  [ "$PG_OPEN" = 1 ] || return 0
  PG_OPEN=0
  local d; d="$(pg_dur $(($(pg__now) - PG_STEP_T0)))"
  if [ "$PG_FANCY" = 1 ]; then
    local room=$((PG_W - ${#PG_INDENT} - 8 - ${#d})) n="${1:-failed}"
    [ ${#n} -le $((room / 2)) ] || n="$(pg__cut "$n" $((room / 2)))"
    pg__lr "$PG_INDENT  ${PG_R}${PG_XS} $(pg__cut "$PG_TITLE" $((room - ${#n} - 3)))${PG_RST} ${PG_D}$PG_DOT${PG_RST} ${PG_R}$n${PG_RST}" "$d"
  else pg__line "  ${PG_R}${PG_XS}${PG_RST} ${1:-failed} $PG_DOT $d"; fi
}
# "step 3/11 (Docker)" for messages: the step that is running now.
pg_where() { if [ "$PG_TOTAL" -gt 0 ] && [ "$PG_I" -gt 0 ]; then printf 'step %d/%d (%s)' $((PG_OFFSET + PG_I)) "$PG_TOTAL" "$PG_TITLE"; elif [ -n "$PG_TITLE" ]; then printf '%s' "$PG_TITLE"; fi; }

# A result line of an item (pg_run, pg_pull): ok|fail|retry <label> [note] [duration].
pg__item() {
  local kind="$1" label="$2" note="${3:-}" d="${4:-}" sym col
  case "$kind" in ok) sym="$PG_OKS" col="$PG_G" ;; fail) sym="$PG_XS" col="$PG_R" ;; *) sym="$PG_RETRY" col="$PG_Y" ;; esac
  if [ "$PG_FANCY" = 1 ]; then
    local room=$((PG_W - ${#PG_INDENT} - 10 - ${#d} - ${#note}))
    [ "$room" -ge 16 ] || room=16
    label="$(pg__cut "$label" "$room")"
    if [ "$kind" = ok ]; then pg__lr "$PG_INDENT    ${col}${sym}${PG_RST} $label${note:+ ${PG_D}$PG_DOT $note${PG_RST}}" "$d"
    elif [ "$kind" = fail ]; then pg__lr "$PG_INDENT    ${col}${sym} $label${PG_RST}${note:+ ${PG_D}$PG_DOT${PG_RST} ${PG_R}$note${PG_RST}}" "$d"
    else pg__wrap "$PG_INDENT    ${col}${sym}${PG_RST} " "$PG_INDENT      " "$PG_W" "" "$label: $note"; fi
  else
    if [ "$kind" = retry ]; then pg__line "  ${col}${sym}${PG_RST} $label: $note"
    elif [ "$kind" = fail ]; then pg__line "  ${col}${sym}${PG_RST} $label${note:+: $note}${d:+ $PG_DOT $d}"
    else pg__line "  ${col}${sym}${PG_RST} $label${note:+ $PG_DOT $note}${d:+ $PG_DOT $d}"; fi
  fi
}

# ---------------------------------------------------------------- live status line
pg__paused() { [ -n "${HARBOR_PG_STATE:-}" ] && [ -e "$HARBOR_PG_STATE/pause" ]; }
pg__spinner() { # <label>
  local label="$1" t0 el i=0 next hb="${HARBOR_PG_HEARTBEAT:-20}" c sfd="" shown=0   # c: the clock, always m:ss ("0:35")
  # Sleep without an external `sleep`: a killed spinner must not leave a process behind that holds the script's file
  # descriptors (upgrade.sh's flock, the log pipes). `read -t` on a pipe nobody writes to.
  exec {sfd}<> <(:) 2>/dev/null || sfd=""
  pg__nap() { if [ -n "$sfd" ]; then read -r -t "$1" -u "$sfd" _ || true; else sleep "$1"; fi; }
  t0="$(pg__now)"; next="$hb"
  if [ "$PG_TTY" = 1 ]; then
    pg__nap 0.3
    while :; do
      # A question is on the screen (pg_ask_begin): no status line, also not the clearing of one.
      if pg__paused; then shown=0; pg__nap 0.2; continue; fi
      el=$(($(pg__now) - t0)); printf -v c '%d:%02d' $((el / 60)) $((el % 60))
      if [ "$PG_FANCY" = 1 ]; then
        printf '\r%s    %s%s%s %s %s %s%s%s\033[K' "$PG_INDENT" "$PG_C" "${PG_FRAMES[i % 10]}" "$PG_RST" "$label" "$PG_ELL" "$PG_D" "$c" "$PG_RST" >&6
      else
        printf '\r%s  %s%s%s %s %s %s\033[K' "$PG_INDENT" "$PG_Y" "${PG_FRAMES[i % ${#PG_FRAMES[@]}]}" "$PG_RST" "$label" "$PG_ELL" "$c" >&6
      fi
      shown=1; i=$((i + 1)); pg__nap 0.12
    done
  else
    while :; do
      pg__nap 1
      el=$(($(pg__now) - t0))
      if pg__paused; then next=$((el + hb)); continue; fi
      if [ "$el" -ge "$next" ]; then
        printf -v c '%d:%02d' $((el / 60)) $((el % 60))
        printf '%s  ... still busy: %s (%s)\n' "$PG_INDENT" "$label" "$c" >&6
        next=$((next + hb))
      fi
    done
  fi
}
pg_spin_start() { # <label>
  pg_spin_stop
  [ "$PG_INIT" = 1 ] || return 0
  local label="$1" max=$((PG_W - 24))
  [ "$max" -ge 20 ] || max=20
  label="$(pg__cut "$label" "$max")"
  ( trap - INT TERM HUP EXIT; pg__spinner "$label" ) </dev/null >/dev/null 2>&1 &
  PG_SPIN_PID=$!
}
pg_spin_stop() {
  [ -n "$PG_SPIN_PID" ] || return 0
  kill "$PG_SPIN_PID" 2>/dev/null || true
  wait "$PG_SPIN_PID" 2>/dev/null || true
  PG_SPIN_PID=""
  if [ "$PG_TTY" = 1 ] && ! pg__paused; then printf '\r\033[K' >&6; fi
  return 0
}

pg_run() { # <label> <cmd ...>
  local label="$1" t0 rc=0 out tmp=""; shift
  t0="$(pg__now)"; PG_NOTE=""
  if [ -n "$PG_LOG" ]; then out="$PG_LOG"; printf -- '--- %s: %s\n' "$label" "$*" >> "$out"
  else tmp="$(mktemp)"; out="$tmp"; fi
  pg_spin_start "$label"
  "$@" >> "$out" 2>&1 </dev/null || rc=$?
  pg_spin_stop
  if [ "$rc" = 0 ]; then pg__item ok "$label" "$PG_NOTE" "$(pg_dur $(($(pg__now) - t0)))"
  else
    pg__item fail "$label" "exit $rc" "$(pg_dur $(($(pg__now) - t0)))"
    if [ -n "$tmp" ]; then tail -n 20 "$tmp" | sed "s/^/$PG_INDENT    | /" >&2; fi
  fi
  PG_NOTE=""
  [ -z "$tmp" ] || rm -f "$tmp"
  return "$rc"
}

# ---------------------------------------------------------------- docker pulls: retries, reasons, IPv6
# Kind of a failed pull from its output: network (temporary: retried), missing (not published), denied (no access) or
# other (unknown: retried as well).
pg__pull_class() { # <output file>
  if grep -Eqi 'toomanyrequests|too many requests' "$1"; then echo network
  elif grep -Eqi 'manifest unknown|manifest for .* not found|name unknown|not found: manifest|no such manifest|repository does not exist' "$1"; then echo missing
  elif grep -Eqi 'denied|unauthorized|forbidden|authentication required' "$1"; then echo denied
  elif grep -Eqi 'connection reset|timeout|timed out|tls handshake|unexpected eof|i/o timeout|connection refused|no route to host|network is unreachable|temporary failure|server misbehaving|broken pipe|eof|status: 5[0-9][0-9]|50[0-9] |bad gateway|service unavailable|gateway time' "$1"; then echo network
  else echo other; fi
}
pg_pull_reason() { # <kind> -> text
  case "$1" in
    network) printf 'network error' ;; missing) printf 'not published for this release' ;;
    denied) printf 'no access (package not public?)' ;; *) printf 'pull failed' ;;
  esac
}
# Bytes -> "184 MB".
pg__hsize() { awk -v b="$1" 'BEGIN { if (b >= 1e9) printf "%.1f GB", b / 1e9; else if (b >= 1e6) printf "%d MB", b / 1e6; else printf "%d kB", b / 1e3 }'; }
# Blocks IPv6 addresses that failed with a temporary unreachable route, so Docker tries the IPv4 address of the same
# registry next. Only with IPv4 forced, as root; removed again by pg_unblock_v6 (also at exit).
pg__block_v6() { # <address ...>
  [ "$HARBOR_NET4" = 1 ] || return 1
  local a ipc="${HARBOR_IP_CMD:-ip}" done=0
  command -v "$ipc" >/dev/null 2>&1 || return 1
  [ "${#PG_V6_BLOCKED[@]}" -gt 0 ] || pg_cleanup_add pg_unblock_v6
  for a in "$@"; do
    [[ "$a" =~ ^[0-9a-fA-F:]+$ ]] || continue
    [[ " ${PG_V6_BLOCKED[*]} " == *" $a "* ]] && { done=1; continue; }
    if "$ipc" -6 route add unreachable "$a/128" >/dev/null 2>&1; then PG_V6_BLOCKED+=("$a"); done=1; fi
  done
  [ "$done" = 1 ]
}
pg_unblock_v6() {
  local a ipc="${HARBOR_IP_CMD:-ip}"
  for a in "${PG_V6_BLOCKED[@]}"; do "$ipc" -6 route del unreachable "$a/128" >/dev/null 2>&1 || true; done
  PG_V6_BLOCKED=()
  return 0
}
pg_pull() { # <label> <image> <cmd ...>
  local label="$1" img="$2" t0 rc tmp why="" n=0 max v6=1 addrs size note
  shift 2
  local -a delays
  read -ra delays <<<"${HARBOR_PULL_BACKOFF:-2 5 10}"; max=${#delays[@]}
  PG_PULL_WHY="" PG_PULL_V6=0 PG_PULL_V6ADDR=""
  tmp="$(mktemp)"; t0="$(pg__now)"
  while :; do
    rc=0
    [ -z "$PG_LOG" ] || printf -- '--- %s: %s\n' "$label" "$*" >> "$PG_LOG"
    pg_spin_start "$label"
    "$@" > "$tmp" 2>&1 </dev/null || rc=$?
    pg_spin_stop
    [ -z "$PG_LOG" ] || cat "$tmp" >> "$PG_LOG"
    if [ "$rc" = 0 ]; then
      size="$(docker image inspect -f '{{.Size}}' "$img" 2>/dev/null || true)"; note=""
      [[ "$size" =~ ^[0-9]+$ ]] && note="$(pg__hsize "$size")"
      pg__item ok "$label" "$note" "$(pg_dur $(($(pg__now) - t0)))"
      rm -f "$tmp"; return 0
    fi
    why="$(pg__pull_class "$tmp")"
    # The remote IPv6 address(es) of the failed connection ("dial tcp [..]:443", "->[..]:443"), not the local one.
    addrs="$(grep -oE '(->|dial tcp )\[[0-9a-fA-F:]+\]:[0-9]+' "$tmp" | sed 's/^.*\[//; s/\]:.*//' | sort -u | tr '\n' ' ')"
    if [ -n "$addrs" ]; then PG_PULL_V6ADDR="$addrs"; else v6=0; fi
    [ "$why" != missing ] && [ "$why" != denied ] && [ "$n" -lt "$max" ] || break
    n=$((n + 1))
    pg__item retry "${label%%:*}" "$(pg_pull_reason "$why"), retrying ($n/$max)"
    if [ -n "$addrs" ] && [ "$v6" = 1 ]; then
      # shellcheck disable=SC2086 # several addresses
      if pg__block_v6 $addrs; then
        pg_say "the attempt went over IPv6 ($addrs); that address is blocked temporarily so Docker uses IPv4"
      fi
    fi
    sleep "${delays[$((n - 1))]}"
  done
  PG_PULL_WHY="$why"
  [ "$v6" = 1 ] && [ -n "$PG_PULL_V6ADDR" ] && PG_PULL_V6=1
  pg__item fail "$label" "$(pg_pull_reason "$why")" "$(pg_dur $(($(pg__now) - t0)))"
  rm -f "$tmp"
  return 1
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

# ---------------------------------------------------------------- questions
# Input of the questions: stdin when it is a terminal (get.sh switched it to /dev/tty), else /dev/tty when PG_ASK_TTY=1
# (join.sh: stdin is the script), else stdin (tests, answers from a pipe).
pg__ask_tty() { [ -t "$PG_ASK_FD" ]; }
pg_ask_begin() {
  [ "$PG_ASKING" = 1 ] && return 0
  pg_spin_stop
  pg__sync
  [ -z "${HARBOR_PG_STATE:-}" ] || : > "$HARBOR_PG_STATE/pause"
  PG_ASKING=1 PG_ASK_FD=0 PG_ASK_NONE=0
  if [ ! -t 0 ] && [ "${PG_ASK_TTY:-0}" = 1 ]; then
    # stdin is the script itself (curl | bash): never read it; no terminal = no answers.
    if { : </dev/tty; } 2>/dev/null; then exec {PG_ASK_FD}</dev/tty; else PG_ASK_NONE=1; fi
  fi
  # Keys pressed before the first question (Enter to see whether it still runs) are no answer to it.
  if [ "$PG_FLUSHED" = 0 ] && pg__ask_tty; then
    local junk; while IFS= read -r -s -t 0.05 -u "$PG_ASK_FD" junk; do :; done
    PG_FLUSHED=1
  fi
  return 0
}
pg_ask_end() {
  [ "$PG_ASKING" = 1 ] || return 0
  [ -z "${HARBOR_PG_STATE:-}" ] || rm -f "$HARBOR_PG_STATE/pause"
  [ "$PG_ASK_FD" = 0 ] || exec {PG_ASK_FD}<&-
  PG_ASKING=0 PG_ASK_FD=0 PG_ASK_NONE=0
  return 0
}
# A line during the questions: on the terminal and in the log. <style>: dim|warn|ok|err.
pg_ask_say() { # <style> <text>
  local st="$1" t="$2" p c="" log
  case "$st" in
    warn) p="$PG_INDENT    ${PG_Y}${PG_B}${PG_WARNS}${PG_RST} " c="$PG_Y" log="  ! $t" ;;
    ok) p="$PG_INDENT    ${PG_G}${PG_OKS}${PG_RST} " c="$PG_D" log="  ok $t" ;;
    err) p="$PG_INDENT    ${PG_R}${PG_XS}${PG_RST} " c="$PG_R" log="  ! $t" ;;
    *) p="$PG_INDENT    " c="$PG_D" log="  $t" ;;
  esac
  if [ "$PG_FANCY" = 1 ]; then pg__wrap "$p" "$PG_INDENT      " "$PG_W" "$c" "$t" >&6
  else
    case "$st" in warn|err) printf '%s  %s! %s\n' "$PG_INDENT" "" "$t" >&6 ;; ok) printf '%s  ok %s\n' "$PG_INDENT" "$t" >&6 ;; *) printf '%s  %s\n' "$PG_INDENT" "$t" >&6 ;; esac
    PG_WRAP_N=1
  fi
  pg_log "$log"
}
# Rows the terminal used for <visible length> characters plus the Enter.
pg__rows() { local n="$1"; [ "$n" -gt 0 ] || n=1; echo $(((n + PG_COLS - 1) / PG_COLS)); }
pg_ask() { # VAR "Label" [-e example] [-d default] [-h hint] [-s] [-v validator] [-k "shown default"]
  local var="$1" label="$2"; shift 2
  local ex="" def="" hint="" secret=0 vfn="" shown="" began=0 rows=0 prompt input value err tty=0
  while [ $# -gt 0 ]; do
    case "$1" in -e) ex="$2"; shift ;; -d) def="$2"; shift ;; -h) hint="$2"; shift ;; -s) secret=1 ;; -v) vfn="$2"; shift ;; -k) shown="$2"; shift ;; esac
    shift
  done
  [ "$PG_ASKING" = 1 ] || { pg_ask_begin; began=1; }
  if [ "$PG_ASK_NONE" = 1 ]; then [ "$began" = 0 ] || pg_ask_end; return 1; fi
  pg__ask_tty && tty=1
  [ -n "$shown" ] || shown="$def"
  [ "$secret" = 1 ] && [ -n "$def" ] && shown="keep current"
  if [ -n "$hint" ]; then pg_ask_say dim "$hint"; rows=$((rows + PG_WRAP_N)); fi
  if [ "$PG_FANCY" = 1 ]; then
    prompt="$PG_INDENT  ${PG_C}${PG_B}?${PG_RST} ${PG_B}$label${PG_RST}"
    if [ -n "$shown" ]; then prompt+=" ${PG_D}(${PG_RST}$shown${PG_D})${PG_RST}"; elif [ -n "$ex" ]; then prompt+=" ${PG_D}e.g. $ex${PG_RST}"; fi
    prompt+=" ${PG_D}${PG_PR}${PG_RST} "
  else
    prompt="$PG_INDENT  ? $label"
    if [ -n "$shown" ]; then prompt+=" [$shown]"; elif [ -n "$ex" ]; then prompt+=" (e.g. $ex)"; fi
    prompt+=" $PG_PR "
  fi
  while :; do
    printf '%s' "$prompt" >&6
    if [ "$secret" = 1 ]; then
      IFS= read -r -s -u "$PG_ASK_FD" input || { printf '\n' >&6; [ "$began" = 0 ] || pg_ask_end; return 1; }
      printf '\n' >&6
      pg__vlen "$prompt"; rows=$((rows + $(pg__rows "$PG_VLEN")))
    else
      IFS= read -r -u "$PG_ASK_FD" input || { printf '\n' >&6; [ "$began" = 0 ] || pg_ask_end; return 1; }
      [ "$tty" = 1 ] || printf '\n' >&6
      pg__vlen "$prompt"; rows=$((rows + $(pg__rows $((PG_VLEN + ${#input})))))
    fi
    value="${input:-$def}"
    err=""
    if [ -n "$vfn" ]; then err="$("$vfn" "$value")" || { [ -n "$err" ] || err="not valid"; }
    elif [ -z "$value" ]; then err="an answer is needed"; fi
    if [ -n "$err" ]; then
      pg_log "  ? $label > $([ "$secret" = 1 ] && echo '(hidden)' || printf '%s' "$input")"
      pg_ask_say err "$err"; rows=$((rows + PG_WRAP_N))
      continue
    fi
    break
  done
  # The question, its hint and earlier wrong answers make room for one line with the answer.
  if [ "$PG_FANCY" = 1 ] && [ "$tty" = 1 ] && [ "$PG_TTY" = 1 ]; then printf '\033[%dA\r\033[J' "$rows" >&6; fi
  local disp="$value"
  if [ "$secret" = 1 ]; then if [ -z "$input" ] && [ -n "$def" ]; then disp="(kept)"; else disp="(hidden, ${#value} characters)"; fi; fi
  if [ "$PG_FANCY" = 1 ]; then printf '%s  %s%s%s %s %s%s%s %s\n' "$PG_INDENT" "$PG_G" "$PG_OKS" "$PG_RST" "$label" "$PG_D" "$PG_DOT" "$PG_RST" "$disp" >&6
  else printf '%s  ok %s: %s\n' "$PG_INDENT" "$label" "$disp" >&6; fi
  pg_log "  ok $label: $disp"
  printf -v "$var" '%s' "$value"
  [ "$began" = 0 ] || pg_ask_end
  return 0
}
# Yes/no question; <default> y or n (Enter). 0 = yes. No terminal and no answer: the default.
pg_confirm() { # <question> [y|n]
  local q="$1" def="${2:-n}" a began=0 hint
  [ "$PG_ASKING" = 1 ] || { pg_ask_begin; began=1; }
  if [ "$PG_ASK_NONE" = 1 ]; then [ "$began" = 0 ] || pg_ask_end; return 1; fi
  if [ "$def" = y ]; then hint="Y/n"; else hint="y/N"; fi
  if [ "$PG_FANCY" = 1 ]; then printf '%s  %s%s?%s %s %s(%s)%s %s%s%s ' "$PG_INDENT" "$PG_C" "$PG_B" "$PG_RST" "$q" "$PG_D" "$hint" "$PG_RST" "$PG_D" "$PG_PR" "$PG_RST" >&6
  else printf '%s  ? %s (%s) %s ' "$PG_INDENT" "$q" "$hint" "$PG_PR" >&6; fi
  IFS= read -r -u "$PG_ASK_FD" a || a=""
  pg__ask_tty || printf '\n' >&6
  a="${a:-$def}"
  pg_log "  ? $q ($hint) > $a"
  [ "$began" = 0 ] || pg_ask_end
  [[ "$a" =~ ^[Yy] ]]
}

# ---------------------------------------------------------------- boxes
# pg_box <ok|err|warn|info> <title> [line ...]: lines are wrapped to the box (at most PG_W columns); "" = empty line.
pg_box() {
  local kind="$1" title="$2" col inner line l top i
  shift 2
  case "$kind" in ok) col="$PG_G" ;; err) col="$PG_R" ;; warn) col="$PG_Y" ;; *) col="$PG_C" ;; esac
  inner=$((PG_W - 4 - ${#PG_INDENT}))
  pg__vlen "$title"; l=$PG_VLEN
  top="$PG_TL$PG_H $title "; for ((i = l + 4; i < inner + 3; i++)); do top+="$PG_H"; done
  if [ "$PG_FANCY" = 1 ]; then
    top="$PG_TL$PG_H ${PG_RST}${PG_B}$title${PG_RST}${col} "
    for ((i = l + 4; i < inner + 3; i++)); do top+="$PG_H"; done
  fi
  printf '\n%s%s%s%s%s\n' "$PG_INDENT" "$col" "$top" "$PG_TR" "$PG_RST"
  local key re='^([^ ]+( [^ ]+)?  +)([^ ].*)$' kp
  for line in "$@"; do
    # "Key     value": a wrapped value keeps the column of the value.
    if [[ "$line" =~ $re ]]; then key="${BASH_REMATCH[1]}" line="${BASH_REMATCH[3]}"; pg__vlen "$key"; printf -v kp '%*s' "$PG_VLEN" ""
    elif [[ "$line" =~ ^(\ +)([^ ].*)$ ]]; then key="${BASH_REMATCH[1]}" kp="${BASH_REMATCH[1]}" line="${BASH_REMATCH[2]}"
    else key="" kp="  "; fi
    while IFS= read -r l; do
      pg__vlen "$l"
      printf '%s%s%s%s %s%*s %s%s%s\n' "$PG_INDENT" "$col" "$PG_V" "$PG_RST" "$l" $((inner - PG_VLEN)) "" "$col" "$PG_V" "$PG_RST"
    done < <(pg__wrap "$key" "$kp" "$inner" "" "$line")
  done
  local bot="$PG_BL"; for ((i = 0; i < inner + 2; i++)); do bot+="$PG_H"; done
  printf '%s%s%s%s%s\n' "$PG_INDENT" "$col" "$bot" "$PG_BR" "$PG_RST"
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
    pg__item ok "apt is free" "" "$(pg_dur $(($(pg__now) - t0)))"
    return 0
  fi
  pg__item fail "apt is still busy after $(pg_dur "$max")"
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
  pg_run "$label" env DEBIAN_FRONTEND=noninteractive apt-get "$cmd" -o "DPkg::Lock::Timeout=${HARBOR_APT_WAIT:-1200}" "${PG_APT4[@]}" "$@"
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

# The end box: "✓ <what> in 4 min 12 s", the lines, the log file. Nested (depth > 0): the lines as details only.
pg_finish() { # <what, e.g. "Harbor Panel is installed"> [line ...]
  pg_ok ""
  local what="$1"; shift
  if [ "$PG_DEPTH" != 0 ]; then local l; for l in "$@"; do [ -z "$l" ] || pg_say "$l"; done; return 0; fi
  local head; head="$what in $(pg_dur $(($(pg__now) - PG_T0)))"
  local lines=("$@"); [ -z "$PG_LOG" ] || lines+=("" "${PG_D}Log${PG_RST}         $PG_LOG")
  pg_box ok "${PG_G}${PG_OKS}${PG_RST}${PG_B} $head" "${lines[@]}"
}

pg__on_signal() { # <name> <exit status>
  trap '' INT TERM HUP
  PG_ABORTED=1
  pg_spin_stop
  pg_ask_end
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
  pg_ask_end
  # Output of a pg_busy command that ended the script (die): show it.
  if [ -n "$PG_BUSY_TMP" ]; then cat "$PG_BUSY_TMP" 2>/dev/null; rm -f "$PG_BUSY_TMP"; PG_BUSY_TMP=""; fi
  if [ "$rc" != 0 ] && [ "$PG_ABORTED" = 0 ]; then pg_fail "exit $rc"; fi
  for c in "${PG_CLEANUP[@]}"; do eval "$c" || true; done
  # The error box (fancy, outer script) comes last: what failed (also in a child), what to do, the log.
  local box=0 err="" where="" lines=()
  if [ "$rc" != 0 ] && [ "$PG_ABORTED" = 0 ] && [ "$PG_OWN_STATE" = 1 ] && [ "$PG_FANCY" = 1 ] && [ -n "${HARBOR_PG_STATE:-}" ]; then
    box=1
    err="$(cat "$HARBOR_PG_STATE/error" 2>/dev/null)"; where="$(cat "$HARBOR_PG_STATE/where" 2>/dev/null)"
    [ -n "$where" ] || where="$(pg_where)"
    [ -z "$err" ] || lines+=("${PG_R}$err${PG_RST}" "")
    lines+=("${PG_B}What to do:${PG_RST} fix the cause above, then run the same command again. $PG_ABORT_HINT")
    [ -z "$PG_LOG" ] || lines+=("" "${PG_D}Log${PG_RST}         $PG_LOG" "${PG_D}Last lines${PG_RST}  tail -50 $PG_LOG")
  fi
  if [ "$PG_OWN_STATE" = 1 ] && [ -n "${HARBOR_PG_STATE:-}" ]; then rm -rf "$HARBOR_PG_STATE"; fi
  if [ "${#PG_LOGGERS[@]}" -gt 0 ]; then
    # Back to the original stdout/stderr, then let the loggers finish the log.
    exec 1>&"$PG_SAVED_OUT" 2>&"$PG_SAVED_ERR"
    for i in $(seq 1 100); do
      kill -0 "${PG_LOGGERS[0]}" 2>/dev/null || kill -0 "${PG_LOGGERS[1]}" 2>/dev/null || break
      sleep 0.05
    done
    if [ "$rc" != 0 ] && [ "$PG_ABORTED" = 0 ] && [ "$PG_TAIL" = 1 ] && [ -s "$PG_LOG" ]; then
      # This run's part of the log. With raw command output in it, its last lines say more than the error message;
      # without (a wrong value, a refused check), the message above is all there is.
      local run l
      run="$(awk '/^===== /{n=NR} END{print n+0}' "$PG_LOG")"
      if tail -n +"$((run + 1))" "$PG_LOG" | grep '^--- ' >/dev/null; then
        if [ "$PG_FANCY" = 1 ]; then
          printf '\n%sLast 20 lines of the log:%s\n' "$PG_B" "$PG_RST" >&2
          tail -n +"$((run + 1))" "$PG_LOG" | tail -n 20 | while IFS= read -r l; do printf '  %s| %s%s\n' "$PG_D" "$(pg__cut "$l" $((PG_W - 4)))" "$PG_RST"; done >&2
        else
          printf '\n%sLast 20 lines of %s:%s\n' "$PG_B" "$PG_LOG" "$PG_RST" >&2
          tail -n +"$((run + 1))" "$PG_LOG" | tail -n 20 | sed 's/^/  | /' >&2
          printf 'See the last lines: tail -50 %s\n' "$PG_LOG" >&2
        fi
      elif [ "$box" = 0 ]; then
        printf 'Full output: %s\n' "$PG_LOG" >&2
      fi
    fi
  fi
  if [ "$box" = 1 ]; then
    pg_box err "${PG_R}${PG_XS}${PG_RST}${PG_B} Failed${where:+ at $where}" "${lines[@]}"
    # The log gets it too (the log pipes are closed by now).
    [ -z "$PG_LOG" ] || pg_box err "$PG_XS Failed${where:+ at $where}" "${lines[@]}" | sed $'s/\e\\[[0-9;]*m//g' >> "$PG_LOG" 2>/dev/null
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
die() { pg_die "$*"; }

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

# get.docker.com downloaded first (a failed download is not run half), then run; it uses apt itself, over IPv4 through
# a temporary APT_CONFIG (Acquire::ForceIPv4, plus /etc/apt/apt.conf when there is one). Its own curl calls (the GPG key)
# choose the address themselves.
docker_install() {
  local f a rc=0
  f="$(mktemp)"; a="$(mktemp)"
  "${PG_CURL[@]}" -fsSL -m 120 -o "$f" https://get.docker.com || { rm -f "$f" "$a"; return 1; }
  if [ "$HARBOR_NET4" = 1 ]; then
    { [ ! -f /etc/apt/apt.conf ] || echo '#include "/etc/apt/apt.conf";'; echo 'Acquire::ForceIPv4 "true";'; } > "$a"
    APT_CONFIG="$a" sh "$f" || rc=$?
  else
    sh "$f" || rc=$?
  fi
  rm -f "$f" "$a"
  return "$rc"
}

# Does the repository of the organisation exist yet (anonymous, short)? Before the transfer it does not; then the clone and
# the remote use St3v3-B/Harbor-Panel, which GitHub redirects after the transfer.
org_reachable() {
  case "${PANEL_REBRAND_ORG_REACHABLE:-}" in 1) return 0 ;; 0) return 1 ;; esac
  # The smart-HTTP info/refs of a public repository answers 200 (git ls-remote has no --ipv4; this goes over IPv4).
  "${PG_CURL[@]}" -fsS -m 20 -o /dev/null "${ORG_GIT_URL}/info/refs?service=git-upload-pack" 2>/dev/null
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
  pg_run "fetching $PANEL_REF" git -C "$PANEL_DIR" fetch "${PG_GIT4[@]}" -q origin "$PANEL_REF" || die "could not fetch $PANEL_REF from $(git -C "$PANEL_DIR" config --get remote.origin.url)"
  git -C "$PANEL_DIR" checkout -q "$PANEL_REF" 2>/dev/null || git -C "$PANEL_DIR" checkout -q -b "$PANEL_REF" FETCH_HEAD
  git -C "$PANEL_DIR" merge -q --ff-only FETCH_HEAD || die "$PANEL_DIR cannot be fast-forwarded to $PANEL_REF"
  git -C "$PANEL_DIR" fetch "${PG_GIT4[@]}" -q --tags origin 2>/dev/null || true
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
  pg_run "git clone $PANEL_GIT_URL" git clone "${PG_GIT4[@]}" -q --branch "$PANEL_REF" "$PANEL_GIT_URL" "$tmp" || die "could not clone $PANEL_GIT_URL ($PANEL_REF)"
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

# "<version> <stage>" that this run installs (VERSION.md and STAGE of $PANEL_REF on GitHub), for the header; empty when
# unknown (another PANEL_GIT_URL, no curl, no answer within 4 s).
latest_release() {
  [ "$GIT_URL_SET" = 0 ] && command -v curl >/dev/null || return 0
  local base="https://raw.githubusercontent.com/harbor-panel/Harbor-Panel/$PANEL_REF" v st
  v="$("${PG_CURL[@]}" -fsS -m 4 "$base/VERSION.md" 2>/dev/null | sed -n 's/^[[:space:]]*v\{0,1\}\([0-9]\{1,\}\.[0-9]\{1,\}\.[0-9]\{1,\}\)[[:space:]]*$/\1/p' | head -1)" || v=""
  [ -n "$v" ] || return 0
  st="$("${PG_CURL[@]}" -fsS -m 4 "$base/STAGE" 2>/dev/null | sed -n 's/^[[:space:]]*\([a-z][a-z0-9.-]\{0,15\}\)[[:space:]]*$/\1/p' | head -1)" || st=""
  printf '%s %s\n' "$v" "$st"
}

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
  local rel=() sub=installer
  [ "$upgrade" = 0 ] || sub="update of this installation"
  read -ra rel <<<"$(latest_release)"
  pg_header "$sub" "${rel[0]:-}" "${rel[1]:-}"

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
