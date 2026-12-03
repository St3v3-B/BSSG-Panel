#!/usr/bin/env bash
# pass() geeft altijd 0, dus "A && pass || fail" is hier wel als if-then-else bedoeld.
# S_<naam>_* worden dynamisch gezet (srv_prepare, printf -v).
# shellcheck disable=SC2015,SC2154
# Tests voor deploy/ en templates/game/. Raakt de echte installatie niet:
# alles in een tijdelijke map, Docker-objecten met panel.test=true + eigen panel.instance.
#
#   deploy/test.sh              # alles; Minecraft één tegelijk, Velocity + 2x Paper als laatste
#   SKIP_MC=1 deploy/test.sh    # zonder Minecraft-servers (snel; SKIP_PAPER=1 werkt ook)
#   TESTS="node java velocity paper folia fabric proxy"  # selectie van de game-tests
#   PAPER_MEMORY=1280           # RAM-limiet per Minecraft-rooktest in MB (heap = RAM min 384 MB)
set -euo pipefail

REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
DEPLOY="$REPO/deploy"
INSTANCE="templates-ops-$$"
WORK="$(mktemp -d -t panel-deploy-test-XXXXXX)"
LABELS=(--label panel.test=true --label "panel.instance=$INSTANCE")
# No network check for the harbor-panel organisation (deploy/rebrand-migrate.sh): tests choose it themselves.
export PANEL_REBRAND_ORG_REACHABLE=0

pass() { printf '  ok   %s\n' "$*"; }
fail() { printf '  ERROR %s\n' "$*" >&2; exit 1; }
step() { printf '\n== %s\n' "$*"; }

cleanup() {
  set +e
  local ids
  mapfile -t ids < <(docker ps -aq --filter label=panel.test=true --filter "label=panel.instance=$INSTANCE")
  [ "${#ids[@]}" -gt 0 ] && docker rm -f -v "${ids[@]}" >/dev/null
  mapfile -t ids < <(docker network ls -q --filter label=panel.test=true --filter "label=panel.instance=$INSTANCE")
  [ "${#ids[@]}" -gt 0 ] && docker network rm "${ids[@]}" >/dev/null
  mapfile -t ids < <(docker volume ls -q --filter label=panel.test=true --filter "label=panel.instance=$INSTANCE")
  [ "${#ids[@]}" -gt 0 ] && docker volume rm "${ids[@]}" >/dev/null
  [ "${KEEP_WORK:-0}" = 1 ] && echo "work dir kept: $WORK" || rm -rf "$WORK"
}
trap cleanup EXIT

free_port() { python3 -c 'import socket;s=socket.socket();s.bind(("127.0.0.1",0));print(s.getsockname()[1])'; }

# ------------------------------------------------------------------ shellcheck
step "shellcheck"
mkdir -p "$WORK/sc"
for f in "$REPO"/templates/game/*.yaml; do
  node "$DEPLOY/test/template.mjs" "$f" get install.script > "$WORK/sc/$(basename "$f" .yaml).install.sh"
done
docker run --rm "${LABELS[@]}" \
  -v "$DEPLOY:/deploy:ro" -v "$WORK/sc:/templates:ro" \
  koalaman/shellcheck:v0.12.0 -x /deploy/install.sh /deploy/test.sh /deploy/join/join.sh /deploy/uninstall.sh /deploy/test-uninstall.sh \
    /deploy/mail.sh /deploy/dns-primary.sh /deploy/dns.sh /deploy/test/mail-stack.sh /deploy/panel-env-apply.sh /deploy/test-prebuilt.sh \
    /deploy/panel-backup.sh /deploy/panel-restore.sh /deploy/test-panel-dr.sh /deploy/mail/postfix/dns-resolver.sh /deploy/rebrand-migrate.sh \
    /deploy/upgrade.sh /deploy/lib/progress.sh /deploy/lib/embed-progress.sh /deploy/test-progress.sh \
    /deploy/node-update.sh /deploy/lib/release-verify.sh /deploy/test-node-update.sh \
  || fail "shellcheck deploy/*.sh"
pass "deploy/install.sh, deploy/test.sh, deploy/mail.sh, deploy/dns-primary.sh, deploy/test/mail-stack.sh, deploy/panel-env-apply.sh, deploy/test-prebuilt.sh, deploy/upgrade.sh, deploy/lib/progress.sh"
docker run --rm "${LABELS[@]}" -v "$DEPLOY/mail:/mail:ro" koalaman/shellcheck:v0.12.0 -s sh \
  /mail/tls.sh /mail/postfix/entrypoint.sh /mail/postfix/mail-reload.sh /mail/dovecot/entrypoint.sh /mail/dovecot/mail-reload.sh \
  /mail/rspamd/entrypoint.sh /mail/rspamd/mail-reload.sh || fail "shellcheck deploy/mail (POSIX sh)"
pass "deploy/mail entrypoints and mail-reload (POSIX sh)"
sc_files=()
for f in "$WORK"/sc/*.sh; do sc_files+=("/templates/$(basename "$f")"); done
docker run --rm "${LABELS[@]}" -v "$WORK/sc:/templates:ro" koalaman/shellcheck:v0.12.0 -s sh "${sc_files[@]}" \
  || fail "shellcheck install scripts of templates"
pass "install-scripts in templates/game (POSIX sh)"

# ------------------------------------------------------------------ rebrand (BSSG Panel -> Harbor Panel -> harbor-panel organisation)
step "rebrand-migrate.sh: signer identities, image prefix and registry, git remote"
(
  set +e
  # shellcheck source=/deploy/rebrand-migrate.sh
  source "$DEPLOY/rebrand-migrate.sh"
  ORG_ID=https://github.com/harbor-panel/Harbor-Panel/.github/workflows/release.yml@refs/heads/main
  NEW_ID=https://github.com/St3v3-B/Harbor-Panel/.github/workflows/release.yml@refs/heads/main
  OLD_ID=https://github.com/St3v3-B/BSSG-Panel/.github/workflows/release.yml@refs/heads/main
  ids() { release_signer_identities "$1" | tr '\n' ' '; }
  [ "$(ids 0.9.2)" = "$ORG_ID " ] && pass "0.9.2: only harbor-panel/Harbor-Panel" || fail "identities 0.9.2: $(ids 0.9.2)"
  [ "$(ids 0.10.0)" = "$ORG_ID " ] && [ "$(ids 1.2.3)" = "$ORG_ID " ] && pass "0.10.0, 1.2.3: only harbor-panel/Harbor-Panel" || fail "identities 1.2.3: $(ids 1.2.3)"
  [ "$(ids 0.9.1)" = "$ORG_ID $NEW_ID " ] && pass "0.9.1: organisation and St3v3-B/Harbor-Panel" || fail "identities 0.9.1: $(ids 0.9.1)"
  [ "$(ids 0.9.0)" = "$ORG_ID $NEW_ID " ] && pass "0.9.0: organisation and St3v3-B/Harbor-Panel" || fail "identities 0.9.0: $(ids 0.9.0)"
  [ "$(ids 0.8.0)" = "$ORG_ID $NEW_ID $OLD_ID " ] && pass "0.8.0: all three" || fail "identities 0.8.0: $(ids 0.8.0)"
  [ "$(ids 0.8.12)" = "$ORG_ID $NEW_ID $OLD_ID " ] && pass "0.8.12: all three" || fail "identities 0.8.12: $(ids 0.8.12)"
  [ "$(ids 0.7.4)" = "$ORG_ID $NEW_ID $OLD_ID " ] && pass "0.7.4: all three" || fail "identities 0.7.4: $(ids 0.7.4)"
  [ "$(ids "")" = "$ORG_ID " ] && [ "$(ids garbage)" = "$ORG_ID " ] && [ "$(ids 0.9.1.1)" = "$ORG_ID " ] \
    && pass "no/invalid version: only the organisation" || fail "identities without version"
  for v in 0.8.0 0.9.1 0.9.2; do
    # No wildcards: every line is exactly release.yml on refs/heads/main of one of the three repositories.
    release_signer_identities "$v" | grep -vxF -e "$ORG_ID" -e "$NEW_ID" -e "$OLD_ID" | grep . >/dev/null && fail "unexpected identity for $v"
    release_signer_identities "$v" | grep -e '\*' -e 'php-images' -e 'refs/heads/dev' -e 'someone/' -e 'harbor-panel/BSSG' >/dev/null && fail "identity pattern for $v"
  done
  pass "only the exact release.yml@refs/heads/main identities (no other organisation, repo, workflow or branch)"

  L=ghcr.io/st3v3-b/bssg-panel- U=ghcr.io/st3v3-b/harbor-panel- H=ghcr.io/harbor-panel/harbor-panel-
  [ "$(migrated_image_prefix $L)" = $H ] && [ "$(migrated_image_prefix $U)" = $H ] && pass "old default prefixes, no tag -> organisation" || fail "old prefixes without tag"
  [ "$(migrated_image_prefix $L 0.9.2)" = $H ] && pass "bssg-panel-, tag 0.9.2 -> ghcr.io/harbor-panel/harbor-panel-" || fail "bssg prefix 0.9.2"
  [ "$(migrated_image_prefix $U 0.9.2)" = $H ] && pass "st3v3-b/harbor-panel-, tag 0.9.2 -> ghcr.io/harbor-panel/harbor-panel-" || fail "st3v3-b prefix 0.9.2"
  [ "$(migrated_image_prefix $L 0.9.0)" = $U ] && [ "$(migrated_image_prefix $L 0.9.1)" = $U ] && pass "bssg-panel-, tag 0.9.0/0.9.1 -> st3v3-b/harbor-panel- (those images only exist there)" || fail "bssg prefix 0.9.x"
  [ "$(migrated_image_prefix $U 0.9.1)" = $U ] && pass "st3v3-b/harbor-panel-, tag 0.9.1 -> stays" || fail "st3v3-b prefix 0.9.1"
  [ "$(migrated_image_prefix $L 0.8.0)" = $L ] && pass "bssg-panel-, tag 0.8.0 -> stays (images only under the old name)" || fail "old prefix 0.8.0"
  [ "$(migrated_image_prefix $U 0.8.0)" = $U ] && pass "never back to an older name" || fail "prefix went backwards"
  for p in registry.panel.test:5000/acme/bssg-panel- $H ghcr.io/other/bssg-panel- ghcr.io/other/harbor-panel- ghcr.io/harbor-panel/bssg-panel- ""; do
    [ "$(migrated_image_prefix "$p" 0.9.2)" = "$p" ] || fail "custom prefix '$p' changed"
  done
  pass "custom, current and empty prefixes stay"
  [ "$(migrated_image_registry ghcr.io/st3v3-b 0.9.2)" = ghcr.io/harbor-panel ] && pass "registry ghcr.io/st3v3-b, tag 0.9.2 -> ghcr.io/harbor-panel" || fail "registry 0.9.2"
  [ "$(migrated_image_registry ghcr.io/st3v3-b 0.9.1)" = ghcr.io/st3v3-b ] && [ "$(migrated_image_registry ghcr.io/st3v3-b)" = ghcr.io/st3v3-b ] \
    && pass "registry ghcr.io/st3v3-b, tag 0.9.1 or none -> stays (rollback to 0.9.x keeps working)" || fail "registry 0.9.1"
  [ "$(migrated_image_registry registry.panel.test:5000/acme 0.9.2)" = registry.panel.test:5000/acme ] && pass "custom registry stays" || fail "custom registry"
  [ "$(release_image_registry ghcr.io/harbor-panel 0.9.1)" = ghcr.io/st3v3-b ] && [ "$(release_image_registry ghcr.io/st3v3-b 0.9.2)" = ghcr.io/harbor-panel ] \
    && [ "$(release_image_registry ghcr.io/harbor-panel 0.9.2)" = ghcr.io/harbor-panel ] && [ "$(release_image_registry registry.panel.test:5000/acme 0.9.1)" = registry.panel.test:5000/acme ] \
    && pass "release_image_registry: a default registry follows the release, a mirror stays" || fail "release_image_registry"
  [ "$(release_download_base 0.9.1)" = https://github.com/St3v3-B/Harbor-Panel/releases/download ] \
    && [ "$(release_download_base 0.9.2)" = https://github.com/harbor-panel/Harbor-Panel/releases/download ] \
    && pass "release_download_base: up to 0.9.1 St3v3-B, later the organisation" || fail "release_download_base"

  E="$WORK/rebrand"; mkdir -p "$E"
  mkenv() { printf 'PANEL_DOMAIN=panel.test\nPANEL_IMAGE_REGISTRY=%s\nPANEL_IMAGE_PREFIX=%s\nPANEL_IMAGE_TAG=%s\nNODE_TOKEN=x\n' "${4:-ghcr.io/st3v3-b}" "$2" "$3" > "$E/$1"; chmod 600 "$E/$1"; }
  envp() { sed -n 's/^PANEL_IMAGE_PREFIX=//p' "$E/$1"; }
  envr() { sed -n 's/^PANEL_IMAGE_REGISTRY=//p' "$E/$1"; }
  mkenv old.env $L 0.9.2
  bash "$DEPLOY/rebrand-migrate.sh" --dry-run --env-file "$E/old.env" --repo "$E/none" > "$E/dry.out"
  [ "$(envp old.env)" = $L ] && grep -q "would set PANEL_IMAGE_PREFIX=$H" "$E/dry.out" && grep -q "would set PANEL_IMAGE_REGISTRY=ghcr.io/harbor-panel" "$E/dry.out" \
    && pass "dry-run: prints, panel.env unchanged" || fail "dry-run changed panel.env"
  bash "$DEPLOY/rebrand-migrate.sh" --env-file "$E/old.env" --repo "$E/none" > /dev/null
  [ "$(envp old.env) $(envr old.env)" = "$H ghcr.io/harbor-panel" ] && pass "panel.env with bssg-panel-, tag 0.9.2: prefix and registry -> organisation" || fail "bssg prefix not migrated: $(envp old.env)"
  [ "$(stat -c %a "$E/old.env")" = 600 ] && grep -qx NODE_TOKEN=x "$E/old.env" && [ "$(wc -l < "$E/old.env")" = 5 ] \
    && pass "panel.env: mode 600 and other lines kept" || fail "panel.env damaged"
  [ -z "$(bash "$DEPLOY/rebrand-migrate.sh" --env-file "$E/old.env" --repo "$E/none")" ] && pass "second run: nothing to do (idempotent)" || fail "not idempotent"
  mkenv user.env $U 0.9.2
  bash "$DEPLOY/rebrand-migrate.sh" --env-file "$E/user.env" --repo "$E/none" > /dev/null
  [ "$(envp user.env) $(envr user.env)" = "$H ghcr.io/harbor-panel" ] && pass "panel.env with st3v3-b/harbor-panel-, tag 0.9.2 -> organisation" || fail "st3v3-b prefix not migrated: $(envp user.env)"
  mkenv u91.env $U 0.9.1
  bash "$DEPLOY/rebrand-migrate.sh" --env-file "$E/u91.env" --repo "$E/none" > /dev/null
  [ "$(envp u91.env) $(envr u91.env)" = "$U ghcr.io/st3v3-b" ] && pass "tag 0.9.1: prefix and registry stay until install.sh picks a newer release" || fail "0.9.1 changed"
  mkenv b90.env $L 0.9.0
  bash "$DEPLOY/rebrand-migrate.sh" --env-file "$E/b90.env" --repo "$E/none" > /dev/null
  [ "$(envp b90.env) $(envr b90.env)" = "$U ghcr.io/st3v3-b" ] && pass "bssg-panel-, tag 0.9.0 -> st3v3-b/harbor-panel- (as in 0.9.0)" || fail "0.9.0 prefix: $(envp b90.env)"
  mkenv own.env registry.panel.test:5000/acme/harbor-panel- 0.9.2 registry.panel.test:5000/acme
  bash "$DEPLOY/rebrand-migrate.sh" --env-file "$E/own.env" --repo "$E/none" > /dev/null
  [ "$(envp own.env) $(envr own.env)" = "registry.panel.test:5000/acme/harbor-panel- registry.panel.test:5000/acme" ] && pass "custom prefix and registry stay" || fail "custom prefix changed"
  mkenv o8.env $L 0.8.0
  bash "$DEPLOY/rebrand-migrate.sh" --env-file "$E/o8.env" --repo "$E/none" > /dev/null
  [ "$(envp o8.env)" = $L ] && pass "prefix with tag 0.8.0 stays until install.sh picks a release" || fail "0.8.0 prefix changed"

  remote() { git -C "$E/r" config --get remote.origin.url; }
  try_remote() { # try_remote <reachable 1|0> <url> <expected after>
    rm -rf "$E/r"; git init -q "$E/r"; git -C "$E/r" remote add origin "$2"
    PANEL_REBRAND_ORG_REACHABLE="$1" bash "$DEPLOY/rebrand-migrate.sh" --dry-run --env-file "$E/none.env" --repo "$E/r" > /dev/null
    [ "$(remote)" = "$2" ] || fail "dry-run changed the remote $2"
    PANEL_REBRAND_ORG_REACHABLE="$1" bash "$DEPLOY/rebrand-migrate.sh" --env-file "$E/none.env" --repo "$E/r" > /dev/null
    [ "$(remote)" = "$3" ] || fail "remote $2 (organisation reachable: $1) -> $(remote), expected $3"
  }
  for old in St3v3-B/BSSG-Panel St3v3-B/Harbor-Panel; do
    try_remote 1 "https://github.com/$old.git" https://github.com/harbor-panel/Harbor-Panel.git
    try_remote 1 "https://github.com/$old" https://github.com/harbor-panel/Harbor-Panel
    try_remote 1 "git@github.com:$old.git" git@github.com:harbor-panel/Harbor-Panel.git
  done
  pass "exactly an old URL (BSSG-Panel or St3v3-B/Harbor-Panel; https with/without .git, ssh) -> organisation; dry-run leaves it"
  try_remote 0 https://github.com/St3v3-B/BSSG-Panel.git https://github.com/St3v3-B/Harbor-Panel.git
  try_remote 0 git@github.com:St3v3-B/BSSG-Panel.git git@github.com:St3v3-B/Harbor-Panel.git
  try_remote 0 https://github.com/St3v3-B/Harbor-Panel.git https://github.com/St3v3-B/Harbor-Panel.git
  pass "organisation not reachable yet (before the transfer): BSSG-Panel -> St3v3-B/Harbor-Panel, St3v3-B/Harbor-Panel stays"
  # The real check: git ls-remote through the checkout (its url.*.insteadOf applies). An organisation URL that leads to a
  # local repository counts as reachable, one that leads to a missing path not.
  git init -q --bare "$E/org.git"; git -C "$E/org.git" symbolic-ref HEAD refs/heads/main
  rm -rf "$E/seed"; git init -q "$E/seed"; git -C "$E/seed" -c user.name=t -c user.email=t@panel.test commit -q --allow-empty -m x
  git -C "$E/seed" push -q "$E/org.git" HEAD:refs/heads/main
  rm -rf "$E/r"; git init -q "$E/r"; git -C "$E/r" remote add origin https://github.com/St3v3-B/Harbor-Panel.git
  git -C "$E/r" config "url.$E/org.git.insteadOf" https://github.com/harbor-panel/Harbor-Panel.git
  env -u PANEL_REBRAND_ORG_REACHABLE bash "$DEPLOY/rebrand-migrate.sh" --env-file "$E/none.env" --repo "$E/r" > /dev/null
  [ "$(remote)" = https://github.com/harbor-panel/Harbor-Panel.git ] && pass "probe: organisation answers -> moved" || fail "probe reachable: $(remote)"
  rm -rf "$E/r"; git init -q "$E/r"; git -C "$E/r" remote add origin https://github.com/St3v3-B/Harbor-Panel.git
  git -C "$E/r" config "url.$E/missing.git.insteadOf" https://github.com/harbor-panel/Harbor-Panel.git
  env -u PANEL_REBRAND_ORG_REACHABLE bash "$DEPLOY/rebrand-migrate.sh" --env-file "$E/none.env" --repo "$E/r" > /dev/null
  [ "$(remote)" = https://github.com/St3v3-B/Harbor-Panel.git ] && pass "probe: organisation does not answer -> stays" || fail "probe unreachable: $(remote)"
  for u in https://github.com/someone/BSSG-Panel.git https://github.com/someone/Harbor-Panel.git https://github.com/St3v3-B/BSSG-Panel.git/ \
           https://github.com/st3v3-b/bssg-panel.git https://github.com/st3v3-b/harbor-panel.git https://github.com/other-org/Harbor-Panel.git \
           https://gitlab.example/St3v3-B/Harbor-Panel.git https://github.com/harbor-panel/Harbor-Panel.git /srv/origin.git; do
    try_remote 1 "$u" "$u"
  done
  pass "any other remote (fork, other organisation, mirror, other spelling, local path, already moved) stays"
) || fail "rebrand-migrate.sh"

# ------------------------------------------------------------------ compose
step "docker compose config"
TEST_ENV="$WORK/test.env"
sed -e 's/^PANEL_DOMAIN=.*/PANEL_DOMAIN=panel.test/' \
    -e 's/^NODE_DOMAIN=.*/NODE_DOMAIN=node1.test/' \
    -e 's/^ACME_EMAIL=.*/ACME_EMAIL=it@panel.test/' \
    "$DEPLOY/panel.env.example" > "$TEST_ENV"
