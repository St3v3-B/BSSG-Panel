#!/usr/bin/env bash
# Zet een panelbackup (deploy/panel-backup.sh of Admin > Disaster recovery) terug op deze machine. Zie
# docs/disaster-recovery.md, "Machine kapot, wat nu".
#
#   curl -fsSL …/get.sh | sudo bash -s -- --restore <pad-of-url>          # nieuwe machine, één commando
#   sudo deploy/panel-restore.sh --from /root/panel-backup-….tar.zst.age    # vanuit een checkout
#   sudo DR_PASSWORD=… deploy/panel-restore.sh --from sftp://backup@192.0.2.10/panel/panel-backup-….tar.zst.age
#   sudo deploy/panel-restore.sh --from … --verify-only                     # alleen ophalen, ontsleutelen en controleren
#
# De herstelsleutel: --key-file BESTAND, of PANEL_RECOVERY_KEY in de omgeving, anders vraagt het script ernaar (niet
# zichtbaar). --key werkt ook maar komt dan in de shellgeschiedenis.
#
# Volgorde: ophalen → SHA-256 controleren (--sha256 of de .sha256 ernaast) → ontsleutelen en uitpakken in een tijdelijke
# map (700) → checksums uit manifest.json → versie en bestaande data controleren (weigert een machine met een panel
# met data, tenzij --force) → daemon stoppen en de compose-containers van het panel weghalen (volumes blijven, behalve
# de databasevolumes die vervangen worden) → panel.env terugzetten (PANEL_REPO_DIR = deze checkout) → daemon-state →
# volumes (Caddy, mail, Radicale) → alleen PostgreSQL en MariaDB starten en de dumps terugzetten (vóór het panel start;
# de migraties lopen daarna bij de start van het panel) → deploy/install.sh --non-interactive (daemon, unit, de rest
# van de stack) → DNS-controle en de lijst met de laatste serverbackups.
#
# Opnieuw draaien is veilig: na een geslaagd herstel heeft de machine data, dus dan is --force nodig, en dat zet alles
# opnieuw terug uit hetzelfde archief.
#
# Alleen voor tests: PANEL_ROOT (voorvoegsel voor bestandspaden; dan geen systemctl), DR_PG_CONTAINER, DR_VOLUME_PREFIX,
# DR_HELPER_IMAGE, DR_COMPOSE_FILE, DR_COMPOSE_PROJECT, PANEL_DAEMON_BIN, DR_PUBLIC_IPV4 (in plaats van detectie).
set -euo pipefail

REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
ROOT="${PANEL_ROOT:-}"; ROOT="${ROOT%/}"
ENV_FILE="$ROOT/etc/panel/panel.env"
NON_INTERACTIVE=0; FROM=""; KEY_FILE=""; KEY_ARG=""; WANT_SHA=""; WANT_MD5=""; FORCE=0; YES=0; VERIFY_ONLY=0; NO_INSTALL=0; WORK=""
DAEMON_BIN="${PANEL_DAEMON_BIN:-}"

usage() {
  cat <<'EOF'
Usage: panel-restore.sh --from LOCATION [options]
  --from LOCATION   the panel backup: a path, an https:// URL (e.g. the download link from the panel), or
                    s3://bucket/key, sftp://user@host[:port]/path, ftp://…, ftps://…, smb://[domain;]user@host/share/path
                    (secrets from the environment: DR_PASSWORD, DR_S3_ENDPOINT, DR_S3_ACCESS_KEY, DR_S3_SECRET_KEY,
                    DR_S3_REGION, DR_SFTP_HOST_KEY or DR_SFTP_INSECURE=1)
  --key-file FILE   file with the recovery key (AGE-SECRET-KEY-1…); or PANEL_RECOVERY_KEY; otherwise you are asked
  --key KEY         the recovery key itself (ends up in your shell history; prefer --key-file)
  --sha256 HEX      expected SHA-256 of the archive (shown in the panel); otherwise the .sha256 next to it is used
  --md5 HEX         expected MD5 of the archive (extra check; otherwise the .md5 next to it is used, when there is one)
  --verify-only     only download, decrypt and check the backup; change nothing
  --force           also restore over a panel that already has data (that data is REPLACED)
  --yes             do not ask for confirmation (with --force)
  --non-interactive never ask: the key must come from --key-file or PANEL_RECOVERY_KEY, --force needs --yes
  --no-install      restore the data, but do not run deploy/install.sh afterwards
  --work DIR        working directory (default /var/tmp/panel-restore-<time>; holds secrets, removed afterwards)
  --daemon-bin PATH panel-daemon binary to decrypt with (default: installed one, else downloaded or built)
  -h, --help        this help
EOF
}

