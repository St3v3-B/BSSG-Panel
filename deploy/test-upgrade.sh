#!/usr/bin/env bash
# Tests for deploy/upgrade.sh in temporary git repos with a fake install.sh. Touches nothing on the
# system (no docker, no /etc/panel, no systemd).   deploy/test-upgrade.sh
set -uo pipefail
SRC="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
W="$(mktemp -d -t panel-upgrade-test-XXXXXX)"
trap '[ "${KEEP_WORK:-0}" = 1 ] || rm -rf "$W"' EXIT
export GIT_AUTHOR_NAME=t GIT_AUTHOR_EMAIL=t@panel.test GIT_COMMITTER_NAME=t GIT_COMMITTER_EMAIL=t@panel.test
# No network check for the harbor-panel organisation (deploy/rebrand-migrate.sh): tests choose it themselves.
export PANEL_REBRAND_ORG_REACHABLE=0
export PANEL_ENV_FILE="$W/none.env" PANEL_UPGRADE_DIR="$W/upg" UPGRADE_KEEP_LOGS=3
FAILS=0
ok()   { printf '  ok   %s\n' "$*"; }
bad()  { printf '  FAIL %s\n' "$*" >&2; FAILS=$((FAILS + 1)); }
check() { local name="$1"; shift; if "$@"; then ok "$name"; else bad "$name"; fi; }
status() { sed -n "s/.*\"$1\":\"\([^\"]*\)\".*/\1/p" "$PANEL_UPGRADE_DIR/status.json"; }