# MARIADB_ROOT_PASSWORD staat leeg in het voorbeeld; voor de test een vaste waarde.
sed -i '/^MARIADB_ROOT_PASSWORD=/d' "$TEST_ENV"
echo "MARIADB_ROOT_PASSWORD=testtesttesttest" >> "$TEST_ENV"
# Idem POSTGRES_PASSWORD (compose weigert zonder; install.sh genereert hem).
sed -i 's/^POSTGRES_PASSWORD=.*/POSTGRES_PASSWORD=testtesttesttest/' "$TEST_ENV"
# Idem voor de phpMyAdmin-geheimen (install.sh genereert ze).
sed -i '/^PMA_SHARED_SECRET=/d;/^PMA_BLOWFISH_SECRET=/d' "$TEST_ENV"
printf 'PMA_SHARED_SECRET=%s\nPMA_BLOWFISH_SECRET=%s\n' "$(printf 's%.0s' {1..40})" "$(printf 'b%.0s' {1..40})" >> "$TEST_ENV"
compose() { PANEL_ENV_FILE="$TEST_ENV" docker compose --env-file "$TEST_ENV" -f "$DEPLOY/docker-compose.yml" "$@"; }
compose config -q || fail "compose config"
CFG="$(compose config --format json)"
check_cfg() { # beschrijving, node-expressie op c (de config)
  node -e "const c=JSON.parse(require('fs').readFileSync(0,'utf8')); if(!($2)) process.exit(1)" <<<"$CFG" \
    && pass "$1" || fail "$1"
}
check_cfg "services panel, postgres, redis, mariadb, caddy" \
  "['panel','postgres','redis','mariadb','caddy'].every(s=>c.services[s])"
check_cfg "labels panel.managed/instance op alle services, netwerken en volumes" \
  "[...Object.values(c.services),...Object.values(c.networks),...Object.values(c.volumes)].every(o=>o.labels&&o.labels['panel.managed']==='true'&&o.labels['panel.instance']==='main')"
check_cfg "panel only publishes 127.0.0.1:3000" \
  "c.services.panel.ports.length===1&&c.services.panel.ports[0].host_ip==='127.0.0.1'&&c.services.panel.ports[0].published==='3000'"
check_cfg "postgres, redis en mariadb publiceren niets" "!c.services.postgres.ports&&!c.services.redis.ports&&!c.services.mariadb.ports&&!c.services.mariadb.expose"
check_cfg "mariadb: panel-mariadb, mariadb:11, root password from env, volume panel-mariadb-data" \
  "(m=>m.container_name==='panel-mariadb'&&m.image==='mariadb:11'&&m.environment.MARIADB_ROOT_PASSWORD==='testtesttesttest'&&m.volumes.some(v=>v.target==='/var/lib/mysql'&&v.source==='mariadb_data')&&c.volumes.mariadb_data.name==='panel-mariadb-data')(c.services.mariadb)"
check_cfg "mariadb: non-root, read-only, caps dropped, no-new-privileges, healthcheck" \
  "(m=>m.user==='999:999'&&m.read_only&&m.cap_drop.includes('ALL')&&m.security_opt.some(o=>o.startsWith('no-new-privileges'))&&m.healthcheck.test.includes('healthcheck.sh'))(c.services.mariadb)"
check_cfg "network panel-db: internal, only mariadb (alias mariadb), not panel and caddy" \
  "c.networks.db.name==='panel-db'&&c.networks.db.internal===true&&Object.entries(c.services).filter(([,v])=>v.networks&&'db' in v.networks).map(([k])=>k).join()==='mariadb'&&c.services.mariadb.networks.db.aliases.includes('mariadb')"
