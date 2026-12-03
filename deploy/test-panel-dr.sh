#!/usr/bin/env bash
# Disaster recovery end-to-end: panelbackup maken op "machine A" → machine A volledig weggooien → terugzetten op
# "machine B" → controleren. Tegen een eigen teststack (deploy/test/panel-dr/compose.yml: PostgreSQL 16 met de echte
# migraties, MariaDB 11, volumes met mail/certificaten), met eigen namen pdr<pid>-…, labels panel.test=true +
# panel.instance=panel-dr-<pid>, en PANEL_ROOT in een tijdelijke map (geen /etc/panel, /var/lib/panel of systemctl).
# Opruimen alleen met een filter op beide labels.                                          deploy/test-panel-dr.sh
set -uo pipefail
SRC="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
PID=$$
INST="panel-dr-$PID"
W="$(mktemp -d -t panel-dr-test-XXXXXX)"
FAILS=0
ok()   { printf '  ok   %s\n' "$*"; }
bad()  { printf '  FAIL %s\n' "$*" >&2; FAILS=$((FAILS + 1)); }
check() { local name="$1"; shift; if "$@"; then ok "$name"; else bad "$name"; fi; }
die()  { printf 'FATAL %s\n' "$*" >&2; exit 1; }
# has OUTPUT PATTERN...: alle patronen staan in de uitvoer (grep -E).
has() { local o="$1" p; shift; for p in "$@"; do grep -qE -- "$p" <<<"$o" || return 1; done; }
failed_with() { [ "$1" != 0 ] && has "$2" "$3"; }
rm_by_labels() { # alleen objecten met beide testlabels
  local ids=()
  mapfile -t ids < <(docker ps -aq "${FILTER[@]}"); [ "${#ids[@]}" -eq 0 ] || docker rm -f -v "${ids[@]}" >/dev/null 2>&1
  mapfile -t ids < <(docker volume ls -q "${FILTER[@]}"); [ "${#ids[@]}" -eq 0 ] || docker volume rm -f "${ids[@]}" >/dev/null 2>&1
  return 0
}

FILTER=(--filter label=panel.test=true --filter "label=panel.instance=$INST")
cleanup() {
  rm_by_labels
  rm -rf "$W"
}
trap cleanup EXIT

docker info >/dev/null 2>&1 || { echo "skip: no Docker"; exit 0; }
command -v go >/dev/null || { echo "skip: no Go"; exit 0; }

echo "== build panel-daemon (dr subcommands)"
(cd "$SRC/daemon" && CGO_ENABLED=0 go build -o "$W/panel-daemon" ./cmd/panel-daemon) || die "go build"

P="pdr$PID"
export PANEL_DAEMON_BIN="$W/panel-daemon" DR_HELPER_IMAGE=mariadb:11
export DR_PG_CONTAINER="$P-postgres" MARIADB_CONTAINER="$P-mariadb" DR_VOLUME_PREFIX="$P-"
export DR_COMPOSE_FILE="$SRC/deploy/test/panel-dr/compose.yml" DR_COMPOSE_PROJECT="$P"
export PANEL_INSTANCE="$INST"
ROOT_A="$W/machine-a" ROOT_B="$W/machine-b"
mkdir -p "$ROOT_A/etc/panel" "$ROOT_A/var/lib/panel/state/servers" "$ROOT_A/var/lib/panel/volumes/0123abcd-0000-4000-8000-000000000001" "$ROOT_B"

