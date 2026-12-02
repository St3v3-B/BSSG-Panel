#!/usr/bin/env bash
# Tests for the prebuilt route of deploy/install.sh (release images + daemon binary) and its fallbacks, in a temporary
# git repo (copy of deploy/ + VERSION.md, tagged as a release) with a fake release server on 127.0.0.1 (python
# http.server) and a fake `go`. Only --dry-run: touches nothing on the system, pulls nothing (docker compose config only).
# Signatures: the real cosign of the version pinned in install.sh (downloaded once, checked against the pinned checksum,
# cached in ~/.cache/panel-test) with a test key pair instead of keyless (PANEL_VERIFY_TEST_KEY): good, tampered,
# missing, wrong key, signed checksum mismatch, image digests, and the pinned cosign download itself. Without network
# (no cosign) those checks are skipped and the rest runs with PANEL_VERIFY=off.
#
#   deploy/test-prebuilt.sh     (also from deploy/test.sh and `make check`)
set -uo pipefail
SRC="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
W="$(mktemp -d -t panel-prebuilt-test-XXXXXX)"
SRV_PID=""
cleanup() { [ -n "$SRV_PID" ] && kill "$SRV_PID" 2>/dev/null; if [ "${KEEP_WORK:-0}" = 1 ]; then echo "work dir kept: $W"; else rm -rf "$W"; fi; }
trap cleanup EXIT
# No network check for the harbor-panel organisation (deploy/rebrand-migrate.sh): tests choose it themselves.
export PANEL_REBRAND_ORG_REACHABLE=0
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
# curl of install.sh: everything over IPv4 (-4). The wrapper notes every call without it in $W/curl.bad and refuses it.
REAL_CURL="$(command -v curl)"
cat > "$W/bin/curl" <<EOF
#!/bin/sh
if [ "\${CURL_MUST_V4:-0}" = 1 ]; then
  case " \$* " in *" -4 "*) ;; *) echo "curl \$*" >> "$W/curl.bad"; exit 7 ;; esac
fi
exec "$REAL_CURL" "\$@"
EOF
chmod +x "$W/bin/curl"
# Fake docker for the pull tests (PANEL_TEST_PULL=1): "compose ... pull --quiet <svc>" fails as FAKE_PULL_<SVC> says
# (reset-once: connection reset over IPv6 on the first pull, missing: manifest unknown, reset-always), image inspect
# answers with a size; everything else goes to the real docker (compose config).
REAL_DOCKER="$(command -v docker)"
mkdir -p "$W/fakedocker"
cat > "$W/fakedocker/docker" <<EOF
#!/usr/bin/env bash
case " \$* " in
  *" pull --quiet "*)
    svc="\${*: -1}"; echo "pull \$svc" >> "$W/pulls.log"
    var="FAKE_PULL_\${svc^^}"; mode="\${!var:-ok}"; n=\$(grep -c "^pull \$svc\$" "$W/pulls.log")
    err='failed to copy: read tcp [2a02:db8::5]:59826->[2606:50c0:8000::154]:443: read: connection reset by peer'
    case "\$mode" in
      reset-once) [ "\$n" -gt 1 ] || { echo "\$err" >&2; exit 1; } ;;
      reset-always) echo "\$err" >&2; exit 1 ;;
      missing) echo "Error response from daemon: manifest unknown" >&2; exit 1 ;;
    esac
    exit 0 ;;
  " image inspect "*) [ "\$3" = -f ] && echo 123456789; exit 0 ;;
esac
exec "$REAL_DOCKER" "\$@"
EOF
chmod +x "$W/fakedocker/docker"
export PATH="$W/bin:$PATH"
export HARBOR_NET4=1 HARBOR_NET_WHY=

# cosign of the pinned version (same checksum as install.sh), for signing the fake releases and as PANEL_COSIGN.
case "$(uname -m)" in aarch64|arm64) ARCH=arm64 ;; *) ARCH=amd64 ;; esac
CV="$(sed -n 's/^COSIGN_VERSION=//p' "$SRC/deploy/lib/release-verify.sh")"
CSUM="$(sed -n "s/^COSIGN_SHA256_${ARCH^^}=//p" "$SRC/deploy/lib/release-verify.sh")"
CACHE="${XDG_CACHE_HOME:-$HOME/.cache}/panel-test"
COSIGN="$CACHE/cosign-$CV-$ARCH"
if ! { [ -f "$COSIGN" ] && [ "$(sha256sum "$COSIGN" | awk '{print $1}')" = "$CSUM" ]; }; then
  mkdir -p "$CACHE"
  curl -fsSL -m 300 -o "$COSIGN.tmp" "https://github.com/sigstore/cosign/releases/download/$CV/cosign-linux-$ARCH" 2>/dev/null \
    && [ "$(sha256sum "$COSIGN.tmp" | awk '{print $1}')" = "$CSUM" ] && chmod 755 "$COSIGN.tmp" && mv -f "$COSIGN.tmp" "$COSIGN"
  rm -f "$COSIGN.tmp"
fi
SIGN=0; [ -x "$COSIGN" ] && SIGN=1
[ "$SIGN" = 1 ] || echo "  SKIP cosign $CV not available (no network?): signature checks skipped, PANEL_VERIFY=off"
export COSIGN_PASSWORD="" HOME_COSIGN="$W/cosign-home"
mkdir -p "$HOME_COSIGN"
cs() { HOME="$HOME_COSIGN" "$COSIGN" "$@"; }
if [ "$SIGN" = 1 ]; then
  (cd "$W" && cs generate-key-pair --output-key-prefix test >/dev/null 2>&1 && cs generate-key-pair --output-key-prefix other >/dev/null 2>&1) \
    || { echo "  FAIL cosign generate-key-pair" >&2; exit 1; }