while [ $# -gt 0 ]; do
  case "$1" in
    --from) FROM="${2:?--from needs a location}"; shift ;;
    --from=*) FROM="${1#--from=}" ;;
    --key-file) KEY_FILE="${2:?--key-file needs a file}"; shift ;;
    --key) KEY_ARG="${2:?--key needs the recovery key}"; shift ;;
    --sha256) WANT_SHA="${2:?--sha256 needs a checksum}"; shift ;;
    --md5) WANT_MD5="${2:?--md5 needs a checksum}"; shift ;;
    --verify-only) VERIFY_ONLY=1 ;;
    --force) FORCE=1 ;;
    --yes|-y) YES=1 ;;
    --no-install) NO_INSTALL=1 ;;
    --non-interactive) NON_INTERACTIVE=1 ;;
    --work) WORK="${2:?--work needs a directory}"; shift ;;
    --daemon-bin) DAEMON_BIN="${2:?--daemon-bin needs a path}"; shift ;;
    -h|--help) usage; exit 0 ;;
    *) echo "unknown option: $1" >&2; usage >&2; exit 2 ;;
  esac
  shift
done

if [ -t 1 ]; then B=$'\033[1m' R=$'\033[31m' Y=$'\033[33m' N=$'\033[0m'; else B="" R="" Y="" N=""; fi
log()  { printf '%s==>%s %s\n' "$B" "$N" "$*"; }
warn() { printf '%swarning:%s %s\n' "$Y" "$N" "$*" >&2; }
die()  { printf '%serror:%s %s\n' "$R" "$N" "$*" >&2; exit 1; }

[ -n "$FROM" ] || { usage >&2; exit 2; }
[ -z "$WANT_SHA" ] || [[ "$WANT_SHA" =~ ^[0-9a-fA-F]{64}$ ]] || die "--sha256 must be 64 hex characters"
[ -z "$WANT_MD5" ] || [[ "$WANT_MD5" =~ ^[0-9a-fA-F]{32}$ ]] || die "--md5 must be 32 hex characters"
[ -n "$ROOT" ] || [ "$(id -u)" = 0 ] || die "run as root (sudo)"
command -v docker >/dev/null || die "docker is missing (on a new machine use get.sh --restore, which installs it)"
docker info >/dev/null 2>&1 || die "docker is not running"
command -v sha256sum >/dev/null || die "sha256sum is missing"
command -v md5sum >/dev/null || die "md5sum is missing"

PG_CONTAINER="${DR_PG_CONTAINER:-panel-postgres}"
VOLUME_PREFIX="${DR_VOLUME_PREFIX:-panel-}"
HELPER_IMAGE="${DR_HELPER_IMAGE:-mariadb:11}"
COMPOSE_FILE="${DR_COMPOSE_FILE:-$REPO/deploy/docker-compose.yml}"
COMPOSE_PROJECT="${DR_COMPOSE_PROJECT:-panel}"

systemd() { # in tests (PANEL_ROOT) nooit de echte daemon aanraken
  if [ -n "$ROOT" ]; then printf '[root %s] skip: systemctl %s\n' "$ROOT" "$*"; return 0; fi
  command -v systemctl >/dev/null || return 0
  systemctl "$@"
}

# ---------------------------------------------------------------- werkmap en daemon-binary
WORK="${WORK:-$ROOT/var/tmp/panel-restore-$(date -u +%Y%m%d-%H%M%S)}"
mkdir -p "$WORK"; chmod 700 "$WORK"
WORK="$(cd "$WORK" && pwd)"
cleanup() { rm -rf "$WORK"; }
trap cleanup EXIT

