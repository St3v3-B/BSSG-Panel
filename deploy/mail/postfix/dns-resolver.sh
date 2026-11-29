#!/bin/sh
# `mail-dns [--watch]`: point postscreen's DNSBL lookups at panel-unbound (docs/mail.md, "Spam protection").
#
# postscreen does not query the blocklists itself: the dnsblog service does (master.cf). That service alone runs
# chrooted in /var/spool/postfix, so it reads /var/spool/postfix/etc/resolv.conf, which this script writes with the
# IP address of the Unbound container (MAIL_DNS_HOST, default unbound; looked up via Docker's DNS, like Rspamd's
# entrypoint does). Everything else in Postfix keeps the container resolver (Docker DNS), which it needs for the
# names of the other containers (rspamd, dovecot, postgres): Unbound does not know those.
#
# Why not a fixed IP for Unbound in compose: that needs a fixed subnet on panel-mail (an existing network cannot be
# changed in place, and a chosen subnet may collide with networks on the host). The container IP is looked up
# instead, and --watch (started by the entrypoint) follows it when Unbound gets a new one after a restart.
#
# Without Unbound (not found): the container resolver, with a warning. Spamhaus then answers 127.255.255.x to a
# public resolver, which matches no postscreen weight, so nothing is blocked by mistake.
set -eu
host="${MAIL_DNS_HOST:-unbound}"
CHROOT_ETC=/var/spool/postfix/etc
OUT="$CHROOT_ETC/resolv.conf"

lookup() { getent ahostsv4 "$host" 2>/dev/null | awk 'NR==1 {print $1}'; }

write() { # ip (empty = container resolver)
  mkdir -p "$CHROOT_ETC"
  tmp="$OUT.tmp.$$"
  if [ -n "$1" ]; then
    printf '# written by mail-dns: postscreen (dnsblog) asks %s (%s)\nnameserver %s\noptions timeout:2 attempts:2\n' "$host" "$1" "$1" > "$tmp"
  else
    { echo "# written by mail-dns: $host not found, container resolver"; grep -v '^#' /etc/resolv.conf; } > "$tmp"
  fi
  chmod 0644 "$tmp"
  mv -f "$tmp" "$OUT"
}

current() { sed -n 's/^nameserver \([0-9.]*\)$/\1/p' "$OUT" 2>/dev/null | head -1; }

if [ "${1:-}" = --watch ]; then
  # Follow a new container IP of Unbound (glibc rereads resolv.conf when it changes).
  while sleep "${MAIL_DNS_WATCH_SECONDS:-60}"; do
    ip="$(lookup || true)"
    if [ -n "$ip" ] && [ "$ip" != "$(current)" ]; then
      write "$ip"
      echo "postfix: postscreen DNS resolver $host ($ip)" >&2
    fi
  done
  exit 0
fi

ip=""
for _ in 1 2 3 4 5 6 7 8 9 10; do
  ip="$(lookup || true)"
  [ -n "$ip" ] && break
  sleep 1
done
write "$ip"
if [ -n "$ip" ]; then
  echo "postfix: postscreen DNS resolver $host ($ip)" >&2
else
  echo "postfix: $host not found; postscreen uses the container resolver (Spamhaus may not answer)" >&2
fi
