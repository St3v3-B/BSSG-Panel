#!/usr/bin/env bash
# Zorgt dat ghcr.io/harbor-panel/harbor-php:<versie> lokaal bestaat, voor tests (integratie, Docker-tests
# van de webtemplates): al aanwezig → niets; anders ophalen van GHCR; lukt dat niet (image nog
# niet gepubliceerd, bv. vóór de eerste php-images-run in de organisatie harbor-panel) → dezelfde
# versie onder de vorige naam ghcr.io/st3v3-b/harbor-php ophalen en hertaggen; lukt ook dat niet
# (geen netwerk) → lokaal bouwen uit deze map onder dezelfde naam.
#
#   bash deploy/images/php/ensure-local.sh 8.3 [8.2 8.4]
#
# Met HARBOR_PHP_BUILD=1 wordt altijd lokaal gebouwd (bv. om een wijziging aan de Dockerfile te testen).
set -euo pipefail
dir="$(cd "$(dirname "$0")" && pwd)"
repo="${HARBOR_PHP_REPO:-ghcr.io/harbor-panel/harbor-php}"
fallback="ghcr.io/st3v3-b/harbor-php" # TODO: verwijderen na 1.0 (naam t/m 0.9.1)
[ $# -gt 0 ] || set -- 8.3
for v in "$@"; do
  [[ "$v" =~ ^[0-9]+\.[0-9]+$ ]] || { echo "ensure-local: ongeldige PHP-versie: $v" >&2; exit 2; }
  ref="$repo:$v"
  if [ "${HARBOR_PHP_BUILD:-}" != 1 ]; then
    docker image inspect "$ref" >/dev/null 2>&1 && continue
    docker pull -q "$ref" >/dev/null 2>&1 && continue
    if [ "$repo" = ghcr.io/harbor-panel/harbor-php ] && docker pull -q "$fallback:$v" >/dev/null 2>&1; then
      docker tag "$fallback:$v" "$ref" && continue
    fi
  fi
  echo "ensure-local: $ref lokaal bouwen" >&2
  docker build -q --build-arg PHP_VERSION="$v" -t "$ref" "$dir" >/dev/null
done
