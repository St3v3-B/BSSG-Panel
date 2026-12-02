#!/usr/bin/env bash
# Fails when a test removes a container without its anonymous volumes (docker rm -f without -v): those volumes stay
# on the disk for ever. Part of `make check`; see CLAUDE.md, "Testen op deze machine".
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."
bad=$( {
  git grep -nE 'docker rm -f ' -- '*.sh' ':!deploy/panel-restore.sh' ':!deploy/uninstall.sh' ':!deploy/test-uninstall.sh' ':!scripts/check-test-cleanup.sh' | grep -vE 'rm -f -v|:[0-9]+:#' || true
  git grep -nE 'docker"?[(,] ?\[?"rm", "-f"|\{"rm", "-f"\}|ContainerRemoveOptions\{Force: true\}' -- '*_test.go' 'apps/web/server/*.ts' 'tests/*.ts' | grep -v '"-v"' || true
} )
if [ -n "$bad" ]; then
  printf 'check-test-cleanup: add -v (or RemoveVolumes: true), otherwise the volumes stay behind:\n%s\n' "$bad" >&2; exit 1
fi
echo "check-test-cleanup: ok"