fi
sign() { # sign <dir> [key prefix]: SHA256SUMS.sigstore.json for <dir>/SHA256SUMS
  [ "$SIGN" = 1 ] || return 0
  cs sign-blob --key "$W/${2:-test}.key" --use-signing-config=false --tlog-upload=false --yes \
    --bundle "$1/SHA256SUMS.sigstore.json" "$1/SHA256SUMS" >/dev/null 2>&1 || { echo "  FAIL cosign sign-blob $1" >&2; exit 1; }
}
digest() { printf 'sha256:%s' "$(printf '%s' "$1" | sha256sum | awk '{print $1}')"; }
IMGS=(web phpmyadmin caddy postfix dovecot rspamd unbound radicale)

# Fake release server: v$V/panel-daemon-linux-{amd64,arm64} + IMAGES + SHA256SUMS + SHA256SUMS.sigstore.json (test key);
# v0.0.1 has a wrong (but signed) checksum.
mkdir -p "$W/srv/v$V" "$W/srv/v0.0.1"
for a in amd64 arm64; do printf '#!/bin/sh\necho release-%s\n' "$a" > "$W/srv/v$V/panel-daemon-linux-$a"; done
for n in "${IMGS[@]}"; do printf '%s ghcr.io/harbor-panel/harbor-panel-%s@%s\n' "$n" "$n" "$(digest "$n")"; done > "$W/srv/v$V/IMAGES"
(cd "$W/srv/v$V" && sha256sum panel-daemon-linux-amd64 panel-daemon-linux-arm64 IMAGES > SHA256SUMS)
sign "$W/srv/v$V"
cp "$W/srv/v$V/panel-daemon-linux-"* "$W/srv/v$V/IMAGES" "$W/srv/v0.0.1/"
{ printf '%064d  panel-daemon-linux-amd64\n' 0; printf '%064d  panel-daemon-linux-arm64\n' 0; grep ' IMAGES$' "$W/srv/v$V/SHA256SUMS"; } > "$W/srv/v0.0.1/SHA256SUMS"
sign "$W/srv/v0.0.1"
# Variants of v$V, each under its own base: tampered (SHA256SUMS changed after signing), unsigned (no bundle), signed with
# another key, IMAGES changed (no longer matches SHA256SUMS).
variant() { mkdir -p "$W/srv/$1"; cp -a "$W/srv/v$V" "$W/srv/$1/v$V"; }
variant tampered; printf '%064d  extra\n' 1 >> "$W/srv/tampered/v$V/SHA256SUMS"
variant unsigned; rm -f "$W/srv/unsigned/v$V/SHA256SUMS.sigstore.json"
variant otherkey; sign "$W/srv/otherkey/v$V" other
variant images; echo "web ghcr.io/harbor-panel/harbor-panel-web@$(digest evil)" > "$W/srv/images/v$V/IMAGES"
# The pinned cosign from the fake server (download path of install.sh), and a corrupt copy.
if [ "$SIGN" = 1 ]; then
  mkdir -p "$W/srv/cosign/$CV" "$W/srv/cosign-bad/$CV"
  cp "$COSIGN" "$W/srv/cosign/$CV/cosign-linux-$ARCH"
  printf 'not cosign\n' > "$W/srv/cosign-bad/$CV/cosign-linux-$ARCH"
fi
PORT="$(python3 -c 'import socket;s=socket.socket();s.bind(("127.0.0.1",0));print(s.getsockname()[1])')"
python3 -I -m http.server "$PORT" --bind 127.0.0.1 --directory "$W/srv" >/dev/null 2>&1 &
SRV_PID=$!
for _ in $(seq 1 50); do curl -fs -o /dev/null "http://127.0.0.1:$PORT/v$V/SHA256SUMS" && break; sleep 0.1; done
BASE="http://127.0.0.1:$PORT"