# Een volledige panel.env zoals install.sh hem schrijft (geldige waarden, .test-domeinen, documentatie-IP).
ENC_KEY="$(openssl rand -base64 32)"
cat > "$ROOT_A/etc/panel/panel.env" <<EOF
# /etc/panel/panel.env (test machine A)
PANEL_DOMAIN=panel.test
NODE_DOMAIN=node1.test
ACME_EMAIL=admin@panel.test
MAIL_HOSTNAME=mail.panel.test
NODE_PUBLIC_IP=192.0.2.10
PANEL_ENCRYPTION_KEY=$ENC_KEY
NODE_TOKEN=$(openssl rand -hex 32)
POSTGRES_PASSWORD=$(openssl rand -hex 24)
DATABASE_URL=postgres://panel:x@postgres:5432/panel
MARIADB_ROOT_PASSWORD=$(openssl rand -hex 24)
MARIADB_CONTAINER=$MARIADB_CONTAINER
PMA_SHARED_SECRET=$(openssl rand -hex 32)
PMA_BLOWFISH_SECRET=$(openssl rand -hex 32)
MAIL_DB_PASSWORD=$(openssl rand -hex 24)
MAIL_MASTER_PASSWORD=$(openssl rand -hex 24)
PANEL_INSTANCE=$INST
DATA_DIR=/var/lib/panel
DOCKER_EXTRA_LABELS=panel.test=true
PANEL_REPO_DIR=/opt/old-checkout
EOF
chmod 600 "$ROOT_A/etc/panel/panel.env"
envval() { sed -n "s/^$1=//p" "$2" | tail -1; }
export POSTGRES_PASSWORD MARIADB_ROOT_PASSWORD
POSTGRES_PASSWORD="$(envval POSTGRES_PASSWORD "$ROOT_A/etc/panel/panel.env")"
MARIADB_ROOT_PASSWORD="$(envval MARIADB_ROOT_PASSWORD "$ROOT_A/etc/panel/panel.env")"

psqlA() { docker exec -i "$DR_PG_CONTAINER" psql -X -q -v ON_ERROR_STOP=1 -U panel -d panel "$@"; }
# shellcheck disable=SC2016 # in de container uitgevouwen
myA()   { docker exec -i "$MARIADB_CONTAINER" sh -c 'MYSQL_PWD="$MARIADB_ROOT_PASSWORD" exec mariadb -uroot'; }
wait_dbs() {
  for _ in $(seq 1 90); do docker exec "$DR_PG_CONTAINER" psql -U panel -d panel -c 'select 1' >/dev/null 2>&1 && break; sleep 1; done
  sleep 2
  for _ in $(seq 1 30); do docker exec "$DR_PG_CONTAINER" psql -U panel -d panel -c 'select 1' >/dev/null 2>&1 && break; sleep 1; done
  for _ in $(seq 1 90); do docker exec "$MARIADB_CONTAINER" healthcheck.sh --connect --innodb_initialized >/dev/null 2>&1 && break; sleep 1; done
}

echo "== machine A: stack, migrations, data"
PANEL_ENV_FILE="$ROOT_A/etc/panel/panel.env" docker compose --env-file "$ROOT_A/etc/panel/panel.env" -p "$P" -f "$DR_COMPOSE_FILE" up -d --quiet-pull postgres mariadb >/dev/null 2>&1 \
  || die "compose up (machine A)"
