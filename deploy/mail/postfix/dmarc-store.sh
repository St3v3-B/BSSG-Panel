#!/bin/sh
# dmarc-store: Postfix pipe transport `dmarc` (master.cf, user dmarc) for dmarc-reports@$MAIL_HOSTNAME.
# Stores every message as its own file in /var/spool/postfix/dmarc-reports/new (volume panel-postfix-spool);
# the panel fetches and parses them via the daemon (GET /api/mail/dmarc/reports) and deletes them after storing.
# No parsing here: that happens in the daemon (Go, strict limits).
#   argv: $1 = queue id.  Exit 75 (EX_TEMPFAIL) = Postfix retries later.
set -eu
umask 077
DIR=/var/spool/postfix/dmarc-reports
MAX=6291456      # 6 MiB per message; larger reports are dropped (no bounce: that would be backscatter)
MAXFILES=5000    # unprocessed messages; above that defer (the panel is not fetching)

qid="$(printf '%s' "${1:-x}" | tr -cd 'A-Za-z0-9' | cut -c1-32)"
[ -n "$qid" ] || qid=x
n="$(find "$DIR/new" -maxdepth 1 -type f -name '*.eml' 2>/dev/null | wc -l)"
if [ "$n" -ge "$MAXFILES" ]; then
  echo "dmarc-store: $n unprocessed reports, deferring" >&2
  exit 75
fi
name="$(date +%s).$qid.$$.eml"
tmp="$DIR/tmp/$name"
trap 'rm -f "$tmp"' EXIT
head -c $((MAX + 1)) > "$tmp"
cat > /dev/null  # drain the rest so Postfix does not see a broken pipe
size="$(wc -c < "$tmp")"
if [ "$size" -gt "$MAX" ]; then
  echo "dmarc-store: message $qid larger than $MAX bytes, dropped" >&2
  exit 0
fi
mv "$tmp" "$DIR/new/$name"
trap - EXIT
