#!/usr/bin/env bash
# Test of the Caddy security headers (global.d/headers/, security review finding 7).
#
# Starts the real base config (Caddyfile + mail site) in a caddy:2 container with `local_certs` on a free port on
# 127.0.0.1, with stub upstreams for panel:3000, phpmyadmin:80 and the daemon socket, and checks the headers that
# reach the client: defaults only where the upstream sets nothing, phpMyAdmin frameable by the panel only, no
# Server header, customer sites (dynamic routes) untouched. Also validates the other Caddyfiles, with and without
# the header snippets (older installations whose mount lacks global.d/headers/ must keep working).
#
# Docker objects get panel.test=true + panel.instance=web-headers-<pid> and are removed on both labels.
# Uses only .test domains, a temporary directory, and never /run/panel or the real Caddy.
#
#   bash deploy/caddy/test-headers.sh
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
IMAGE="${CADDY_TEST_IMAGE:-caddy:2}"
RUN="web-headers-$$"
LABELS=(--label panel.test=true --label "panel.instance=$RUN")
TMP="$(mktemp -d)"
NET="panel-test-$RUN"
FAIL=0

cleanup() {
  docker ps -aq --filter label=panel.test=true --filter "label=panel.instance=$RUN" | xargs -r docker rm -f -v >/dev/null
  docker network ls -q --filter label=panel.test=true --filter "label=panel.instance=$RUN" | xargs -r docker network rm >/dev/null
  # Files in $TMP/run were created by root in the containers.
  docker run --rm "${LABELS[@]}" -v "$TMP:/t" "$IMAGE" sh -c 'rm -rf /t/run' >/dev/null 2>&1 || true
  rm -rf "$TMP"
}
trap cleanup EXIT
[ -z "${KEEP:-}" ] || trap - EXIT

ok() { echo "ok   $*"; }
bad() { echo "FAIL $*"; FAIL=1; }

mkdir -p "$TMP/run" "$TMP/global.d" "$TMP/stub"
cp -r "$HERE/global.d/headers" "$HERE/global.d/encode" "$TMP/global.d/"
# For `caddy validate`: like production (only the snippets, no test options).
mkdir -p "$TMP/prod.d" && cp -r "$HERE/global.d/headers" "$HERE/global.d/encode" "$TMP/prod.d/"
cat > "$TMP/global.d/test.caddy" <<'EOF'
local_certs
skip_install_trust
EOF

# Stubs: panel (like Next: own CSP/XFO/Referrer/HSTS), phpMyAdmin (Apache Server header, its own CSP and XFO on PHP
# pages, nothing on static ones) and the daemon on the unix socket (CORS, nothing else).
cat > "$TMP/stub/Caddyfile" <<'EOF'
{
	admin off
	auto_https off
}
# Compression test (global.d/encode/): 3 KiB bodies of several types (static, so with Content-Length).
(big) {
	@html path /big.html
	header @html Content-Type "text/html; charset=utf-8"
	respond @html "{$BIG}"
	@css path /big.css
	header @css Content-Type "text/css"
	respond @css "{$BIG}"
	@sse path /events
	header @sse Content-Type text/event-stream
	respond @sse "{$BIG}"
	@zst path /archive.tar.zst
	header @zst Content-Type application/zstd
	respond @zst "{$BIG}"
	@dl path /api/backups/7/download
	header @dl Content-Type "text/plain; charset=utf-8"
	respond @dl "{$BIG}"
	@small path /small.html
	header @small Content-Type "text/html; charset=utf-8"
	respond @small "small"
}
:3000 {
	import big
	header Content-Security-Policy "default-src 'self'; frame-ancestors 'none'"
	header X-Frame-Options DENY
	header Referrer-Policy same-origin
	header Strict-Transport-Security "max-age=31536000; includeSubDomains"
	header X-Content-Type-Options nosniff
	respond "panel"
}
:80 {
	import big
	@php path *.php /
	header @php Server "Apache/2.4.65 (Debian)"
	header @php X-Frame-Options SAMEORIGIN
	header @php Content-Security-Policy "default-src 'self'; frame-ancestors 'self'"
	respond "pma {path}"
}
http://:9000 {
	bind unix//run/panel/daemon.sock
	header Access-Control-Allow-Origin https://panel.test
	respond "daemon"
}
EOF

docker network create "${LABELS[@]}" "$NET" >/dev/null
BIG="$(printf 'compress me %.0s' $(seq 1 256))"
docker run -d "${LABELS[@]}" --name "panel-test-$RUN-stub" --network "$NET" --network-alias panel --network-alias phpmyadmin -e "BIG=$BIG" \
  -v "$TMP/stub/Caddyfile:/etc/caddy/Caddyfile:ro" -v "$TMP/run:/run/panel" "$IMAGE" >/dev/null