check_cfg "mariadb on panel-backend (panel reaches it as mariadb:3306)" "'backend' in c.services.mariadb.networks&&'backend' in c.services.panel.networks"
if PANEL_ENV_FILE="$TEST_ENV" docker compose --env-file <(grep -v '^MARIADB_ROOT_PASSWORD=' "$TEST_ENV") -f "$DEPLOY/docker-compose.yml" config -q >/dev/null 2>&1; then
  fail "compose without MARIADB_ROOT_PASSWORD should fail"
fi
pass "compose without MARIADB_ROOT_PASSWORD fails (no empty root password)"
check_cfg "caddy publishes 80 and 443, not the admin API (2019)" \
  "(p=>p.some(x=>x.published==='80'&&!x.host_ip)&&p.some(x=>x.published==='443'&&!x.host_ip)&&!p.some(x=>x.target===2019||x.published==='2019'))(c.services.caddy.ports)"
check_cfg "caddy mount /run/panel, Caddyfile, global.d, /data en /config" \
  "(v=>v.some(x=>x.target==='/run/panel'&&x.source==='/run/panel')&&v.some(x=>x.target==='/etc/caddy/Caddyfile'&&x.source.endsWith('/deploy/caddy/Caddyfile')&&x.read_only)&&v.some(x=>x.target==='/etc/caddy/global.d'&&x.source.endsWith('/deploy/caddy/global.d')&&x.read_only)&&v.some(x=>x.target==='/data'&&x.type==='volume')&&v.some(x=>x.target==='/config'&&x.type==='volume'))(c.services.caddy.volumes)"
check_cfg "caddy gets PANEL_DOMAIN, NODE_DOMAIN, ACME_EMAIL and no other secrets" \
  "(e=>e.PANEL_DOMAIN==='panel.test'&&e.NODE_DOMAIN==='node1.test'&&e.ACME_EMAIL==='it@panel.test'&&!('NODE_TOKEN' in e)&&!('PANEL_ENCRYPTION_KEY' in e))(c.services.caddy.environment)"
check_cfg "caddy without --resume (default command)" "!c.services.caddy.command||!JSON.stringify(c.services.caddy.command).includes('resume')"
# Caddyfile van web-hosting valideren met precies deze env en mounts.
mkdir -p "$WORK/run"
docker run --rm "${LABELS[@]}" -e PANEL_DOMAIN=panel.test -e NODE_DOMAIN=node1.test -e ACME_EMAIL=it@panel.test \
  -v "$DEPLOY/caddy/Caddyfile:/etc/caddy/Caddyfile:ro" -v "$DEPLOY/caddy/global.d:/etc/caddy/global.d:ro" \
  -v "$WORK/run:/run/panel" caddy:2 caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile >"$WORK/caddy-validate.log" 2>&1 \
  && pass "caddy validate (Caddyfile + global.d)" || { cat "$WORK/caddy-validate.log"; fail "caddy validate"; }
check_cfg "caddy-containernaam = CADDY_CONTAINER (panel-caddy)" "c.services.caddy.container_name==='panel-caddy'"
check_cfg "panel: env_file read + NODE_DOMAIN to host-gateway" \
  "c.services.panel.extra_hosts.some(h=>/^node1\\.test[:=]host-gateway$/.test(h))&&c.services.panel.environment.NODE_DOMAIN==='node1.test'"
check_cfg "backend-netwerk is intern" "c.networks.backend.internal===true"
check_cfg "phpmyadmin: eigen image, geen poorten, alleen netwerken backend en pma, caps beperkt" \
  "(p=>p.container_name==='panel-phpmyadmin'&&!p.ports&&Object.keys(p.networks).sort().join()==='backend,pma'&&p.cap_drop.includes('ALL')&&p.security_opt.some(o=>o.startsWith('no-new-privileges')))(c.services.phpmyadmin)"
check_cfg "phpmyadmin: absolute URI, MariaDB-host, geheimen uit env" \
  "(e=>e.PMA_ABSOLUTE_URI==='https://panel.test/phpmyadmin/'&&e.PMA_DB_HOST==='panel-mariadb'&&e.PMA_PANEL_URL==='http://panel:3000'&&e.PMA_SHARED_SECRET.length>=32&&e.PMA_BLOWFISH_SECRET.length>=32&&!('NODE_TOKEN' in e)&&!('MARIADB_ROOT_PASSWORD' in e))(c.services.phpmyadmin.environment)"
check_cfg "netwerk panel-pma: intern, alleen caddy en phpmyadmin (Caddy niet op backend)" \
  "c.networks.pma.name==='panel-pma'&&c.networks.pma.internal===true&&Object.entries(c.services).filter(([,v])=>v.networks&&'pma' in v.networks).map(([k])=>k).sort().join()==='caddy,phpmyadmin'&&!('backend' in c.services.caddy.networks)"
if PANEL_ENV_FILE="$TEST_ENV" docker compose --env-file <(grep -v '^PMA_SHARED_SECRET=' "$TEST_ENV") -f "$DEPLOY/docker-compose.yml" config -q >/dev/null 2>&1; then
  fail "compose without PMA_SHARED_SECRET should fail"
fi
pass "compose without PMA_SHARED_SECRET fails"
# shellcheck disable=SC2016
grep -q '^      - \${PANEL_ENV_FILE:-/etc/panel/panel.env}$' "$DEPLOY/docker-compose.yml" \
  && pass "env_file defaults to /etc/panel/panel.env" || fail "env_file defaults to /etc/panel/panel.env"

# ------------------------------------------------------------------ mail profile
step "compose profile mail"
MAIL_SVCS="['postfix','dovecot','rspamd','clamav','unbound','mail-redis']"
check_cfg "without the profile: no mail services; caddy without mail site (MAIL_CADDY empty)" \
  "$MAIL_SVCS.every(s=>!c.services[s])&&!c.services.caddy.environment.MAIL_CADDY"
check_cfg "postgres on panel-mail-db (internal, label role=mail), the only member without the profile" \
  "c.networks['mail-db'].name==='panel-mail-db'&&c.networks['mail-db'].internal===true&&'mail-db' in c.services.postgres.networks&&Object.entries(c.services).filter(([,v])=>v.networks&&'mail-db' in v.networks).map(([k])=>k).join()==='postgres'"
MAIL_ENV="$WORK/mail.env"
{ cat "$TEST_ENV"; printf 'MAIL_HOSTNAME=mail.panel.test\nMAIL_DB_PASSWORD=%s\nMAIL_MASTER_PASSWORD=%s\nCOMPOSE_PROFILES=mail\n' "$(printf 'm%.0s' {1..24})" "$(printf 'w%.0s' {1..24})"; } > "$MAIL_ENV"
MCFG="$(PANEL_ENV_FILE="$MAIL_ENV" docker compose --env-file "$MAIL_ENV" -f "$DEPLOY/docker-compose.yml" config --format json)" \
  || fail "compose config with COMPOSE_PROFILES=mail"
check_mail() { node -e "const c=JSON.parse(require('fs').readFileSync(0,'utf8')); if(!($2)) process.exit(1)" <<<"$MCFG" && pass "$1" || fail "$1"; }
check_mail "COMPOSE_PROFILES=mail in the env file: all mail services, container names panel-*" \
  "$MAIL_SVCS.every(s=>c.services[s]&&c.services[s].container_name==='panel-'+s)"
check_mail "mail services: labels managed/instance main + panel.role=mail, volumes and networks too" \
  "[...$MAIL_SVCS.map(s=>c.services[s]),c.networks.mail,c.networks['mail-db'],...['vmail','postfix_spool','rspamd_data','mail_dkim','clamav_db','mail_redis'].map(v=>c.volumes[v])].every(o=>o.labels['panel.managed']==='true'&&o.labels['panel.instance']==='main'&&o.labels['panel.role']==='mail')"
check_mail "volume names panel-vmail, panel-postfix-spool, panel-rspamd-data, panel-mail-dkim, panel-clamav-db, panel-mail-redis" \
  "['vmail:panel-vmail','postfix_spool:panel-postfix-spool','rspamd_data:panel-rspamd-data','mail_dkim:panel-mail-dkim','clamav_db:panel-clamav-db','mail_redis:panel-mail-redis'].every(x=>{const [k,n]=x.split(':');return c.volumes[k].name===n})"
check_mail "ports: postfix 25/465/587, dovecot 993/4190, the rest nothing" \
  "(p=>p('postfix')==='25,465,587'&&p('dovecot')==='4190,993'&&['rspamd','clamav','unbound','mail-redis'].every(s=>!c.services[s].ports))(s=>(c.services[s].ports||[]).map(x=>x.published).sort().join())"
check_mail "networks: postfix/dovecot on mail-db + mail, the rest only mail; panel-mail has internet" \
  "['postfix','dovecot'].every(s=>Object.keys(c.services[s].networks).sort().join()==='mail,mail-db')&&['rspamd','clamav','unbound','mail-redis'].every(s=>Object.keys(c.services[s].networks).join()==='mail')&&c.networks.mail.name==='panel-mail'&&!c.networks.mail.internal"
check_mail "postfix + dovecot: caddy_data read-only on /data, config read-only, MAIL_HOSTNAME + MAIL_DB_PASSWORD from env" \
  "['postfix','dovecot'].every(s=>{const v=c.services[s].volumes,e=c.services[s].environment;return v.some(x=>x.source==='caddy_data'&&x.target==='/data'&&x.read_only)&&v.some(x=>x.target==='/etc/panel-mail'&&x.read_only)&&e.MAIL_HOSTNAME==='mail.panel.test'&&e.MAIL_DB_PASSWORD.length>=16&&!('NODE_TOKEN' in e)})"
check_mail "MAIL_MASTER_PASSWORD only for dovecot (not postfix, rspamd or caddy)" \
  "c.services.dovecot.environment.MAIL_MASTER_PASSWORD.length>=16&&['postfix','rspamd','caddy'].every(s=>!('MAIL_MASTER_PASSWORD' in (c.services[s].environment||{})))"
check_mail "vmail on /var/vmail (dovecot), DKIM volume on /var/lib/rspamd/dkim (rspamd)" \
  "c.services.dovecot.volumes.some(x=>x.source==='vmail'&&x.target==='/var/vmail')&&c.services.rspamd.volumes.some(x=>x.source==='mail_dkim'&&x.target==='/var/lib/rspamd/dkim')"
check_mail "caddy: MAIL_CADDY=on and MAIL_HOSTNAME when MAIL_HOSTNAME is set" \
  "c.services.caddy.environment.MAIL_CADDY==='on'&&c.services.caddy.environment.MAIL_HOSTNAME==='mail.panel.test'"
for mc in "" on; do
  docker run --rm "${LABELS[@]}" -e PANEL_DOMAIN=panel.test -e NODE_DOMAIN=node1.test -e ACME_EMAIL=it@panel.test \
    -e MAIL_HOSTNAME=mail.panel.test -e MAIL_CADDY="$mc" \
    -v "$DEPLOY/caddy/Caddyfile:/etc/caddy/Caddyfile:ro" -v "$DEPLOY/caddy/global.d:/etc/caddy/global.d:ro" \
    -v "$DEPLOY/caddy/mail:/etc/caddy/mail:ro" -v "$WORK/run:/run/panel" \
    caddy:2 caddy adapt --config /etc/caddy/Caddyfile --adapter caddyfile >"$WORK/caddy-mail.json" 2>"$WORK/caddy-mail.log" \
    || { cat "$WORK/caddy-mail.log"; fail "caddy adapt with MAIL_CADDY=$mc"; }
  if [ "$mc" = on ]; then
    grep -q '"mail.panel.test"' "$WORK/caddy-mail.json" && pass "Caddyfile: site mail.panel.test when MAIL_CADDY=on" || fail "no mail site with MAIL_CADDY=on"
    node "$DEPLOY/test/caddy-headers.cjs" "$WORK/caddy-mail.json" 2>"$WORK/caddy-hdr.log" \
      && pass "Caddyfile: mail site -> panel:3000 with X-Panel-Site: webmail; panel + node sites strip X-Panel-Site" \
      || { cat "$WORK/caddy-hdr.log"; fail "X-Panel-Site headers in the Caddy config"; }
  else
    ! grep -q 'mail.panel.test' "$WORK/caddy-mail.json" && pass "Caddyfile: no mail site without MAIL_CADDY" || fail "mail site without MAIL_CADDY"
  fi
