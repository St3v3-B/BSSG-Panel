#!/usr/bin/env bash
# Overgangen van naam en adres (docs/development.md, "Rename to Harbor Panel" en "Move to the harbor-panel organisation"):
#   t/m 0.8.x      BSSG Panel:   repo St3v3-B/BSSG-Panel,        images ghcr.io/st3v3-b/bssg-panel-*, ghcr.io/st3v3-b/bssg-php
#   0.9.0 - 0.9.1  Harbor Panel: repo St3v3-B/Harbor-Panel,      images ghcr.io/st3v3-b/harbor-panel-*, ghcr.io/st3v3-b/harbor-php
#   vanaf 0.9.2    organisatie:  repo harbor-panel/Harbor-Panel, images ghcr.io/harbor-panel/harbor-panel-*,
#                                ghcr.io/harbor-panel/harbor-php
#
# Als script (idempotent; upgrade.sh en install.sh roepen het aan):
#   deploy/rebrand-migrate.sh [--dry-run] [--env-file FILE] [--repo DIR]
#     - panel.env: PANEL_IMAGE_PREFIX (en PANEL_IMAGE_REGISTRY) gaan naar de standaard van de release in PANEL_IMAGE_TAG,
#       maar alleen als ze precies een oude standaardwaarde zijn; een eigen prefix of registry blijft staan. Zolang de tag
#       een release is die alleen onder een oude naam bestaat (t/m 0.8.x, resp. t/m 0.9.1), blijft die naam staan;
#     - git: de remote origin van de checkout wordt de repo-URL van de organisatie, maar alleen als hij precies een oude
#       was (https met of zonder .git, of ssh git@github.com:) en de repo van de organisatie al bereikbaar is (vóór de
#       overdracht bestaat hij niet: dan gaat BSSG-Panel naar St3v3-B/Harbor-Panel en blijft St3v3-B/Harbor-Panel
#       staan). Elke andere remote (fork, mirror) blijft staan.
#   Standaard: --env-file $PANEL_ENV_FILE of /etc/panel/panel.env, --repo de checkout waar dit script in staat.
#   Alleen voor tests: PANEL_REBRAND_ORG_REACHABLE=1|0 vervangt de bereikbaarheidscontrole (git ls-remote).
#
# Als bibliotheek (`source deploy/rebrand-migrate.sh`): de functies hieronder, zonder dat er iets gebeurt.
#   release_signer_identities <versie>    identiteiten (cosign --certificate-identity) die een release mogen tekenen
#   migrated_image_prefix <prefix> [tag]  nieuwe PANEL_IMAGE_PREFIX (ongewijzigd als hij geen oude standaard is)
#   migrated_image_registry <reg> [tag]   nieuwe PANEL_IMAGE_REGISTRY in panel.env (idem)
#   release_image_registry <reg> <versie> registry waaruit install.sh de images van die release haalt
#   release_download_base <versie>        basis-URL van de downloads van die release (daemon, SHA256SUMS)
#   migrated_remote_url <url> [0|1]       nieuwe origin-URL, of leeg als deze URL blijft (2e argument: is de repo van
#                                         de organisatie bereikbaar; standaard 1)

HARBOR_GITHUB_REPO="harbor-panel/Harbor-Panel" # vanaf 0.9.2
USER_GITHUB_REPO="St3v3-B/Harbor-Panel"        # 0.9.0 t/m 0.9.1
LEGACY_GITHUB_REPO="St3v3-B/BSSG-Panel"        # t/m 0.8.x
HARBOR_IMAGE_REGISTRY="ghcr.io/harbor-panel"
USER_IMAGE_REGISTRY="ghcr.io/st3v3-b"
HARBOR_IMAGE_PREFIX="$HARBOR_IMAGE_REGISTRY/harbor-panel-"
USER_IMAGE_PREFIX="$USER_IMAGE_REGISTRY/harbor-panel-"
LEGACY_IMAGE_PREFIX="$USER_IMAGE_REGISTRY/bssg-panel-"
# Releases tot en met deze versie zijn getekend in de oude repo (BSSG-Panel) en hebben images bssg-panel-*.
LEGACY_SIGNER_MAX_VERSION="0.8.999"
# Releases tot en met deze versie zijn getekend in St3v3-B/Harbor-Panel en hebben images ghcr.io/st3v3-b/harbor-panel-*;
# latere alleen in harbor-panel/Harbor-Panel (images ghcr.io/harbor-panel/harbor-panel-*).
USER_SIGNER_MAX_VERSION="0.9.1"
# shellcheck disable=SC2034 # used by install.sh
RELEASE_SIGNER_ISSUER="https://token.actions.githubusercontent.com"

