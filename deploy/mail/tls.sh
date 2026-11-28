# shellcheck shell=sh
# Shared by the entrypoint and mail-reload of postfix and dovecot: find the certificate Caddy obtained for
# $MAIL_HOSTNAME in caddy_data (mounted read-only on /data), otherwise a self-signed emergency certificate
# (so the service starts before Caddy has one; `mail-reload` picks up the real one later).
# Sets TLS_CERT and TLS_KEY.
mail_tls_find() {
  TLS_CERT="" TLS_KEY=""
  for crt in /data/caddy/certificates/*/"$MAIL_HOSTNAME"/"$MAIL_HOSTNAME".crt; do
    [ -f "$crt" ] || continue
    key="${crt%.crt}.key"
    [ -f "$key" ] || continue
    # Several issuers (Let's Encrypt, ZeroSSL fallback): take the newest.
    if [ -z "$TLS_CERT" ] || [ "$crt" -nt "$TLS_CERT" ]; then TLS_CERT="$crt"; TLS_KEY="$key"; fi
  done
  if [ -z "$TLS_CERT" ]; then
    TLS_CERT=/run/mail-tls/selfsigned.crt TLS_KEY=/run/mail-tls/selfsigned.key
    if [ ! -f "$TLS_CERT" ]; then
      mkdir -p /run/mail-tls && chmod 700 /run/mail-tls
      openssl req -x509 -newkey rsa:2048 -nodes -days 30 -subj "/CN=$MAIL_HOSTNAME" \
        -addext "subjectAltName=DNS:$MAIL_HOSTNAME" -keyout "$TLS_KEY" -out "$TLS_CERT" 2>/dev/null
    fi
    echo "mail: no certificate from Caddy for $MAIL_HOSTNAME yet (caddy_data); using a self-signed one" >&2
  fi
}

# Checks shared by both entrypoints.
mail_env_check() {
  case "${MAIL_HOSTNAME:-}" in
    ""|*[!a-z0-9.-]*) echo "mail: MAIL_HOSTNAME is empty or invalid (set it in /etc/panel/panel.env)" >&2; exit 1 ;;
  esac
  case "${MAIL_DB_PASSWORD:-}" in
    ""|*[!A-Za-z0-9]*) echo "mail: MAIL_DB_PASSWORD is empty or contains other characters than [A-Za-z0-9]" >&2; exit 1 ;;
  esac
}

# Replace __NAME__ placeholders (values are checked above: no characters that sed would interpret).
mail_render() { # src dst
  sed -e "s|__MAIL_HOSTNAME__|$MAIL_HOSTNAME|g" \
      -e "s|__MAIL_DB_PASSWORD__|$MAIL_DB_PASSWORD|g" \
      -e "s|__MAIL_DB_HOST__|${MAIL_DB_HOST:-postgres}|g" \
      -e "s|__MAIL_DB_NAME__|${MAIL_DB_NAME:-panel}|g" "$1" > "$2"
}

# Routing of the container (from /proc/net/route, no iproute2 needed). The default route goes via the only
# non-internal Docker network (panel-mail); its gateway is the host bridge, from which connections of host
# processes to the published ports (127.0.0.1:993/587) arrive.
mail_hex_ip() { # little-endian hex (as in /proc/net/route) -> a.b.c.d
  printf '%d.%d.%d.%d\n' "0x$(echo "$1" | cut -c7-8)" "0x$(echo "$1" | cut -c5-6)" \
    "0x$(echo "$1" | cut -c3-4)" "0x$(echo "$1" | cut -c1-2)"
}
mail_route_gateway() { # prints the default gateway (nothing when there is none)
  _h="$(awk '$2 == "00000000" && $3 != "00000000" { print $3; exit }' /proc/net/route 2>/dev/null)"
  [ -z "$_h" ] || mail_hex_ip "$_h"
}
mail_route_subnet() { # prints the subnet (a.b.c.d/n) of the interface of the default route
  _r="$(awk '$2 == "00000000" && $3 != "00000000" { i = $1 }
    NR > 1 && $2 != "00000000" && $3 == "00000000" { d[$1] = $2 " " $8 }
    END { if (i in d) print d[i] }' /proc/net/route 2>/dev/null)"
  [ -n "$_r" ] || return 0
  _m=$(( 0x${_r#* } )) _bits=0
  while [ "$_m" -ne 0 ]; do _bits=$(( _bits + (_m & 1) )); _m=$(( _m >> 1 )); done
  echo "$(mail_hex_ip "${_r% *}")/$_bits"
}
