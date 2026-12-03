#!/usr/bin/env bash
# Panelbackup (disaster recovery): alles om dit panel op een nieuwe machine terug te zetten, in één versleuteld archief.
# Zie docs/disaster-recovery.md.
#
#   sudo deploy/panel-backup.sh                   # naar /var/backups/panel, versleuteld met de herstelsleutel uit het panel
#   sudo deploy/panel-backup.sh --to /mnt/usb --keep 7
#   sudo deploy/panel-backup.sh --new-key         # eerst een nieuwe herstelsleutel maken (wordt één keer getoond)
#   deploy/panel-backup.sh --stream --manifest-out F   # (de daemon) onversleutelde tar op stdout; de daemon versleutelt
#
# Inhoud (tar, daarna zstd + age): manifest.json, panel.env (met PANEL_ENCRYPTION_KEY en alle andere geheimen),
# postgres.sql (pg_dump van de paneldatabase), pdns.sql (eigen DNS, als die database bestaat), mariadb.sql + mariadb-users.sql (alle klantdatabases en hun gebruikers),
# state.tar ($DATA_DIR/state: routes, specs, SFTP-host-sleutel, TLS, relay), volumes/<naam>.tar (Caddy-certificaten,
# mail: vmail, DKIM, Rspamd, mail-Redis, Radicale; Postfix-wachtrij alleen met --postfix-spool), server-backups.json (de
# laatste serverbackup per server) en dns.json (domeinen voor het herstelplan).
# NIET erin: de bestanden van servers en websites ($DATA_DIR/volumes) — daarvoor zijn de serverbackups.
#
# Consistent: Postgres via pg_dump en MariaDB via mariadb-dump --single-transaction in hun eigen containers; volumes
# via een tijdelijke container met read-only mounts (zonder netwerk). Alles komt eerst in een map onder
# $DATA_DIR/tmp (rechten 700, daarna weg) om per bestand een SHA-256 in het manifest te zetten. Reken op vrije ruimte
# ter grootte van de mail en de databases.
#
# Alleen voor tests: PANEL_ROOT (voorvoegsel voor bestandspaden), PANEL_ENV_FILE, DR_PG_CONTAINER (panel-postgres),
# DR_VOLUME_PREFIX (panel-), DR_HELPER_IMAGE (mariadb:11, heeft GNU tar), PANEL_DAEMON_BIN.
set -euo pipefail

SELF_REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
ROOT="${PANEL_ROOT:-}"; ROOT="${ROOT%/}"
ENV_FILE="${PANEL_ENV_FILE:-$ROOT/etc/panel/panel.env}"
TO=""; KEEP=0; STREAM=0; MANIFEST_OUT=""; NEW_KEY=0; RECIPIENT=""; SPOOL=0
DAEMON_BIN="${PANEL_DAEMON_BIN:-}"

usage() {
  cat <<'EOF'
Usage: panel-backup.sh [options]
  --to DIR            write the encrypted backup to DIR (default /var/backups/panel)
  --keep N            afterwards keep only the N newest panel backups in DIR (0 = keep all, default)
  --recipient age1…   encrypt for this public key instead of the recovery key set in the panel
  --new-key           make a new recovery key first, show it once and store its public key in the panel
  --postfix-spool     also include the Postfix mail queue (normally left out: senders retry)
  --daemon-bin PATH   panel-daemon binary (default /usr/local/bin/panel-daemon)
  --stream            (used by the daemon) write the unencrypted tar to stdout; the daemon encrypts and uploads it
  --manifest-out F    (with --stream) also write manifest.json to F
  -h, --help          this help
The backup is always encrypted. Without the recovery key it cannot be restored: keep the key outside this machine.
EOF
}

