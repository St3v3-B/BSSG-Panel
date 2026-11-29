#!/bin/sh
# `docker exec panel-postfix mail-reload`: pick up a renewed certificate (or the first real one from
# Caddy) and reload Postfix. Called by the daemon (POST /api/mail/reload).
set -eu
# shellcheck source=/dev/null
. /usr/local/lib/mail-tls.sh
mail_tls_find
postconf -e "smtpd_tls_chain_files = $TLS_KEY, $TLS_CERT"
# Resolver of postscreen (panel-unbound; it may have a new IP after a restart).
/usr/local/bin/mail-dns
postfix reload
