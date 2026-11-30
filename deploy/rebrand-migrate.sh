#!/usr/bin/env bash
# Overgang van BSSG Panel (t/m 0.8.x, repo St3v3-B/BSSG-Panel, images ghcr.io/st3v3-b/bssg-panel-*) naar Harbor Panel
# (repo St3v3-B/Harbor-Panel, images ghcr.io/st3v3-b/harbor-panel-*). Zie docs/development.md, "Rename to Harbor Panel".
#
# Als script (idempotent; upgrade.sh en install.sh roepen het aan):
#   deploy/rebrand-migrate.sh [--dry-run] [--env-file FILE] [--repo DIR]
#     - panel.env: PANEL_IMAGE_PREFIX wordt de nieuwe standaard, maar alleen als hij precies de oude standaard is
#       (ghcr.io/st3v3-b/bssg-panel-); een eigen prefix (andere registry/naam) blijft staan, en zolang PANEL_IMAGE_TAG
#       een release t/m 0.8.x is ook (die images bestaan alleen onder de oude naam; install.sh zet beide bij de update);
#     - git: de remote origin van de checkout wordt de nieuwe repo-URL, maar alleen als hij precies de oude was
#       (https met of zonder .git, of ssh git@github.com:); elke andere remote (fork, mirror) blijft staan.
#   Standaard: --env-file $PANEL_ENV_FILE of /etc/panel/panel.env, --repo de checkout waar dit script in staat.
#
# Als bibliotheek (`source deploy/rebrand-migrate.sh`): de functies hieronder, zonder dat er iets gebeurt.
#   release_signer_identities <versie>   identiteiten (cosign --certificate-identity) die een release mogen tekenen
#   migrated_image_prefix <prefix> [tag] nieuwe waarde van PANEL_IMAGE_PREFIX (ongewijzigd als hij niet de oude standaard is)
#   migrated_remote_url <url>            nieuwe origin-URL, of leeg als deze URL blijft

HARBOR_GITHUB_REPO="St3v3-B/Harbor-Panel"
LEGACY_GITHUB_REPO="St3v3-B/BSSG-Panel"
HARBOR_IMAGE_PREFIX="ghcr.io/st3v3-b/harbor-panel-"
LEGACY_IMAGE_PREFIX="ghcr.io/st3v3-b/bssg-panel-"
# Releases tot en met deze versie zijn getekend in de oude repo (BSSG-Panel); latere alleen in de nieuwe.
LEGACY_SIGNER_MAX_VERSION="0.8.999"
# shellcheck disable=SC2034 # used by install.sh
RELEASE_SIGNER_ISSUER="https://token.actions.githubusercontent.com"

# Exacte identiteit van de release-workflow van een repo (geen wildcards: precies deze workflow op main).
release_signer_identity() { printf 'https://github.com/%s/.github/workflows/release.yml@refs/heads/main\n' "$1"; }

# 0 als versie $1 <= $2 (MAJOR.MINOR.PATCH, numeriek).
_rebrand_version_le() { [ "$(printf '%s\n%s\n' "$1" "$2" | sort -V | head -1)" = "$1" ]; }

# Identiteiten die release v<versie> mogen tekenen, één per regel: altijd de nieuwe repo; de oude alleen voor releases
# t/m 0.8.x (die zijn daar gebouwd). Zonder geldige versie alleen de nieuwe.
release_signer_identities() {
  local v="${1:-}"
  release_signer_identity "$HARBOR_GITHUB_REPO"
  if [[ "$v" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] && _rebrand_version_le "$v" "$LEGACY_SIGNER_MAX_VERSION"; then
    release_signer_identity "$LEGACY_GITHUB_REPO"
  fi
}

# migrated_image_prefix <prefix> [<tag>]: the old default prefix becomes the new one, unless PANEL_IMAGE_TAG is a release up
# to 0.8.x (those images exist only under the old names, so the pair must stay as it is until install.sh picks a new release).
migrated_image_prefix() {
  local tag="${2:-}"
  if [ "$1" = "$LEGACY_IMAGE_PREFIX" ] && ! { [[ "$tag" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] && _rebrand_version_le "$tag" "$LEGACY_SIGNER_MAX_VERSION"; }; then
    printf '%s\n' "$HARBOR_IMAGE_PREFIX"
  else
    printf '%s\n' "$1"
  fi
}

migrated_remote_url() {
  case "$1" in
    "https://github.com/$LEGACY_GITHUB_REPO.git") printf 'https://github.com/%s.git\n' "$HARBOR_GITHUB_REPO" ;;
    "https://github.com/$LEGACY_GITHUB_REPO") printf 'https://github.com/%s\n' "$HARBOR_GITHUB_REPO" ;;
    "git@github.com:$LEGACY_GITHUB_REPO.git") printf 'git@github.com:%s.git\n' "$HARBOR_GITHUB_REPO" ;;
    *) return 0 ;;
  esac
}

# rebrand_migrate_env <file> <dry 0|1>: PANEL_IMAGE_PREFIX in panel.env (rechten en de rest van het bestand blijven).
rebrand_migrate_env() {
  local f="$1" dry="${2:-0}" cur new tag
  [ -f "$f" ] || return 0
  cur="$(sed -n 's/^PANEL_IMAGE_PREFIX=//p' "$f" | tail -1)"
  cur="${cur%\"}"; cur="${cur#\"}"
  tag="$(sed -n 's/^PANEL_IMAGE_TAG=//p' "$f" | tail -1)"
  tag="${tag%\"}"; tag="${tag#\"}"
  new="$(migrated_image_prefix "$cur" "$tag")"
  [ "$new" != "$cur" ] || return 0
  if [ "$dry" = 1 ]; then echo "rebrand: would set PANEL_IMAGE_PREFIX=$new in $f (was $cur)"; return 0; fi
  # In place (sed -i maakt een nieuw bestand; cat > behoudt eigenaar en rechten, chmod 600).
  local tmp
  tmp="$(mktemp "${f}.rebrand.XXXXXX")"
  sed "s#^PANEL_IMAGE_PREFIX=\"\{0,1\}$cur\"\{0,1\}\$#PANEL_IMAGE_PREFIX=$new#" "$f" > "$tmp" && cat "$tmp" > "$f"
  rm -f "$tmp"
  echo "rebrand: PANEL_IMAGE_PREFIX=$new in $f (was $cur)"
}

# rebrand_migrate_remote <repo> <dry 0|1>: origin van de checkout naar de nieuwe repo-URL.
rebrand_migrate_remote() {
  local repo="$1" dry="${2:-0}" cur new
  [ -d "$repo/.git" ] || [ -f "$repo/.git" ] || return 0
  cur="$(git -C "$repo" -c safe.directory="$repo" config --get remote.origin.url 2>/dev/null)" || return 0
  new="$(migrated_remote_url "$cur")"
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
      -h|--help) sed -n '2,17p' "$0"; exit 0 ;;
      *) echo "unknown option: $1" >&2; exit 2 ;;
    esac
    shift
  done
  rebrand_migrate_env "$env_file" "$dry"
  rebrand_migrate_remote "$repo" "$dry"
fi