done

# Quarantine and message trace (docs/mail.md): long queue ids, Rspamd postfilter with the allowlist map.
grep -qx 'enable_long_queue_ids = yes' "$DEPLOY/mail/postfix/main.cf" && grep -qx 'maillog_file = /dev/stdout' "$DEPLOY/mail/postfix/main.cf" \
  && pass "postfix: long queue ids, log on stdout (message trace reads the Docker logs)" || fail "postfix main.cf: enable_long_queue_ids/maillog_file"
L="$DEPLOY/mail/rspamd/rspamd.local.lua"
grep -q "name = 'PANEL_QUARANTINE'" "$L" && grep -q "flags = 'empty,nostat,ignore_passthrough'" "$L" && grep -q "url = '/var/lib/rspamd/dkim/quarantine-allow.map'" "$L" \
  && grep -q "action = 'quarantine'" "$L" && grep -q "PANEL_TRACE %s" "$L" \
  && pass "rspamd: PANEL_QUARANTINE postfilter (also after pre-results), allowlist map, PANEL_TRACE log line" || fail "rspamd.local.lua: quarantine postfilter"
grep -q 'milter = "quarantine";' "$DEPLOY/mail/rspamd/local.d/actions.conf" && grep -q 'flags = \["no_threshold"\];' "$DEPLOY/mail/rspamd/local.d/actions.conf" \
  && pass "rspamd: custom action quarantine (no_threshold, milter quarantine)" || fail "rspamd local.d/actions.conf: action quarantine"
grep -q 'quarantine-allow.map' "$DEPLOY/mail/rspamd/Dockerfile" && grep -q 'quarantine-allow.map' "$DEPLOY/mail/rspamd/entrypoint.sh" \
  && pass "rspamd image/entrypoint create an empty quarantine-allow.map" || fail "quarantine-allow.map not created in the image"

# deploy/mail.sh: switch COMPOSE_PROFILES in the env file (dry run: docker compose only printed).
MS_ENV="$WORK/mailsh.env"
grep -v '^COMPOSE_PROFILES=' "$MAIL_ENV" > "$MS_ENV"; echo 'COMPOSE_PROFILES=other' >> "$MS_ENV"; chmod 600 "$MS_ENV"
PANEL_ENV_FILE="$MS_ENV" MAIL_DRY_RUN=0 bash "$DEPLOY/mail.sh" bogus >/dev/null 2>&1 && fail "mail.sh bogus should fail" || true
# Only write_profiles really runs: docker is replaced by a stub that logs its arguments.
mkdir -p "$WORK/stubbin"; printf '#!/bin/sh\necho "docker $*" >> "%s"\n' "$WORK/mailsh-docker.log" > "$WORK/stubbin/docker"; chmod +x "$WORK/stubbin/docker"
PATH="$WORK/stubbin:$PATH" PANEL_ENV_FILE="$MS_ENV" bash "$DEPLOY/mail.sh" enable || fail "mail.sh enable"
grep -qx 'COMPOSE_PROFILES=other,mail' "$MS_ENV" && [ "$(stat -c %a "$MS_ENV")" = 600 ] && pass "mail.sh enable: COMPOSE_PROFILES=other,mail (chmod 600 kept)" || fail "mail.sh enable did not set COMPOSE_PROFILES"
grep -q 'compose --env-file .* up -d --build --no-deps mail-redis unbound clamav rspamd dovecot postfix$' "$WORK/mailsh-docker.log" \
  && grep -q 'up -d --no-deps --no-build caddy$' "$WORK/mailsh-docker.log" && pass "mail.sh enable: up of the mail services (--no-deps) + caddy" || { cat "$WORK/mailsh-docker.log"; fail "mail.sh enable compose calls"; }
PATH="$WORK/stubbin:$PATH" PANEL_ENV_FILE="$MS_ENV" bash "$DEPLOY/mail.sh" disable || fail "mail.sh disable"
grep -qx 'COMPOSE_PROFILES=other' "$MS_ENV" && grep -q -- '--profile mail stop mail-redis unbound clamav rspamd dovecot postfix$' "$WORK/mailsh-docker.log" \
  && pass "mail.sh disable: mail out of COMPOSE_PROFILES, services stopped" || fail "mail.sh disable"
sed -i 's/^MAIL_HOSTNAME=.*/MAIL_HOSTNAME=/' "$MS_ENV"
rc=0; PATH="$WORK/stubbin:$PATH" PANEL_ENV_FILE="$MS_ENV" bash "$DEPLOY/mail.sh" enable >/dev/null 2>&1 || rc=$?
[ "$rc" = 3 ] && grep -qx 'COMPOSE_PROFILES=other' "$MS_ENV" && pass "mail.sh enable without MAIL_HOSTNAME: exit 3 (mail_not_configured), nothing changed" || fail "mail.sh enable without MAIL_HOSTNAME: rc=$rc"

# Own DNS (profile dns, docs/dns.md): compose config without and with the profile, and deploy/dns-primary.sh.
check_cfg "without the profile dns: no pdns/dnsdist, nothing on port 53; postgres on panel-dns-db, panel on panel-dns-api" \
  "!c.services.pdns&&!c.services.dnsdist&&'dns-db' in c.services.postgres.networks&&'dns-api' in c.services.panel.networks&&c.networks['dns-db'].internal===true&&c.networks['dns-api'].internal===true"
DNS_ENV="$WORK/dns.env"
{ grep -v '^COMPOSE_PROFILES=\|^DNS_PRIMARY_HOSTNAME=\|^PDNS_API_KEY=\|^PDNS_DB_PASSWORD=' "$TEST_ENV"; printf 'DNS_BIND_ADDR=192.0.2.53\nDNS_PRIMARY_HOSTNAME=ns1.panel.test\nPDNS_API_KEY=%s\nPDNS_DB_PASSWORD=%s\nCOMPOSE_PROFILES=other\n' "$(printf 'k%.0s' {1..32})" "$(printf 'p%.0s' {1..24})"; } > "$DNS_ENV"
chmod 600 "$DNS_ENV"
DCFG="$(PANEL_ENV_FILE="$DNS_ENV" COMPOSE_PROFILES=dns docker compose --env-file "$DNS_ENV" -f "$DEPLOY/docker-compose.yml" config --format json)" \
  || fail "compose config with COMPOSE_PROFILES=dns"
check_dns() { node -e "const c=JSON.parse(require('fs').readFileSync(0,'utf8')); if(!($2)) process.exit(1)" <<<"$DCFG" && pass "$1" || fail "$1"; }
check_dns "profile dns: panel-pdns + panel-dnsdist, upstream images pinned by digest, labels role=dns" \
  "c.services.pdns.container_name==='panel-pdns'&&c.services.dnsdist.container_name==='panel-dnsdist'&&/^powerdns\/pdns-auth-50:5\.0\.\d+@sha256:[0-9a-f]{64}$/.test(c.services.pdns.image)&&/^powerdns\/dnsdist-20:2\.0\.\d+@sha256:[0-9a-f]{64}$/.test(c.services.dnsdist.image)&&['pdns','dnsdist'].every(s=>c.services[s].labels['panel.role']==='dns'&&c.services[s].labels['panel.managed']==='true')"
check_dns "port 53 UDP+TCP only on dnsdist; PowerDNS (API 8081) publishes nothing" \
  "(c.services.dnsdist.ports||[]).map(p=>p.published+'/'+p.protocol).sort().join()==='53/tcp,53/udp'&&!c.services.pdns.ports"
check_dns "pdns: read-only, caps dropped, no-new-privileges, secrets from the env, on dns + dns-db + dns-api" \
  "(p=>p.read_only&&p.cap_drop.includes('ALL')&&p.security_opt.some(o=>o.startsWith('no-new-privileges'))&&p.environment.PDNS_API_KEY.length>=32&&p.environment.PDNS_DB_PASSWORD.length>=16&&Object.keys(p.networks).sort().join()==='dns,dns-api,dns-db')(c.services.pdns)&&Object.keys(c.services.dnsdist.networks).join()==='dns'&&!('PDNS_API_KEY' in c.services.dnsdist.environment)"
grep -qx 'launch=gpgsql' "$DEPLOY/dns/pdns.conf" && grep -qx 'gpgsql-dnssec=yes' "$DEPLOY/dns/pdns.conf" && grep -qx 'webserver-address=0.0.0.0' "$DEPLOY/dns/pdns.conf" \
  && grep -q '^proxy-protocol-from=' "$DEPLOY/dns/pdns.conf" && grep -qx 'allow-axfr-ips=' "$DEPLOY/dns/pdns.conf" && grep -qx 'default-ksk-algorithm=ecdsap256sha256' "$DEPLOY/dns/pdns.conf" \
  && grep -q 'api-key={{ PDNS_API_KEY }}' "$DEPLOY/dns/templates.d/panel.j2" && ! grep -q 'api-key' "$DEPLOY/dns/pdns.conf" \
  && pass "pdns.conf: gpgsql with DNSSEC, AXFR only via zone metadata, ECDSAP256SHA256, proxy protocol; API key only in the template" || fail "deploy/dns/pdns.conf"
grep -qx 'send-signed-notify=no' "$DEPLOY/dns/pdns.conf" && grep -qx 'zone-metadata-cache-ttl=0' "$DEPLOY/dns/pdns.conf" \
  && pass "pdns.conf: unsigned NOTIFY (secondaries each have their own key), no metadata cache" || fail "deploy/dns/pdns.conf: send-signed-notify/zone-metadata-cache-ttl"
grep -q 'MaxQPSIPRule' "$DEPLOY/dns/dnsdist.conf" && grep -q 'QTypeRule(DNSQType.ANY)' "$DEPLOY/dns/dnsdist.conf" && grep -q 'useProxyProtocol = true' "$DEPLOY/dns/dnsdist.conf" \
  && pass "dnsdist.conf: rate limit per source (TC), ANY over UDP -> TC, proxy protocol to PowerDNS" || fail "deploy/dns/dnsdist.conf"
PANEL_ENV_FILE="$DNS_ENV" bash "$DEPLOY/dns-primary.sh" bogus >/dev/null 2>&1 && fail "dns.sh bogus should fail" || true
printf '#!/bin/sh\necho "docker $*" >> "%s"\n' "$WORK/dnssh-docker.log" > "$WORK/stubbin/docker"; chmod +x "$WORK/stubbin/docker"
PATH="$WORK/stubbin:$PATH" PANEL_ENV_FILE="$DNS_ENV" bash "$DEPLOY/dns-primary.sh" enable || fail "dns.sh enable"
grep -qx 'COMPOSE_PROFILES=other,dns' "$DNS_ENV" && [ "$(stat -c %a "$DNS_ENV")" = 600 ] && grep -q 'pull --quiet pdns dnsdist$' "$WORK/dnssh-docker.log" \
  && grep -q 'up -d --no-build --no-deps pdns dnsdist$' "$WORK/dnssh-docker.log" && pass "dns.sh enable: COMPOSE_PROFILES=other,dns, pull + up --no-deps pdns dnsdist" || { cat "$WORK/dnssh-docker.log"; fail "dns.sh enable"; }
PATH="$WORK/stubbin:$PATH" PANEL_ENV_FILE="$DNS_ENV" bash "$DEPLOY/dns-primary.sh" disable || fail "dns.sh disable"
grep -qx 'COMPOSE_PROFILES=other' "$DNS_ENV" && grep -q -- '--profile dns stop pdns dnsdist$' "$WORK/dnssh-docker.log" && pass "dns.sh disable: dns out of COMPOSE_PROFILES, services stopped" || fail "dns.sh disable"
sed -i 's/^PDNS_API_KEY=.*/PDNS_API_KEY=/' "$DNS_ENV"
rc=0; PATH="$WORK/stubbin:$PATH" PANEL_ENV_FILE="$DNS_ENV" bash "$DEPLOY/dns-primary.sh" enable >/dev/null 2>&1 || rc=$?
[ "$rc" = 3 ] && grep -qx 'COMPOSE_PROFILES=other' "$DNS_ENV" && pass "dns.sh enable without PDNS_API_KEY: exit 3 (dns_not_configured), nothing changed" || fail "dns.sh enable without PDNS_API_KEY: rc=$rc"
out="$(PANEL_ENV_FILE="$DNS_ENV" DNS_DRY_RUN=1 bash "$DEPLOY/dns-primary.sh" status)" && grep -q 'ps -a pdns dnsdist' <<<"$out" && pass "dns.sh status (dry run)" || fail "dns.sh status"