PORT="$(python3 -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1", 0)); print(s.getsockname()[1])')"
ENVS=(-e PANEL_DOMAIN=panel.test -e NODE_DOMAIN=node1.test -e MAIL_HOSTNAME=mail.panel.test -e MAIL_CADDY=on -e ACME_EMAIL=admin@panel.test)
docker run -d "${LABELS[@]}" --name "panel-test-$RUN-caddy" --network "$NET" -p "127.0.0.1:$PORT:443" "${ENVS[@]}" \
  -v "$HERE/Caddyfile:/etc/caddy/Caddyfile:ro" -v "$TMP/global.d:/etc/caddy/global.d:ro" -v "$HERE/mail:/etc/caddy/mail:ro" \
  -v "$TMP/run:/run/panel" "$IMAGE" >/dev/null

# Wait until the stub socket and Caddy (with its internal certificates) answer.
for _ in $(seq 1 60); do
  curl -sk -o /dev/null --resolve "panel.test:$PORT:127.0.0.1" "https://panel.test:$PORT/" && break
  sleep 0.5
done

# headers <host> <path>: response headers, lower-case names, without \r.
headers() { { curl -sk -o /dev/null -D - --resolve "$1:$PORT:127.0.0.1" "https://$1:$PORT$2" || true; } | tr -d '\r' | sed -E 's/^([^:]+):/\L\1:/'; }
# expect <what> <headers> <grep -E pattern> [count]: the pattern occurs exactly `count` times (default 1).
expect() {
  local n
  n="$(grep -cE "$3" <<<"$2" || true)"
  if [ "$n" = "${4:-1}" ]; then ok "$1"; else bad "$1 (pattern '$3' found $n times, want ${4:-1})"; printf '     | %s\n' "${2//$'\n'/$'\n'     | }"; fi
}

h="$(headers panel.test /)"
expect "panel: status 200" "$h" '^HTTP/[0-9.]+ 200'
expect "panel: own CSP of the panel unchanged (one policy)" "$h" "^content-security-policy: default-src 'self'; frame-ancestors 'none'$"
expect "panel: one X-Frame-Options DENY" "$h" '^x-frame-options: DENY$'
expect "panel: HSTS of the panel kept, not doubled" "$h" '^strict-transport-security: max-age=31536000; includeSubDomains$'
expect "panel: one nosniff" "$h" '^x-content-type-options: nosniff$'
expect "panel: no Server header" "$h" '^server:' 0

h="$(headers panel.test /phpmyadmin)"
expect "panel: /phpmyadmin redirect by Caddy" "$h" '^HTTP/[0-9.]+ 308'
expect "panel: redirect has nosniff" "$h" '^x-content-type-options: nosniff$'
expect "panel: redirect has HSTS" "$h" '^strict-transport-security: max-age=31536000$'
expect "panel: redirect has Referrer-Policy" "$h" '^referrer-policy: same-origin$'
expect "panel: redirect has no Server header" "$h" '^server:' 0

h="$(headers panel.test /phpmyadmin/index.php)"
expect "pma: status 200" "$h" '^HTTP/[0-9.]+ 200'
expect "pma: own CSP of phpMyAdmin kept" "$h" "^content-security-policy: default-src 'self'; frame-ancestors 'self'$"
expect "pma: extra policy frame-ancestors 'self'" "$h" "^content-security-policy: frame-ancestors 'self'$"
expect "pma: one X-Frame-Options SAMEORIGIN (frameable by the panel)" "$h" '^x-frame-options: SAMEORIGIN$'
expect "pma: no DENY" "$h" '^x-frame-options: DENY' 0
expect "pma: Apache Server header removed" "$h" '^server:' 0
expect "pma: nosniff" "$h" '^x-content-type-options: nosniff$'

h="$(headers panel.test /phpmyadmin/panel-return.html)"
expect "pma static: frame-ancestors 'self'" "$h" "^content-security-policy: frame-ancestors 'self'$"
expect "pma static: X-Frame-Options SAMEORIGIN" "$h" '^x-frame-options: SAMEORIGIN$'
expect "pma static: Referrer-Policy" "$h" '^referrer-policy: same-origin$'

h="$(headers node1.test /api/system)"
expect "node: status 200 from the daemon socket" "$h" '^HTTP/[0-9.]+ 200'
expect "node: CORS of the daemon kept" "$h" '^access-control-allow-origin: https://panel.test$'
expect "node: nosniff" "$h" '^x-content-type-options: nosniff$'
expect "node: X-Frame-Options DENY" "$h" '^x-frame-options: DENY$'
expect "node: Referrer-Policy no-referrer" "$h" '^referrer-policy: no-referrer$'
expect "node: HSTS" "$h" '^strict-transport-security: max-age=31536000$'
expect "node: no Server header" "$h" '^server:' 0

h="$(headers mail.panel.test /)"
expect "mail: own CSP of the panel unchanged" "$h" "^content-security-policy: default-src 'self'; frame-ancestors 'none'$"
expect "mail: one X-Frame-Options" "$h" '^x-frame-options:'
expect "mail: no Server header" "$h" '^server:' 0

