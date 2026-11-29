#!/bin/sh
# Entrypoint of panel-postfix: config from /etc/panel-mail (read-only mount of deploy/mail/postfix/) to
# /etc/postfix, with MAIL_HOSTNAME, MAIL_DB_PASSWORD and the certificate filled in. No secrets in the repo.
set -eu
# shellcheck source=/dev/null
. /usr/local/lib/mail-tls.sh
mail_env_check

SRC=/etc/panel-mail
cp "$SRC/main.cf" "$SRC/master.cf" /etc/postfix/
mkdir -p /etc/postfix/pgsql
for f in "$SRC"/pgsql/*.cf; do
  mail_render "$f" "/etc/postfix/pgsql/$(basename "$f")"
done
# Readable for root (proxymap opens the maps before dropping privileges) and the postfix group.
chown -R root:postfix /etc/postfix/pgsql
chmod 0750 /etc/postfix/pgsql
chmod 0640 /etc/postfix/pgsql/*.cf

postconf -e "myhostname = $MAIL_HOSTNAME"
mail_tls_find

# DMARC aggregate reports: only dmarc-reports@$MAIL_HOSTNAME is accepted for the mail host itself (relay_domains +
# relay_recipient_maps, so any other address there is rejected) and goes to the pipe transport `dmarc`
# (master.cf, dmarc-store). The files stay in the spool volume until the panel has fetched them via the daemon.
# SMTP-TLS reports (RFC 8460) for tls-reports@$MAIL_HOSTNAME go the same way to the pipe transport `tlsrpt`
# (dmarc-store tlsrpt, directory tls-reports/).
DMARC_RCPT="dmarc-reports@$MAIL_HOSTNAME"
TLSRPT_RCPT="tls-reports@$MAIL_HOSTNAME"
postconf -e "relay_domains = $MAIL_HOSTNAME" \
  "relay_recipient_maps = inline:{ $DMARC_RCPT=ok, $TLSRPT_RCPT=ok }" \
  "transport_maps = inline:{ $DMARC_RCPT=dmarc:, $TLSRPT_RCPT=tlsrpt: }" \
  "dmarc_destination_recipient_limit = 1" \
  "tlsrpt_destination_recipient_limit = 1"
for d in dmarc-reports tls-reports; do
  dir="/var/spool/postfix/$d"
  mkdir -p "$dir/tmp" "$dir/new"
  chown -R dmarc:dmarc "$dir"
  chmod 0700 "$dir" "$dir/tmp" "$dir/new"
done
postconf -e "smtpd_tls_chain_files = $TLS_KEY, $TLS_CERT"

# Port 10025 (auto-replies of Dovecot): trust the panel-mail subnet, never its gateway (= the host, and
# connections that docker-proxy forwards). Without a default route only loopback (the master.cf default).
net="$(mail_route_subnet)" gw="$(mail_route_gateway)"
if [ -n "$net" ] && [ -n "$gw" ]; then
  postconf -P "10025/inet/mynetworks=!$gw/32,$net"
else
  echo "postfix: no default route found; port 10025 only trusts loopback (Sieve auto-replies will fail)" >&2
fi

# Security files of the panel in the spool volume (they survive a new container): the postscreen allow list and the
# relay host (written by the daemon via docker exec). Owner root; relay_passwd 0600 (read by the smtp client before
# it drops privileges), the rest readable.
PANEL_DIR=/var/spool/postfix/panel
mkdir -p "$PANEL_DIR"
chown root:root "$PANEL_DIR"
chmod 0755 "$PANEL_DIR"
[ -e "$PANEL_DIR/postscreen_access.cidr" ] || printf '# managed by panel-daemon\n' > "$PANEL_DIR/postscreen_access.cidr"
[ -e "$PANEL_DIR/relay_passwd" ] || : > "$PANEL_DIR/relay_passwd"
chown root:root "$PANEL_DIR/postscreen_access.cidr" "$PANEL_DIR/relay_passwd"
chmod 0644 "$PANEL_DIR/postscreen_access.cidr"
chmod 0600 "$PANEL_DIR/relay_passwd"
# postscreen: never test the gateway of the Docker network (IPv6 and docker-proxy connections arrive from there;
# one bot would otherwise get every such sender blocked). Without a default route: nothing extra.
{
  echo "# written by the entrypoint: gateway of the Docker network"
  if [ -n "$gw" ]; then echo "$gw/32 permit"; fi
} > /etc/postfix/postscreen_gateway.cidr
# Relay host: one line "panelrelay:[host]:port" or "panelrelays:[host]:port" (written by the daemon), else direct.
relay=""
if [ -s "$PANEL_DIR/relay_transport" ]; then relay="$(head -1 "$PANEL_DIR/relay_transport")"; fi
case "$relay" in
  "") postconf -X default_transport 2>/dev/null || true ;;
  panelrelay:\[*\]:[0-9]*|panelrelays:\[*\]:[0-9]*)
    case "$relay" in *[!A-Za-z0-9.:\[\]-]*) echo "postfix: ignoring invalid relay transport" >&2; relay="" ;; esac
    if [ -n "$relay" ]; then postconf -e "default_transport = $relay"; echo "postfix: outgoing mail via relay host ${relay#*:}" >&2; fi ;;
  *) echo "postfix: ignoring invalid relay transport" >&2 ;;
esac

# Services that look up host names (lmtp to dovecot, the milter) run without chroot (master.cf), so the
# container's resolv.conf/hosts are used directly. Only dnsblog (postscreen's DNSBL lookups) is chrooted: its
# resolv.conf in the spool points at panel-unbound (mail-dns), and a watcher follows a new Unbound IP.
mkdir -p /var/spool/postfix/etc
cp /etc/hosts /etc/services /var/spool/postfix/etc/ 2>/dev/null || true
cp /etc/localtime /var/spool/postfix/etc/ 2>/dev/null || true
/usr/local/bin/mail-dns
/usr/local/bin/mail-dns --watch &

postfix set-permissions >/dev/null 2>&1 || true
postfix check
exec "$@"