find_daemon() {
  local c
  for c in "$DAEMON_BIN" "$ROOT/usr/local/bin/panel-daemon" "$REPO/daemon/bin/panel-daemon"; do
    [ -n "$c" ] && [ -x "$c" ] && "$c" dr help >/dev/null 2>&1 && { DAEMON_BIN="$c"; return 0; }
  done
  # Nieuwe machine: de daemon van deze checkout ophalen (release) of bouwen, zonder verder iets te installeren.
  log "getting the panel-daemon (to decrypt the backup)"
  "$REPO/deploy/install.sh" --daemon-to "$WORK/panel-daemon" >&2 || die "could not get a panel-daemon; pass --daemon-bin"
  DAEMON_BIN="$WORK/panel-daemon"
  "$DAEMON_BIN" dr help >/dev/null 2>&1 || die "$DAEMON_BIN does not support panel backups"
}
find_daemon

# ---------------------------------------------------------------- herstelsleutel
KEY="$WORK/recovery-key.txt"
( umask 077
  if [ -n "$KEY_FILE" ]; then cat "$KEY_FILE" > "$KEY" || exit 1
  elif [ -n "$KEY_ARG" ]; then printf '%s\n' "$KEY_ARG" > "$KEY"
  elif [ -n "${PANEL_RECOVERY_KEY:-}" ]; then printf '%s\n' "$PANEL_RECOVERY_KEY" > "$KEY"
  elif [ "$NON_INTERACTIVE" = 0 ] && { : </dev/tty; } 2>/dev/null; then
    read -r -s -p "Recovery key (AGE-SECRET-KEY-1…): " k </dev/tty; echo >&2
    printf '%s\n' "$k" > "$KEY"
  else exit 2; fi ) || die "no recovery key: pass --key-file FILE (or set PANEL_RECOVERY_KEY)"
[ -z "$KEY_ARG" ] || warn "--key puts the recovery key in your shell history; prefer --key-file"
fp="$("$DAEMON_BIN" dr recipient --key-file "$KEY" | sed -n 's/^fingerprint=//p')" || die "that is not a valid recovery key"

# ---------------------------------------------------------------- ophalen, controleren, uitpakken
ARCHIVE="$WORK/archive.tar.zst.age"
log "fetching $FROM"
out="$("$DAEMON_BIN" dr fetch --from "$FROM" --out "$ARCHIVE")" || die "could not fetch the backup"
sidecar="$(sed -n 's/^sha256=//p' <<<"$out")"
got="$(sha256sum "$ARCHIVE" | cut -d' ' -f1)"
if [ -n "$WANT_SHA" ]; then
  [ "$got" = "${WANT_SHA,,}" ] || die "checksum mismatch: the archive has SHA-256 $got, expected $WANT_SHA"
  log "checksum OK (--sha256)"
elif [ -n "$sidecar" ]; then
  [ "$got" = "$sidecar" ] || die "checksum mismatch: the archive has SHA-256 $got, the .sha256 next to it says $sidecar (damaged or incomplete)"
  log "checksum OK (.sha256 next to the backup)"
else
  warn "no checksum to compare with (pass --sha256 from the panel); the encryption still detects damage"
fi
# MD5: extra controle naast de SHA-256 (oudere panelbackups hebben geen .md5; dan alleen de SHA-256).
sidecar_md5="$(sed -n 's/^md5=//p' <<<"$out")"
want_md5="${WANT_MD5,,}"; [ -n "$want_md5" ] || want_md5="$sidecar_md5"
if [ -n "$want_md5" ]; then
  got_md5="$(md5sum "$ARCHIVE" | cut -d' ' -f1)"
  [ "$got_md5" = "$want_md5" ] || die "checksum mismatch: the archive has MD5 $got_md5, expected $want_md5 (damaged or incomplete)"
  log "MD5 OK"
fi

X="$WORK/x"; mkdir -m 700 "$X"
log "decrypting with key $fp"
if ! "$DAEMON_BIN" dr open --key-file "$KEY" --in "$ARCHIVE" | tar --no-same-owner -C "$X" -xf -; then
  die "decrypting failed: wrong recovery key, or the backup is damaged (see the message above)"
fi
rm -f "$ARCHIVE"
[ -f "$X/manifest.json" ] || die "this is not a panel backup (no manifest.json)"