# deploy/panel-env-apply.sh (started by the daemon after PUT /api/panel-env): dry run, commands only printed.
PE_ENV="$WORK/panelenv.env"; cp "$MAIL_ENV" "$PE_ENV"
pe() { PANEL_ENV_FILE="$PE_ENV" PANEL_ENV_APPLY_DRY_RUN=1 bash "$DEPLOY/panel-env-apply.sh" "$@"; }
out="$(pe MAIL_PUBLIC_IPV4)" && grep -q 'up -d --no-deps --no-build panel$' <<<"$out" && grep -q 'up -d --no-deps --no-build postfix dovecot rspamd$' <<<"$out" \
  && grep -q 'docker exec panel-postfix mail-reload' <<<"$out" && ! grep -q caddy <<<"$out" && ! grep -q systemctl <<<"$out" \
  && pass "panel-env-apply.sh MAIL_PUBLIC_IPV4: panel + mail stack recreated (mail profile on), caddy untouched" || { echo "$out"; fail "panel-env-apply.sh MAIL_PUBLIC_IPV4"; }
out="$(pe ACME_EMAIL)" && grep -q 'up -d --no-deps --no-build panel caddy$' <<<"$out" && ! grep -q postfix <<<"$out" && ! grep -q systemctl <<<"$out" \
  && pass "panel-env-apply.sh ACME_EMAIL: panel + caddy, no daemon restart without DAEMON_TLS_PORT" || { echo "$out"; fail "panel-env-apply.sh ACME_EMAIL"; }
echo DAEMON_TLS_PORT=8443 >> "$PE_ENV"
out="$(pe ACME_EMAIL)" && grep -q 'systemctl restart panel-daemon.service' <<<"$out" && pass "panel-env-apply.sh ACME_EMAIL with DAEMON_TLS_PORT: daemon restarted" || fail "panel-env-apply.sh daemon restart"
pe >/dev/null 2>&1 && fail "panel-env-apply.sh without keys should fail" || pass "panel-env-apply.sh without keys fails"

# ------------------------------------------------------------------ systemd-unit
step "systemd-unit"
UNIT="$DEPLOY/systemd/panel-daemon.service"
for want in 'EnvironmentFile=/etc/panel/panel.env' 'RuntimeDirectory=panel' 'RuntimeDirectoryPreserve=yes' \
            'Restart=always' 'KillMode=process' 'ExecStart=/usr/local/bin/panel-daemon'; do
  grep -qx "$want" "$UNIT" && pass "$want" || fail "$want missing"
done
if command -v systemd-analyze >/dev/null; then
  mkdir -p "$WORK/unit"
  sed "s#^ExecStart=.*#ExecStart=/bin/true#; s#^EnvironmentFile=.*#EnvironmentFile=-$TEST_ENV#" "$UNIT" > "$WORK/unit/panel-daemon.service"
  # Only messages about our unit (other units on the host may warn too).
  out=$(systemd-analyze verify "$WORK/unit/panel-daemon.service" 2>&1 | grep -F "$WORK/unit/panel-daemon.service" || true)
  [ -z "$out" ] && pass "systemd-analyze verify" || fail "systemd-analyze verify: $out"
fi

# ------------------------------------------------------------------ install.sh dry-run
step "install.sh --dry-run"
ROOT="$WORK/root"
inst_env=(PANEL_DOMAIN=panel.test NODE_DOMAIN=node1.test ACME_EMAIL=it@panel.test
  OWNER_DISCORD_ID=200000000000000001 DISCORD_CLIENT_ID=it-client DISCORD_CLIENT_SECRET=it-secret
  PANEL_PREBUILT=0)   # deterministic on a release checkout too; the prebuilt route: deploy/test-prebuilt.sh
BIN_STUB="$WORK/panel-daemon-stub"; printf '#!/bin/sh\nexit 0\n' > "$BIN_STUB"; chmod +x "$BIN_STUB"
env "${inst_env[@]}" bash "$DEPLOY/install.sh" --dry-run --non-interactive --root "$ROOT" --daemon-bin "$BIN_STUB" \
  > "$WORK/install1.log" 2>&1 || { cat "$WORK/install1.log"; fail "install.sh dry-run"; }
E="$ROOT/etc/panel/panel.env"
[ -f "$E" ] && [ "$(stat -c %a "$E")" = 600 ] && pass "panel.env written, chmod 600" || fail "panel.env/chmod"
getv() { sed -n "s/^$1=//p" "$E"; }
[ "$(getv PANEL_DOMAIN)" = panel.test ] && [ "$(getv NODE_DOMAIN)" = node1.test ] && pass "domains" || fail "domains"
[ "$(printf '%s' "$(getv PANEL_ENCRYPTION_KEY)" | base64 -d | wc -c)" = 32 ] && pass "PANEL_ENCRYPTION_KEY 32 bytes" || fail "PANEL_ENCRYPTION_KEY"
[[ "$(getv NODE_TOKEN)" =~ ^[0-9a-f]{64}$ ]] && pass "NODE_TOKEN generated" || fail "NODE_TOKEN"
pw="$(getv POSTGRES_PASSWORD)"
[ "$pw" != panel ] && [ "$(getv DATABASE_URL)" = "postgres://panel:$pw@postgres:5432/panel" ] \
  && pass "POSTGRES_PASSWORD generated and DATABASE_URL matches" || fail "postgres password"
diff <(sed -n 's/^\([A-Z_][A-Z0-9_]*\)=.*/\1/p' "$DEPLOY/panel.env.example") <(sed -n '/^# --- other/q; s/^\([A-Z_][A-Z0-9_]*\)=.*/\1/p' "$E") >/dev/null \
  && pass "same variables in the same order as panel.env.example" || fail "variables differ from panel.env.example"
[[ "$(getv MARIADB_ROOT_PASSWORD)" =~ ^[0-9a-f]{48}$ ]] && pass "MARIADB_ROOT_PASSWORD generated" || fail "MARIADB_ROOT_PASSWORD"
[[ "$(getv PMA_SHARED_SECRET)" =~ ^[0-9a-f]{64}$ ]] && [[ "$(getv PMA_BLOWFISH_SECRET)" =~ ^[0-9a-f]{64}$ ]] && [ "$(getv PMA_SHARED_SECRET)" != "$(getv PMA_BLOWFISH_SECRET)" ] \
  && pass "PMA_SHARED_SECRET and PMA_BLOWFISH_SECRET generated (distinct)" || fail "PMA secrets"
[[ "$(getv MAIL_DB_PASSWORD)" =~ ^[0-9a-f]{48}$ ]] && [[ "$(getv MAIL_MASTER_PASSWORD)" =~ ^[0-9a-f]{48}$ ]] \
  && [ "$(getv MAIL_MASTER_PASSWORD)" != "$(getv MAIL_DB_PASSWORD)" ] && [ -z "$(getv MAIL_HOSTNAME)" ] && [ -z "$(getv COMPOSE_PROFILES)" ] \
  && pass "MAIL_DB_PASSWORD + MAIL_MASTER_PASSWORD generated; MAIL_HOSTNAME and COMPOSE_PROFILES empty (mail module off)" || fail "mail values in panel.env"
[ -x "$ROOT/usr/local/bin/panel-daemon" ] && pass "daemon installed (stub)" || fail "daemon"
cmp -s "$UNIT" "$ROOT/etc/systemd/system/panel-daemon.service" && pass "unit installed" || fail "unit"
grep -q '^\[dry-run\] systemctl restart panel-daemon.service$' "$WORK/install1.log" && pass "systemctl only printed" || fail "systemctl"
c_up=$(grep -n "docker compose .* up -d --build" "$WORK/install1.log" | head -1 | cut -d: -f1); d_rs=$(grep -n "systemctl restart panel-daemon.service" "$WORK/install1.log" | head -1 | cut -d: -f1)
[ -n "$c_up" ] && [ -n "$d_rs" ] && [ "$c_up" -lt "$d_rs" ] && grep -q "wait until panel-web is healthy" "$WORK/install1.log" && pass "compose up (and healthy) before the daemon restart" || fail "order compose/daemon"
[ "$(getv PANEL_URL)" = "http://127.0.0.1:3000" ] && pass "PANEL_URL standaard http://127.0.0.1:3000" || fail "PANEL_URL"
[ "$(getv CADDY_ADMIN_URL)" = "$(sed -n 's/^CADDY_ADMIN_URL=//p' "$DEPLOY/panel.env.example")" ] \
  && [ "$(getv CADDY_TLS_ADDR)" = "$(sed -n 's/^CADDY_TLS_ADDR=//p' "$DEPLOY/panel.env.example")" ] \
  && pass "CADDY_ADMIN_URL/CADDY_TLS_ADDR from the example" || fail "CADDY_ADMIN_URL/CADDY_TLS_ADDR"
grep -q 'docker compose config: OK' "$WORK/install1.log" && pass "compose config with written env" || fail "compose with written env"

# Idempotent: second run keeps everything; an extra key is kept.
mariadb_pw="$(getv MARIADB_ROOT_PASSWORD)"
before="$(grep -v '^# /etc/panel' "$E" | sed '/^# --- other/,$d')"
echo "MY_OWN=value" >> "$E"
sed -i 's#^PANEL_URL=.*#PANEL_URL=https://panel.test#; s#^CADDY_TLS_ADDR=.*#CADDY_TLS_ADDR=127.0.0.1:8443#; s#^CADDY_ADMIN_URL=.*#CADDY_ADMIN_URL=#' "$E"
before="$(printf '%s\n' "$before" | sed 's#^PANEL_URL=.*#PANEL_URL=https://panel.test#; s#^CADDY_TLS_ADDR=.*#CADDY_TLS_ADDR=127.0.0.1:8443#')"
env "${inst_env[@]}" bash "$DEPLOY/install.sh" --dry-run --non-interactive --root "$ROOT" --daemon-bin "$BIN_STUB" \
  > "$WORK/install2.log" 2>&1 || { cat "$WORK/install2.log"; fail "install.sh second run"; }
after="$(grep -v '^# /etc/panel' "$E" | grep -v '^MY_OWN=' | sed '/^# --- other/,$d')"
[ "$(printf '%s\n' "$before" | sed '/^$/d')" = "$(printf '%s\n' "$after" | sed '/^$/d')" ] && pass "second run: keys and values kept" || fail "second run changes panel.env"
grep -qx 'MY_OWN=value' "$E" && pass "unknown key kept" || fail "unknown key lost"
[ "$(getv MARIADB_ROOT_PASSWORD)" = "$mariadb_pw" ] && [ "$(grep -c '^MARIADB_ROOT_PASSWORD=' "$E")" = 1 ] \
  && pass "MARIADB_ROOT_PASSWORD kept (only once)" || fail "MARIADB_ROOT_PASSWORD changed or duplicated"
! grep -q generated "$WORK/install2.log" && pass "no new secrets on second run" || fail "secrets regenerated"
# Zonder verplichte waarde faalt --non-interactive.
if env -u PANEL_DOMAIN bash "$DEPLOY/install.sh" --dry-run --non-interactive --root "$WORK/root2" --daemon-bin "$BIN_STUB" >/dev/null 2>&1; then
  fail "--non-interactive without PANEL_DOMAIN should fail"
fi
pass "--non-interactive without required values fails"
env "${inst_env[@]}" PANEL_DOMAIN='bad domain' bash "$DEPLOY/install.sh" --dry-run --non-interactive --root "$WORK/root3" --daemon-bin "$BIN_STUB" >/dev/null 2>&1 \
  && fail "invalid domain accepted" || pass "invalid domain rejected"

# Without Discord values and owner (the installation wizard sets them up): install works, values stay empty,
# the setup code is fetched from the panel at the end.
WROOT="$WORK/root-wizard"
env -u OWNER_DISCORD_ID -u DISCORD_CLIENT_ID -u DISCORD_CLIENT_SECRET -u DISCORD_BOT_TOKEN \
  PANEL_DOMAIN=panel.test NODE_DOMAIN=node1.test ACME_EMAIL=it@panel.test \
  bash "$DEPLOY/install.sh" --dry-run --non-interactive --root "$WROOT" --daemon-bin "$BIN_STUB" > "$WORK/install-wizard.log" 2>&1 \
  || { cat "$WORK/install-wizard.log"; fail "install.sh without Discord values"; }