wait_dbs
for f in "$SRC"/packages/db/migrations/*.sql; do psqlA < "$f" >/dev/null || die "migration $(basename "$f")"; done
psqlA >/dev/null <<'SQL' || die "seed postgres"
insert into users (discord_id, name) values ('100000000000000001', 'steve'), ('100000000000000002', 'sanne');
insert into nodes (name, fqdn, token_hash, is_local, public_ip) values ('local', 'node1.test', 'hash', true, '192.0.2.10');
insert into templates (slug, name, type, image, startup, stop, ready_pattern, install_image, install_script, version, source_yaml)
  values ('paper', 'Paper', 'game', 'img', 'java', '{"type":"command","value":"stop"}', 'Done', 'img', 'true', 1, 'x');
insert into servers (uuid, name, owner_id, node_id, template_id, type, cpu_pct, ram_mb, disk_mb)
  values ('0123abcd-0000-4000-8000-000000000001', 'Survival', 1, 1, 1, 'game', 100, 1024, 5000),
         ('0123abcd-0000-4000-8000-000000000002', 'Creative', 1, 1, 1, 'game', 100, 1024, 5000);
insert into s3_targets (name, endpoint, bucket, access_key_enc, secret_key_enc) values ('nas', 'https://s3.panel.test', 'b', 'x', 'y');
insert into backups (server_id, s3_target_id, name, s3_key, status, sha256, completed_at)
  values (1, 1, 'Nightly old', 'servers/a/1.tar.zst', 'completed', repeat('a', 64), now() - interval '1 day'),
         (1, 1, 'Nightly', 'servers/a/2.tar.zst', 'completed', repeat('b', 64), now());
insert into domains (server_id, hostname) values (1, 'play.panel.test'), (1, 'shop.panel.test');
insert into mail.domains (domain) values ('panel.test');
create table dr_probe (v text);
insert into dr_probe values ('hello from machine A');
SQL
myA >/dev/null <<'SQL' || die "seed mariadb"
create database site_shop;
create user 'u_shop'@'%' identified by 'ShopPassw0rd1234';
grant all on site_shop.* to 'u_shop'@'%';
create table site_shop.orders (id int primary key, item varchar(50));
insert into site_shop.orders values (1, 'pickaxe'), (2, 'diamond');
SQL
# Volumes zoals op een panelmachine: certificaten, mail (vmail-eigenaar 5000), DKIM.
mkvol() { docker volume create --label panel.test=true --label "panel.instance=$INST" --label panel.managed=true "$1" >/dev/null; }
for v in caddy-data vmail mail-dkim; do mkvol "$DR_VOLUME_PREFIX$v"; done
docker run --rm --network none --label panel.test=true --label "panel.instance=$INST" \
  -v "${DR_VOLUME_PREFIX}caddy-data:/c" -v "${DR_VOLUME_PREFIX}vmail:/m" -v "${DR_VOLUME_PREFIX}mail-dkim:/d" \
  --entrypoint sh mariadb:11 -c '
    mkdir -p /c/caddy/certificates/acme/panel.test && echo CERT > /c/caddy/certificates/acme/panel.test/panel.test.crt
    mkdir -p /m/panel.test/info/Maildir/cur && echo "Subject: hi" > /m/panel.test/info/Maildir/cur/1.eml
    chown -R 5000:5000 /m/panel.test && chmod 600 /m/panel.test/info/Maildir/cur/1.eml
    echo DKIMKEY > /d/panel.test.default.key && chmod 640 /d/panel.test.default.key' || die "fill volumes"
# Daemon-state, en serverdata die NIET in de panelbackup hoort.
echo '{"routes":[]}' > "$ROOT_A/var/lib/panel/state/routes.json"
echo 'PRIVATE HOST KEY' > "$ROOT_A/var/lib/panel/state/sftp_host_ed25519_key"; chmod 600 "$ROOT_A/var/lib/panel/state/sftp_host_ed25519_key"
echo '{"uuid":"0123abcd-0000-4000-8000-000000000001"}' > "$ROOT_A/var/lib/panel/state/servers/0123abcd-0000-4000-8000-000000000001.json"
echo 'WORLD DATA' > "$ROOT_A/var/lib/panel/volumes/0123abcd-0000-4000-8000-000000000001/level.dat"

echo "== panel-backup.sh (machine A)"
bk() { PANEL_ROOT="$ROOT_A" bash "$SRC/deploy/panel-backup.sh" "$@"; }
OUT="$W/offsite"
log1="$(bk --new-key --to "$OUT" 2>&1)" || { echo "$log1"; die "first backup"; }
KEY="$(sed -n 's/^  \(AGE-SECRET-KEY-1[A-Z0-9]*\)$/\1/p' <<<"$log1" | head -1)"
check "the new recovery key is shown once" test -n "$KEY"
printf '%s\n' "$KEY" > "$W/key.txt"; chmod 600 "$W/key.txt"
rec="$(psqlA -At -c "select value->>'recipient' from settings where key = 'panel_dr_key'")"
check "its public key is stored in the panel (settings.panel_dr_key)" test "$("$PANEL_DAEMON_BIN" dr recipient --key-file "$W/key.txt" | sed -n 's/^recipient=//p')" = "$rec"
sleep 1; bk --to "$OUT" >/dev/null 2>&1 || bad "second backup (key from the panel)"
sleep 1; bk --to "$OUT" --keep 2 >/dev/null 2>&1 || bad "third backup with --keep 2"
mapfile -t arch < <(find "$OUT" -name 'panel-backup-*.tar.zst.age' | sort)
check "--keep 2 leaves 2 backups (+ .sha256 and .md5 each)" test "${#arch[@]}" = 2 -a "$(find "$OUT" -name '*.sha256' | wc -l)" = 2 -a "$(find "$OUT" -name '*.md5' | wc -l)" = 2
A="${arch[-1]}"
check "the archive is encrypted (no plaintext secrets)" bash -c "! grep -aq -e '$ENC_KEY' -e 'PANEL_DOMAIN=' -e 'hello from machine A' '$A'"
check ".sha256 matches the archive" test "$(sha256sum "$A" | cut -d' ' -f1)" = "$(cut -d' ' -f1 "$A.sha256")"
check ".md5 matches the archive (md5sum -c)" bash -c "cd '$(dirname "$A")' && md5sum -c --status '$(basename "$A").md5'"
check "the age header names the X25519 recipient type" bash -c "head -c 200 '$A' | grep -aq 'X25519'"

# Inhoud via --stream (zoals de daemon hem krijgt).
bk --stream --manifest-out "$W/manifest.json" 2>/dev/null > "$W/stream.tar" || bad "--stream"
members="$(tar -tf "$W/stream.tar")"
for m in manifest.json panel.env postgres.sql mariadb.sql mariadb-users.sql state.tar volumes/caddy-data.tar volumes/vmail.tar volumes/mail-dkim.tar server-backups.json dns.json; do
  grep -qx "$m" <<<"$members" || bad "archive member $m missing"
done
check "manifest.json is the first member" test "$(head -1 <<<"$members")" = manifest.json
check "server files are NOT in the panel backup" bash -c "! tar -xOf '$W/stream.tar' state.tar | tar -t | grep -q level.dat && ! grep -q level.dat <<<'$members'"
check "the manifest lists sha256 per file and the databases" grep -q '"databases":\["site_shop"\]' "$W/manifest.json"
check "users dump has the customer user, not root" bash -c "tar -xOf '$W/stream.tar' mariadb-users.sql | grep -q 'CREATE OR REPLACE USER \`u_shop\`' && ! tar -xOf '$W/stream.tar' mariadb-users.sql | grep -q '\`root\`'"
check "server-backups.json lists the latest backup per server" bash -c "tar -xOf '$W/stream.tar' server-backups.json | grep -q '\"backup_name\" *: *\"Nightly\"' && ! tar -xOf '$W/stream.tar' server-backups.json | grep -q 'Nightly old'"

echo "== verify-only: wrong key, damaged archive, good key"
rs() { PANEL_ROOT="$ROOT_B" bash "$SRC/deploy/panel-restore.sh" --non-interactive --work "$W/work" "$@"; }
"$PANEL_DAEMON_BIN" dr keygen | sed -n 's/^key=//p' > "$W/other.txt"
o="$(rs --from "$A" --key-file "$W/other.txt" --verify-only 2>&1)"; rc=$?
check "a different key is refused with a clear message" failed_with "$rc" "$o" 'does not open this backup'
cp "$A" "$W/damaged.age"; cp "$A.sha256" "$W/damaged.age.sha256"
printf 'X' | dd of="$W/damaged.age" bs=1 seek=4000 conv=notrunc 2>/dev/null
o="$(rs --from "$W/damaged.age" --key-file "$W/key.txt" --verify-only 2>&1)"; rc=$?
check "a damaged archive fails the checksum" failed_with "$rc" "$o" 'checksum mismatch'
rm -f "$W/damaged.age.sha256"; cp "$A.md5" "$W/damaged.age.md5"
o="$(rs --from "$W/damaged.age" --key-file "$W/key.txt" --verify-only 2>&1)"; rc=$?
check "without .sha256 the .md5 still detects the damage" failed_with "$rc" "$o" 'has MD5'
rm -f "$W/damaged.age.md5"
o="$(rs --from "$W/damaged.age" --key-file "$W/key.txt" --verify-only 2>&1)"; rc=$?
check "without .sha256 and .md5 the encryption still detects the damage" test "$rc" != 0
o="$(rs --from "$A" --key-file "$W/key.txt" --verify-only --md5 00000000000000000000000000000000 2>&1)"; rc=$?
check "a wrong --md5 is refused" failed_with "$rc" "$o" 'has MD5'
cp "$A" "$W/old.age"; cp "$A.sha256" "$W/old.age.sha256"
o="$(rs --from "$W/old.age" --key-file "$W/key.txt" --verify-only 2>&1)"; rc=$?
check "an older backup without .md5 still verifies (SHA-256 only)" has "$rc $o" '^0 ' 'nothing was changed'
rm -f "$W/old.age" "$W/old.age.sha256"
o="$(rs --from "$A" --key-file "$W/key.txt" --verify-only 2>&1)"; rc=$?
check "verify-only with the right key" has "$rc $o" '^0 ' 'nothing was changed'
check "install.sh --restore passes on to panel-restore.sh" bash -c "PANEL_ROOT='$ROOT_B' bash '$SRC/deploy/install.sh' --restore '$A' --key-file '$W/key.txt' --verify-only --non-interactive --work '$W/work2' >/dev/null 2>&1"
check "verify-only changed nothing" test ! -e "$ROOT_B/etc/panel/panel.env"

echo "== machine A is gone"
rm_by_labels
rm -rf "$ROOT_A"
check "no test containers or volumes left of machine A" test -z "$(docker ps -aq "${FILTER[@]}")$(docker volume ls -q "${FILTER[@]}")"

echo "== panel-restore.sh on machine B"
cp "$A" "$W/b.age"; cp "$A.sha256" "$W/b.age.sha256"
o="$(DR_PUBLIC_IPV4=192.0.2.20 rs --from "$W/b.age" --key-file "$W/key.txt" --no-install 2>&1)"; rc=$?
[ "$rc" = 0 ] || { echo "$o"; bad "restore exit $rc"; }
ENV_B="$ROOT_B/etc/panel/panel.env"
check "panel.env restored with the encryption key" grep -qx "PANEL_ENCRYPTION_KEY=$ENC_KEY" "$ENV_B"
check "PANEL_REPO_DIR points to this checkout" grep -qx "PANEL_REPO_DIR=$SRC" "$ENV_B"
check "panel.env is 0600" test "$(stat -c %a "$ENV_B")" = 600
check "postgres: probe row" test "$(docker exec "$DR_PG_CONTAINER" psql -At -U panel -d panel -c 'select v from dr_probe')" = "hello from machine A"
check "postgres: users, servers and the recovery key" test "$(docker exec "$DR_PG_CONTAINER" psql -At -U panel -d panel -c "select (select count(*) from users) || '/' || (select count(*) from servers) || '/' || (select count(*) from settings where key = 'panel_dr_key')")" = "2/2/1"
check "postgres: mail_reader role exists (for the grants)" test "$(docker exec "$DR_PG_CONTAINER" psql -At -U panel -d panel -c "select count(*) from pg_roles where rolname = 'mail_reader'")" = 1
check "mariadb: customer user logs in with its old password" test "$(docker exec "$MARIADB_CONTAINER" mariadb -uu_shop -pShopPassw0rd1234 -N -e 'select group_concat(item order by id) from site_shop.orders')" = "pickaxe,diamond"
volfile() { docker run --rm --network none --label panel.test=true --label "panel.instance=$INST" -v "$DR_VOLUME_PREFIX$1:/v:ro" --entrypoint sh mariadb:11 -c "$2"; }
check "caddy-data: certificate back (no new ACME needed)" test "$(volfile caddy-data 'cat /v/caddy/certificates/acme/panel.test/panel.test.crt')" = CERT
check "vmail: mail back with owner 5000 and mode 600" test "$(volfile vmail 'stat -c "%u:%g %a" /v/panel.test/info/Maildir/cur/1.eml')" = "5000:5000 600"
check "mail-dkim: key back" test "$(volfile mail-dkim 'cat /v/panel.test.default.key')" = DKIMKEY
check "restored volumes carry the panel and compose labels" test "$(docker volume inspect -f '{{index .Labels "panel.instance"}} {{index .Labels "panel.role"}} {{index .Labels "com.docker.compose.volume"}}' "${DR_VOLUME_PREFIX}vmail")" = "$INST mail vmail"
check "daemon state: SFTP host key back with mode 600" test "$(stat -c %a "$ROOT_B/var/lib/panel/state/sftp_host_ed25519_key")" = 600 -a "$(cat "$ROOT_B/var/lib/panel/state/sftp_host_ed25519_key")" = "PRIVATE HOST KEY"
check "daemon state: server specs back" test -f "$ROOT_B/var/lib/panel/state/servers/0123abcd-0000-4000-8000-000000000001.json"
check "server files were not restored" test ! -e "$ROOT_B/var/lib/panel/volumes/0123abcd-0000-4000-8000-000000000001/level.dat"
check "IP changed: the admin gets the DNS records to update" has "$o" 'IP address changed' 'A  play\.panel\.test' 'A  mail\.panel\.test'
check "the restore plan lists the latest server backups" has "$o" 'Survival .*Nightly \(' 'Creative .*no server backup'
check "no systemctl on the real machine (PANEL_ROOT)" grep -q 'skip: systemctl stop' <<<"$o"
check "the work directory with the key is gone" test ! -e "$W/work"
check "the restored panel.env is installable (install.sh --dry-run)" bash -c "PANEL_PREBUILT=0 bash '$SRC/deploy/install.sh' --dry-run --root '$ROOT_B' --non-interactive --no-start >/dev/null 2>&1"

echo "== again: refused without --force, idempotent with --force"
o="$(rs --from "$W/b.age" --key-file "$W/key.txt" --no-install 2>&1)"; rc=$?
check "a machine with panel data is refused without --force" failed_with "$rc" "$o" 'already has a panel with data'
psqlA -c "insert into dr_probe values ('changed on B')" >/dev/null
o="$(rs --from "$W/b.age" --key-file "$W/key.txt" --no-install --force 2>&1)"; rc=$?
check "--force without --yes is refused when non-interactive" failed_with "$rc" "$o" 'add --yes'
o="$(rs --from "$W/b.age" --key-file "$W/key.txt" --no-install --force --yes 2>&1)"; rc=$?
[ "$rc" = 0 ] || { echo "$o"; bad "forced restore exit $rc"; }
check "--force --yes restores the backup again (changes on B are replaced)" test "$(docker exec "$DR_PG_CONTAINER" psql -At -U panel -d panel -c "select string_agg(v, ',') from dr_probe")" = "hello from machine A"
check "the previous panel.env and state are kept aside" bash -c "ls '$ROOT_B/etc/panel/' | grep -q before-restore && ls '$ROOT_B/var/lib/panel/' | grep -q 'state.before-restore'"
check "mariadb after the forced restore" test "$(docker exec "$MARIADB_CONTAINER" mariadb -uu_shop -pShopPassw0rd1234 -N -e 'select count(*) from site_shop.orders')" = 2

echo "== shellcheck"
if docker image inspect koalaman/shellcheck:v0.11.0 >/dev/null 2>&1 || docker pull -q koalaman/shellcheck:v0.11.0 >/dev/null 2>&1; then
  docker run --rm --label panel.test=true --label "panel.instance=$INST" -v "$SRC/deploy:/deploy:ro" koalaman/shellcheck:v0.11.0 -x \
    /deploy/panel-backup.sh /deploy/panel-restore.sh /deploy/test-panel-dr.sh /deploy/install.sh
  check "shellcheck panel-backup.sh, panel-restore.sh, test-panel-dr.sh, install.sh" test $? = 0
fi

echo
if [ "$FAILS" -gt 0 ]; then echo "test-panel-dr: $FAILS failure(s)"; exit 1; fi
echo "test-panel-dr: all green"