# Exacte identiteit van de release-workflow van een repo (geen wildcards: precies deze workflow op main).
release_signer_identity() { printf 'https://github.com/%s/.github/workflows/release.yml@refs/heads/main\n' "$1"; }

# 0 als versie $1 <= $2 (MAJOR.MINOR.PATCH, numeriek).
_rebrand_version_le() { [ "$(printf '%s\n%s\n' "$1" "$2" | sort -V | head -1)" = "$1" ]; }
# 0 als $1 een geldige versie is en <= $2.
_rebrand_release_le() { [[ "${1:-}" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] && _rebrand_version_le "$1" "$2"; }

# Identiteiten die release v<versie> mogen tekenen, één per regel: altijd de organisatie; St3v3-B/Harbor-Panel alleen
# voor releases t/m 0.9.1 en St3v3-B/BSSG-Panel alleen t/m 0.8.x (daar zijn ze gebouwd). Zonder geldige versie alleen de
# organisatie.
release_signer_identities() {
  local v="${1:-}"
  release_signer_identity "$HARBOR_GITHUB_REPO"
  if _rebrand_release_le "$v" "$USER_SIGNER_MAX_VERSION"; then release_signer_identity "$USER_GITHUB_REPO"; fi
  if _rebrand_release_le "$v" "$LEGACY_SIGNER_MAX_VERSION"; then release_signer_identity "$LEGACY_GITHUB_REPO"; fi
}

# Standaard-prefix waaronder de images van release <tag> bestaan (geen of ongeldige tag: de nieuwste).
_rebrand_default_prefix() {
  if _rebrand_release_le "${1:-}" "$LEGACY_SIGNER_MAX_VERSION"; then printf '%s\n' "$LEGACY_IMAGE_PREFIX"
  elif _rebrand_release_le "${1:-}" "$USER_SIGNER_MAX_VERSION"; then printf '%s\n' "$USER_IMAGE_PREFIX"
  else printf '%s\n' "$HARBOR_IMAGE_PREFIX"; fi
}
_rebrand_prefix_rank() {
  case "$1" in "$LEGACY_IMAGE_PREFIX") echo 1 ;; "$USER_IMAGE_PREFIX") echo 2 ;; "$HARBOR_IMAGE_PREFIX") echo 3 ;; *) echo 0 ;; esac
}

# migrated_image_prefix <prefix> [<tag>]: een oude standaard-prefix (st3v3-b/bssg-panel- of st3v3-b/harbor-panel-) gaat
# naar de standaard van release <tag>, maar nooit terug en nooit naar een naam waaronder die release niet bestaat (een tag
# t/m 0.8.x houdt bssg-panel-, t/m 0.9.1 st3v3-b/harbor-panel-, tot install.sh een nieuwere release kiest). Elke andere
# prefix (eigen registry of naam) blijft.
migrated_image_prefix() {
  local cur="$1" want r1 r2
  r1="$(_rebrand_prefix_rank "$cur")"
  if [ "$r1" = 0 ] || [ "$r1" = 3 ]; then printf '%s\n' "$cur"; return 0; fi
  want="$(_rebrand_default_prefix "${2:-}")"
  r2="$(_rebrand_prefix_rank "$want")"
  if [ "$r2" -gt "$r1" ]; then printf '%s\n' "$want"; else printf '%s\n' "$cur"; fi
}

