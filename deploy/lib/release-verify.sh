# shellcheck shell=bash
# shellcheck disable=SC2034 # COSIGN_* are read by the scripts that source this file
# Signature check of a release (cosign, keyless), shared by deploy/install.sh (panel install/update) and
# deploy/node-update.sh (remote node update). See docs/development.md, "Verifying a release".
#
# The release workflow signs SHA256SUMS keyless (GitHub OIDC, Sigstore) as SHA256SUMS.sigstore.json. SHA256SUMS lists the
# daemon binaries and IMAGES (the digest of every image of the release), so one verified signature covers all of them.
# Who may sign: release_signer_identities in deploy/rebrand-migrate.sh (exact identities of release.yml on main), which the
# caller sources first. The caller also provides log (a status line) and PG_CURL (curl with its options, an array).
#
#   get_cosign <tools dir>                puts a usable cosign $COSIGN_VERSION in COSIGN (COSIGN_WHY on failure)
#   cosign_verify_sums <version> <dir>    checks <dir>/SHA256SUMS against <dir>/SHA256SUMS.sigstore.json; prints the signer
#                                         (0) or why not (1). Needs get_cosign first.
#   host_arch / sha256_of <file>
# Only for tests: PANEL_VERIFY_TEST_KEY (a cosign public key instead of the keyless identities; the callers only allow it
# in a dry run or a test), PANEL_COSIGN (an explicit binary), PANEL_COSIGN_BASE_URL.

COSIGN_VERSION=v3.1.4
COSIGN_SHA256_AMD64=424e2c97d0b45fd7a6b608a87f090f35633f4c23ece5f092d48bba11aaf4bbfa
COSIGN_SHA256_ARM64=ade83b7aac62e131cacfe96d958948b2150cc9efec46a570a2649b8e27dedad2
COSIGN_BASE_URL="${PANEL_COSIGN_BASE_URL:-https://github.com/sigstore/cosign/releases/download}"
COSIGN=""     # path of the cosign binary once found
COSIGN_WHY=""

host_arch() { case "$(uname -m)" in x86_64|amd64) echo amd64 ;; aarch64|arm64) echo arm64 ;; *) return 1 ;; esac; }
sha256_of() { sha256sum "$1" | awk '{print $1}'; }

# Puts a usable cosign $COSIGN_VERSION in COSIGN: PANEL_COSIGN (an explicit binary, e.g. offline), else the cached copy in
# <tools dir> or a cosign on PATH with exactly the pinned checksum, else a download of the pinned version (checked
# against the pinned checksum). Sets COSIGN_WHY on failure (main shell, not in $(...)).
get_cosign() { # <tools dir>
  [ -n "$COSIGN" ] && return 0
  local dir="$1" arch want f tmp p got
  if [ -n "${PANEL_COSIGN:-}" ]; then
    [ -x "$PANEL_COSIGN" ] || { COSIGN_WHY="PANEL_COSIGN=$PANEL_COSIGN is not an executable file"; return 1; }
    COSIGN="$PANEL_COSIGN"; return 0
  fi
  arch="$(host_arch)" || { COSIGN_WHY="no cosign for $(uname -m)"; return 1; }
  if [ "$arch" = amd64 ]; then want="$COSIGN_SHA256_AMD64"; else want="$COSIGN_SHA256_ARM64"; fi
  f="$dir/cosign-$COSIGN_VERSION"
  if [ -f "$f" ] && [ "$(sha256_of "$f")" = "$want" ]; then COSIGN="$f"; return 0; fi
  p="$(command -v cosign 2>/dev/null || true)"
  if [ -n "$p" ] && [ "$(sha256_of "$p")" = "$want" ]; then COSIGN="$p"; return 0; fi
  if ! mkdir -p "$dir" || ! chmod 700 "$dir"; then COSIGN_WHY="cannot create $dir"; return 1; fi
  tmp="$(mktemp "$dir/.cosign.XXXXXX")"
  log "downloading cosign $COSIGN_VERSION ($COSIGN_BASE_URL, pinned checksum) to check the signatures"
  if ! "${PG_CURL[@]}" -fsSL -m 600 -o "$tmp" "$COSIGN_BASE_URL/$COSIGN_VERSION/cosign-linux-$arch" 2>/dev/null; then
    rm -f "$tmp"; COSIGN_WHY="could not download cosign $COSIGN_VERSION from $COSIGN_BASE_URL"; return 1
  fi
  got="$(sha256_of "$tmp")"
  [ "$got" = "$want" ] || { rm -f "$tmp"; COSIGN_WHY="checksum mismatch for cosign $COSIGN_VERSION (pinned: $want, downloaded: $got)"; return 1; }
  chmod 755 "$tmp"; mv -f "$tmp" "$f"; COSIGN="$f"
}

# Keyless: each allowed identity in turn (exact, see release_signer_identities: harbor-panel/Harbor-Panel, plus
# St3v3-B/Harbor-Panel up to 0.9.1 and St3v3-B/BSSG-Panel up to 0.8.x); the first that verifies wins. Prints the signer
# ("test-key" with PANEL_VERIFY_TEST_KEY) or, on failure, the last line cosign printed.
cosign_verify_sums() { # <version> <dir>
  local v="$1" d="$2" ids=() id args=()
  if [ -n "${PANEL_VERIFY_TEST_KEY:-}" ]; then ids=(test-key)
  else mapfile -t ids < <(release_signer_identities "$v"); fi
  : > "$d/cosign.log"
  for id in "${ids[@]}"; do
    if [ "$id" = test-key ]; then args=(--key "$PANEL_VERIFY_TEST_KEY" --insecure-ignore-tlog=true)
    else args=(--certificate-identity "$id" --certificate-oidc-issuer "$RELEASE_SIGNER_ISSUER"); fi
    if "$COSIGN" verify-blob "${args[@]}" --bundle "$d/SHA256SUMS.sigstore.json" "$d/SHA256SUMS" >>"$d/cosign.log" 2>&1; then
      printf '%s\n' "$id"; return 0
    fi
  done
  grep -v '^WARNING' "$d/cosign.log" | tail -1
  return 1
}