# manifest.json lezen zonder jq: alleen eenvoudige velden.
mget() { sed -n "s/.*\"$1\":\"\([^\"]*\)\".*/\1/p" "$X/manifest.json" | head -1; }
grep -q '"kind":"bssg-panel-backup"' "$X/manifest.json" || die "this is not a panel backup (manifest kind)"
grep -q '"format":1[,}]' "$X/manifest.json" || die "unsupported backup format (made by a newer panel? update this checkout first)"
log "checking the files in the backup"
n=0
while read -r path size sha; do
  case "$path" in /*|*..*) die "unsafe path in the manifest: $path" ;; esac
  [ -f "$X/$path" ] || die "missing in the backup: $path"
  [ "$(stat -c %s "$X/$path")" = "$size" ] || die "wrong size: $path"
  [ "$(sha256sum "$X/$path" | cut -d' ' -f1)" = "$sha" ] || die "checksum mismatch: $path"
  n=$((n + 1))
done < <(grep -o '{"path":"[^"]*","size":[0-9]*,"sha256":"[0-9a-f]*"}' "$X/manifest.json" | sed 's/{"path":"\([^"]*\)","size":\([0-9]*\),"sha256":"\([0-9a-f]*\)"}/\1 \2 \3/')
[ "$n" -gt 0 ] || die "the manifest lists no files"
[ -f "$X/panel.env" ] && [ -f "$X/postgres.sql" ] || die "the backup misses panel.env or postgres.sql"

B_CREATED="$(mget created_at)"; B_VERSION="$(mget panel_version)"; B_DOMAIN="$(mget panel_domain)"
B_NODE="$(mget node_domain)"; B_MAIL="$(mget mail_hostname)"; B_IP="$(mget public_ipv4)"; B_INSTANCE="$(mget instance)"
B_DATA_DIR="$(mget data_dir)"; B_DATA_DIR="${B_DATA_DIR:-/var/lib/panel}"
B_VOLS="$(sed -n 's/.*"volumes":\[\([^]]*\)\].*/\1/p' "$X/manifest.json" | tr -d '"' | tr ',' ' ')"
B_DBS="$(sed -n 's/.*"databases":\[\([^]]*\)\].*/\1/p' "$X/manifest.json" | tr -d '"' | tr ',' ' ')"
cat <<EOF

${B}Panel backup${N} of ${B_DOMAIN} (node ${B_NODE}${B_MAIL:+, mail ${B_MAIL}}), made ${B_CREATED}, panel ${B_VERSION:-?}
  databases: PostgreSQL (panel)${B_DBS:+, MariaDB: ${B_DBS}}
  volumes:   ${B_VOLS:-none}
  files:     $n checked
  NOT included: server and website files (restore those from the server backups afterwards)