# migrated_image_registry <registry> [<tag>]: de oude standaard ghcr.io/st3v3-b wordt ghcr.io/harbor-panel, alleen als
# <tag> een release na 0.9.1 is (eerdere releases bestaan alleen onder st3v3-b; zo werkt een terugrol naar 0.9.x met het
# oude install.sh ook). Een eigen registry blijft.
migrated_image_registry() {
  if [ "${1%/}" = "$USER_IMAGE_REGISTRY" ] && [[ "${2:-}" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] && ! _rebrand_version_le "$2" "$USER_SIGNER_MAX_VERSION"; then
    printf '%s\n' "$HARBOR_IMAGE_REGISTRY"
  else
    printf '%s\n' "$1"
  fi
}

# release_image_registry <registry> <versie>: waar install.sh de images van release <versie> haalt. Een standaardregistry
# (ghcr.io/st3v3-b of ghcr.io/harbor-panel) wordt die van de release: t/m 0.9.1 st3v3-b, daarna harbor-panel. Een eigen
# registry (spiegel) blijft.
release_image_registry() {
  case "${1%/}" in
    "$USER_IMAGE_REGISTRY"|"$HARBOR_IMAGE_REGISTRY")
      if _rebrand_release_le "${2:-}" "$USER_SIGNER_MAX_VERSION"; then printf '%s\n' "$USER_IMAGE_REGISTRY"
      else printf '%s\n' "$HARBOR_IMAGE_REGISTRY"; fi ;;
    *) printf '%s\n' "$1" ;;
  esac
}

# release_download_base <versie>: basis-URL van de release-downloads (daemon, SHA256SUMS). Releases t/m 0.9.1 staan in
# St3v3-B/Harbor-Panel (na de overdracht stuurt GitHub die URL door), latere alleen in de organisatie.
release_download_base() {
  if _rebrand_release_le "${1:-}" "$USER_SIGNER_MAX_VERSION"; then printf 'https://github.com/%s/releases/download\n' "$USER_GITHUB_REPO"
  else printf 'https://github.com/%s/releases/download\n' "$HARBOR_GITHUB_REPO"; fi
}

# migrated_remote_url <url> [<organisatie bereikbaar 0|1>]: precies een oude GitHub-URL (https met of zonder .git, ssh)
# wordt de URL van de organisatie in dezelfde vorm; is die (nog) niet bereikbaar, dan gaat BSSG-Panel naar
# St3v3-B/Harbor-Panel en blijft St3v3-B/Harbor-Panel staan. Leeg = blijft.
migrated_remote_url() {
  local url="$1" reach="${2:-1}" r from="" form="" to
  for r in "$LEGACY_GITHUB_REPO" "$USER_GITHUB_REPO"; do
    case "$url" in
      "https://github.com/$r.git") form=https-git ;;
      "https://github.com/$r") form=https ;;
      "git@github.com:$r.git") form=ssh ;;
      *) continue ;;
    esac
    from="$r"; break
  done
  [ -n "$from" ] || return 0
  if [ "$reach" = 1 ]; then to="$HARBOR_GITHUB_REPO"; else to="$USER_GITHUB_REPO"; fi
  [ "$from" != "$to" ] || return 0
  case "$form" in
    https-git) printf 'https://github.com/%s.git\n' "$to" ;;
    https) printf 'https://github.com/%s\n' "$to" ;;
    ssh) printf 'git@github.com:%s.git\n' "$to" ;;
  esac
}

# rebrand_org_reachable <repo>: 0 als de repo van de organisatie bestaat (anoniem en kort git ls-remote, vanuit de
# checkout zodat diens url.*.insteadOf geldt). Tests: PANEL_REBRAND_ORG_REACHABLE=1|0.
# git ls-remote kent geen --ipv4 (clone en fetch wel): deze ene korte controle mag over IPv6 gaan (docs/installation.md).
rebrand_org_reachable() {
  case "${PANEL_REBRAND_ORG_REACHABLE:-}" in 1) return 0 ;; 0) return 1 ;; esac
  GIT_TERMINAL_PROMPT=0 GIT_ASKPASS=/bin/true timeout 20 git -C "$1" -c safe.directory="$1" -c credential.helper= \
    ls-remote --exit-code "https://github.com/$HARBOR_GITHUB_REPO.git" HEAD >/dev/null 2>&1
}

