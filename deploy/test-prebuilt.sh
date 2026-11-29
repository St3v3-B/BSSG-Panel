#!/usr/bin/env bash
# Tests for the prebuilt route of deploy/install.sh (release images + daemon binary) and its fallbacks, in a temporary
# git repo (copy of deploy/ + VERSION.md, tagged as a release) with a fake release server on 127.0.0.1 (python
# http.server) and a fake `go`. Only --dry-run: touches nothing on the system, pulls nothing (docker compose config only).
#
#   deploy/test-prebuilt.sh     (also from deploy/test.sh and `make check`)
set -uo pipefail
SRC="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
W="$(mktemp -d -t panel-prebuilt-test-XXXXXX)"
SRV_PID=""
cleanup() { [ -n "$SRV_PID" ] && kill "$SRV_PID" 2>/dev/null; if [ "${KEEP_WORK:-0}" = 1 ]; then echo "work dir kept: $W"; else rm -rf "$W"; fi; }
trap cleanup EXIT
export GIT_AUTHOR_NAME=t GIT_AUTHOR_EMAIL=t@panel.test GIT_COMMITTER_NAME=t GIT_COMMITTER_EMAIL=t@panel.test
FAILS=0
ok()   { printf '  ok   %s\n' "$*"; }
bad()  { printf '  FAIL %s\n' "$*" >&2; FAILS=$((FAILS + 1)); }
check() { local name="$1"; shift; if "$@"; then ok "$name"; else bad "$name"; fi; }
has()  { grep -q -- "$1" "$2"; }
hasnt() { ! grep -q -- "$1" "$2"; }

V=9.8.7
REPO="$W/repo"
mkdir -p "$REPO"
cp -a "$SRC/deploy" "$REPO/deploy"
printf '# Version\n\n%s\n' "$V" > "$REPO/VERSION.md"
mkdir -p "$REPO/daemon"; echo "module test" > "$REPO/daemon/go.mod"   # the fake go builds "here"
git -C "$REPO" init -q -b main
git -C "$REPO" add -A
git -C "$REPO" commit -q -m "release $V"
git -C "$REPO" tag "v$V"
INSTALL="$REPO/deploy/install.sh"

# Fake go: writes a stub binary to the -o target and logs that it was called.
mkdir -p "$W/bin"
cat > "$W/bin/go" <<EOF
#!/usr/bin/env bash
echo "fake go \$*" >> "$W/go.log"
out=""; while [ \$# -gt 0 ]; do [ "\$1" = -o ] && out="\$2"; shift; done
printf '#!/bin/sh\necho built-locally\n' > "\$out"
EOF
chmod +x "$W/bin/go"
export PATH="$W/bin:$PATH"

# Fake release server: v$V/panel-daemon-linux-{amd64,arm64} + SHA256SUMS; v0.0.1 has a wrong checksum.
mkdir -p "$W/srv/v$V" "$W/srv/v0.0.1"
for a in amd64 arm64; do printf '#!/bin/sh\necho release-%s\n' "$a" > "$W/srv/v$V/panel-daemon-linux-$a"; done
(cd "$W/srv/v$V" && sha256sum panel-daemon-linux-amd64 panel-daemon-linux-arm64 > SHA256SUMS)
cp "$W/srv/v$V/panel-daemon-linux-"* "$W/srv/v0.0.1/"
{ printf '%064d  panel-daemon-linux-amd64\n' 0; printf '%064d  panel-daemon-linux-arm64\n' 0; } > "$W/srv/v0.0.1/SHA256SUMS"
PORT="$(python3 -c 'import socket;s=socket.socket();s.bind(("127.0.0.1",0));print(s.getsockname()[1])')"
python3 -I -m http.server "$PORT" --bind 127.0.0.1 --directory "$W/srv" >/dev/null 2>&1 &
SRV_PID=$!
for _ in $(seq 1 50); do curl -fs -o /dev/null "http://127.0.0.1:$PORT/v$V/SHA256SUMS" && break; sleep 0.1; done
BASE="http://127.0.0.1:$PORT"
case "$(uname -m)" in aarch64|arm64) ARCH=arm64 ;; *) ARCH=amd64 ;; esac