# Compression (global.d/encode/): zstd preferred, gzip otherwise, only text types >= 1 KiB, never SSE, archives or
# backup downloads, and not on the node domain (daemon streams).
# encoding <host> <path> <accept>: the Content-Encoding of the answer ("" = none).
encoding() { { curl -sk -o /dev/null -D - -H "Accept-Encoding: $3" --resolve "$1:$PORT:127.0.0.1" "https://$1:$PORT$2" || true; } | tr -d '\r' | sed -nE 's/^[Cc]ontent-[Ee]ncoding: *//p'; }
want_enc() {
  local got; got="$(encoding "$2" "$3" "$4")"
  if [ "$got" = "$5" ]; then ok "$1"; else bad "$1 (Content-Encoding '$got', want '$5')"; fi
}
want_enc "compress: panel HTML with zstd" panel.test /big.html "zstd, gzip" zstd
want_enc "compress: panel HTML with gzip" panel.test /big.html "gzip" gzip
want_enc "compress: panel without Accept-Encoding" panel.test /big.html "identity" ""
want_enc "compress: small response not compressed" panel.test /small.html "zstd, gzip" ""
want_enc "compress: server-sent events never" panel.test /events "zstd, gzip" ""
want_enc "compress: zstd archive not again" panel.test /archive.tar.zst "zstd, gzip" ""
want_enc "compress: backup download never" panel.test /api/backups/7/download "zstd, gzip" ""
want_enc "compress: phpMyAdmin CSS" panel.test /phpmyadmin/big.css "zstd, gzip" zstd
want_enc "compress: webmail HTML" mail.panel.test /big.html "zstd, gzip" zstd
h="$(curl -sk -o /dev/null -D - -H 'Accept-Encoding: zstd' --resolve "panel.test:$PORT:127.0.0.1" "https://panel.test:$PORT/big.html" | tr -d '\r')"
expect "compress: Vary: Accept-Encoding" "$h" '^[Vv]ary: Accept-Encoding'
expect "compress: security headers still there" "$h" '^[Xx]-[Cc]ontent-[Tt]ype-[Oo]ptions: nosniff$'

# Customer site as the daemon adds it (route "panel-dyn-<host>" in server "panel" via the admin socket).
route='{"@id":"panel-dyn-klant.test","match":[{"host":["klant.test"]}],"handle":[{"handler":"static_response","body":"klant","headers":{"X-Frame-Options":["ALLOWALL-test"]}}],"terminal":true}'
curl -sS --fail-with-body --unix-socket "$TMP/run/caddy-admin.sock" -H 'Content-Type: application/json' -X POST -d "$route" \
  "http://localhost/config/apps/http/servers/panel/routes" >/dev/null || bad "customer site: route added via the admin socket"
for _ in $(seq 1 30); do
  [ "$(curl -sk --resolve "klant.test:$PORT:127.0.0.1" "https://klant.test:$PORT/")" = klant ] && break
  sleep 0.5
done
h="$(headers klant.test /)"
expect "customer site: answered" "$h" '^HTTP/[0-9.]+ 200'
expect "customer site: own X-Frame-Options untouched" "$h" '^x-frame-options: ALLOWALL-test$'
expect "customer site: no nosniff added" "$h" '^x-content-type-options:' 0
expect "customer site: no HSTS added" "$h" '^strict-transport-security:' 0
expect "customer site: no Referrer-Policy added" "$h" '^referrer-policy:' 0

# Validate every base config, with and without the header snippets.
mkdir -p "$TMP/empty.d"
for f in Caddyfile Caddyfile.node Caddyfile.npm Caddyfile.npm-panel; do
  for g in "$TMP/prod.d" "$TMP/empty.d"; do
    what="validate $f ($( [ "$g" = "$TMP/empty.d" ] && echo "without headers/" || echo "with headers/"))"
    if out="$(docker run --rm "${LABELS[@]}" "${ENVS[@]}" -v "$HERE/$f:/etc/caddy/Caddyfile:ro" -v "$g:/etc/caddy/global.d:ro" \
      -v "$HERE/mail:/etc/caddy/mail:ro" "$IMAGE" caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile 2>&1)"; then
      ok "$what"
    else
      bad "$what"; echo "$out" | tail -5 | sed 's/^/     | /'
    fi
  done
done

# The snippets must really be in the adapted config (the import glob also matches nothing without error).
adapted="$(docker run --rm "${LABELS[@]}" "${ENVS[@]}" -v "$HERE/Caddyfile:/etc/caddy/Caddyfile:ro" -v "$TMP/prod.d:/etc/caddy/global.d:ro" \
  -v "$HERE/mail:/etc/caddy/mail:ro" "$IMAGE" caddy adapt --config /etc/caddy/Caddyfile --adapter caddyfile 2>/dev/null)"
expect "adapt: header snippets present" "$adapted" '"Strict-Transport-Security"'
expect "adapt: compression present" "$adapted" '"handler":"encode"'

if [ "$FAIL" = 0 ]; then echo "caddy headers: all green"; else echo "caddy headers: FAILED"; exit 1; fi