# _rebrand_env_get <file> <key>: laatste waarde, zonder quotes.
_rebrand_env_get() {
  local v
  v="$(sed -n "s/^$2=//p" "$1" | tail -1)"
  v="${v%\"}"; v="${v#\"}"
  printf '%s' "$v"
}

# rebrand_migrate_env <file> <dry 0|1>: PANEL_IMAGE_PREFIX en PANEL_IMAGE_REGISTRY in panel.env (rechten en de rest van
# het bestand blijven).
rebrand_migrate_env() {
  local f="$1" dry="${2:-0}" tag key cur new tmp
  [ -f "$f" ] || return 0
  tag="$(_rebrand_env_get "$f" PANEL_IMAGE_TAG)"
  for key in PANEL_IMAGE_PREFIX PANEL_IMAGE_REGISTRY; do
    grep -q "^$key=" "$f" || continue
    cur="$(_rebrand_env_get "$f" "$key")"
    if [ "$key" = PANEL_IMAGE_PREFIX ]; then new="$(migrated_image_prefix "$cur" "$tag")"
    else new="$(migrated_image_registry "$cur" "$tag")"; fi
    [ "$new" != "$cur" ] || continue
    if [ "$dry" = 1 ]; then echo "rebrand: would set $key=$new in $f (was $cur)"; continue; fi
    # In place (sed -i maakt een nieuw bestand; cat > behoudt eigenaar en rechten, chmod 600).
    tmp="$(mktemp "${f}.rebrand.XXXXXX")"
    sed "s#^$key=\"\{0,1\}$cur\"\{0,1\}\$#$key=$new#" "$f" > "$tmp" && cat "$tmp" > "$f"
    rm -f "$tmp"
    echo "rebrand: $key=$new in $f (was $cur)"
  done
}

# rebrand_migrate_remote <repo> <dry 0|1>: origin van de checkout naar de nieuwe repo-URL (zie migrated_remote_url).
rebrand_migrate_remote() {
  local repo="$1" dry="${2:-0}" cur new reach=0
  [ -d "$repo/.git" ] || [ -f "$repo/.git" ] || return 0
  cur="$(git -C "$repo" -c safe.directory="$repo" config --get remote.origin.url 2>/dev/null)" || return 0
  [ -n "$(migrated_remote_url "$cur" 1)" ] || return 0
  if rebrand_org_reachable "$repo"; then reach=1; fi
  new="$(migrated_remote_url "$cur" "$reach")"
  [ -n "$new" ] || return 0
  if [ "$dry" = 1 ]; then echo "rebrand: would set the git remote origin of $repo to $new (was $cur)"; return 0; fi
  git -C "$repo" -c safe.directory="$repo" remote set-url origin "$new"
  echo "rebrand: git remote origin of $repo is now $new (was $cur)"
}

# Alleen uitvoeren als script, niet bij `source`.
if [ "${BASH_SOURCE[0]}" = "$0" ]; then
  set -euo pipefail
  dry=0
  env_file="${PANEL_ENV_FILE:-/etc/panel/panel.env}"
  repo="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
  while [ $# -gt 0 ]; do
    case "$1" in
      --dry-run) dry=1 ;;
      --env-file) env_file="${2:?--env-file needs a value}"; shift ;;
      --repo) repo="${2:?--repo needs a value}"; shift ;;
      -h|--help) sed -n '2,27p' "$0"; exit 0 ;;
      *) echo "unknown option: $1" >&2; exit 2 ;;
    esac
    shift
  done
  rebrand_migrate_env "$env_file" "$dry"
  rebrand_migrate_remote "$repo" "$dry"
fi