PANEL_VARS=(PANEL_DOMAIN=panel.test NODE_DOMAIN=node1.test ACME_EMAIL=it@panel.test PANEL_RELEASE_BASE_URL="$BASE")
NODE_VARS=(PANEL_URL=https://panel.test NODE_DOMAIN=node2.test NODE_TOKEN="$(printf 'a%.0s' {1..40})" ACME_EMAIL=it@panel.test PANEL_RELEASE_BASE_URL="$BASE")
inst() { # inst <name> [VAR=value...] -- [install.sh args]: dry-run into $W/<name>, log in $W/<name>.log
  local name="$1"; shift
  local vars=()
  while [ $# -gt 0 ] && [ "$1" != -- ]; do vars+=("$1"); shift; done
  [ "${1:-}" = -- ] && shift
  rm -f "$W/go.log"
  env -u PANEL_PREBUILT -u PANEL_IMAGE_REGISTRY "${vars[@]}" bash "$INSTALL" --dry-run --non-interactive --root "$W/$name" "$@" > "$W/$name.log" 2>&1
}
envv() { sed -n "s/^$2=//p" "$W/$1/etc/panel/panel.env" | tail -1; }

echo "== release checkout: prebuilt images and daemon"
inst rel "${PANEL_VARS[@]}"; rc=$?
check "exit 0" test "$rc" = 0
check "route prebuilt" has "route: prebuilt release $V (images ghcr.io/st3v3-b/bssg-panel-<name>:$V" "$W/rel.log"
check "daemon downloaded and verified" has "daemon of release $V downloaded, checksum OK" "$W/rel.log"
check "installed daemon is the release binary" cmp -s "$W/rel/usr/local/bin/panel-daemon" "$W/srv/v$V/panel-daemon-linux-$ARCH"
check "go not used" test ! -e "$W/go.log"
check "panel.env: PANEL_IMAGE_PREFIX/TAG" test "$(envv rel PANEL_IMAGE_PREFIX) $(envv rel PANEL_IMAGE_TAG)" = "ghcr.io/st3v3-b/bssg-panel- $V"
check "pull of the own images only" grep -q "docker compose ... pull panel phpmyadmin caddy$" "$W/rel.log"
check "up -d --no-build" grep -q "docker compose .* up -d --no-build$" "$W/rel.log"
check "no up --build" hasnt "up -d --build" "$W/rel.log"
check "compose config OK with the release images" has "docker compose config: OK" "$W/rel.log"
check "summary names the images" has "images:  prebuilt ghcr.io/st3v3-b/bssg-panel-<name>:$V" "$W/rel.log"
imgs="$(PANEL_ENV_FILE="$W/rel/etc/panel/panel.env" docker compose --env-file "$W/rel/etc/panel/panel.env" -f "$REPO/deploy/docker-compose.yml" --profile mail config --images 2>/dev/null | sort | tr '\n' ' ')"
for n in web phpmyadmin caddy postfix dovecot rspamd unbound; do
  [[ " $imgs " == *" ghcr.io/st3v3-b/bssg-panel-$n:$V "* ]] || bad "compose image of $n with the release env (got: $imgs)"
done
ok "compose resolves all seven images to ghcr.io/st3v3-b/bssg-panel-<name>:$V"
cp "$W/rel/etc/panel/panel.env" "$W/rel.env.1"
inst rel "${PANEL_VARS[@]}"
check "second run: panel.env unchanged" cmp -s <(grep -v '^# /etc/panel' "$W/rel/etc/panel/panel.env") <(grep -v '^# /etc/panel' "$W/rel.env.1")

echo "== checksum mismatch -> daemon built locally"
inst sum "${PANEL_VARS[@]}" PANEL_RELEASE_BASE_URL="$BASE/mismatch"
check "missing SHA256SUMS -> fallback" has "could not download $BASE/mismatch/v$V/SHA256SUMS; building the daemon instead" "$W/sum.log"
# Same version tag, but a server whose SHA256SUMS does not match: serve v$V from the bad directory.
mkdir -p "$W/srv/bad"; cp -a "$W/srv/v0.0.1" "$W/srv/bad/v$V"
inst sum2 "${PANEL_VARS[@]}" PANEL_RELEASE_BASE_URL="$BASE/bad"
check "mismatch reported" has "checksum mismatch for panel-daemon-linux-$ARCH" "$W/sum2.log"
check "mismatch -> says it builds instead" has "building the daemon instead" "$W/sum2.log"
check "mismatch -> go build ran" test -s "$W/go.log"
check "mismatch -> locally built binary installed" grep -q built-locally "$W/sum2/usr/local/bin/panel-daemon"
check "mismatch -> images still prebuilt" grep -q "up -d --no-build$" "$W/sum2.log"
inst sum3 "${PANEL_VARS[@]}" PANEL_RELEASE_BASE_URL="http://127.0.0.1:1"
check "release server unreachable -> fallback" has "could not download http://127.0.0.1:1/v$V/SHA256SUMS" "$W/sum3.log"

echo "== pull fails -> images built locally"
inst pull "${PANEL_VARS[@]}" PANEL_TEST_PULL_FAIL=1
check "warning" has "could not pull the prebuilt images ghcr.io/st3v3-b/bssg-panel-\*:$V" "$W/pull.log"
check "up -d --build" grep -q "docker compose .* up -d --build$" "$W/pull.log"
check "panel.env back to local images" test -z "$(envv pull PANEL_IMAGE_PREFIX)$(envv pull PANEL_IMAGE_TAG)"
check "daemon still from the release" has "checksum OK" "$W/pull.log"

echo "== PANEL_PREBUILT=0"
inst off "${PANEL_VARS[@]}" PANEL_PREBUILT=0
check "route build (PANEL_PREBUILT=0)" has "route: build locally (PANEL_PREBUILT=0)" "$W/off.log"
check "go build" test -s "$W/go.log"
check "up -d --build" grep -q "up -d --build$" "$W/off.log"
check "no download" hasnt "downloading daemon" "$W/off.log"
check "PANEL_PREBUILT=0 saved, image vars empty" test "$(envv off PANEL_PREBUILT):$(envv off PANEL_IMAGE_PREFIX)" = "0:"
inst off "${PANEL_VARS[@]}"
check "second run without the variable: still build (from panel.env)" has "route: build locally (PANEL_PREBUILT=0)" "$W/off.log"
inst badpre "${PANEL_VARS[@]}" PANEL_PREBUILT=yes
check "invalid PANEL_PREBUILT rejected" has "PANEL_PREBUILT:" "$W/badpre.log"

echo "== own registry"
inst reg "${PANEL_VARS[@]}" PANEL_IMAGE_REGISTRY=registry.panel.test:5000/acme
check "prefix from PANEL_IMAGE_REGISTRY" test "$(envv reg PANEL_IMAGE_PREFIX)" = "registry.panel.test:5000/acme/bssg-panel-"
inst badreg "${PANEL_VARS[@]}" PANEL_IMAGE_REGISTRY='Bad Registry'
check "invalid registry rejected" has "PANEL_IMAGE_REGISTRY:" "$W/badreg.log"

echo "== mail profile: mail images pulled too"
inst mail "${PANEL_VARS[@]}" MAIL_HOSTNAME=mail.panel.test COMPOSE_PROFILES=mail
check "pull includes the mail images" grep -q "pull panel phpmyadmin caddy postfix dovecot rspamd unbound$" "$W/mail.log"

echo "== --daemon-bin wins over the download"
printf '#!/bin/sh\necho own\n' > "$W/own-daemon"; chmod +x "$W/own-daemon"
inst own "${PANEL_VARS[@]}" -- --daemon-bin "$W/own-daemon"
check "own binary installed" cmp -s "$W/own/usr/local/bin/panel-daemon" "$W/own-daemon"
check "no download" hasnt "downloading daemon" "$W/own.log"

echo "== remote node (--node-only)"
inst node "${NODE_VARS[@]}" -- --node-only
check "node: route prebuilt" has "route: prebuilt release $V" "$W/node.log"
check "node: daemon from the release" cmp -s "$W/node/usr/local/bin/panel-daemon" "$W/srv/v$V/panel-daemon-linux-$ARCH"
check "node: only caddy pulled" grep -q "pull caddy$" "$W/node.log"
check "node: up -d --no-build" grep -q "docker-compose.node.yml up -d --no-build$" "$W/node.log"
check "node: image vars in panel.env" test "$(envv node PANEL_IMAGE_TAG)" = "$V"
inst noderelay "${NODE_VARS[@]}" HTTP_MODE=relay -- --node-only
check "node relay: nothing of ours to pull" hasnt "\.\.\. pull " "$W/noderelay.log"
inst nodesum "${NODE_VARS[@]}" PANEL_RELEASE_BASE_URL="$BASE/bad" -- --node-only
check "node: checksum mismatch -> go build" test -s "$W/go.log"
inst nodeoff "${NODE_VARS[@]}" PANEL_PREBUILT=0 -- --node-only
check "node: PANEL_PREBUILT=0 -> up --build" grep -q "docker-compose.node.yml up -d --build$" "$W/nodeoff.log"

echo "== development checkouts: build locally, exactly as before"
echo change >> "$REPO/deploy/README.md"
inst dirty "${PANEL_VARS[@]}"
check "local changes -> build" has "route: build locally (the checkout has local changes)" "$W/dirty.log"
check "local changes -> up --build, no download" test "$(grep -c 'up -d --build$' "$W/dirty.log"):$(grep -c 'downloading daemon' "$W/dirty.log")" = "1:0"
git -C "$REPO" commit -q -am "after the release"
inst dev "${PANEL_VARS[@]}"
check "commit after the tag -> build" grep -q "route: build locally (HEAD [0-9a-f]\{8\} is not release v$V" "$W/dev.log"
check "dev: image vars empty" test -z "$(envv dev PANEL_IMAGE_PREFIX)$(envv dev PANEL_IMAGE_TAG)"
check "dev: go build" test -s "$W/go.log"
git -C "$REPO" tag -d "v$V" >/dev/null
git -C "$REPO" reset -q --hard HEAD~1
inst notag "${PANEL_VARS[@]}"
check "no tag -> build" has "route: build locally (no tag v$V (not a release))" "$W/notag.log"
# Annotated tag counts too.
git -C "$REPO" tag -a -m "release" "v$V"
inst annotated "${PANEL_VARS[@]}"
check "annotated tag -> prebuilt" has "route: prebuilt release $V" "$W/annotated.log"
# Tag only on origin (not fetched): found with ls-remote.
git -C "$REPO" tag -d "v$V" >/dev/null
git init -q --bare "$W/origin.git"
git -C "$REPO" remote add origin "$W/origin.git"
git -C "$REPO" push -q origin HEAD:main
git -C "$W/origin.git" tag "v$V" "$(git -C "$REPO" rev-parse HEAD)"
inst remote "${PANEL_VARS[@]}"
check "tag only on origin -> prebuilt" has "route: prebuilt release $V" "$W/remote.log"

echo "== mail.sh with release images"
ME="$W/mail.env"
cp "$W/rel/etc/panel/panel.env" "$ME"; sed -i 's/^MAIL_HOSTNAME=.*/MAIL_HOSTNAME=mail.panel.test/' "$ME"
mkdir -p "$W/stub-ok" "$W/stub-fail"
printf '#!/bin/sh\necho "docker $*" >> "%s"\n' "$W/mail-ok.log" > "$W/stub-ok/docker"
printf '#!/bin/sh\necho "docker $*" >> "%s"\ncase "$*" in *" pull "*) exit 1 ;; esac\n' "$W/mail-fail.log" > "$W/stub-fail/docker"
chmod +x "$W/stub-ok/docker" "$W/stub-fail/docker"
PATH="$W/stub-ok:$PATH" PANEL_ENV_FILE="$ME" bash "$REPO/deploy/mail.sh" enable >/dev/null 2>&1
check "mail.sh: pull + up --no-build" test "$(grep -c 'pull --quiet postfix dovecot rspamd unbound$' "$W/mail-ok.log"):$(grep -c 'up -d --no-build --no-deps mail-redis' "$W/mail-ok.log")" = "1:1"
PATH="$W/stub-fail:$PATH" PANEL_ENV_FILE="$ME" bash "$REPO/deploy/mail.sh" enable >/dev/null 2>&1
check "mail.sh: pull fails -> up --build" grep -q 'up -d --build --no-deps mail-redis' "$W/mail-fail.log"

echo "== join.sh: prebuilt Caddy from release.env of the panel"
JR="$W/join"; mkdir -p "$JR/etc/panel" "$JR/opt/panel-node"
printf '# managed by the panel join script (test)\nPANEL_URL=https://panel.test\nCADDY_ADMIN_URL=unix:///run/panel/caddy-admin.sock\nHTTP_MODE=relay\n' > "$JR/etc/panel/panel.env"
echo "PANEL_RELEASE=$V" > "$JR/opt/panel-node/release.env"
bash "$REPO/deploy/join/join.sh" --dry-run --root "$JR" --http-mode direct > "$W/join.log" 2>&1
check "join: pull caddy + up --no-build" test "$(grep -c "pull caddy (ghcr.io/st3v3-b/bssg-panel-caddy:$V)" "$W/join.log"):$(grep -c 'COMPOSE_PROFILES=caddy docker compose .* up -d --no-build$' "$W/join.log")" = "1:1"
check "join: image vars in panel.env" grep -qx "PANEL_IMAGE_TAG=$V" "$JR/etc/panel/panel.env"
PANEL_PREBUILT=0 bash "$REPO/deploy/join/join.sh" --dry-run --root "$JR" --http-mode direct > "$W/join2.log" 2>&1
check "join: PANEL_PREBUILT=0 -> up --build" grep -q 'COMPOSE_PROFILES=caddy docker compose .* up -d --build$' "$W/join2.log"
check "join: PANEL_PREBUILT=0 -> image vars gone" test "$(grep -c '^PANEL_IMAGE_TAG=' "$JR/etc/panel/panel.env")" = 0
rm "$JR/opt/panel-node/release.env"
bash "$REPO/deploy/join/join.sh" --dry-run --root "$JR" --http-mode direct > "$W/join3.log" 2>&1
check "join: panel without release.env -> up --build" grep -q 'up -d --build$' "$W/join3.log"

echo
if [ "$FAILS" = 0 ]; then echo "test-prebuilt: all green"; else echo "test-prebuilt: $FAILS failure(s)"; exit 1; fi