WE="$WROOT/etc/panel/panel.env"
[ -z "$(sed -n 's/^OWNER_DISCORD_ID=//p' "$WE")" ] && [ -z "$(sed -n 's/^DISCORD_CLIENT_ID=//p' "$WE")" ] && [ -z "$(sed -n 's/^DISCORD_CLIENT_SECRET=//p' "$WE")" ] \
  && pass "install.sh without Discord values: OWNER_DISCORD_ID/DISCORD_* empty" || fail "Discord values not empty"
grep -q 'installation wizard (https://panel.test/setup)' "$WORK/install-wizard.log" && grep -q '^\[dry-run\] docker exec panel-web node apps/web/setup-cli.mjs code --if-setup$' "$WORK/install-wizard.log" \
  && grep -q 'Installation wizard: https://panel.test/setup' "$WORK/install-wizard.log" \
  && pass "install.sh: points to the wizard and fetches the setup code at the end" || { cat "$WORK/install-wizard.log"; fail "setup code / wizard message"; }
env PANEL_DOMAIN=panel.test OWNER_DISCORD_ID=abc NODE_DOMAIN=node1.test ACME_EMAIL=it@panel.test bash "$DEPLOY/install.sh" --dry-run --non-interactive --root "$WORK/root-badowner" --daemon-bin "$BIN_STUB" >/dev/null 2>&1 \
  && fail "invalid OWNER_DISCORD_ID accepted" || pass "invalid OWNER_DISCORD_ID still rejected"
out="$(bash "$DEPLOY/install.sh" --dry-run --root "$WROOT" --reset-setup-code 2>&1)" && grep -q '^\[dry-run\] docker exec panel-web node apps/web/setup-cli.mjs code$' <<<"$out" \
  && pass "install.sh --reset-setup-code: only the panel CLI" || { echo "$out"; fail "--reset-setup-code"; }

