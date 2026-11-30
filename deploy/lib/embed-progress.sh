#!/usr/bin/env bash
# Copies deploy/lib/progress.sh into get.sh and deploy/join/join.sh, between their markers
#   # ---- BEGIN deploy/lib/progress.sh ...
#   # ---- END deploy/lib/progress.sh ----
# Both are served on their own (curl | bash, /join), before or without a checkout, so they cannot source it.
#
#   deploy/lib/embed-progress.sh           # update the copies
#   deploy/lib/embed-progress.sh --check   # exit 1 when a copy differs (deploy/test.sh)
set -euo pipefail
REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
LIB="$REPO/deploy/lib/progress.sh"
CHECK=0; [ "${1:-}" = --check ] && CHECK=1
rc=0
for f in "$REPO/get.sh" "$REPO/deploy/join/join.sh"; do
  if ! grep -q '^# ---- BEGIN deploy/lib/progress.sh' "$f" || ! grep -q '^# ---- END deploy/lib/progress.sh' "$f"; then
    echo "$f: markers missing" >&2; exit 1
  fi
  new="$(awk -v lib="$LIB" '
    /^# ---- BEGIN deploy\/lib\/progress.sh/ { print; while ((getline l < lib) > 0) print l; skip = 1; next }
    /^# ---- END deploy\/lib\/progress.sh/ { skip = 0 }
    !skip { print }' "$f")"
  if [ "$new" = "$(cat "$f")" ]; then continue; fi
  if [ "$CHECK" = 1 ]; then echo "${f#"$REPO"/}: the copy of deploy/lib/progress.sh is outdated (run deploy/lib/embed-progress.sh)" >&2; rc=1
  else printf '%s\n' "$new" > "$f"; echo "updated ${f#"$REPO"/}"; fi
done
exit "$rc"