setup() { # creates $W/origin.git and $W/repo (a clone with upgrade.sh and a fake install.sh)
  rm -rf "$W/origin.git" "$W/repo" "$W/work" "$PANEL_UPGRADE_DIR" "$W/installs"
  git init -q --bare -b main "$W/origin.git"
  git clone -q "$W/origin.git" "$W/work" 2>/dev/null
  (cd "$W/work" && mkdir deploy && cp "$SRC/deploy/upgrade.sh" deploy/ && cp -r "$SRC/deploy/lib" deploy/ && cat > deploy/install.sh <<'INST'
#!/usr/bin/env bash
cd "$(dirname "$0")/.."
echo "$(git rev-parse HEAD) $*" >> "$FAKE_INSTALLS"
[ -z "${ALWAYS_FAIL:-}" ] || { echo "fake install fails (always)"; exit 1; }
[ ! -f deploy/BREAK_INSTALL ] || { echo "fake install fails"; exit 1; }
INST
   chmod +x deploy/*.sh && echo v1 > app.txt && git add -A && git commit -q -m "v1" && git push -q origin HEAD:main)
  git clone -q "$W/origin.git" "$W/repo" 2>/dev/null
  export FAKE_INSTALLS="$W/installs" PANEL_REPO_DIR="$W/repo" UPGRADE_HEALTH_CMD="[ ! -f '$W/repo/deploy/UNHEALTHY' ]"
}
push() { # push FILE-ACTION message  (runs in the work clone)
  (cd "$W/work" && eval "$1" && git add -A && git commit -q -m "$2" && git push -q origin HEAD:main)
}
head_of() { git -C "$W/repo" rev-parse HEAD; }
UP="$W/repo/deploy/upgrade.sh"

echo "== success"
setup; V1="$(head_of)"
push 'echo v2 > app.txt' "v2"; V2="$(git -C "$W/work" rev-parse HEAD)"
"$UP" >"$W/out" 2>&1; rc=$?
check "exit 0" test "$rc" = 0
check "checkout at v2" test "$(head_of)" = "$V2"
check "status success, from/to" test "$(status state) $(status from) $(status to)" = "success $V1 $V2"
check "install.sh ran once with --non-interactive" test "$(wc -l < "$W/installs")" = 1 -a "$(grep -c -- '--non-interactive' "$W/installs")" = 1
check "still on branch main" test "$(git -C "$W/repo" symbolic-ref --short HEAD)" = main
check "log written" test -n "$(ls "$PANEL_UPGRADE_DIR"/upgrade-*.log 2>/dev/null)"
"$UP" >"$W/out" 2>&1; check "second run: already up to date" grep -q "already up to date" "$W/out"

echo "== install fails -> rollback"
setup; V1="$(head_of)"
push 'touch deploy/BREAK_INSTALL' "break install"
# The fake install fails at the new commit and works again after the rollback (marker is gone there).
"$UP" >"$W/out" 2>&1; rc=$?
check "exit 1" test "$rc" = 1
check "back at v1" test "$(head_of)" = "$V1"
check "state rolled_back with error" test "$(status state)" = rolled_back -a -n "$(status error)"
check "install.sh ran again for the rollback" test "$(wc -l < "$W/installs")" = 2

echo "== unhealthy -> rollback"
setup; V1="$(head_of)"
push 'touch deploy/UNHEALTHY' "unhealthy"
"$UP" >"$W/out" 2>&1; rc=$?
check "exit 1" test "$rc" = 1
check "back at v1" test "$(head_of)" = "$V1"
check "state rolled_back, health in error" test "$(status state)" = rolled_back && status error | grep "health check failed" >/dev/null

echo "== rollback itself fails"
setup
push 'echo x > app.txt' "x"
ALWAYS_FAIL=1 "$UP" >"$W/out" 2>&1; rc=$?
check "exit 1 and state failed" test "$rc" = 1 -a "$(status state)" = failed
check "error mentions the rollback" status error | grep "rollback failed" >/dev/null

echo "== dirty checkout is refused"
setup; V1="$(head_of)"
push 'echo v2 > app.txt' "v2"
echo local > "$W/repo/app.txt"
"$UP" >"$W/out" 2>&1; rc=$?
check "exit 1" test "$rc" = 1
check "clear message" grep -q "local changes" "$W/out"
check "nothing changed" test "$(head_of)" = "$V1" -a ! -e "$W/installs"
git -C "$W/repo" checkout -q app.txt

echo "== lock"
setup
push 'echo v2 > app.txt' "v2"
mkdir -p "$PANEL_UPGRADE_DIR"
( exec 8>"$PANEL_UPGRADE_DIR/lock"; flock -n 8; sleep 5 ) & HOLD=$!
sleep 0.5
"$UP" >"$W/out" 2>&1; rc=$?
check "refused while locked" test "$rc" = 1 && grep -q "already running" "$W/out"
kill "$HOLD" 2>/dev/null; wait "$HOLD" 2>/dev/null

echo "== dry-run and check"
setup; V1="$(head_of)"
push 'echo v2 > app.txt' "second commit"
"$UP" --dry-run >"$W/out" 2>&1; rc=$?
check "dry-run: exit 0, shows the commit" test "$rc" = 0 && grep -q "second commit" "$W/out"
check "dry-run: nothing changed" test "$(head_of)" = "$V1" -a ! -e "$W/installs" -a ! -e "$PANEL_UPGRADE_DIR/status.json"
"$UP" --check >"$W/out" 2>&1; rc=$?
check "check: reports 1 update" test "$rc" = 0 && grep -q "1 update(s) available" "$W/out" && grep -q "second commit" "$W/out"
check "check: nothing changed" test "$(head_of)" = "$V1" -a ! -e "$W/installs"

echo "== ref validation and specific commit"
"$UP" --ref 'main; rm -rf /' >"$W/out" 2>&1; rc=$?
check "invalid ref refused (exit 2)" test "$rc" = 2
V2="$(git -C "$W/work" rev-parse HEAD)"
push 'echo v3 > app.txt' "third"
"$UP" --ref "$V2" >"$W/out" 2>&1; rc=$?
check "upgrade to a given sha" test "$rc" = 0 -a "$(head_of)" = "$V2"

echo "== local commits not on the target are refused"
setup
(cd "$W/repo" && echo l > local.txt && git add -A && git commit -q -m local)
push 'echo v2 > app.txt' "v2"
"$UP" >"$W/out" 2>&1; rc=$?
check "diverged refused" test "$rc" = 1 && grep -q "not an ancestor" "$W/out"

echo "== log pruning (keep 3)"
setup
for i in 1 2 3 4 5; do push "echo w$i > app.txt" "c$i"; "$UP" >/dev/null 2>&1; sleep 1; done
check "3 logs kept" test "$(ls "$PANEL_UPGRADE_DIR"/upgrade-*.log | wc -l)" = 3

echo "== versions (VERSION.md): only a higher number is an update, the target is the release commit"
setup
push 'printf "# Version\n\n1.0.0\n" > VERSION.md' "release 1.0.0"; R1="$(git -C "$W/work" rev-parse HEAD)"
"$UP" >"$W/out" 2>&1; rc=$?
check "to 1.0.0" test "$rc" = 0 -a "$(head_of)" = "$R1"
push 'echo dev1 > app.txt' "work in progress"
"$UP" --check >"$W/out" 2>&1
check "check: a push without a new version is no update" grep -q "up to date" "$W/out"
"$UP" >"$W/out" 2>&1; rc=$?
check "upgrade: stays at 1.0.0" test "$rc" = 0 -a "$(head_of)" = "$R1" && grep -q "already up to date" "$W/out"
push 'printf "# Version\n\n1.1.0\n" > VERSION.md' "release 1.1.0"; R2="$(git -C "$W/work" rev-parse HEAD)"
push 'echo dev2 > app.txt' "after the release"
"$UP" --check >"$W/out" 2>&1
check "check: version 1.1.0 available" grep -q "version 1.1.0 available" "$W/out"
"$UP" >"$W/out" 2>&1; rc=$?
check "upgrade goes to the release commit, not the tip" test "$rc" = 0 -a "$(head_of)" = "$R2"
"$UP" --ref "$(git -C "$W/work" rev-parse HEAD)" >"$W/out" 2>&1
check "an explicit sha still works" test "$(head_of)" = "$(git -C "$W/work" rev-parse HEAD)"
"$UP" >"$W/out" 2>&1; rc=$?
check "never back to an older release from a newer checkout" test "$rc" = 0 -a "$(head_of)" = "$(git -C "$W/work" rev-parse HEAD)"

echo "== versions: a release merged from a side branch installs the merge on main, with everything merged before it"
setup
push 'printf "# Version\n\n1.0.0\n" > VERSION.md' "release 1.0.0"
"$UP" >/dev/null 2>&1
(cd "$W/work" && git checkout -q -b feat && printf "# Version\n\n1.1.0\n" > VERSION.md && git add -A && git commit -q -m "bump on branch" \
  && git checkout -q main && echo other > other.txt && git add -A && git commit -q -m "other work on main" \
  && git merge -q --no-ff feat -m "merge feat (1.1.0)" && git push -q origin HEAD:main)
M="$(git -C "$W/work" rev-parse HEAD)"
push 'echo later > later.txt' "after the release"
"$UP" >"$W/out" 2>&1; rc=$?
check "upgrade goes to the merge commit on main" test "$rc" = 0 -a "$(head_of)" = "$M"
check "work merged before the release is included" test -f "$W/repo/other.txt" -a ! -f "$W/repo/later.txt"

echo "== rename to Harbor Panel and move to the organisation: origin exactly an old GitHub URL, old image names in panel.env"
setup
push "cp '$SRC/deploy/rebrand-migrate.sh' deploy/" "rebrand-migrate.sh"
git -C "$W/repo" pull -q --ff-only origin main
OLD_URL=https://github.com/St3v3-B/BSSG-Panel.git USER_URL=https://github.com/St3v3-B/Harbor-Panel.git ORG_URL=https://github.com/harbor-panel/Harbor-Panel.git
git -C "$W/repo" remote set-url origin "$OLD_URL"
# All GitHub URLs point to the local origin (as GitHub redirects the old ones); remote.origin.url keeps the literal value.
for u in "$OLD_URL" "$USER_URL" "$ORG_URL"; do git -C "$W/repo" config --add "url.$W/origin.git.insteadOf" "$u"; done
RENV="$W/rebrand.env"
printf 'PANEL_DOMAIN=panel.test\nPANEL_IMAGE_REGISTRY=ghcr.io/st3v3-b\nPANEL_IMAGE_PREFIX=ghcr.io/st3v3-b/bssg-panel-\nPANEL_IMAGE_TAG=0.9.2\n' > "$RENV"
push 'echo v2 > app.txt' "v2"; V2="$(git -C "$W/work" rev-parse HEAD)"
PANEL_REBRAND_ORG_REACHABLE=1 PANEL_ENV_FILE="$RENV" "$UP" --dry-run >"$W/out" 2>&1
check "dry-run: says what it would change" grep -q "would set the git remote origin of $W/repo to $ORG_URL" "$W/out"
check "dry-run: remote and panel.env unchanged" test "$(git -C "$W/repo" config --get remote.origin.url) $(sed -n 's/^PANEL_IMAGE_PREFIX=//p' "$RENV")" = "$OLD_URL ghcr.io/st3v3-b/bssg-panel-"
# The real reachability check (git ls-remote through the checkout, where the organisation URL leads to the local origin).
env -u PANEL_REBRAND_ORG_REACHABLE PANEL_ENV_FILE="$RENV" "$UP" >"$W/out" 2>&1; rc=$?
check "upgrade exit 0, at v2" test "$rc" = 0 -a "$(head_of)" = "$V2"
check "BSSG-Panel origin is now the organisation's URL" test "$(git -C "$W/repo" config --get remote.origin.url)" = "$ORG_URL"
check "PANEL_IMAGE_PREFIX/REGISTRY (bssg-panel-, tag 0.9.2) -> organisation" \
  test "$(sed -n 's/^PANEL_IMAGE_PREFIX=//p' "$RENV") $(sed -n 's/^PANEL_IMAGE_REGISTRY=//p' "$RENV")" = "ghcr.io/harbor-panel/harbor-panel- ghcr.io/harbor-panel"

echo "== 0.9.1 before the transfer: the organisation does not answer, St3v3-B/Harbor-Panel stays and fetching keeps working"
git -C "$W/repo" remote set-url origin "$USER_URL"
printf 'PANEL_DOMAIN=panel.test\nPANEL_IMAGE_REGISTRY=ghcr.io/st3v3-b\nPANEL_IMAGE_PREFIX=ghcr.io/st3v3-b/harbor-panel-\nPANEL_IMAGE_TAG=0.9.1\n' > "$RENV"
push 'echo v3 > app.txt' "v3"; V3="$(git -C "$W/work" rev-parse HEAD)"
PANEL_REBRAND_ORG_REACHABLE=0 PANEL_ENV_FILE="$RENV" "$UP" >"$W/out" 2>&1; rc=$?
check "upgrade exit 0, at v3" test "$rc" = 0 -a "$(head_of)" = "$V3"
check "origin stays St3v3-B/Harbor-Panel" test "$(git -C "$W/repo" config --get remote.origin.url)" = "$USER_URL"
check "tag 0.9.1: prefix and registry stay (those images only exist under st3v3-b)" \
  test "$(sed -n 's/^PANEL_IMAGE_PREFIX=//p' "$RENV") $(sed -n 's/^PANEL_IMAGE_REGISTRY=//p' "$RENV")" = "ghcr.io/st3v3-b/harbor-panel- ghcr.io/st3v3-b"
echo "== after the transfer: St3v3-B/Harbor-Panel -> organisation, panel.env of 0.9.2"
printf 'PANEL_DOMAIN=panel.test\nPANEL_IMAGE_REGISTRY=ghcr.io/st3v3-b\nPANEL_IMAGE_PREFIX=ghcr.io/st3v3-b/harbor-panel-\nPANEL_IMAGE_TAG=0.9.2\n' > "$RENV"
push 'echo v4 > app.txt' "v4"; V4="$(git -C "$W/work" rev-parse HEAD)"
PANEL_REBRAND_ORG_REACHABLE=1 PANEL_ENV_FILE="$RENV" "$UP" >"$W/out" 2>&1; rc=$?
check "upgrade exit 0, at v4" test "$rc" = 0 -a "$(head_of)" = "$V4"
check "St3v3-B/Harbor-Panel origin is now the organisation's URL" test "$(git -C "$W/repo" config --get remote.origin.url)" = "$ORG_URL"
check "PANEL_IMAGE_PREFIX/REGISTRY (st3v3-b/harbor-panel-, tag 0.9.2) -> organisation" \
  test "$(sed -n 's/^PANEL_IMAGE_PREFIX=//p' "$RENV") $(sed -n 's/^PANEL_IMAGE_REGISTRY=//p' "$RENV")" = "ghcr.io/harbor-panel/harbor-panel- ghcr.io/harbor-panel"
for fork in https://github.com/someone/BSSG-Panel.git https://github.com/someone/Harbor-Panel.git; do
  git -C "$W/repo" remote set-url origin "$fork"
  git -C "$W/repo" config --add "url.$W/origin.git.insteadOf" "$fork"
  PANEL_REBRAND_ORG_REACHABLE=1 PANEL_ENV_FILE="$RENV" "$UP" >"$W/out" 2>&1; rc=$?
  check "another remote ($fork) stays" test "$rc" = 0 -a "$(git -C "$W/repo" config --get remote.origin.url)" = "$fork"
done
printf 'PANEL_DOMAIN=panel.test\nPANEL_IMAGE_REGISTRY=registry.panel.test:5000/acme\nPANEL_IMAGE_PREFIX=registry.panel.test:5000/acme/harbor-panel-\nPANEL_IMAGE_TAG=0.9.2\n' > "$RENV"
PANEL_REBRAND_ORG_REACHABLE=1 PANEL_ENV_FILE="$RENV" "$UP" >"$W/out" 2>&1
check "own prefix and registry stay" grep -qx "PANEL_IMAGE_PREFIX=registry.panel.test:5000/acme/harbor-panel-" "$RENV"

echo "== progress: 4 numbered steps, install.sh's own steps indented under step 3, its raw output in the upgrade log"
setup
cat > "$W/pg-install.sh" <<'INST'
#!/usr/bin/env bash
set -euo pipefail
source "$(dirname "$0")/lib/progress.sh"
echo "$(git -C "$(dirname "$0")/.." rev-parse HEAD) $*" >> "$FAKE_INSTALLS"
pg_init 2 "" fake-install
pg_step "First"
pg_run "raw work" echo raw-output-of-install
pg_step "Second"
pg_finish "Fake install"
INST
push "cp '$W/pg-install.sh' deploy/install.sh && chmod +x deploy/install.sh" "install.sh with progress"
"$UP" >"$W/out" 2>&1; rc=$?
check "exit 0" test "$rc" = 0
check "steps [1/4] .. [4/4]" test "$(grep -o '^\[[0-9]/[0-9]\]' "$W/out" | tr '\n' ' ')" = "[1/4] [2/4] [3/4] [4/4] "
check "install.sh's steps indented under [3/4]" test "$(grep -o '^    \[[0-9]/[0-9]\] [A-Za-z]*' "$W/out" | tr '\n' '|')" = "    [1/2] First|    [2/2] Second|"
check "no summary line of the nested install.sh" bash -c "! grep -q 'Fake install in' '$W/out'"
check "end box of the upgrade: new version, the old one, how to roll back" \
  bash -c "grep -q '^+- ok Harbor Panel is updated to [0-9a-f.]* in ' '$W/out' && grep -q '^| Was  *[0-9a-f]\{8\}' '$W/out' && grep -q -- '--allow-diverge' '$W/out'"
check "header: Updating Harbor Panel <from> -> <to>" grep -q "^Harbor Panel.* - Updating Harbor Panel [0-9a-f.]* -> [0-9a-f.]*" "$W/out"
LOGF="$(ls "$PANEL_UPGRADE_DIR"/upgrade-*.log | tail -1)"
check "upgrade log: the steps of both and the raw output of install.sh" \
  bash -c "grep -q '^\[4/4\] health check' '$LOGF' && grep -q '^    \[2/2\] Second' '$LOGF' && grep -q '^raw-output-of-install$' '$LOGF'"
check "no escape codes without a terminal" bash -c "! grep -q \$'[\\e\\r]' '$W/out' '$LOGF'"

echo "== Ctrl+C during the health check: status failed (aborted), what to do"
setup; V1="$(head_of)"
push 'echo v2 > app.txt' "v2"
(
  set -m   # own process group, like a command in a terminal
  UPGRADE_HEALTH_CMD="touch '$W/health.started'; sleep 30" "$UP" >"$W/out" 2>&1 &
  pid=$!
  for _ in $(seq 1 100); do [ -f "$W/health.started" ] && break; sleep 0.1; done
  kill -INT -- -"$pid"; wait "$pid"; echo "$?" > "$W/rc"
)
check "exit 130" test "$(cat "$W/rc")" = 130
check "status failed, error says aborted in the health check" \
  bash -c "[ '$(status state)' = failed ] && grep -q 'aborted (Ctrl+C or a signal) in step: health check' '$PANEL_UPGRADE_DIR/status.json'"
check "message: where, and how to finish or go back" \
  grep -q "^Aborted at step 4/4 (health check)\. The checkout is now at .* Run deploy/upgrade.sh again .* --ref $V1 --allow-diverge" "$W/out"
check "the lock is free again" bash -c "exec 8>'$PANEL_UPGRADE_DIR/lock'; flock -n 8"

echo
[ "$FAILS" = 0 ] && echo "all ok" || { echo "$FAILS failed"; exit 1; }