while [ $# -gt 0 ]; do
  case "$1" in
    --to) TO="${2:?--to needs a directory}"; shift ;;
    --to=*) TO="${1#--to=}" ;;
    --keep) KEEP="${2:?--keep needs a number}"; shift ;;
    --keep=*) KEEP="${1#--keep=}" ;;
    --recipient) RECIPIENT="${2:?--recipient needs a public key}"; shift ;;
    --new-key) NEW_KEY=1 ;;
    --postfix-spool) SPOOL=1 ;;
    --daemon-bin) DAEMON_BIN="${2:?--daemon-bin needs a path}"; shift ;;
    --stream) STREAM=1 ;;
    --manifest-out) MANIFEST_OUT="${2:?--manifest-out needs a file}"; shift ;;
    -h|--help) usage; exit 0 ;;
    *) echo "unknown option: $1" >&2; usage >&2; exit 2 ;;
  esac
  shift
done

# Alles naar stderr: in --stream is stdout de tar.
log()  { printf '==> %s\n' "$*" >&2; }
warn() { printf 'warning: %s\n' "$*" >&2; }
die()  { printf 'error: %s\n' "$*" >&2; exit 1; }

[[ "$KEEP" =~ ^[0-9]+$ ]] || die "--keep needs a number"
[ "$STREAM" = 1 ] || [ -z "$MANIFEST_OUT" ] || die "--manifest-out only with --stream"
[ "$STREAM" = 0 ] || { [ -z "$TO" ] && [ "$NEW_KEY" = 0 ]; } || die "--stream cannot be combined with --to or --new-key"
[ -n "$ROOT" ] || [ "$(id -u)" = 0 ] || die "run as root (sudo)"
command -v docker >/dev/null || die "docker is missing"
[ -r "$ENV_FILE" ] || die "$ENV_FILE not found: is the panel installed on this machine?"

envget() { sed -n "s/^$1=//p" "$ENV_FILE" | tail -1 | sed -e 's/^"\(.*\)"$/\1/' -e "s/^'\(.*\)'\$/\1/"; }

PANEL_DOMAIN="$(envget PANEL_DOMAIN)"
[ -n "$PANEL_DOMAIN" ] || die "PANEL_DOMAIN is not set in $ENV_FILE: a panel backup is made on the panel machine, not on a remote node"
NODE_DOMAIN="$(envget NODE_DOMAIN)"
MAIL_HOSTNAME="$(envget MAIL_HOSTNAME)"
INSTANCE="$(envget PANEL_INSTANCE)"; INSTANCE="${INSTANCE:-main}"
DATA_DIR="$(envget DATA_DIR)"; DATA_DIR="${DATA_DIR:-/var/lib/panel}"
MARIADB_CONTAINER="$(envget MARIADB_CONTAINER)"; MARIADB_CONTAINER="${MARIADB_CONTAINER:-panel-mariadb}"
PG_CONTAINER="${DR_PG_CONTAINER:-panel-postgres}"
VOLUME_PREFIX="${DR_VOLUME_PREFIX:-panel-}"
HELPER_IMAGE="${DR_HELPER_IMAGE:-mariadb:11}"
REPO="$(envget PANEL_REPO_DIR)"; [ -n "$REPO" ] && [ -d "$REPO" ] || REPO="$SELF_REPO"
[[ "$INSTANCE" =~ ^[A-Za-z0-9._-]+$ ]] || die "invalid PANEL_INSTANCE"

# Labels voor de tijdelijke container (panel.role=install, zoals andere kortlevende containers van het panel).
LABELS=(--label panel.managed=true --label "panel.instance=$INSTANCE" --label panel.role=install --label panel.dr=backup)
IFS=, read -ra extra <<<"$(envget DOCKER_EXTRA_LABELS)"
for l in "${extra[@]}"; do l="${l// /}"; [ -z "$l" ] || LABELS+=(--label "$l"); done

running() { [ "$(docker inspect -f '{{.State.Running}}' "$1" 2>/dev/null || true)" = true ]; }
running "$PG_CONTAINER" || die "container $PG_CONTAINER is not running: start the panel first (the database is dumped live)"

