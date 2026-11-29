#!/bin/sh
# Entrypoint of panel-dovecot: config from /etc/panel-mail (read-only mount of deploy/mail/dovecot/) to
# /etc/dovecot, with the database password and the certificate filled in.
set -eu
# shellcheck source=/dev/null
. /usr/local/lib/mail-tls.sh
mail_env_check

SRC=/etc/panel-mail
mkdir -p /etc/dovecot
mail_render "$SRC/dovecot.conf" /etc/dovecot/dovecot.conf
# Main passdb/userdb, the IP-block deny passdb, the app passwords and the mail-import logins (all with the
# database password).
for f in dovecot-sql.conf.ext dovecot-sql-deny.conf.ext dovecot-sql-app.conf.ext dovecot-import.conf.ext; do
  mail_render "$SRC/$f" "/etc/dovecot/$f"
  chown root:root "/etc/dovecot/$f"
  chmod 0600 "/etc/dovecot/$f"
done

mail_tls_find
printf 'ssl_cert = <%s\nssl_key = <%s\n' "$TLS_CERT" "$TLS_KEY" > /etc/dovecot/tls.conf

# Master user of the webmail (panel-webmail, password MAIL_MASTER_PASSWORD, only from allowed networks).
# Default networks: loopback plus the gateway of the default route, i.e. the bridge of the Docker network the
# published ports go to: the daemon on the host connecting to 127.0.0.1:993/587 arrives from there.
# MAIL_MASTER_ALLOW_NETS (comma-separated CIDRs) overrides that. Without MAIL_MASTER_PASSWORD the file stays
# empty and no master login is possible (webmail off).
MASTER_FILE=/etc/dovecot/master-users
: > "$MASTER_FILE"
chown root:dovecot "$MASTER_FILE"
chmod 0640 "$MASTER_FILE"
pw="${MAIL_MASTER_PASSWORD:-}"
case "$pw" in
  "") echo "mail: MAIL_MASTER_PASSWORD is empty: no master user, the webmail cannot log in" >&2 ;;
  *)
    case "$pw" in *[!A-Za-z0-9]*) echo "mail: MAIL_MASTER_PASSWORD contains other characters than [A-Za-z0-9]" >&2; exit 1 ;; esac
    [ "${#pw}" -ge 16 ] || { echo "mail: MAIL_MASTER_PASSWORD must be at least 16 characters" >&2; exit 1; }
    nets="${MAIL_MASTER_ALLOW_NETS:-}"
    if [ -z "$nets" ]; then
      nets="127.0.0.1/32,::1/128"
      gw="$(mail_route_gateway)"
      if [ -n "$gw" ]; then nets="$nets,$gw/32"; fi
    fi
    case "$nets" in *[!0-9A-Fa-f.:/,]*) echo "mail: MAIL_MASTER_ALLOW_NETS is not a comma-separated CIDR list" >&2; exit 1 ;; esac
    hash="$(printf '%s\n' "$pw" | openssl passwd -6 -stdin)"
    printf 'panel-webmail:{SHA512-CRYPT}%s::::::allow_nets=%s\n' "$hash" "$nets" > "$MASTER_FILE"
    echo "mail: master user panel-webmail allowed from $nets" >&2
    ;;
esac
unset MAIL_MASTER_PASSWORD pw

chown 5000:5000 /var/vmail
# Shared-mailbox dictionary (acl_shared_dict): written by doveadm acl / imap as vmail.
[ -e /var/vmail/shared-mailboxes.db ] || : > /var/vmail/shared-mailboxes.db
chown 5000:5000 /var/vmail/shared-mailboxes.db
exec "$@"