# ------------------------------------------------------------------ install.sh --node-only
step "install.sh --node-only --dry-run"
NROOT="$WORK/noderoot"
node_env=(PANEL_URL=https://panel.test NODE_DOMAIN=node2.test NODE_TOKEN="$(printf 'a%.0s' {1..40})" ACME_EMAIL=it@panel.test PANEL_PREBUILT=0)
env "${node_env[@]}" bash "$DEPLOY/install.sh" --node-only --dry-run --non-interactive --root "$NROOT" --daemon-bin "$BIN_STUB" \
  > "$WORK/node1.log" 2>&1 || { cat "$WORK/node1.log"; fail "install.sh --node-only dry-run"; }
NE="$NROOT/etc/panel/panel.env"
ngetv() { sed -n "s/^$1=//p" "$NE"; }
[ "$(stat -c %a "$NE")" = 600 ] && [ "$(ngetv PANEL_URL)" = https://panel.test ] && [ "$(ngetv NODE_DOMAIN)" = node2.test ] \
  && pass "node: panel.env written (chmod 600)" || fail "node panel.env"
! grep -qE '^(PANEL_ENCRYPTION_KEY|DATABASE_URL|POSTGRES_PASSWORD|DISCORD_CLIENT_SECRET)=' "$NE" \
  && pass "node: no panel secrets in panel.env" || fail "node env contains panel secrets"
[ "$(ngetv MARIADB_CONTAINER)" = panel-mariadb ] && [[ "$(ngetv MARIADB_ROOT_PASSWORD)" =~ ^[A-Za-z0-9]{16,}$ ]] \
  && pass "node: own MariaDB (container name + generated root password)" || fail "node MariaDB env"
[ -x "$NROOT/usr/local/bin/panel-daemon" ] && cmp -s "$UNIT" "$NROOT/etc/systemd/system/panel-daemon.service" && pass "node: daemon + unit" || fail "node daemon/unit"
grep -q 'docker-compose.node.yml' "$WORK/node1.log" && grep -q 'docker compose config: OK' "$WORK/node1.log" && pass "node: only docker-compose.node.yml" || fail "node compose"
cp "$NE" "$WORK/node.env.1"
env "${node_env[@]}" bash "$DEPLOY/install.sh" --node-only --dry-run --non-interactive --root "$NROOT" --daemon-bin "$BIN_STUB" > "$WORK/node2.log" 2>&1 || fail "node second run"
cmp -s "$NE" "$WORK/node.env.1" && pass "node: idempotent" || fail "node env changed on second run"
bash "$DEPLOY/install.sh" --node-only --dry-run --non-interactive --root "$WORK/noderoot2" --daemon-bin "$BIN_STUB" --panel-url https://panel.test --node-domain node3.test \
  --node-token "$(printf 'b%.0s' {1..40})" --acme-email it@panel.test --sftp-port 2023 >/dev/null 2>&1 \
  && [ "$(sed -n 's/^SFTP_PORT=//p' "$WORK/noderoot2/etc/panel/panel.env")" = 2023 ] && pass "node: flags" || fail "node flags"
env "${node_env[@]}" NODE_TOKEN=short bash "$DEPLOY/install.sh" --node-only --dry-run --non-interactive --root "$WORK/noderoot3" --daemon-bin "$BIN_STUB" >/dev/null 2>&1 \
  && fail "short node token accepted" || pass "node: invalid token rejected"
env -u PANEL_URL "${node_env[@]:1}" bash "$DEPLOY/install.sh" --node-only --dry-run --non-interactive --root "$WORK/noderoot4" --daemon-bin "$BIN_STUB" >/dev/null 2>&1 \
  && fail "node without PANEL_URL accepted" || pass "node: PANEL_URL required"

step "secondary nameserver on a node (--dns-secondary, dns.sh, compose profile dns)"
grep -q '^DNS_SECONDARY=0$' "$NE" && grep -q "^NODE_COMPOSE_DIR=$DEPLOY$" "$NE" && pass "node: DNS_SECONDARY=0 by default, NODE_COMPOSE_DIR = deploy/" || fail "node DNS defaults"
DROOT="$WORK/noderoot-dns"
env "${node_env[@]}" NODE_PUBLIC_IP=192.0.2.7 bash "$DEPLOY/install.sh" --node-only --dry-run --non-interactive --root "$DROOT" --daemon-bin "$BIN_STUB" \
  --dns-secondary --ipv6 2001:db8::7 > "$WORK/node-dns.log" 2>&1 || { cat "$WORK/node-dns.log"; fail "install.sh --node-only --dns-secondary"; }
DE="$DROOT/etc/panel/panel.env"
grep -q '^DNS_SECONDARY=1$' "$DE" && grep -q '^NODE_PUBLIC_IPV6=2001:db8::7$' "$DE" && grep -q 'allow 53/udp and 53/tcp' "$WORK/node-dns.log" \
  && pass "node: --dns-secondary sets DNS_SECONDARY=1 + IPv6 and explains the firewall" || fail "--dns-secondary"
env "${node_env[@]}" bash "$DEPLOY/install.sh" --node-only --dry-run --non-interactive --root "$WORK/noderoot-dns2" --daemon-bin "$BIN_STUB" --ipv6 nope >/dev/null 2>&1 \
  && fail "invalid --ipv6 accepted" || pass "node: invalid --ipv6 rejected"
ncompose() { PANEL_ENV_FILE="$DE" COMPOSE_PROFILES="$1" docker compose --env-file "$DE" -f "$DEPLOY/docker-compose.node.yml" config --format json; }
KCFG="$(ncompose dns)"
kcheck() { node -e "const c=JSON.parse(require('fs').readFileSync(0,'utf8')).services.knot; process.exit(($1)?0:1)" <<<"$KCFG"; }
kcheck "c.user==='53:53'&&c.read_only&&c.cap_drop.includes('ALL')&&c.security_opt.some(o=>o.startsWith('no-new-privileges'))&&c.sysctls['net.ipv4.ip_unprivileged_port_start']==='53'" \
  && pass "knot: uid 53, read-only, no capabilities, no-new-privileges" || fail "knot hardening"
kcheck "c.ports.map(p=>p.published+'/'+p.protocol).sort().join()==='53/tcp,53/udp'&&c.ports.every(p=>!p.host_ip)&&/@sha256:[0-9a-f]{64}$/.test(c.image)" \
  && pass "knot: 53/udp + 53/tcp on all addresses, image pinned by digest" || fail "knot ports/image"
kcheck "c.volumes.some(v=>v.target==='/config'&&v.read_only&&v.source.endsWith('/dns'))&&c.volumes.some(v=>v.target==='/storage'&&v.source==='knot_data')" \
  && pass "knot: knot.conf read-only from DATA_DIR/dns, zone data on its own volume" || fail "knot volumes"
KCFG="$(echo DNS_BIND_ADDR=192.0.2.7 >> "$DE"; ncompose dns)"
kcheck "c.ports.every(p=>p.host_ip==='192.0.2.7')" && pass "knot: DNS_BIND_ADDR publishes on one address" || fail "DNS_BIND_ADDR"
[ "$(ncompose caddy | node -e "process.stdout.write(String('knot' in JSON.parse(require('fs').readFileSync(0,'utf8')).services))")" = false ] \
  && pass "knot only with the dns profile" || fail "knot without profile"
mkdir -p "$WORK/dnsconf"
rc=0; out="$(PANEL_ENV_FILE="$DE" DNS_CONF_DIR="$WORK/dnsconf" DNS_DRY_RUN=1 bash "$DEPLOY/dns.sh" enable 2>&1)" || rc=$?
[ "$rc" = 3 ] && pass "dns.sh enable without knot.conf: exit 3" || { echo "$out"; fail "dns.sh enable without knot.conf ($rc)"; }
touch "$WORK/dnsconf/knot.conf"
out="$(PANEL_ENV_FILE="$DE" DNS_CONF_DIR="$WORK/dnsconf" DNS_DRY_RUN=1 bash "$DEPLOY/dns.sh" enable 2>&1)" \
  && grep -q 'COMPOSE_PROFILES=dns' <<<"$out" && grep -q 'up -d --no-deps --force-recreate knot' <<<"$out" \
  && pass "dns.sh enable: only the knot service, only the dns profile" || { echo "$out"; fail "dns.sh enable"; }
out="$(PANEL_ENV_FILE="$DE" DNS_DRY_RUN=1 bash "$DEPLOY/dns.sh" disable 2>&1)" && grep -q 'rm -sf knot' <<<"$out" && pass "dns.sh disable: stops and removes only knot" || { echo "$out"; fail "dns.sh disable"; }
rc=0; PANEL_ENV_FILE="$DE" bash "$DEPLOY/dns.sh" bogus >/dev/null 2>&1 || rc=$?; [ "$rc" = 2 ] && pass "dns.sh: usage exit 2" || fail "dns.sh usage"

step "install.sh --node-only --dns-only (machine that is only a DNS server)"
OROOT="$WORK/noderoot-dnsonly"
env "${node_env[@]}" bash "$DEPLOY/install.sh" --node-only --dns-only --dry-run --non-interactive --root "$OROOT" --daemon-bin "$BIN_STUB" \
  > "$WORK/node-dnsonly.log" 2>&1 || { cat "$WORK/node-dnsonly.log"; fail "install.sh --node-only --dns-only"; }
OE="$OROOT/etc/panel/panel.env"
grep -q '^NODE_ROLE=dns$' "$OE" && grep -q '^DNS_SECONDARY=1$' "$OE" && grep -q '^DAEMON_TLS_PORT=8443$' "$OE" && grep -q '^CADDY_ADMIN_URL=$' "$OE" \
  && pass "dns-only: NODE_ROLE=dns, DNS_SECONDARY=1, https on 8443, no Caddy admin" || fail "dns-only env"
! grep -q 'docker compose --env-file.* up -d' "$WORK/node-dnsonly.log" && grep -q 'no Caddy, no MariaDB' "$WORK/node-dnsonly.log" \
  && pass "dns-only: no compose up (no Caddy, no MariaDB); the daemon starts Knot" || { cat "$WORK/node-dnsonly.log"; fail "dns-only started compose"; }
grep -q 'Open 53/udp, 53/tcp and 8443/tcp' "$WORK/node-dnsonly.log" && grep -q 'run install.sh --node-only again without --dns-only' "$WORK/node-dnsonly.log" \
  && pass "dns-only: firewall (53 + daemon port) and how to make it a full node" || fail "dns-only summary"
bash "$DEPLOY/install.sh" --dns-only --dry-run --non-interactive --root "$WORK/noderoot-x" >/dev/null 2>&1 && fail "--dns-only without --node-only accepted" || pass "--dns-only needs --node-only"
env "${node_env[@]}" bash "$DEPLOY/install.sh" --node-only --dry-run --non-interactive --root "$OROOT" --daemon-bin "$BIN_STUB" > "$WORK/node-dnsonly2.log" 2>&1 || fail "dns-only -> full"
grep -q '^NODE_ROLE=full$' "$OE" && grep -q '^CADDY_ADMIN_URL=unix:///run/panel/caddy-admin.sock$' "$OE" && grep -q 'becomes a full node' "$WORK/node-dnsonly2.log" \
  && grep -q 'docker compose config: OK' "$WORK/node-dnsonly2.log" && pass "dns-only -> full: one run without --dns-only (Caddy + MariaDB, NODE_ROLE=full)" || { cat "$WORK/node-dnsonly2.log"; fail "dns-only -> full"; }

# ------------------------------------------------------------------ prebuilt release route
step "install.sh: prebuilt images/daemon of a release and the fallbacks (deploy/test-prebuilt.sh)"
bash "$DEPLOY/test-prebuilt.sh" > "$WORK/prebuilt.log" 2>&1 || { cat "$WORK/prebuilt.log"; fail "deploy/test-prebuilt.sh"; }
grep -qE '^.*route: (build locally|prebuilt release)' "$WORK/install1.log" && pass "install.sh --dry-run prints the chosen route" || fail "no route in the install.sh log"
pass "deploy/test-prebuilt.sh: $(grep -c '  ok ' "$WORK/prebuilt.log") checks"

# ------------------------------------------------------------------ progress output
step "progress: steps, status line, apt lock, Ctrl+C, log tail (deploy/test-progress.sh)"
bash "$DEPLOY/test-progress.sh" > "$WORK/progress.log" 2>&1 || { cat "$WORK/progress.log"; fail "deploy/test-progress.sh"; }
grep -q '^\[8/8\] Starting the daemon' "$WORK/install1.log" && pass "install.sh --dry-run prints numbered steps" || fail "no steps in the install.sh log"
pass "deploy/test-progress.sh: $(grep -c '  ok ' "$WORK/progress.log") checks"

# ------------------------------------------------------------------ template
step "templates/game"
(cd "$REPO" && pnpm --filter @panel/api exec vitest run contract.test.ts >/dev/null) && pass "contract-test (zod-schema)" || fail "contract-test"

# ------------------------------------------------------------------ MariaDB
# Zoals in compose (zelfde image, user, read-only, tmpfs, caps, command, healthcheck), maar met
# eigen netwerk/volume/labels. Daarna: een site-achtige container op het interne netwerk maakt
# als root een database + gebruiker aan en verbindt als die gebruiker.
step "MariaDB (compose settings in a test container)"
mcfg() { node -e "const c=JSON.parse(require('fs').readFileSync(0,'utf8')).services.mariadb; process.stdout.write(String($1))" <<<"$CFG"; }
M_IMAGE="$(mcfg c.image)"; M_USER="$(mcfg c.user)"
mapfile -t M_CMD < <(mcfg "c.command.join('\\n')")
mapfile -t M_TMPFS < <(mcfg "c.tmpfs.join('\\n')")
tmpfs_args=(); for t in "${M_TMPFS[@]}"; do tmpfs_args+=(--tmpfs "$t"); done
M_NET="panel-test-$INSTANCE-db"; M_VOL="panel-test-$INSTANCE-mariadb"; M_NAME="panel-test-$INSTANCE-mariadb"
M_PW="$(head -c 18 /dev/urandom | od -An -tx1 | tr -d ' \n')"
docker network create --internal "${LABELS[@]}" "$M_NET" >/dev/null
docker volume create "${LABELS[@]}" "$M_VOL" >/dev/null
docker run -d "${LABELS[@]}" --name "$M_NAME" --network "$M_NET" --network-alias mariadb \
  --user "$M_USER" --read-only "${tmpfs_args[@]}" --cap-drop ALL --security-opt no-new-privileges \
  --memory 512m -e MARIADB_ROOT_PASSWORD="$M_PW" -e MARIADB_AUTO_UPGRADE=1 -e TZ=Europe/Amsterdam \
  -v "$M_VOL:/var/lib/mysql" "$M_IMAGE" "${M_CMD[@]}" >/dev/null
t0=$(date +%s); healthy=0
while [ $(( $(date +%s) - t0 )) -lt 120 ]; do
  [ "$(docker inspect -f '{{.State.Running}}' "$M_NAME" 2>/dev/null)" = true ] || break
  if docker exec "$M_NAME" healthcheck.sh --connect --innodb_initialized >/dev/null 2>&1; then healthy=1; break; fi
  sleep 2
done
[ "$healthy" = 1 ] || { docker logs --tail 40 "$M_NAME"; fail "MariaDB not healthy"; }
pass "MariaDB healthy after $(( $(date +%s) - t0 )) s ($M_IMAGE as $M_USER, read-only rootfs, caps dropped)"
[ -z "$(docker port "$M_NAME")" ] && pass "no published ports" || fail "MariaDB publishes ports"
client() { docker run --rm "${LABELS[@]}" --network "$M_NET" --user 999:999 --read-only --cap-drop ALL \
  --security-opt no-new-privileges "$M_IMAGE" mariadb --skip-ssl -h mariadb -P 3306 "$@"; }
client -uroot -p"$M_PW" -e "CREATE DATABASE s1_test; CREATE USER 'u1_test'@'%' IDENTIFIED BY 'sitepw-12345'; GRANT ALL ON s1_test.* TO 'u1_test'@'%';" \
  && pass "root via network (host mariadb:3306): database + user created" || fail "root via network"
[ "$(client -uu1_test -psitepw-12345 -N -e "CREATE TABLE s1_test.t (x INT); INSERT INTO s1_test.t VALUES (42); SELECT x FROM s1_test.t;")" = 42 ] \
  && pass "site user writes/reads own database" || fail "site user"
client -uu1_test -psitepw-12345 -e "CREATE DATABASE andere" >/dev/null 2>&1 && fail "site user may create another database" \
  || pass "site user cannot create another database"
[ "$(client -uroot -p"$M_PW" -N -e "SELECT @@character_set_server")" = utf8mb4 ] && pass "utf8mb4" || fail "character set"
docker rm -f -v "$M_NAME" >/dev/null

# ------------------------------------------------------------------ game-templates
# Per template zoals de daemon: install-script als root (met netwerk) in de install-image,
# eigenaar naar 1000, config_files bijwerken, startup met {{VAR}} vervangen, starten als uid
# 1000 met read-only rootfs + tmpfs /tmp, caps eruit, RAM-limiet; wachten op ready_pattern;
# stoppen zoals stop aangeeft. Minecraft-servers één tegelijk, de Velocity-test als laatste.
want() { [[ " $TESTS " == *" $1 "* ]]; }
if [ "${SKIP_PAPER:-0}" = 1 ] || [ "${SKIP_MC:-0}" = 1 ]; then
  TESTS="${TESTS:-node java velocity}"
else
  TESTS="${TESTS:-node java velocity paper folia fabric proxy}"
fi

GW="$(docker network inspect bridge -f '{{(index .IPAM.Config 0).Gateway}}')"
free_port_on() { python3 -c 'import socket,sys;s=socket.socket();s.bind((sys.argv[1],0));print(s.getsockname()[1])' "$1"; }
n_srv=0

# srv_prepare <naam> <template> <ram-MB> [publiceer-IP] [VAR=waarde ...]
# Zet S_<naam>_* (map, poort, ...) en draait het install-script.
srv_prepare() {
  local name="$1" yaml="$REPO/templates/game/$2.yaml" mem="$3" ip="$4"; shift 4
  local dir="$WORK/srv-$name" port uuid kv
  n_srv=$((n_srv + 1))
  mkdir -p "$dir"
  port="$(free_port_on "$ip")"
  uuid="00000000-0000-4000-8$(printf '%03d' "$n_srv")-$(printf '%012d' $$)"
  printf -v "S_${name}_yaml" %s "$yaml"; printf -v "S_${name}_dir" %s "$dir"
  printf -v "S_${name}_port" %s "$port"; printf -v "S_${name}_mem" %s "$mem"; printf -v "S_${name}_ip" %s "$ip"
  local -a tplenv=(TPL_SERVER_MEMORY="$mem" TPL_SERVER_PORT="$port" TPL_SERVER_IP="$ip" TPL_SERVER_UUID="$uuid" TPL_TZ=Europe/Amsterdam)
  for kv in "$@"; do tplenv+=("TPL_$kv"); done
  printf '%s\n' "${tplenv[@]}" > "$dir.tplenv"
  { env "${tplenv[@]}" node "$DEPLOY/test/template.mjs" "$yaml" env
    printf '%s\n' "SERVER_UUID=$uuid" "SERVER_MEMORY=$mem" "SERVER_IP=$ip" "SERVER_PORT=$port" TZ=Europe/Amsterdam; } > "$dir.env"
  [ "${SKIP_INSTALL:-0}" = 1 ] && return 0
  srv_tpl "$name" get install.script > "$dir.install.sh"
  local t0; t0=$(date +%s)
  docker run --rm "${LABELS[@]}" --label panel.role=install --name "panel-test-$INSTANCE-$name-install" \
    --env-file "$dir.env" -v "$dir:/home/container" -v "$dir.install.sh:/install.sh:ro" -w /home/container \
    "$(srv_tpl "$name" get install.image)" /bin/sh /install.sh > "$dir.install.log" 2>&1 \
    || { tail -30 "$dir.install.log"; fail "$name: install script"; }
  chown -R 1000:1000 "$dir"
  pass "$name: install ($(( $(date +%s) - t0 )) s): $(tail -1 "$dir.install.log")"
}
sv() { local v="S_$1_$2"; printf '%s' "${!v}"; }
srv_tpl() { local name="$1"; shift; mapfile -t _e < "$(sv "$name" dir).tplenv"; env "${_e[@]}" node "$DEPLOY/test/template.mjs" "$(sv "$name" yaml)" "$@"; }

# srv_start <naam>: config_files, start op de achtergrond, wacht op ready_pattern.
srv_start() {
  local name="$1" dir mem port ip startup ready t0
  dir="$(sv "$name" dir)"; mem="$(sv "$name" mem)"; port="$(sv "$name" port)"; ip="$(sv "$name" ip)"
  srv_tpl "$name" config "$dir"
  chown -R 1000:1000 "$dir"
  startup="$(srv_tpl "$name" startup)"; ready="$(srv_tpl "$name" get ready_pattern)"
  rm -f "$dir.stdin"; mkfifo "$dir.stdin"
  docker run -i "${LABELS[@]}" --label panel.role=server --name "panel-test-$INSTANCE-$name" \
    --user 1000:1000 --read-only --tmpfs /tmp --cap-drop ALL --security-opt no-new-privileges \
    --pids-limit 512 --memory "${mem}m" --memory-swap "${mem}m" --cpus 2 \
    -p "$ip:$port:$port/tcp" -p "$ip:$port:$port/udp" \
    --env-file "$dir.env" -v "$dir:/home/container" -w /home/container \
    "$(srv_tpl "$name" get image)" /bin/sh -c "$startup" < "$dir.stdin" > "$dir.log" 2>&1 &
  printf -v "S_${name}_pid" %s "$!"
  exec {fd}> "$dir.stdin"; printf -v "S_${name}_fd" %s "$fd"
  t0=$(date +%s)
  while :; do
    if node -e "process.exit(new RegExp(process.argv[1],'m').test(require('fs').readFileSync(process.argv[2],'utf8'))?0:1)" "$ready" "$dir.log"; then
      pass "$name: ready_pattern after $(( $(date +%s) - t0 )) s: $(grep -m1 -E "$ready" "$dir.log" | cut -c1-90)"
      ! grep -qiE 'read-only file system|AccessDeniedException' "$dir.log" \
        || { grep -iE 'read-only file system|AccessDeniedException' "$dir.log" | head -5; fail "$name: write errors (read-only rootfs)"; }
      return 0
    fi
    kill -0 "$(sv "$name" pid)" 2>/dev/null && [ $(( $(date +%s) - t0 )) -lt 600 ] || break
    sleep 2
  done
  tail -40 "$dir.log"
  fail "$name: ready_pattern not seen ($(docker inspect -f 'exit {{.State.ExitCode}}, OOMKilled {{.State.OOMKilled}}' "panel-test-$INSTANCE-$name" 2>&1))"
}

srv_cmd() { local fd; fd="$(sv "$1" fd)"; printf '%s\n' "$2" >&"$fd"; }

# srv_stop <naam>: stop zoals de template zegt (commando op stdin of signaal), binnen 30 s.
srv_stop() {
  local name="$1" pid t0 fd
  pid="$(sv "$name" pid)"; fd="$(sv "$name" fd)"
  if [ "$(srv_tpl "$name" get stop.type)" = command ]; then srv_cmd "$name" "$(srv_tpl "$name" get stop.value)"
  else docker kill -s "$(srv_tpl "$name" get stop.value)" "panel-test-$INSTANCE-$name" >/dev/null 2>&1 || true; fi
  t0=$(date +%s)
  while kill -0 "$pid" 2>/dev/null && [ $(( $(date +%s) - t0 )) -lt 30 ]; do sleep 1; done
  kill -0 "$pid" 2>/dev/null && { tail -20 "$(sv "$name" dir).log"; fail "$name: not stopped within 30 s"; }
  exec {fd}>&-
  wait "$pid" || true
  pass "$name: stopped after $(( $(date +%s) - t0 )) s ($(srv_tpl "$name" get stop.type) $(srv_tpl "$name" get stop.value))"
}

tcp_open() { (exec 4<>"/dev/tcp/$1/$2") 2>/dev/null; }
mc_checks() { # naam: poort open + server.properties door config_files
  local name="$1" dir port; dir="$(sv "$name" dir)"; port="$(sv "$name" port)"
  tcp_open "$(sv "$name" ip)" "$port" && pass "$name: port $port reachable" || fail "$name: port $port closed"
  grep -qx "server-port=$port" "$dir/server.properties" && grep -qx 'server-ip=0.0.0.0' "$dir/server.properties" \
    && pass "$name: server.properties (server-port/server-ip)" || fail "$name: server.properties"
}

if want node; then
  step "node-generic"
  srv_prepare node node-generic 256 127.0.0.1 MAIN_FILE=start.js
  [ -f "$S_node_dir/index.js" ] && pass "node: example index.js" || fail "node: index.js"
  # package.json met een dependency: npm install bij de start (read-only rootfs, cache in de map).
  printf '{"name":"t","version":"1.0.0","dependencies":{"ms":"2.1.3"}}\n' > "$S_node_dir/package.json"
  printf 'const ms=require("ms");require("./app.js");console.log("ms ok", ms(60000));\n' > "$S_node_dir/start.js"
  mv "$S_node_dir/index.js" "$S_node_dir/app.js"; chown -R 1000:1000 "$S_node_dir"
  srv_start node
  for _ in $(seq 1 15); do grep -q 'luistert op poort' "$S_node_dir.log" && break; sleep 1; done
  grep -q 'ms ok 1m' "$S_node_dir.log" && pass "node: npm install + require of a dependency" || { cat "$S_node_dir.log"; fail "node: npm install"; }
  [ "$(curl -fsS "http://127.0.0.1:$S_node_port/")" = "Hello from Node.js" ] && pass "node: app reachable on SERVER_PORT" || fail "node: http"
  srv_stop node
fi

if want java; then
  step "java-generic (Java 17 via Adoptium, own jar)"
  srv_prepare java java-generic 256 127.0.0.1 JAVA_VERSION=17 JAR_FILE=fabric-installer.jar JAR_ARGS=help
  [ -x "$S_java_dir/.java/bin/java" ] && pass "java: JRE in .java/" || fail "java: no .java/bin/java"
  # Een JAR "van de gebruiker": de Fabric-installer (Java 8-bytecode, print help en stopt).
  curl -fsSL -o "$S_java_dir/fabric-installer.jar" "$(curl -fsSL https://meta.fabricmc.net/v2/versions/installer | node -e 'console.log(JSON.parse(require("fs").readFileSync(0,"utf8"))[0].url)')"
  srv_start java
  grep -qE '^\[panel\] starting .*"17\.' "$S_java_dir.log" && pass "java: runs on Java 17" || { cat "$S_java_dir.log"; fail "java: wrong Java version"; }
  wait "$S_java_pid" || true
  grep -qi 'fabric' "$S_java_dir.log" && pass "java: jar started (installer help)" || { cat "$S_java_dir.log"; fail "java: jar"; }
  exec {S_java_fd}>&-
fi

if want velocity; then
  step "Velocity"
  srv_prepare velo velocity 512 127.0.0.1
  grep -q '^\[servers\]' "$S_velo_dir/velocity.toml" && [ -s "$S_velo_dir/forwarding.secret" ] \
    && pass "velo: velocity.toml + forwarding.secret" || fail "velo: velocity.toml/forwarding.secret"
  srv_start velo
  grep -qx "bind = \"0.0.0.0:$S_velo_port\"" "$S_velo_dir/velocity.toml" && grep -qx 'player-info-forwarding-mode = "modern"' "$S_velo_dir/velocity.toml" \
    && pass "velo: velocity.toml (bind, modern forwarding)" || fail "velo: velocity.toml"
  tcp_open 127.0.0.1 "$S_velo_port" && pass "velo: port reachable" || fail "velo: port"
  srv_stop velo
fi

MC_MEMORY="${PAPER_MEMORY:-1280}"
if want paper; then
  step "Paper (${MC_MEMORY} MB)"
  srv_prepare paper paper "$MC_MEMORY" 127.0.0.1
  [ -s "$S_paper_dir/server.jar" ] && grep -qx 'eula=true' "$S_paper_dir/eula.txt" && pass "paper: server.jar + eula.txt" || fail "paper: server.jar/eula"
  srv_start paper
  mc_checks paper
  srv_stop paper
  grep -qx 'online-mode=true' "$S_paper_dir/server.properties" && pass "paper: online-mode=true (default)" || fail "paper: online-mode"
  # Paper heeft paper-global.yml aangevuld; de waarden van config_files staan er nog.
  node -e 'const y=require(process.argv[2]).parse(require("fs").readFileSync(process.argv[1],"utf8")); process.exit(y.proxies.velocity.enabled===false&&y._version?0:1)' \
    "$S_paper_dir/config/paper-global.yml" "$(cd "$REPO/packages/api" && node -p 'require.resolve("yaml")')" \
    && pass "paper: config/paper-global.yml completed, velocity off" || fail "paper: paper-global.yml"
fi

if want folia; then
  step "Folia (${MC_MEMORY} MB)"
  srv_prepare folia folia "$MC_MEMORY" 127.0.0.1
  srv_start folia
  mc_checks folia
  srv_stop folia
fi

if want fabric; then
  step "Fabric (${MC_MEMORY} MB)"
  srv_prepare fabric fabric "$MC_MEMORY" 127.0.0.1
  srv_start fabric
  mc_checks fabric
  grep -q 'Loading Minecraft .* with Fabric Loader' "$S_fabric_dir.log" && pass "fabric: Fabric Loader active" || fail "fabric: no Fabric Loader in the log"
  srv_stop fabric
fi

# ------------------------------------------------------------------ Velocity + 2x Paper (mijlpaal 2)
# Zoals in het panel: drie servers, elk met een eigen allocation op het host-IP (hier het
# gateway-IP van de Docker-bridge, zodat containers elkaar via de gepubliceerde poorten
# bereiken, zoals op een echte node via het publieke IP). Velocity met een secret als
# variabele; beide Paper-servers VELOCITY_FORWARDING=true + dezelfde VELOCITY_SECRET; de
# serverlijst in velocity.toml zoals een gebruiker hem via de filemanager zet. Een bot
# (mineflayer, offline-mode) logt in via de proxy en wisselt met /server naar de tweede server.
if want proxy; then
  PROXY_MC="${PROXY_MC_VERSION:-1.21.11}"   # versie die mineflayer ondersteunt
  PMEM="${PROXY_PAPER_MEMORY:-1280}"   # heap 896 MB (template: RAM min 384 MB)
  step "Velocity with two Paper servers (Paper $PROXY_MC, 2x ${PMEM} MB, Velocity 512 MB)"
  SECRET="$(head -c 24 /dev/urandom | od -An -tx1 | tr -d ' \n')"
  srv_prepare pa paper "$PMEM" "$GW" MINECRAFT_VERSION="$PROXY_MC" VELOCITY_FORWARDING=true VELOCITY_SECRET="$SECRET"
  # Tweede Paper-server: zelfde installatie (jar niet nog eens downloaden), eigen allocation.
  SKIP_INSTALL=1 srv_prepare pb paper "$PMEM" "$GW" MINECRAFT_VERSION="$PROXY_MC" VELOCITY_FORWARDING=true VELOCITY_SECRET="$SECRET"
  cp -a "$S_pa_dir/." "$S_pb_dir/"
  srv_prepare pv velocity 512 "$GW" VELOCITY_FORWARDING_SECRET="$SECRET" ONLINE_MODE=false
  # [servers] zoals de gebruiker hem zet (allocation-IP:poort van de Paper-servers).
  awk -v a="$GW:$S_pa_port" -v b="$GW:$S_pb_port" '
    /^\[servers\]/ { print; print "a = \"" a "\""; print "b = \"" b "\""; print "try = [\"a\"]"; skip=1; next }
    /^\[/ { skip=0 } !skip { print }' "$S_pv_dir/velocity.toml" > "$S_pv_dir/velocity.toml.new"
  mv "$S_pv_dir/velocity.toml.new" "$S_pv_dir/velocity.toml"
  srv_start pa
  grep -qx 'online-mode=false' "$S_pa_dir/server.properties" && pass "pa: online-mode off due to VELOCITY_FORWARDING" || fail "pa: online-mode"
  srv_start pb
  srv_start pv
  grep -q 'secret' "$S_pv_dir.log" && grep -i 'secret' "$S_pv_dir.log" | head -3 | sed 's/^/  info /'
  mkdir -p "$WORK/bot"
  cat > "$WORK/bot/bot.js" <<'JS'
const mineflayer = require("mineflayer");
const [host, port, version] = process.argv.slice(2);
const bot = mineflayer.createBot({ host, port: Number(port), username: "PanelTest", auth: "offline", version });
let spawns = 0;
bot.on("spawn", () => {
  spawns++;
  console.log(`BOT spawn ${spawns}`);
  if (spawns === 1) setTimeout(() => bot.chat("/server b"), 3000);
});
bot.on("message", (m) => console.log(`BOT msg ${m.toString()}`));
bot.on("kicked", (r) => { console.log(`BOT kicked ${JSON.stringify(r)}`); process.exit(2); });
bot.on("error", (e) => { console.log(`BOT error ${e.message}`); process.exit(3); });
setTimeout(() => { console.log("BOT klaar"); bot.quit(); setTimeout(() => process.exit(0), 1000); }, 25000);
JS
  docker run --rm "${LABELS[@]}" --name "panel-test-$INSTANCE-bot" --memory 512m --read-only --tmpfs /tmp \
    --cap-drop ALL --security-opt no-new-privileges --user 1000:1000 -e HOME=/tmp -e npm_config_cache=/tmp/.npm \
    -v "$WORK/bot/bot.js:/bot/bot.js:ro" node:24-alpine sh -c \
    "cd /tmp && npm i --silent --no-audit --no-fund mineflayer >/dev/null 2>&1 && cp /bot/bot.js . && node bot.js $GW $S_pv_port $PROXY_MC" \
    > "$WORK/bot.log" 2>&1 || true
  sed 's/^/  bot  /' "$WORK/bot.log" | head -12
  grep -q 'PanelTest joined the game' "$S_pa_dir.log" && pass "player via Velocity on Paper server a" \
    || { tail -15 "$S_pa_dir.log"; tail -15 "$S_pv_dir.log"; fail "player not on server a"; }
  grep -q 'PanelTest joined the game' "$S_pb_dir.log" && pass "with /server to Paper server b" \
    || { tail -15 "$S_pb_dir.log"; tail -15 "$S_pv_dir.log"; fail "player not on server b"; }
  # Modern forwarding: Paper ziet het echte adres van de speler (via Velocity doorgegeven).
  grep -E 'PanelTest\[/[0-9.]+:[0-9]+\] logged in' "$S_pb_dir.log" | head -1 | sed 's/^/  info /'
  ! grep -qi 'Unable to verify player details' "$S_pa_dir.log" "$S_pb_dir.log" && pass "no forwarding errors on Paper" \
    || fail "forwarding error (Unable to verify player details)"
  srv_stop pv
  srv_stop pb
  srv_stop pa
fi

echo; echo "deploy/test.sh: groen (game-tests: $TESTS)"