pg() { # psql in de Postgres-container, SQL op stdin of -c
  docker exec -i "$PG_CONTAINER" sh -c 'exec psql -X -q -v ON_ERROR_STOP=1 -U "${POSTGRES_USER:-panel}" -d "${POSTGRES_DB:-panel}" "$@"' psql "$@"
}

find_daemon() {
  local c
  for c in "$DAEMON_BIN" "$ROOT/usr/local/bin/panel-daemon" "$REPO/daemon/bin/panel-daemon"; do
    [ -n "$c" ] && [ -x "$c" ] && "$c" dr help >/dev/null 2>&1 && { DAEMON_BIN="$c"; return 0; }
  done
  die "no panel-daemon with panel backup support found (update the panel: sudo deploy/upgrade.sh, or pass --daemon-bin)"
}

# ---------------------------------------------------------------- herstelsleutel (niet bij --stream)
if [ "$STREAM" = 0 ]; then
  find_daemon
  if [ "$NEW_KEY" = 1 ]; then
    [ -z "$RECIPIENT" ] || die "use --recipient or --new-key, not both"
    kg="$("$DAEMON_BIN" dr keygen)"
    key="$(sed -n 's/^key=//p' <<<"$kg")"; RECIPIENT="$(sed -n 's/^recipient=//p' <<<"$kg")"; fp="$(sed -n 's/^fingerprint=//p' <<<"$kg")"
    pg -v rec="$RECIPIENT" -v fp="$fp" >/dev/null <<'SQL'