if [ "$SIGN" = 1 ]; then SIGVARS=(PANEL_COSIGN="$COSIGN" PANEL_VERIFY_TEST_KEY="$W/test.pub" HOME="$HOME_COSIGN")
else SIGVARS=(PANEL_VERIFY=off); fi
PANEL_VARS=(PANEL_DOMAIN=panel.test NODE_DOMAIN=node1.test ACME_EMAIL=it@panel.test PANEL_RELEASE_BASE_URL="$BASE" "${SIGVARS[@]}")
NODE_VARS=(PANEL_URL=https://panel.test NODE_DOMAIN=node2.test NODE_TOKEN="$(printf 'a%.0s' {1..40})" ACME_EMAIL=it@panel.test PANEL_RELEASE_BASE_URL="$BASE" "${SIGVARS[@]}")
inst() { # inst <name> [VAR=value...] -- [install.sh args]: dry-run into $W/<name>, log in $W/<name>.log
  local name="$1"; shift
  local vars=()
  while [ $# -gt 0 ] && [ "$1" != -- ]; do vars+=("$1"); shift; done
  [ "${1:-}" = -- ] && shift
  rm -f "$W/go.log"
  env -u PANEL_PREBUILT -u PANEL_IMAGE_REGISTRY -u PANEL_VERIFY -u PANEL_COSIGN -u PANEL_COSIGN_BASE_URL -u PANEL_VERIFY_TEST_KEY \
    -u PANEL_TEST_IMAGE_DIGESTS CURL_MUST_V4=1 "${vars[@]}" bash "$INSTALL" --dry-run --non-interactive --root "$W/$name" "$@" > "$W/$name.log" 2>&1
}
envv() { sed -n "s/^$2=//p" "$W/$1/etc/panel/panel.env" | tail -1; }
sig() { [ "$SIGN" = 1 ] || { echo "  SKIP $1 (no cosign)"; return 1; }; }

echo "== release checkout: prebuilt images and daemon"
inst rel "${PANEL_VARS[@]}"; rc=$?
check "exit 0" test "$rc" = 0
check "route prebuilt" has "route: prebuilt release $V (images ghcr.io/harbor-panel/harbor-panel-<name>:$V" "$W/rel.log"
check "daemon downloaded and verified" has "daemon of release $V downloaded, checksum OK" "$W/rel.log"
check "installed daemon is the release binary" cmp -s "$W/rel/usr/local/bin/panel-daemon" "$W/srv/v$V/panel-daemon-linux-$ARCH"
check "go not used" test ! -e "$W/go.log"
check "panel.env: PANEL_IMAGE_PREFIX/TAG" test "$(envv rel PANEL_IMAGE_PREFIX) $(envv rel PANEL_IMAGE_TAG)" = "ghcr.io/harbor-panel/harbor-panel- $V"
check "pull of the own images only" grep -q "docker compose ... pull panel phpmyadmin caddy$" "$W/rel.log"
check "up -d --no-build" grep -q "docker compose .* up -d --no-build$" "$W/rel.log"
check "no up --build" hasnt "up -d --build" "$W/rel.log"
check "compose config OK with the release images" has "docker compose config: OK" "$W/rel.log"
check "summary names the images" grep -q "^| Images  *prebuilt ghcr.io/harbor-panel/harbor-panel-<name>:$V" "$W/rel.log"
if sig "signature checks of the release"; then
  check "verification defaults: daemon require, images warn" has "signature check (PANEL_VERIFY): daemon require, images warn" "$W/rel.log"
  check "signature of SHA256SUMS verified" has "signature of SHA256SUMS OK (test key)" "$W/rel.log"
  check "daemon: signed SHA256SUMS" has "checksum OK, SHA256SUMS signed by the release workflow" "$W/rel.log"
  check "images: IMAGES signed and complete" has "IMAGES of release $V signed and complete" "$W/rel.log"
  check "no warnings" hasnt "^warning:" "$W/rel.log"
fi
imgs="$(PANEL_ENV_FILE="$W/rel/etc/panel/panel.env" docker compose --env-file "$W/rel/etc/panel/panel.env" -f "$REPO/deploy/docker-compose.yml" --profile mail config --images 2>/dev/null | sort | tr '\n' ' ')"
for n in web phpmyadmin caddy postfix dovecot rspamd unbound; do
  [[ " $imgs " == *" ghcr.io/harbor-panel/harbor-panel-$n:$V "* ]] || bad "compose image of $n with the release env (got: $imgs)"
done
ok "compose resolves all seven images to ghcr.io/harbor-panel/harbor-panel-<name>:$V"
cp "$W/rel/etc/panel/panel.env" "$W/rel.env.1"
inst rel "${PANEL_VARS[@]}"
check "second run: panel.env unchanged" cmp -s <(grep -v '^# /etc/panel' "$W/rel/etc/panel/panel.env") <(grep -v '^# /etc/panel' "$W/rel.env.1")

echo "== release assets missing -> daemon built, images built (nothing to verify them with)"
inst sum "${PANEL_VARS[@]}" PANEL_RELEASE_BASE_URL="$BASE/mismatch"; rc=$?
check "missing SHA256SUMS: exit 0" test "$rc" = 0
check "missing SHA256SUMS -> fallback" has "could not download $BASE/mismatch/v$V/SHA256SUMS; building the daemon instead" "$W/sum.log"
check "missing SHA256SUMS -> images not used unverified (built)" grep -q "docker compose .* up -d --build$" "$W/sum.log"
check "missing SHA256SUMS -> says why" has "failed verification: could not download $BASE/mismatch/v$V/SHA256SUMS" "$W/sum.log"
inst sum3 "${PANEL_VARS[@]}" PANEL_RELEASE_BASE_URL="http://127.0.0.1:1"
check "release server unreachable -> fallback" has "could not download http://127.0.0.1:1/v$V/SHA256SUMS" "$W/sum3.log"

echo "== checksum mismatch (signed SHA256SUMS): require stops, warn builds, off builds"
# Same version tag, but a server whose SHA256SUMS does not match: serve v$V from the bad directory.
mkdir -p "$W/srv/bad"; cp -a "$W/srv/v0.0.1" "$W/srv/bad/v$V"
inst sum2 "${PANEL_VARS[@]}" PANEL_RELEASE_BASE_URL="$BASE/bad"; rc=$?
check "mismatch reported" has "checksum mismatch for panel-daemon-linux-$ARCH" "$W/sum2.log"
if [ "$SIGN" = 1 ]; then
  check "mismatch, require (default) -> exit 1" test "$rc" = 1
  check "mismatch, require -> refuses with a reason" has "error: the daemon of release $V failed verification: checksum mismatch" "$W/sum2.log"
  check "mismatch, require -> no daemon installed" test ! -e "$W/sum2/usr/local/bin/panel-daemon"
  check "mismatch, require -> nothing started" hasnt "up -d" "$W/sum2.log"
fi
inst sum4 "${PANEL_VARS[@]}" PANEL_RELEASE_BASE_URL="$BASE/bad" PANEL_VERIFY=warn; rc=$?
check "mismatch, warn -> exit 0" test "$rc" = 0
check "mismatch, warn -> says it builds instead" has "NOT using it (PANEL_VERIFY=warn); building the daemon from this checkout instead" "$W/sum4.log"
check "mismatch, warn -> go build ran" test -s "$W/go.log"
check "mismatch, warn -> locally built binary installed" grep -q built-locally "$W/sum4/usr/local/bin/panel-daemon"
check "mismatch, warn -> images still prebuilt (IMAGES is fine)" grep -q "up -d --no-build$" "$W/sum4.log"
inst sum5 "${PANEL_VARS[@]}" PANEL_RELEASE_BASE_URL="$BASE/bad" PANEL_VERIFY=off; rc=$?
check "mismatch, off -> exit 0 and built" test "$rc:$(grep -c built-locally "$W/sum5/usr/local/bin/panel-daemon")" = "0:1"

echo "== signatures: tampered, missing, wrong key"
if sig "signature failures"; then
  for c in tampered unsigned otherkey; do
    inst "$c" "${PANEL_VARS[@]}" PANEL_RELEASE_BASE_URL="$BASE/$c"; rc=$?
    check "$c, require (default) -> exit 1, no daemon" test "$rc:$(test -e "$W/$c/usr/local/bin/panel-daemon" && echo y)" = "1:"
    check "$c -> refuses with a reason" has "error: the daemon of release $V failed verification" "$W/$c.log"
    check "$c -> nothing started" hasnt "up -d" "$W/$c.log"
  done
  check "tampered -> invalid signature" has "the signature of SHA256SUMS of release v$V is not valid" "$W/tampered.log"
  check "unsigned -> missing signature" has "release v$V has no signature ($BASE/unsigned/v$V/SHA256SUMS.sigstore.json is missing)" "$W/unsigned.log"
  check "other key -> invalid signature" has "the signature of SHA256SUMS of release v$V is not valid" "$W/otherkey.log"
  inst tamperedw "${PANEL_VARS[@]}" PANEL_RELEASE_BASE_URL="$BASE/tampered" PANEL_VERIFY=warn; rc=$?
  check "tampered, warn -> exit 0" test "$rc" = 0
  check "tampered, warn -> daemon built locally" grep -q built-locally "$W/tamperedw/usr/local/bin/panel-daemon"
  check "tampered, warn -> images built locally" grep -q "docker compose .* up -d --build$" "$W/tamperedw.log"
  check "tampered, warn -> images warning" has "failed verification: the signature of SHA256SUMS of release v$V is not valid" "$W/tamperedw.log"
  check "tampered, warn -> panel.env back to local images" test -z "$(envv tamperedw PANEL_IMAGE_PREFIX)$(envv tamperedw PANEL_IMAGE_TAG)"
  inst tamperedo "${PANEL_VARS[@]}" PANEL_RELEASE_BASE_URL="$BASE/tampered" PANEL_VERIFY=off; rc=$?
  check "tampered, off -> release daemon used (checksum only)" cmp -s "$W/tamperedo/usr/local/bin/panel-daemon" "$W/srv/v$V/panel-daemon-linux-$ARCH"
  check "tampered, off -> warns that nothing was verified" has "image signatures not checked (PANEL_VERIFY=off)" "$W/tamperedo.log"
  check "tampered, off -> images prebuilt" grep -q "up -d --no-build$" "$W/tamperedo.log"
  check "PANEL_VERIFY saved in panel.env" test "$(envv tamperedo PANEL_VERIFY)" = off
  inst unsignedi "${PANEL_VARS[@]}" PANEL_RELEASE_BASE_URL="$BASE/unsigned" PANEL_VERIFY=require -- --no-start; rc=$?
  check "unsigned, --no-start: still refuses the daemon" test "$rc" = 1
fi
inst badverify "${PANEL_VARS[@]}" PANEL_VERIFY=maybe
check "invalid PANEL_VERIFY rejected" has "PANEL_VERIFY:" "$W/badverify.log"

echo "== image digests against the signed IMAGES"
if sig "image digests"; then
  for n in "${IMGS[@]}"; do echo "$n $(digest "$n")"; done > "$W/digests.good"
  sed "s/^caddy .*/caddy $(digest evil)/" "$W/digests.good" > "$W/digests.bad"
  inst dig "${PANEL_VARS[@]}" PANEL_TEST_IMAGE_DIGESTS="$W/digests.good"; rc=$?
  check "matching digests -> exit 0, --no-build" test "$rc:$(grep -c 'up -d --no-build$' "$W/dig.log")" = "0:1"
  check "matching digests -> reported" has "images of release $V match the signed IMAGES (digest)" "$W/dig.log"
  inst digbad "${PANEL_VARS[@]}" PANEL_TEST_IMAGE_DIGESTS="$W/digests.bad"; rc=$?
  check "other digest, warn (default) -> exit 0, built locally" test "$rc:$(grep -c 'up -d --build$' "$W/digbad.log")" = "0:1"
  check "other digest -> names the image" has "image ghcr.io/harbor-panel/harbor-panel-caddy:$V has digest $(digest evil), the release signed $(digest caddy)" "$W/digbad.log"
  check "other digest -> daemon still from the release" cmp -s "$W/digbad/usr/local/bin/panel-daemon" "$W/srv/v$V/panel-daemon-linux-$ARCH"
  inst digreq "${PANEL_VARS[@]}" PANEL_TEST_IMAGE_DIGESTS="$W/digests.bad" PANEL_VERIFY=require; rc=$?
  check "other digest, require -> exit 1, not started" test "$rc:$(grep -c 'docker-compose.yml up -d' "$W/digreq.log")" = "1:0"
  check "other digest, require -> error" has "error: the prebuilt images of release $V failed verification" "$W/digreq.log"
  grep -v '^postfix ' "$W/digests.good" > "$W/digests.nomail"
  inst digmail "${PANEL_VARS[@]}" PANEL_TEST_IMAGE_DIGESTS="$W/digests.nomail" MAIL_HOSTNAME=mail.panel.test COMPOSE_PROFILES=mail
  check "mail profile: the mail images are checked too" has "image ghcr.io/harbor-panel/harbor-panel-postfix:$V has digest unknown" "$W/digmail.log"
  inst imgs "${PANEL_VARS[@]}" PANEL_RELEASE_BASE_URL="$BASE/images"
  check "IMAGES not matching SHA256SUMS -> images built" test "$(grep -c "IMAGES of release v$V does not match SHA256SUMS" "$W/imgs.log"):$(grep -c 'up -d --build$' "$W/imgs.log")" = "1:1"
  check "IMAGES not matching SHA256SUMS -> daemon still fine" has "checksum OK, SHA256SUMS signed" "$W/imgs.log"
fi

echo "== cosign: pinned version, downloaded and checked"
if sig "cosign download"; then
  inst cos "${PANEL_VARS[@]}" PANEL_COSIGN= PANEL_COSIGN_BASE_URL="$BASE/cosign"; rc=$?
  check "download: exit 0, signature OK" test "$rc:$(grep -c 'signature of SHA256SUMS OK' "$W/cos.log")" = "0:1"
  check "download: announced with version" has "downloading cosign $CV ($BASE/cosign, pinned checksum)" "$W/cos.log"
  check "download: cached in DATA_DIR/tools" cmp -s "$W/cos/var/lib/panel/tools/cosign-$CV" "$COSIGN"
  inst cos "${PANEL_VARS[@]}" PANEL_COSIGN= PANEL_COSIGN_BASE_URL="http://127.0.0.1:1"; rc=$?
  check "second run: cached copy, no download" test "$rc:$(grep -c 'downloading cosign' "$W/cos.log")" = "0:0"
  inst cosbad "${PANEL_VARS[@]}" PANEL_COSIGN= PANEL_COSIGN_BASE_URL="$BASE/cosign-bad"; rc=$?
  check "corrupt cosign -> refused (checksum), daemon not used" test "$rc" = 1
  check "corrupt cosign -> reason" has "cannot check the signature: checksum mismatch for cosign $CV" "$W/cosbad.log"
  check "corrupt cosign -> not kept" test ! -e "$W/cosbad/var/lib/panel/tools/cosign-$CV"
fi

echo "== pull fails -> images built locally"
inst pull "${PANEL_VARS[@]}" PANEL_TEST_PULL_FAIL=1
check "warning" has "could not pull the prebuilt images ghcr.io/harbor-panel/harbor-panel-\*:$V" "$W/pull.log"
check "up -d --build" grep -q "docker compose .* up -d --build$" "$W/pull.log"
check "panel.env back to local images" test -z "$(envv pull PANEL_IMAGE_PREFIX)$(envv pull PANEL_IMAGE_TAG)"
check "daemon still from the release" has "checksum OK" "$W/pull.log"

echo "== pulls with retries, and a local build only for the image that cannot be pulled (fake docker)"
PULLVARS=("${PANEL_VARS[@]}" PATH="$W/fakedocker:$PATH" PANEL_TEST_PULL=1 HARBOR_PULL_BACKOFF="0 0 0" HARBOR_IP_CMD=true)
: > "$W/pulls.log"
inst pullreset "${PULLVARS[@]}" FAKE_PULL_PHPMYADMIN=reset-once; rc=$?
check "connection reset once: exit 0, retried and pulled" \
  test "$rc:$(grep -c '^pull phpmyadmin$' "$W/pulls.log")" = "0:2" -a -n "$(grep 'retry harbor-panel-phpmyadmin: network error, retrying (1/3)' "$W/pullreset.log")"
check "connection reset once: the size per image, nothing built, up --no-build" \
  bash -c "grep -q '^  ok harbor-panel-web:$V - 123 MB - ' '$W/pullreset.log' && ! grep -q 'build ' '$W/pullreset.log' && grep -q 'up -d --no-build$' '$W/pullreset.log'"
check "connection reset once: panel.env keeps the release images" test "$(envv pullreset PANEL_IMAGE_TAG)" = "$V"
: > "$W/pulls.log"
if [ "$SIGN" = 1 ]; then
  for n in "${IMGS[@]}"; do echo "$n $(digest "$n")"; done > "$W/digests.good"
  sed "s/^caddy .*/caddy $(digest evil)/" "$W/digests.good" > "$W/digests.bad"
  DIG=(PANEL_TEST_IMAGE_DIGESTS="$W/digests.bad")
else DIG=(); fi
inst pullmiss "${PULLVARS[@]}" FAKE_PULL_CADDY=missing "${DIG[@]}"; rc=$?
check "caddy not published: only caddy is built, the others are pulled" \
  bash -c "[ $rc = 0 ] && grep -q '^\[dry-run\] docker compose ... build caddy (pull failed: not published for this release)$' '$W/pullmiss.log' \
    && ! grep -q 'build panel\|build phpmyadmin' '$W/pullmiss.log' && [ \"\$(grep -c '^pull caddy$' '$W/pulls.log')\" = 1 ]"
check "caddy not published: a clear reason, panel.env keeps the release images, up --no-build" \
  bash -c "grep -q 'warning: could not pull caddy (not published for this release): building only that locally; the other images of release $V are used' '$W/pullmiss.log' \
    && [ \"$(envv pullmiss PANEL_IMAGE_TAG)\" = '$V' ] && grep -q 'up -d --no-build$' '$W/pullmiss.log'"
check "caddy not published: summary marks it built locally" \
  bash -c "grep -q '^| Images  *prebuilt .*(built' '$W/pullmiss.log' && grep -q 'locally: caddy) *|$' '$W/pullmiss.log'"
if sig "digest check with an image built locally"; then
  # digests.bad has a wrong digest only for caddy: built locally, so not compared; the pulled ones match.
  check "digest check: pulled images checked, the locally built one skipped and named" \
    has "images of release $V match the signed IMAGES (digest); built locally (not checked): caddy" "$W/pullmiss.log"
fi
inst pullv6 "${PULLVARS[@]}" FAKE_PULL_PHPMYADMIN=reset-always PANEL_TEST_V4_REACH=1; rc=$?
check "always reset over IPv6 while IPv4 reaches the registry: built locally, the IPv6 tip" \
  bash -c "[ $rc = 0 ] && grep -q 'retrying (3/3)' '$W/pullv6.log' && grep -q 'every pull of harbor-panel-phpmyadmin went over IPv6 (2606:50c0:8000::154) and failed, while IPv4 reaches ghcr.io' '$W/pullv6.log' \
    && grep -q 'build phpmyadmin (pull failed: network error)' '$W/pullv6.log'"
inst pullall "${PULLVARS[@]}" FAKE_PULL_PANEL=missing FAKE_PULL_PHPMYADMIN=missing FAKE_PULL_CADDY=missing; rc=$?
check "nothing could be pulled: everything built as before, with the reason" \
  bash -c "[ $rc = 0 ] && grep -q 'could not pull the prebuilt images ghcr.io/harbor-panel/harbor-panel-\*:$V (not published for this release): building them locally instead' '$W/pullall.log' && grep -q 'up -d --build$' '$W/pullall.log'"
check "every curl of install.sh went over IPv4 (-4)" test ! -e "$W/curl.bad"
[ ! -e "$W/curl.bad" ] || cat "$W/curl.bad" >&2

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
check "prefix from PANEL_IMAGE_REGISTRY" test "$(envv reg PANEL_IMAGE_PREFIX)" = "registry.panel.test:5000/acme/harbor-panel-"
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
inst nodesum "${NODE_VARS[@]}" PANEL_RELEASE_BASE_URL="$BASE/bad" PANEL_VERIFY=warn -- --node-only
check "node: checksum mismatch, warn -> go build" test -s "$W/go.log"
if sig "node signatures"; then
  check "node: signature verified" has "signature of SHA256SUMS OK (test key)" "$W/node.log"
  inst nodetamp "${NODE_VARS[@]}" PANEL_RELEASE_BASE_URL="$BASE/tampered" -- --node-only; rc=$?
  check "node: tampered -> refused" test "$rc:$(grep -c 'failed verification' "$W/nodetamp.log")" = "1:1"
  check "node: PANEL_VERIFY in panel.env" grep -q '^PANEL_VERIFY=$' "$W/node/etc/panel/panel.env"
fi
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
check "join: pull caddy + up --no-build" test "$(grep -c "pull caddy (ghcr.io/harbor-panel/harbor-panel-caddy:$V)" "$W/join.log"):$(grep -c 'COMPOSE_PROFILES=caddy docker compose .* up -d --no-build$' "$W/join.log")" = "1:1"
check "join: image vars in panel.env" grep -qx "PANEL_IMAGE_TAG=$V" "$JR/etc/panel/panel.env"
PANEL_PREBUILT=0 bash "$REPO/deploy/join/join.sh" --dry-run --root "$JR" --http-mode direct > "$W/join2.log" 2>&1
check "join: PANEL_PREBUILT=0 -> up --build" grep -q 'COMPOSE_PROFILES=caddy docker compose .* up -d --build$' "$W/join2.log"
check "join: PANEL_PREBUILT=0 -> image vars gone" test "$(grep -c '^PANEL_IMAGE_TAG=' "$JR/etc/panel/panel.env")" = 0
rm "$JR/opt/panel-node/release.env"
bash "$REPO/deploy/join/join.sh" --dry-run --root "$JR" --http-mode direct > "$W/join3.log" 2>&1
check "join: panel without release.env -> up --build" grep -q 'up -d --build$' "$W/join3.log"
# Node of 0.8.x (old image names) on a panel of a newer release: the next join run writes the new names.
echo "PANEL_RELEASE=$V" > "$JR/opt/panel-node/release.env"
sed -i '/^PANEL_IMAGE_/d; /^PANEL_PREBUILT=/d' "$JR/etc/panel/panel.env"
printf 'PANEL_IMAGE_PREFIX=ghcr.io/st3v3-b/bssg-panel-\nPANEL_IMAGE_TAG=0.8.0\n' >> "$JR/etc/panel/panel.env"
bash "$REPO/deploy/join/join.sh" --dry-run --root "$JR" --http-mode direct > "$W/join4.log" 2>&1
check "join: node of 0.8.x -> harbor-panel-caddy:$V" test "$(sed -n 's/^PANEL_IMAGE_PREFIX=//p' "$JR/etc/panel/panel.env")$(sed -n 's/^PANEL_IMAGE_TAG=//p' "$JR/etc/panel/panel.env")" = "ghcr.io/harbor-panel/harbor-panel-$V"
# Move to the harbor-panel organisation: the default registry follows the release (up to 0.9.1 st3v3-b), a mirror stays.
jreg() { # jreg <release> <registry in panel.env or ""> -> "<registry> <prefix>" after a join run
  echo "PANEL_RELEASE=$1" > "$JR/opt/panel-node/release.env"
  sed -i '/^PANEL_IMAGE_/d; /^PANEL_PREBUILT=/d' "$JR/etc/panel/panel.env"
  [ -z "$2" ] || echo "PANEL_IMAGE_REGISTRY=$2" >> "$JR/etc/panel/panel.env"
  bash "$REPO/deploy/join/join.sh" --dry-run --root "$JR" --http-mode direct > "$W/join5.log" 2>&1
  echo "$(sed -n 's/^PANEL_IMAGE_REGISTRY=//p' "$JR/etc/panel/panel.env") $(sed -n 's/^PANEL_IMAGE_PREFIX=//p' "$JR/etc/panel/panel.env")"
}
check "join: release 0.9.1, registry st3v3-b -> stays" test "$(jreg 0.9.1 ghcr.io/st3v3-b)" = "ghcr.io/st3v3-b ghcr.io/st3v3-b/harbor-panel-"
check "join: release 0.9.1, registry harbor-panel -> st3v3-b (images of 0.9.1 only exist there)" test "$(jreg 0.9.1 ghcr.io/harbor-panel)" = "ghcr.io/st3v3-b ghcr.io/st3v3-b/harbor-panel-"
check "join: release 0.9.1, no registry -> st3v3-b" test "$(jreg 0.9.1 "")" = "ghcr.io/st3v3-b ghcr.io/st3v3-b/harbor-panel-"
check "join: release 0.9.2, registry st3v3-b -> harbor-panel" test "$(jreg 0.9.2 ghcr.io/st3v3-b)" = "ghcr.io/harbor-panel ghcr.io/harbor-panel/harbor-panel-"
check "join: release 0.9.2, no registry -> harbor-panel" test "$(jreg 0.9.2 "")" = "ghcr.io/harbor-panel ghcr.io/harbor-panel/harbor-panel-"
check "join: own registry stays" test "$(jreg 0.9.2 registry.panel.test:5000/acme)" = "registry.panel.test:5000/acme registry.panel.test:5000/acme/harbor-panel-"

echo "== release 0.9.1 (last release from St3v3-B/Harbor-Panel): images from ghcr.io/st3v3-b"
R91="$W/repo091"; cp -a "$REPO" "$R91"; printf '# Version\n\n0.9.1\n' > "$R91/VERSION.md"
git -C "$R91" commit -q -am "release 0.9.1" && git -C "$R91" tag v0.9.1
cp -a "$W/srv/v$V" "$W/srv/v0.9.1"
for reg in "" ghcr.io/st3v3-b ghcr.io/harbor-panel; do
  INSTALL="$R91/deploy/install.sh" inst r91 "${PANEL_VARS[@]}" PANEL_VERIFY=off ${reg:+PANEL_IMAGE_REGISTRY=$reg}; rc=$?
  check "0.9.1, registry '${reg:-default}': prebuilt from ghcr.io/st3v3-b/harbor-panel-" test "$rc" = 0 -a -n "$(grep "route: prebuilt release 0.9.1 (images ghcr.io/st3v3-b/harbor-panel-<name>:0.9.1" "$W/r91.log")"
  check "0.9.1, registry '${reg:-default}': panel.env names st3v3-b" test "$(envv r91 PANEL_IMAGE_REGISTRY) $(envv r91 PANEL_IMAGE_PREFIX)" = "ghcr.io/st3v3-b ghcr.io/st3v3-b/harbor-panel-"
done
INSTALL="$R91/deploy/install.sh" inst r91own "${PANEL_VARS[@]}" PANEL_VERIFY=off PANEL_IMAGE_REGISTRY=registry.panel.test:5000/acme
check "0.9.1, own registry: stays" test "$(envv r91own PANEL_IMAGE_PREFIX)" = "registry.panel.test:5000/acme/harbor-panel-"
# Update 0.9.1 -> $V on an installation whose panel.env still has the 0.9.1 values: the organisation's names.
mkdir -p "$W/up92/etc/panel"; cp "$W/r91/etc/panel/panel.env" "$W/up92/etc/panel/panel.env"
inst up92 "${PANEL_VARS[@]}" PANEL_VERIFY=off; rc=$?
check "update from 0.9.1 to $V: registry and prefix -> ghcr.io/harbor-panel" test "$rc" = 0 -a "$(envv up92 PANEL_IMAGE_REGISTRY) $(envv up92 PANEL_IMAGE_PREFIX)" = "ghcr.io/harbor-panel ghcr.io/harbor-panel/harbor-panel-"
# Rollback from $V to 0.9.1 (with the install.sh of 0.9.1): back to st3v3-b, where those images are.
mkdir -p "$W/rb91/etc/panel"; cp "$W/up92/etc/panel/panel.env" "$W/rb91/etc/panel/panel.env"
INSTALL="$R91/deploy/install.sh" inst rb91 "${PANEL_VARS[@]}" PANEL_VERIFY=off; rc=$?
check "rollback to 0.9.1: registry and prefix -> ghcr.io/st3v3-b" test "$rc" = 0 -a "$(envv rb91 PANEL_IMAGE_REGISTRY) $(envv rb91 PANEL_IMAGE_PREFIX)" = "ghcr.io/st3v3-b ghcr.io/st3v3-b/harbor-panel-"

echo "== keyless signer identities (fake cosign): organisation always, St3v3-B/Harbor-Panel up to 0.9.1, BSSG-Panel up to 0.8.x"
# Fake cosign: verify-blob succeeds only for the identity in FAKE_SIGNER (with the GitHub issuer) and logs what it was asked.
cat > "$W/bin/fake-cosign" <<'FAKE'
#!/usr/bin/env bash
id="" iss=""
while [ $# -gt 0 ]; do
  case "$1" in --certificate-identity) id="$2" ;; --certificate-oidc-issuer) iss="$2" ;; esac
  shift
done
echo "$id" >> "$FAKE_COSIGN_LOG"
[ -n "$id" ] && [ "$id" = "$FAKE_SIGNER" ] && [ "$iss" = https://token.actions.githubusercontent.com ] && exit 0
echo "Error: none of the expected identities matched what was in the certificate"; exit 1
FAKE
chmod +x "$W/bin/fake-cosign"
touch "$W/srv/v$V/SHA256SUMS.sigstore.json" "$W/srv/v0.9.1/SHA256SUMS.sigstore.json"
ORG_ID=https://github.com/harbor-panel/Harbor-Panel/.github/workflows/release.yml@refs/heads/main
NEW_ID=https://github.com/St3v3-B/Harbor-Panel/.github/workflows/release.yml@refs/heads/main
OLD_ID=https://github.com/St3v3-B/BSSG-Panel/.github/workflows/release.yml@refs/heads/main
KL=(PANEL_DOMAIN=panel.test NODE_DOMAIN=node1.test ACME_EMAIL=it@panel.test PANEL_RELEASE_BASE_URL="$BASE" PANEL_COSIGN="$W/bin/fake-cosign" PANEL_VERIFY=require)
kl() { # kl <name> <signer> [install.sh path]: keyless dry-run with the fake cosign
  rm -f "$W/$1.ids"
  FAKE_SIGNER="$2" FAKE_COSIGN_LOG="$W/$1.ids" INSTALL="${3:-$INSTALL}" inst "$1" "${KL[@]}" FAKE_SIGNER="$2" FAKE_COSIGN_LOG="$W/$1.ids"
}
kl klorg "$ORG_ID"; rc=$?
check "release $V signed by harbor-panel/Harbor-Panel: accepted" test "$rc" = 0 -a -n "$(grep "signature of SHA256SUMS OK (keyless, $ORG_ID)" "$W/klorg.log")"
kl klnew "$NEW_ID"; rc=$?
check "release $V signed by St3v3-B/Harbor-Panel: refused (only up to 0.9.1)" test "$rc" != 0 -a -n "$(grep "is not valid" "$W/klnew.log")"
check "release $V: only the organisation's identity was tried" test "$(cat "$W/klnew.ids")" = "$ORG_ID"
kl klold "$OLD_ID"; rc=$?
check "release $V signed by BSSG-Panel: refused (old identity only up to 0.8.x)" test "$rc" != 0 -a -n "$(grep "is not valid" "$W/klold.log")"
kl klwf "https://github.com/harbor-panel/Harbor-Panel/.github/workflows/php-images.yml@refs/heads/main"; rc=$?
check "other workflow of the same repo: refused" test "$rc" != 0
kl klrepo "https://github.com/someone/Harbor-Panel/.github/workflows/release.yml@refs/heads/main"; rc=$?
check "same workflow in another repo: refused" test "$rc" != 0
kl klorg2 "https://github.com/harbor-panel-evil/Harbor-Panel/.github/workflows/release.yml@refs/heads/main"; rc=$?
check "same workflow in another organisation: refused" test "$rc" != 0
kl klorg3 "https://github.com/harbor-panel/Harbor-Panel-fork/.github/workflows/release.yml@refs/heads/main"; rc=$?
check "other repository of the organisation: refused" test "$rc" != 0
kl klref "https://github.com/harbor-panel/Harbor-Panel/.github/workflows/release.yml@refs/heads/dev"; rc=$?
check "other branch: refused" test "$rc" != 0
# Release 0.9.1 (built in St3v3-B/Harbor-Panel before the transfer): that identity and the organisation's, not BSSG-Panel.
kl kl91new "$NEW_ID" "$R91/deploy/install.sh"; rc=$?
check "release 0.9.1 signed by St3v3-B/Harbor-Panel: accepted" test "$rc" = 0 -a -n "$(grep "signature of SHA256SUMS OK (keyless, $NEW_ID)" "$W/kl91new.log")"
check "release 0.9.1: organisation tried first, then St3v3-B/Harbor-Panel" test "$(tr '\n' ' ' < "$W/kl91new.ids")" = "$ORG_ID $NEW_ID "
kl kl91org "$ORG_ID" "$R91/deploy/install.sh"; rc=$?
check "release 0.9.1 signed by the organisation (rebuilt after the transfer): accepted" test "$rc" = 0
kl kl91old "$OLD_ID" "$R91/deploy/install.sh"; rc=$?
check "release 0.9.1 signed by BSSG-Panel: refused" test "$rc" != 0
# A checkout of release 0.8.5 (from before the rename): the old identity is accepted there, the newer ones as well.
R8="$W/repo08"; cp -a "$REPO" "$R8"; printf '# Version\n\n0.8.5\n' > "$R8/VERSION.md"
git -C "$R8" commit -q -am "release 0.8.5" && git -C "$R8" tag v0.8.5
cp -a "$W/srv/v$V" "$W/srv/v0.8.5"
kl kl08old "$OLD_ID" "$R8/deploy/install.sh"; rc=$?
check "release 0.8.5 signed by BSSG-Panel: accepted" test "$rc" = 0 -a -n "$(grep "signature of SHA256SUMS OK (keyless, $OLD_ID)" "$W/kl08old.log")"
check "release 0.8.5: organisation, St3v3-B/Harbor-Panel, then BSSG-Panel" test "$(tr '\n' ' ' < "$W/kl08old.ids")" = "$ORG_ID $NEW_ID $OLD_ID "
kl kl08new "$NEW_ID" "$R8/deploy/install.sh"; rc=$?
check "release 0.8.5 signed by St3v3-B/Harbor-Panel: accepted" test "$rc" = 0

echo "== install.sh: git remote of a checkout from before the rename or the transfer (dry-run only prints)"
prev_origin="$(git -C "$REPO" config --get remote.origin.url || true)"
remote_dry() { # remote_dry <name> <old url> <organisation reachable 1|0> <expected new url>
  git -C "$REPO" remote remove origin 2>/dev/null
  git -C "$REPO" remote add origin "$2"
  # No network: the old GitHub URL leads to the local origin (as GitHub's redirect would); remote.origin.url stays literal.
  [ -z "$prev_origin" ] || git -C "$REPO" config "url.$prev_origin.insteadOf" "$2"
  inst "$1" "${PANEL_VARS[@]}" PANEL_REBRAND_ORG_REACHABLE="$3"; rc=$?
  check "$2 (organisation reachable: $3): exit 0 and says it would set $4" test "$rc" = 0 -a -n "$(grep "would set the git remote origin of $REPO to $4" "$W/$1.log")"
  check "$2: dry-run leaves the remote" test "$(git -C "$REPO" config --get remote.origin.url)" = "$2"
  git -C "$REPO" remote remove origin
  git -C "$REPO" config --unset-all "url.$prev_origin.insteadOf" 2>/dev/null
}
remote_dry remotedry https://github.com/St3v3-B/BSSG-Panel.git 1 https://github.com/harbor-panel/Harbor-Panel.git
remote_dry remotedry2 https://github.com/St3v3-B/Harbor-Panel.git 1 https://github.com/harbor-panel/Harbor-Panel.git
remote_dry remotedry3 https://github.com/St3v3-B/BSSG-Panel.git 0 https://github.com/St3v3-B/Harbor-Panel.git
git -C "$REPO" remote add origin https://github.com/St3v3-B/Harbor-Panel.git
inst remotedry4 "${PANEL_VARS[@]}" PANEL_REBRAND_ORG_REACHABLE=0
check "St3v3-B/Harbor-Panel while the organisation does not answer: left alone" hasnt "would set the git remote" "$W/remotedry4.log"
git -C "$REPO" remote remove origin
[ -z "$prev_origin" ] || git -C "$REPO" remote add origin "$prev_origin"

echo
if [ "$FAILS" = 0 ]; then echo "test-prebuilt: all green"; else echo "test-prebuilt: $FAILS failure(s)"; exit 1; fi