EOF
[[ "$B_INSTANCE" =~ ^[A-Za-z0-9._-]+$ ]] || die "invalid instance in the backup"
[[ "$B_DATA_DIR" == /* ]] || die "invalid data_dir in the backup"

# Versie: een backup van een nieuwer panel niet terugzetten met oudere code (de database heeft nieuwere migraties).
ver_num() { local a b c; IFS=. read -r a b c <<<"$1"; printf '%d%06d%06d' "${a:-0}" "${b:-0}" "${c:-0}"; }
HERE_VERSION="$(sed -n 's/^[[:space:]]*v\{0,1\}\([0-9]\{1,\}\.[0-9]\{1,\}\.[0-9]\{1,\}\)[[:space:]]*$/\1/p' "$REPO/VERSION.md" 2>/dev/null | head -1 || true)"
if [ -n "$B_VERSION" ] && [ -n "$HERE_VERSION" ] && [ "$(ver_num "$B_VERSION")" -gt "$(ver_num "$HERE_VERSION")" ]; then
  [ "$FORCE" = 1 ] || die "the backup is from panel $B_VERSION, this checkout is $HERE_VERSION: use a newer checkout (PANEL_REF=main) or --force"
  warn "the backup is from a newer panel ($B_VERSION > $HERE_VERSION)"
fi

if [ "$VERIFY_ONLY" = 1 ]; then
  log "verify only: the backup is complete and opens with this recovery key; nothing was changed"
  exit 0
fi

# ---------------------------------------------------------------- bestaand panel?
INSTANCE="$B_INSTANCE"
running() { [ "$(docker inspect -f '{{.State.Running}}' "$1" 2>/dev/null || true)" = true ]; }
pgq() { docker exec "$PG_CONTAINER" sh -c 'exec psql -X -At -U "${POSTGRES_USER:-panel}" -d "${POSTGRES_DB:-panel}" -c "$1"' psql "$1"; }
has_data=""
if running "$PG_CONTAINER"; then
  users="$(pgq "select (select count(*) from users) + (select count(*) from servers)" 2>/dev/null || echo 0)"
  [ "${users:-0}" -gt 0 ] && has_data="the running panel has $users users/servers"
elif docker volume inspect "${VOLUME_PREFIX}postgres-data" >/dev/null 2>&1; then
  has_data="volume ${VOLUME_PREFIX}postgres-data exists (start the panel so I can check it, or use --force)"
fi
if [ -z "$has_data" ] && [ -d "$ROOT$B_DATA_DIR/state/servers" ] && [ -n "$(ls -A "$ROOT$B_DATA_DIR/state/servers" 2>/dev/null)" ]; then
  has_data="$ROOT$B_DATA_DIR/state/servers has servers"
fi
if [ -n "$has_data" ]; then
  [ "$FORCE" = 1 ] || die "this machine already has a panel with data ($has_data). Restoring REPLACES its database, panel.env, certificates and mail. Run again with --force if that is what you want."
  printf '\n%sWARNING:%s --force: the panel database, panel.env, daemon state, certificates and mail on this machine are\nreplaced by the backup (%s). Server files and server containers of this machine are not touched.\n' "$R" "$N" "$has_data"
  if [ "$YES" = 0 ]; then
    if [ "$NON_INTERACTIVE" = 1 ] || ! { : </dev/tty; } 2>/dev/null; then die "not a terminal: add --yes to confirm --force"; fi
    read -r -p "Type '$B_DOMAIN' to continue: " answer </dev/tty
    [ "$answer" = "$B_DOMAIN" ] || die "confirmation did not match; nothing changed"
  fi
fi

# ---------------------------------------------------------------- stoppen
LABEL_FILTER=(--filter label=panel.managed=true --filter "label=panel.instance=$INSTANCE")
log "stopping the daemon and removing the panel's compose containers (volumes are kept)"
systemd stop panel-daemon.service || true
for role in infra mail; do
  mapfile -t ids < <(docker ps -aq "${LABEL_FILTER[@]}" --filter "label=panel.role=$role")
  [ "${#ids[@]}" -eq 0 ] || docker rm -f "${ids[@]}" >/dev/null
done

LABELS=(--label panel.managed=true --label "panel.instance=$INSTANCE")
envget() { sed -n "s/^$1=//p" "$X/panel.env" | tail -1 | sed -e 's/^"\(.*\)"$/\1/' -e "s/^'\(.*\)'\$/\1/"; }
IFS=, read -ra extra <<<"$(envget DOCKER_EXTRA_LABELS)"
for l in "${extra[@]}"; do l="${l// /}"; [ -z "$l" ] || LABELS+=(--label "$l"); done

# ---------------------------------------------------------------- panel.env
log "panel.env -> $ENV_FILE"
mkdir -p "$(dirname "$ENV_FILE")"; chmod 700 "$(dirname "$ENV_FILE")"
if [ -f "$ENV_FILE" ]; then cp -p "$ENV_FILE" "$ENV_FILE.before-restore-$(date -u +%Y%m%d-%H%M%S)"; fi
tmp="$(mktemp "$(dirname "$ENV_FILE")/.panel.env.XXXXXX")"; chmod 600 "$tmp"
grep -v '^PANEL_REPO_DIR=' "$X/panel.env" > "$tmp" || true
printf 'PANEL_REPO_DIR=%s\n' "$REPO" >> "$tmp"
mv -f "$tmp" "$ENV_FILE"
[ -n "$ROOT" ] || chown root:root "$ENV_FILE"

# ---------------------------------------------------------------- daemon-state
STATE="$ROOT$B_DATA_DIR/state"
if [ -f "$X/state.tar" ]; then
  log "daemon state -> $STATE"
  mkdir -p "$ROOT$B_DATA_DIR"
  [ -n "$ROOT" ] || chmod 0711 "$ROOT$B_DATA_DIR"
  [ ! -e "$STATE" ] || mv "$STATE" "$STATE.before-restore-$(date -u +%Y%m%d-%H%M%S)"
  mkdir -m 700 "$STATE"
  tar --numeric-owner -C "$STATE" -xpf "$X/state.tar"
fi

# ---------------------------------------------------------------- volumes
compose_key() { printf '%s' "${1//-/_}"; }   # caddy-data -> caddy_data (de sleutel in docker-compose.yml)
for f in "$X"/volumes/*.tar; do
  [ -f "$f" ] || continue
  v="$(basename "$f" .tar)"
  [[ "$v" =~ ^[a-z0-9-]+$ ]] || die "unexpected volume name in the backup: $v"
  vol="$VOLUME_PREFIX$v"
  role=mail; [ "$v" = caddy-data ] && role=infra
  log "volume $vol"
  if docker volume inspect "$vol" >/dev/null 2>&1; then docker volume rm "$vol" >/dev/null || die "volume $vol is still in use"; fi
  docker volume create "${LABELS[@]}" --label "panel.role=$role" --label "com.docker.compose.project=$COMPOSE_PROJECT" \
    --label "com.docker.compose.volume=$(compose_key "$v")" "$vol" >/dev/null
  docker run --rm -i --network none "${LABELS[@]}" --label panel.role=install --label panel.dr=restore -v "$vol:/v" \
    --entrypoint tar "$HELPER_IMAGE" --numeric-owner -C /v -xpf - < "$f" || die "could not restore volume $vol"
done

# ---------------------------------------------------------------- databases
# De oude databasevolumes (leeg of met --force) eerst weg: de dumps gaan in een verse database met het wachtwoord
# uit de teruggezette panel.env.
for v in postgres-data mariadb-data; do
  if docker volume inspect "$VOLUME_PREFIX$v" >/dev/null 2>&1; then docker volume rm "$VOLUME_PREFIX$v" >/dev/null || die "volume $VOLUME_PREFIX$v is still in use"; fi
done
log "starting only PostgreSQL and MariaDB"
PANEL_ENV_FILE="$ENV_FILE" COMPOSE_PROFILES="" docker compose --env-file "$ENV_FILE" -p "$COMPOSE_PROJECT" -f "$COMPOSE_FILE" up -d --quiet-pull postgres mariadb >&2 \
  || die "could not start PostgreSQL/MariaDB"
MARIADB_CONTAINER="$(envget MARIADB_CONTAINER)"; MARIADB_CONTAINER="${MARIADB_CONTAINER:-panel-mariadb}"
for _ in $(seq 1 120); do
  pgq "select 1" >/dev/null 2>&1 && break
  sleep 1
done
pgq "select 1" >/dev/null 2>&1 || die "PostgreSQL did not come up"
sleep 2 # de init-herstart van de postgres-image
for _ in $(seq 1 30); do pgq "select 1" >/dev/null 2>&1 && break; sleep 1; done

log "restoring PostgreSQL"
# mail_reader krijgt rechten in de dump; het panel geeft hem bij de start zijn wachtwoord.
pgq "do \$\$ begin if not exists (select 1 from pg_roles where rolname = 'mail_reader') then create role mail_reader nologin; end if; end \$\$" >/dev/null
# shellcheck disable=SC2016
docker exec -i "$PG_CONTAINER" sh -c 'exec psql -X -q -v ON_ERROR_STOP=1 --single-transaction -U "${POSTGRES_USER:-panel}" -d "${POSTGRES_DB:-panel}"' \
  < "$X/postgres.sql" >/dev/null || die "restoring the PostgreSQL dump failed"

# Own DNS (docs/dns.md): database pdns with its tables; the panel gives the user pdns its password and rights at start.
if [ -s "$X/pdns.sql" ]; then
  log "restoring the DNS database pdns"
  pgq "do \$\$ begin if not exists (select 1 from pg_roles where rolname = 'pdns') then create role pdns nologin; end if; end \$\$" >/dev/null
  pgq "create database pdns owner pdns" >/dev/null 2>&1 || true
  # shellcheck disable=SC2016
  docker exec -i "$PG_CONTAINER" sh -c 'exec psql -X -q -v ON_ERROR_STOP=1 --single-transaction -U "${POSTGRES_USER:-panel}" -d pdns' \
    < "$X/pdns.sql" >/dev/null || die "restoring the pdns dump failed"
fi

if [ -s "$X/mariadb.sql" ] || [ -s "$X/mariadb-users.sql" ]; then
  log "restoring MariaDB (${B_DBS:-users only})"
  for _ in $(seq 1 120); do
    docker exec "$MARIADB_CONTAINER" healthcheck.sh --connect --innodb_initialized >/dev/null 2>&1 && break
    sleep 1
  done
  # shellcheck disable=SC2016
  for f in mariadb.sql mariadb-users.sql; do
    [ -s "$X/$f" ] || continue
    docker exec -i "$MARIADB_CONTAINER" sh -c 'MYSQL_PWD="$MARIADB_ROOT_PASSWORD" exec mariadb -uroot' < "$X/$f" || die "restoring $f failed"
  done
fi

# ---------------------------------------------------------------- de rest
if [ "$NO_INSTALL" = 1 ]; then
  log "--no-install: data restored; run sudo deploy/install.sh --non-interactive to start everything"
else
  log "installing and starting the panel with the restored values (deploy/install.sh --non-interactive)"
  "$REPO/deploy/install.sh" --non-interactive || die "install.sh failed; the data is restored, fix the problem and run sudo deploy/install.sh --non-interactive"
fi

# ---------------------------------------------------------------- DNS en serverbackups
new_ip="${DR_PUBLIC_IPV4:-}"
if [ -z "$new_ip" ] && command -v ip >/dev/null; then
  new_ip="$(ip -4 route get 192.0.2.1 2>/dev/null | sed -n 's/.* src \([0-9.]*\).*/\1/p' | head -1 || true)"
fi
old_pub="$(envget NODE_PUBLIC_IP)"
echo
if [ -n "$B_IP" ] && [ -n "$new_ip" ] && [ "$B_IP" != "$new_ip" ]; then
  printf '%sThe IP address changed%s (%s -> %s). Point these DNS records to the public IP of this machine (detected: %s):\n' "$Y" "$N" "$B_IP" "$new_ip" "$new_ip"
  printf '  A  %s\n' "$B_DOMAIN" "$B_NODE"
  [ -z "$B_MAIL" ] || printf '  A  %s   (and the PTR/reverse DNS record at your hosting provider; SPF records with ip4:%s)\n' "$B_MAIL" "$B_IP"
  if [ -f "$X/dns.json" ]; then
    # shellcheck disable=SC2013
    for d in $(sed -n 's/.*"domains" *: *\[\([^]]*\)\].*/\1/p' "$X/dns.json" | tr -d '"' | tr ',' ' '); do printf '  A  %s\n' "$d"; done
  fi
  [ -z "$old_pub" ] || warn "NODE_PUBLIC_IP=$old_pub in panel.env is the old address: change it (sudo nano $ENV_FILE) and run sudo deploy/install.sh --non-interactive"
  echo "Domains with a DNS provider in the panel (Cloudflare) can be updated there: Domains > Apply DNS."
else
  echo "DNS: point ${B_DOMAIN}, ${B_NODE}${B_MAIL:+, ${B_MAIL}} and the website domains to this machine (unchanged if the IP stayed the same)."
fi
if [ -f "$X/server-backups.json" ]; then
  echo
  echo "Server files are not in a panel backup. Latest server backups (restore them in the panel, Servers > <server> > Backups):"
  grep -o '{[^{}]*}' "$X/server-backups.json" | while read -r row; do
    name="$(sed -n 's/.*"server_name" *: *"\([^"]*\)".*/\1/p' <<<"$row")"
    bname="$(sed -n 's/.*"backup_name" *: *"\([^"]*\)".*/\1/p' <<<"$row")"
    when="$(sed -n 's/.*"completed_at" *: *"\([^"]*\)".*/\1/p' <<<"$row")"
    loc="$(sed -n 's/.*"location" *: *"\([^"]*\)".*/\1/p' <<<"$row")"
    if [ -n "$bname" ]; then printf '  %-30s %s (%s, %s)\n' "$name" "$bname" "${when:-?}" "${loc:-?}"
    else printf '  %-30s %sno server backup%s\n' "$name" "$R" "$N"; fi
  done
fi
echo
log "restore done. Open https://$B_DOMAIN and log in as before."