insert into settings (key, value, updated_at)
values ('panel_dr_key', jsonb_build_object('recipient', :'rec', 'fingerprint', :'fp', 'createdAt', to_char(now() at time zone 'utc', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'), 'source', 'cli'), now())
on conflict (key) do update set value = excluded.value, updated_at = now();
SQL
    printf '\n\033[1mNew recovery key (shown only now):\033[0m\n\n  %s\n\n' "$key"
    printf 'Fingerprint %s. Store it OUTSIDE this machine (password manager, paper). Without it no panel backup\n' "$fp"
    printf 'can be restored. Backups made with an older key still need that older key.\n\n'
  elif [ -z "$RECIPIENT" ]; then
    RECIPIENT="$(pg -At -c "select value->>'recipient' from settings where key = 'panel_dr_key'" 2>/dev/null || true)"
    [ -n "$RECIPIENT" ] || die "no recovery key yet: make one in the panel (Admin > Disaster recovery) or run with --new-key"
  fi
  [[ "$RECIPIENT" =~ ^age1[a-z0-9]{50,}$ ]] || die "invalid public key: $RECIPIENT"
  FINGERPRINT="$(printf '%s' "$RECIPIENT" | sha256sum | cut -c1-16)"
  TO="${TO:-$ROOT/var/backups/panel}"
  mkdir -p "$TO"; chmod 700 "$TO"
fi

# ---------------------------------------------------------------- staging
TMP_BASE="$ROOT$DATA_DIR/tmp"
mkdir -p "$TMP_BASE"
exec 9>"$TMP_BASE/panel-backup.lock"
flock -n 9 || die "another panel backup is running"
STAGE="$(mktemp -d "$TMP_BASE/panel-backup.XXXXXX")"
chmod 700 "$STAGE"
trap 'rm -rf "$STAGE"' EXIT
mkdir "$STAGE/volumes"

# ---------------------------------------------------------------- onderdelen
log "panel.env"
install -m 600 "$ENV_FILE" "$STAGE/panel.env"

log "PostgreSQL: pg_dump in $PG_CONTAINER"
# shellcheck disable=SC2016 # $POSTGRES_* wordt in de container uitgevouwen
docker exec "$PG_CONTAINER" sh -c 'exec pg_dump -U "${POSTGRES_USER:-panel}" -d "${POSTGRES_DB:-panel}" --no-owner' > "$STAGE/postgres.sql" \
  || die "pg_dump failed"
grep -q 'PostgreSQL database dump complete' "$STAGE/postgres.sql" || die "the PostgreSQL dump is incomplete"

# Own DNS (docs/dns.md): the database pdns (zones, records, DNSSEC keys, TSIG keys) when it exists.
# shellcheck disable=SC2016
if docker exec "$PG_CONTAINER" sh -c 'exec psql -X -At -U "${POSTGRES_USER:-panel}" -d "${POSTGRES_DB:-panel}" -c "$1"' psql "select 1 from pg_database where datname = 'pdns'" | grep -x 1 >/dev/null; then
  log "PostgreSQL: pg_dump of the DNS database pdns"
  # shellcheck disable=SC2016
  docker exec "$PG_CONTAINER" sh -c 'exec pg_dump -U "${POSTGRES_USER:-panel}" -d pdns --no-owner --no-privileges' > "$STAGE/pdns.sql" \
    || die "pg_dump of pdns failed"
  grep -q 'PostgreSQL database dump complete' "$STAGE/pdns.sql" || die "the pdns dump is incomplete"
fi

DATABASES=()
if running "$MARIADB_CONTAINER"; then
  log "MariaDB: databases and users in $MARIADB_CONTAINER"
  # shellcheck disable=SC2016
  mapfile -t DATABASES < <(docker exec "$MARIADB_CONTAINER" sh -c 'MYSQL_PWD="$MARIADB_ROOT_PASSWORD" exec mariadb -uroot -N -B -e "select schema_name from information_schema.schemata where schema_name not in (\"mysql\",\"information_schema\",\"performance_schema\",\"sys\") order by 1"') \
    || die "could not list the MariaDB databases"
  for d in "${DATABASES[@]}"; do [[ "$d" =~ ^[A-Za-z0-9_-]+$ ]] || die "unexpected MariaDB database name: $d"; done
  if [ "${#DATABASES[@]}" -gt 0 ]; then
    # shellcheck disable=SC2016
    docker exec "$MARIADB_CONTAINER" sh -c 'MYSQL_PWD="$MARIADB_ROOT_PASSWORD" exec mariadb-dump -uroot --single-transaction --routines --events --triggers --hex-blob --add-drop-database --databases "$@"' sh "${DATABASES[@]}" \
      > "$STAGE/mariadb.sql" || die "mariadb-dump failed"
    grep -q '^-- Dump completed' "$STAGE/mariadb.sql" || die "the MariaDB dump is incomplete"
  else
    : > "$STAGE/mariadb.sql"
  fi
  # Gebruikers en rechten (niet root/healthcheck/mariadb.sys: die horen bij de nieuwe container).
  # shellcheck disable=SC2016
  docker exec -i "$MARIADB_CONTAINER" sh -s > "$STAGE/mariadb-users.sql" <<'SH' || die "could not export the MariaDB users"
set -e
export MYSQL_PWD="$MARIADB_ROOT_PASSWORD"
q() { mariadb -uroot -N -B -e "$1"; }
q "select user, host from mysql.user where is_role = 'N' and user not in ('root', 'mariadb.sys', 'healthcheck', 'mysql', 'PUBLIC', '') order by user, host" |
while IFS="$(printf '\t')" read -r u h; do
  a="\`$u\`@\`$h\`"
  q "show create user $a" | sed -e 's/^CREATE USER/CREATE OR REPLACE USER/' -e 's/$/;/'
  q "show grants for $a" | sed -e 's/$/;/'
done
echo "FLUSH PRIVILEGES;"
SH
else
  warn "MariaDB container $MARIADB_CONTAINER is not running: customer databases are NOT in this backup"
fi

STATE_DIR="$ROOT$DATA_DIR/state"
if [ -d "$STATE_DIR" ]; then
  log "daemon state: $STATE_DIR"
  tar --numeric-owner -C "$STATE_DIR" -cf "$STAGE/state.tar" . || die "could not archive $STATE_DIR"
else
  warn "$STATE_DIR not found: no daemon state in this backup"
fi

# Volumes (naam zonder voorvoegsel). De Postfix-wachtrij alleen op verzoek; ClamAV-signaturen, de panel-Redis
# (caches, wachtrijen) en caddy-config (autosave) worden opnieuw opgebouwd en gaan niet mee.
VOLS=(caddy-data vmail mail-dkim rspamd-data mail-redis mail-dav)
[ "$SPOOL" = 1 ] && VOLS+=(postfix-spool)
SAVED_VOLS=()
for v in "${VOLS[@]}"; do
  vol="$VOLUME_PREFIX$v"
  docker volume inspect "$vol" >/dev/null 2>&1 || continue
  log "volume $vol"
  rc=0
  docker run --rm --network none "${LABELS[@]}" -v "$vol:/v:ro" --entrypoint tar "$HELPER_IMAGE" \
    --numeric-owner --warning=no-file-changed --warning=no-file-removed -C /v -cf - . > "$STAGE/volumes/$v.tar" || rc=$?
  # GNU tar: 1 = bestanden veranderden tijdens het lezen (mail onder een draaiende Dovecot); dat is goed.
  [ "$rc" -le 1 ] || die "could not archive volume $vol (exit $rc)"
  SAVED_VOLS+=("$v")
done

log "plan: latest server backups and DNS"
pg -At > "$STAGE/server-backups.json" <<'SQL' || { warn "could not list the server backups"; echo '[]' > "$STAGE/server-backups.json"; }
select coalesce(json_agg(r order by r.server_name), '[]'::json) from (
  select distinct on (s.id) s.uuid as server_uuid, s.name as server_name, n.fqdn as node, n.is_local as on_this_machine,
    b.id as backup_id, b.name as backup_name, b.kind, b.s3_key as key, b.sha256, b.size_bytes, b.completed_at,
    t.name as location, t.kind as location_kind
  from servers s
  join nodes n on n.id = s.node_id
  left join backups b on b.server_id = s.id and b.status = 'completed'
  left join s3_targets t on t.id = b.s3_target_id
  order by s.id, b.id desc
) r;
SQL
pg -At > "$STAGE/dns.json" <<'SQL' || { warn "could not list the domains"; echo '{}' > "$STAGE/dns.json"; }
select json_build_object(
  'local_node', (select json_build_object('fqdn', fqdn, 'public_ip', public_ip) from nodes where is_local),
  'domains', coalesce((select json_agg(d.hostname order by d.hostname) from domains d join servers s on s.id = d.server_id join nodes n on n.id = s.node_id where n.is_local), '[]'::json),
  'mail_domains', coalesce((select json_agg(m.domain order by m.domain) from mail.domains m), '[]'::json)
);
SQL

# ---------------------------------------------------------------- manifest
js() { printf '"%s"' "$(printf '%s' "$1" | sed -e 's/\\/\\\\/g' -e 's/"/\\"/g' | tr -d '\000-\037')"; }
jarr() { local first=1 x; printf '['; for x in "$@"; do [ "$first" = 1 ] || printf ','; first=0; js "$x"; done; printf ']'; }
public_ipv4="$(envget NODE_PUBLIC_IP)"
if [ -z "$public_ipv4" ] && command -v ip >/dev/null; then
  # Alleen een route-opzoeking (geen verkeer): het bronadres van de standaardroute.
  public_ipv4="$(ip -4 route get 192.0.2.1 2>/dev/null | sed -n 's/.* src \([0-9.]*\).*/\1/p' | head -1 || true)"
fi
version="$(sed -n 's/^[[:space:]]*v\{0,1\}\([0-9]\{1,\}\.[0-9]\{1,\}\.[0-9]\{1,\}\)[[:space:]]*$/\1/p' "$REPO/VERSION.md" 2>/dev/null | head -1 || true)"
commit="$(git -C "$REPO" -c safe.directory="$REPO" rev-parse HEAD 2>/dev/null || true)"
{
  printf '{"format":1,"kind":"bssg-panel-backup","created_at":%s,"hostname":%s,' "$(js "$(date -u +%Y-%m-%dT%H:%M:%SZ)")" "$(js "$(hostname 2>/dev/null || echo unknown)")"
  printf '"panel_version":%s,"panel_commit":%s,"instance":%s,' "$(js "$version")" "$(js "$commit")" "$(js "$INSTANCE")"
  printf '"panel_domain":%s,"node_domain":%s,"mail_hostname":%s,"public_ipv4":%s,' "$(js "$PANEL_DOMAIN")" "$(js "$NODE_DOMAIN")" "$(js "$MAIL_HOSTNAME")" "$(js "$public_ipv4")"
  printf '"compose_profiles":%s,"data_dir":%s,' "$(js "$(envget COMPOSE_PROFILES)")" "$(js "$DATA_DIR")"
  [ -z "${FINGERPRINT:-}" ] || printf '"key_fingerprint":%s,' "$(js "$FINGERPRINT")"
  printf '"databases":%s,"volumes":%s,' "$(jarr "${DATABASES[@]}")" "$(jarr "${SAVED_VOLS[@]}")"
  printf '"not_included":%s,"files":[' "$(jarr "server and website files ($DATA_DIR/volumes): restore them from the server backups (server-backups.json)")"
  first=1
  while IFS= read -r f; do
    [ "$first" = 1 ] || printf ','; first=0
    printf '{"path":%s,"size":%s,"sha256":%s}' "$(js "$f")" "$(stat -c %s "$STAGE/$f")" "$(js "$(sha256sum "$STAGE/$f" | cut -d' ' -f1)")"
  done < <(cd "$STAGE" && find . -type f ! -name manifest.json | sed 's|^\./||' | sort)
  printf ']}\n'
} > "$STAGE/manifest.json"
[ -z "$MANIFEST_OUT" ] || install -m 600 "$STAGE/manifest.json" "$MANIFEST_OUT"

# ---------------------------------------------------------------- archief
members=(manifest.json)
while IFS= read -r f; do members+=("$f"); done < <(cd "$STAGE" && find . -type f ! -name manifest.json | sed 's|^\./||' | sort)
if [ "$STREAM" = 1 ]; then
  log "streaming the archive"
  tar --numeric-owner -C "$STAGE" -cf - "${members[@]}"
  exit 0
fi

name="panel-backup-$(date -u +%Y%m%d-%H%M%S).tar.zst.age"
log "encrypting to $TO/$name (key $FINGERPRINT)"
out="$(tar --numeric-owner -C "$STAGE" -cf - "${members[@]}" | "$DAEMON_BIN" dr seal --recipient "$RECIPIENT" --out "$TO/$name")" \
  || die "encrypting the backup failed"
sha="$(sed -n 's/^sha256=//p' <<<"$out")"; md5="$(sed -n 's/^md5=//p' <<<"$out")"; size="$(sed -n 's/^size=//p' <<<"$out")"

if [ "$KEEP" -gt 0 ]; then
  mapfile -t old < <(find "$TO" -maxdepth 1 -name 'panel-backup-*.tar.zst.age' -printf '%f\n' | sort -r | tail -n +"$((KEEP + 1))")
  for f in "${old[@]}"; do log "removing old backup $f"; rm -f "$TO/$f" "$TO/$f.sha256" "$TO/$f.md5"; done
fi

cat <<EOF

Panel backup done.
  file:     $TO/$name ($size bytes)
  sha256:   $sha
  md5:      $md5 (extra check; SHA-256 is the primary one)
  key:      fingerprint $FINGERPRINT (the recovery key is needed to restore it)
Not included: server and website files; use the server backups for those.
Restore on a new machine:
  curl -fsSL https://raw.githubusercontent.com/St3v3-B/Harbor-Panel/main/get.sh | sudo bash -s -- --restore <path-or-url>
Copy the file to a place outside this machine.
EOF
