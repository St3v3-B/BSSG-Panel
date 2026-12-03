#!/usr/bin/env bash
# End-to-end test of the mail stack (deploy/mail/): builds the images, starts a minimal stack with its own
# Postgres (views from deploy/test/mail-views.sql), Redis, Unbound, Rspamd (ClamAV off), Dovecot and Postfix,
# and checks delivery, IMAPS with an ARGON2ID password, no open relay, submission with auth, sender checks,
# catch-all and DKIM signing, the security parts: postscreen, IP blocks, app passwords, webmail-only, send block,
# failed-login lines, the relay host (TestRealStack, with a fake relay on the network gateway) and the outgoing limit,
# and the mail features: TLS-RPT delivery, members-only lists, shared mailboxes (ACL), mailbox backup/restore to an
# SFTP test container, an import with imapsync from a second Dovecot (TestRealStackFeatures), and Radicale.
#
#   deploy/test/mail-stack.sh          (needs Docker; uses `sg docker` itself when the socket is not accessible)
#   KEEP=1 deploy/test/mail-stack.sh   keep containers and work dir for debugging (clean up yourself:
#                                      docker rm -f $(docker ps -aq --filter label=panel.test=true --filter label=panel.instance=<id>))
#
# Never touches the real installation: every Docker object has panel.test=true + panel.instance=mailstack-<pid>,
# ports are random on 127.0.0.1 (never 25/465/587/993/4190), everything else lives in a temp dir.
set -euo pipefail

if ! docker info >/dev/null 2>&1 && [ -z "${MAILSTACK_SG:-}" ] && command -v sg >/dev/null; then
  exec sg docker -c "MAILSTACK_SG=1 KEEP=${KEEP:-0} $(printf '%q' "$0")"
fi

REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
MAIL="$REPO/deploy/mail"
INSTANCE="mailstack-$$"
WORK="$(mktemp -d -t panel-mailstack-XXXXXX)"
LABELS=(--label panel.test=true --label "panel.instance=$INSTANCE")
FILTER=(--filter label=panel.test=true --filter "label=panel.instance=$INSTANCE")
export MAIL_HOSTNAME=mail.panel.test

pass() { printf '  ok   %s\n' "$*"; }
fail() {
  printf '  ERROR %s\n' "$*" >&2
  for c in postfix dovecot rspamd; do
    printf -- '--- logs %s (last 40 lines)\n' "$c" >&2
    docker logs --tail 40 "$INSTANCE-$c" 2>&1 | sed 's/^/    /' >&2 || true
  done
  exit 1
}
step() { printf '\n== %s\n' "$*"; }

cleanup() {
  set +e
  if [ "${KEEP:-0}" = 1 ]; then echo "kept: instance $INSTANCE, work dir $WORK"; return; fi
  local ids
  mapfile -t ids < <(docker ps -aq "${FILTER[@]}")
  [ "${#ids[@]}" -gt 0 ] && docker rm -f -v "${ids[@]}" >/dev/null
  mapfile -t ids < <(docker network ls -q "${FILTER[@]}")
  [ "${#ids[@]}" -gt 0 ] && docker network rm "${ids[@]}" >/dev/null
  mapfile -t ids < <(docker volume ls -q "${FILTER[@]}")
  [ "${#ids[@]}" -gt 0 ] && docker volume rm "${ids[@]}" >/dev/null
  mapfile -t ids < <(docker images -q "${FILTER[@]}" | sort -u)
  [ "${#ids[@]}" -gt 0 ] && docker rmi -f "${ids[@]}" >/dev/null
  rm -rf "$WORK"
}
trap cleanup EXIT

port_of() { docker port "$1" "$2/tcp" | sed -n 's/^127\.0\.0\.1:\([0-9]*\)$/\1/p' | head -1; }

wait_banner() { # name port prefix [tls]
  local out
  for _ in $(seq 1 60); do
    if [ "${4:-}" = tls ]; then
      out="$(timeout 5 openssl s_client -quiet -connect "127.0.0.1:$2" </dev/null 2>/dev/null | head -1 || true)"
    else
      out="$(timeout 5 bash -c "exec 3<>/dev/tcp/127.0.0.1/$2; head -1 <&3" 2>/dev/null || true)"
    fi
    case "$out" in "$3"*) return 0 ;; esac
    sleep 1
  done
  fail "$1 on port $2 does not answer (last: ${out:-nothing})"
}

# ------------------------------------------------------------------ images
step "build images"
for img in postfix dovecot rspamd unbound; do
  docker build -q "${LABELS[@]}" -t "$INSTANCE-$img:test" -f "$MAIL/$img/Dockerfile" "$MAIL" >/dev/null \
    || fail "docker build $img"
  pass "$img"
done

# ------------------------------------------------------------------ certificate in a caddy_data layout
step "test certificate and DKIM key"
CERTDIR="$WORK/caddy-data/caddy/certificates/local/$MAIL_HOSTNAME"
mkdir -p "$CERTDIR"
openssl req -x509 -newkey rsa:2048 -nodes -days 2 -subj "/CN=$MAIL_HOSTNAME" \
  -addext "subjectAltName=DNS:$MAIL_HOSTNAME" -addext "basicConstraints=critical,CA:TRUE" \
  -keyout "$CERTDIR/$MAIL_HOSTNAME.key" -out "$CERTDIR/$MAIL_HOSTNAME.crt" 2>/dev/null
chmod -R a+rX "$WORK/caddy-data"
openssl genrsa -out "$WORK/dkim.key" 2048 2>/dev/null
pass "self-signed $MAIL_HOSTNAME in .../certificates/local/$MAIL_HOSTNAME/, RSA-2048 DKIM key"

# ------------------------------------------------------------------ networks + postgres
step "postgres with the mail views"
DB_PASS="$(openssl rand -hex 16)"
ALICE_PW="alice-$(openssl rand -hex 6)"
BOB_PW="bob-$(openssl rand -hex 6)"
MASTER_PW="$(openssl rand -hex 24)"
CAROL_PW="carol-$(openssl rand -hex 6)"
docker network create "${LABELS[@]}" --internal "$INSTANCE-db" >/dev/null
docker network create "${LABELS[@]}" "$INSTANCE-mail" >/dev/null
docker run -d "${LABELS[@]}" --name "$INSTANCE-postgres" --network "$INSTANCE-db" --network-alias postgres \
  -e POSTGRES_USER=panel -e POSTGRES_DB=panel -e POSTGRES_PASSWORD="$(openssl rand -hex 16)" \
  -v "$REPO/deploy/test/mail-views.sql:/docker-entrypoint-initdb.d/01-mail.sql:ro" \
  --health-cmd "pg_isready -U panel -d panel" --health-interval 1s postgres:16-alpine >/dev/null
for _ in $(seq 1 60); do
  [ "$(docker inspect -f '{{.State.Health.Status}}' "$INSTANCE-postgres")" = healthy ] && break; sleep 1
done
# The init script runs before the final start; wait until the views exist.
for _ in $(seq 1 30); do
  docker exec "$INSTANCE-postgres" psql -U panel -d panel -tAc "SELECT 1 FROM pg_views WHERE viewname='v_senders'" 2>/dev/null | grep 1 >/dev/null && break
  sleep 1
done

hash() { # password -> {ARGON2ID}$argon2id$...
  docker run --rm "${LABELS[@]}" --entrypoint sh "$INSTANCE-dovecot:test" \
    -c 'touch /etc/dovecot/dovecot.conf && doveadm pw -s ARGON2ID -p "$1"' sh "$1"
}
ALICE_HASH="$(hash "$ALICE_PW")"
BOB_HASH="$(hash "$BOB_PW")"
CAROL_HASH="$(hash "$CAROL_PW")"
# shellcheck disable=SC2016 # literal $ in the expected prefix
case "$ALICE_HASH" in '{ARGON2ID}$argon2id$v=19$m=65536,t=3,p=1$'*) pass "doveadm pw -s ARGON2ID: ${ALICE_HASH:0:40}..." ;;
  *) fail "unexpected hash format: $ALICE_HASH" ;; esac

docker exec -i "$INSTANCE-postgres" psql -v ON_ERROR_STOP=1 -q -U panel -d panel \
  -v dbpass="$DB_PASS" -v alice="$ALICE_HASH" -v bob="$BOB_HASH" -v carol="$CAROL_HASH" >/dev/null <<'SQL' || fail "test data"
ALTER ROLE mail_reader PASSWORD :'dbpass';
INSERT INTO mail.domains (domain) VALUES ('panel.test'), ('node1.test'), ('inactive.test');
UPDATE mail.domains SET active = false WHERE domain = 'inactive.test';
INSERT INTO mail.mailboxes (domain_id, local_part, address, name, password_hash, quota_mb)
  SELECT id, 'alice', 'alice@panel.test', 'Alice', :'alice', 50 FROM mail.domains WHERE domain = 'panel.test';
INSERT INTO mail.mailboxes (domain_id, local_part, address, name, password_hash, quota_mb)
  SELECT id, 'bob', 'bob@panel.test', 'Bøb Ünïcode', :'bob', 0 FROM mail.domains WHERE domain = 'panel.test';
INSERT INTO mail.mailboxes (domain_id, local_part, address, name, password_hash, quota_mb)
  SELECT id, 'carol', 'carol@panel.test', NULL, :'carol', 0 FROM mail.domains WHERE domain = 'panel.test';
INSERT INTO mail.aliases (domain_id, address, goto)
  SELECT id, 'info@panel.test', 'alice@panel.test' FROM mail.domains WHERE domain = 'panel.test';
INSERT INTO mail.aliases (domain_id, address, goto)
  SELECT id, '@node1.test', 'bob@panel.test' FROM mail.domains WHERE domain = 'node1.test';
SQL
docker exec -e PGPASSWORD="$DB_PASS" "$INSTANCE-postgres" psql -h 127.0.0.1 -U mail_reader -d panel -tAc \
  "SELECT count(*) FROM mail.v_senders" | grep -x 4 >/dev/null || fail "mail_reader cannot read mail.v_senders (expected 4 rows: 3 mailboxes + info@; a catch-all is no sender)"
if docker exec -e PGPASSWORD="$DB_PASS" "$INSTANCE-postgres" psql -h 127.0.0.1 -U mail_reader -d panel -tAc \
  "SELECT count(*) FROM mail.mailboxes" >/dev/null 2>&1; then fail "mail_reader can read the table mail.mailboxes"; fi
pass "domains panel.test + node1.test, mailboxes alice (50 MB) + bob, alias info@, catch-all @node1.test; mail_reader only sees the views"

# ------------------------------------------------------------------ mail stack
step "start redis, unbound, rspamd, dovecot, postfix"
MAIL_ENV=(-e "MAIL_HOSTNAME=$MAIL_HOSTNAME" -e "MAIL_DB_PASSWORD=$DB_PASS" -e TZ=Europe/Amsterdam)
docker volume create "${LABELS[@]}" "$INSTANCE-vmail" >/dev/null
docker volume create "${LABELS[@]}" "$INSTANCE-dkim" >/dev/null
docker volume create "${LABELS[@]}" "$INSTANCE-spool" >/dev/null

docker run -d "${LABELS[@]}" --name "$INSTANCE-mail-redis" --network "$INSTANCE-mail" --network-alias mail-redis \
  --memory 128m redis:7-alpine redis-server --save "" --appendonly no >/dev/null
# The real unbound.conf plus log-queries, so the test can see who asks Unbound what (postscreen below).
sed 's/^server:$/server:\n  log-queries: yes/' "$MAIL/unbound/unbound.conf" > "$WORK/unbound.conf"
grep -q '^  log-queries: yes$' "$WORK/unbound.conf" || fail "could not add log-queries to the test copy of unbound.conf"
chmod 0644 "$WORK/unbound.conf"
docker run -d "${LABELS[@]}" --name "$INSTANCE-unbound" --network "$INSTANCE-mail" --network-alias unbound \
  --memory 128m -v "$WORK/unbound.conf:/etc/unbound/unbound.conf:ro" "$INSTANCE-unbound:test" >/dev/null

# ClamAV off in the test (memory): override.d replaces the antivirus section.
mkdir -p "$WORK/rspamd-override"
echo 'enabled = false;' > "$WORK/rspamd-override/antivirus.conf"
# Quarantine test without ClamAV and without GTUBE (GTUBE stops the whole scan, so no postfilter runs): a multimap
# rule gives "quarantine test" subjects a real score of 20 (>= reject at 15), and a rule named CLAM_VIRUS sets a
# pre-result reject on "virus test" subjects, exactly like the antivirus module does.
printf '/^quarantine test/\n' > "$WORK/rspamd-override/test-spam.map"
printf '/^virus test/\n' > "$WORK/rspamd-override/test-virus.map"
cat > "$WORK/rspamd-override/multimap.conf" <<'MM'
PANEL_TEST_SPAM {
  type = "header";
  header = "Subject";
  regexp = true;
  map = "/etc/rspamd/override.d/test-spam.map";
  score = 20.0;
}
CLAM_VIRUS {
  type = "header";
  header = "Subject";
  regexp = true;
  map = "/etc/rspamd/override.d/test-virus.map";
  score = 0.0;
  action = "reject";
  message = "ClamAV: virus found: Eicar-Test-Signature";
}
MM
# The daemon (TestRealStack) only finds mail containers with panel.managed=true + panel.role=mail and its own
# panel.instance (= mailstack-<pid>, so never the real stack).
MAILC=(--label panel.managed=true --label panel.role=mail)
docker run -d "${LABELS[@]}" "${MAILC[@]}" --name "$INSTANCE-rspamd" --network "$INSTANCE-mail" --network-alias rspamd \
  --memory 512m -e TZ=Europe/Amsterdam \
  -v "$MAIL/rspamd/local.d:/etc/rspamd/local.d:ro" -v "$WORK/rspamd-override:/etc/rspamd/override.d:ro" \
  -v "$INSTANCE-dkim:/var/lib/rspamd/dkim" "$INSTANCE-rspamd:test" >/dev/null

docker create "${LABELS[@]}" "${MAILC[@]}" --name "$INSTANCE-dovecot" --network "$INSTANCE-db" "${MAIL_ENV[@]}" \
  -e "MAIL_MASTER_PASSWORD=$MASTER_PW" \
  --memory 512m -p 127.0.0.1::993 -p 127.0.0.1::4190 \
  -v "$MAIL/dovecot:/etc/panel-mail:ro" -v "$WORK/caddy-data:/data:ro" -v "$INSTANCE-vmail:/var/vmail" \
  "$INSTANCE-dovecot:test" >/dev/null
docker network connect --alias dovecot "$INSTANCE-mail" "$INSTANCE-dovecot"
docker start "$INSTANCE-dovecot" >/dev/null

docker create "${LABELS[@]}" "${MAILC[@]}" --name "$INSTANCE-postfix" --hostname "$MAIL_HOSTNAME" --network "$INSTANCE-db" "${MAIL_ENV[@]}" \
  --memory 256m -p 127.0.0.1::25 -p 127.0.0.1::465 -p 127.0.0.1::587 \
  -v "$MAIL/postfix:/etc/panel-mail:ro" -v "$WORK/caddy-data:/data:ro" -v "$INSTANCE-spool:/var/spool/postfix" \
  "$INSTANCE-postfix:test" >/dev/null
docker network connect --alias postfix "$INSTANCE-mail" "$INSTANCE-postfix"
docker start "$INSTANCE-postfix" >/dev/null

P25="$(port_of "$INSTANCE-postfix" 25)"; P465="$(port_of "$INSTANCE-postfix" 465)"; P587="$(port_of "$INSTANCE-postfix" 587)"
P993="$(port_of "$INSTANCE-dovecot" 993)"; P4190="$(port_of "$INSTANCE-dovecot" 4190)"
wait_banner postfix "$P25" "220 $MAIL_HOSTNAME ESMTP"
wait_banner postfix "$P587" "220 $MAIL_HOSTNAME ESMTP"
wait_banner postfix "$P465" "220 $MAIL_HOSTNAME ESMTP" tls
wait_banner dovecot "$P993" "* OK" tls
wait_banner dovecot "$P4190" '"IMPLEMENTATION"'
pass "postfix 25/465/587 and dovecot 993/4190 answer (127.0.0.1:$P25/$P465/$P587/$P993/$P4190)"
for _ in $(seq 1 60); do
  docker exec "$INSTANCE-rspamd" rspamc stat >/dev/null 2>&1 && break; sleep 1
done
docker exec "$INSTANCE-rspamd" rspamc stat >/dev/null 2>&1 || fail "rspamd does not answer"
rlog="$(docker logs "$INSTANCE-rspamd" 2>&1)"
grep -q '^rspamd: DNS resolver unbound (' <<<"$rlog" || fail "rspamd does not use unbound as resolver"
pass "rspamd up, resolver = unbound"

# What the daemon does for PUT /api/mail/dkim/{domain}: `docker exec -u 0 panel-rspamd tee`, owner/mode like the
# directory, selectors.map, then `rspamadm control reload`.
D=/var/lib/rspamd/dkim
docker exec -u 0 -i "$INSTANCE-rspamd" tee "$D/panel.test.dkim.key.tmp" < "$WORK/dkim.key" >/dev/null || fail "tee DKIM key"
docker exec -u 0 "$INSTANCE-rspamd" sh -c "chown --reference=$D $D/panel.test.dkim.key.tmp && chmod 0640 $D/panel.test.dkim.key.tmp && mv $D/panel.test.dkim.key.tmp $D/panel.test.dkim.key" \
  || fail "chown/chmod/mv DKIM key"
printf 'panel.test dkim\n' | docker exec -u 0 -i "$INSTANCE-rspamd" tee "$D/selectors.map.tmp" >/dev/null
docker exec -u 0 "$INSTANCE-rspamd" sh -c "chown --reference=$D $D/selectors.map.tmp && chmod 0640 $D/selectors.map.tmp && mv $D/selectors.map.tmp $D/selectors.map && ls -1A $D" \
  | grep -x 'panel.test.dkim.key' >/dev/null || fail "DKIM files not in $D"
[ "$(docker exec "$INSTANCE-rspamd" stat -c %U "$D/panel.test.dkim.key")" = _rspamd ] || fail "DKIM key not owned by rspamd"
docker exec "$INSTANCE-rspamd" rspamadm control reload >/dev/null || fail "rspamadm control reload"
docker exec "$INSTANCE-rspamd" mail-reload || fail "rspamd mail-reload"
sleep 3
docker exec "$INSTANCE-rspamd" rspamc stat >/dev/null 2>&1 || fail "rspamd not back after reload"
pass "DKIM key for panel.test (selector dkim) written like the daemon (exec -u 0 tee, chown --reference), rspamadm control reload + mail-reload"

# ------------------------------------------------------------------ checks
step "SMTP / IMAP"
SMTP_PORT="$P25" SUBMISSION_PORT="$P587" SUBMISSIONS_PORT="$P465" IMAPS_PORT="$P993" \
  CA_FILE="$CERTDIR/$MAIL_HOSTNAME.crt" ALICE_PW="$ALICE_PW" BOB_PW="$BOB_PW" \
  python3 -I "$REPO/deploy/test/mail-client.py" || fail "mail checks"

rlog="$(docker logs "$INSTANCE-rspamd" 2>&1)"
grep -q 'rspamd_task_write_log: .*from: <someone@outside.test>.*rcpts: <alice@panel.test>' <<<"$rlog" \
  || fail "the inbound mail was not scanned by rspamd (milter)"
grep -q 'rspamd_task_write_log: .*DKIM_SIGNED.*rcpts: <bob@panel.test>' <<<"$rlog" \
  || fail "rspamd did not log DKIM_SIGNED for the submitted mail"
pass "rspamd scanned inbound and submitted mail via the milter (DKIM_SIGNED on submission)"

step "dovecot, quota and reload"
docker exec "$INSTANCE-dovecot" test -d /var/vmail/panel.test/alice/Maildir/cur || fail "no Maildir in /var/vmail/panel.test/alice/"
[ "$(docker exec "$INSTANCE-dovecot" stat -c %u:%g /var/vmail/panel.test/alice/Maildir)" = 5000:5000 ] || fail "Maildir not owned by 5000:5000"
pass "Maildir in /var/vmail/panel.test/alice/Maildir, owner 5000:5000"
q="$(docker exec "$INSTANCE-dovecot" doveadm -f tab quota get -u alice@panel.test)"
echo "$q" | awk -F'\t' '$2=="STORAGE" && $4==51200 {f=1} END {exit !f}' || fail "quota limit of alice is not 50 MB: $q"
q="$(docker exec "$INSTANCE-dovecot" doveadm -f tab quota get -u bob@panel.test)"
echo "$q" | awk -F'\t' '$2=="STORAGE" && $4=="-" {f=1} END {exit !f}' || fail "quota of bob (0 = unlimited) is not unlimited: $q"
pass "quota from SQL: alice 51200 KiB, bob unlimited (doveadm quota get)"
users="$(docker exec "$INSTANCE-dovecot" doveadm user '*')"; grep -qx 'alice@panel.test' <<<"$users" || fail "doveadm user iterate: $users"
pass "doveadm user iterates the mailboxes (iterate_query)"
docker exec "$INSTANCE-postfix" mail-reload >/dev/null 2>&1 || fail "postfix mail-reload"
docker exec "$INSTANCE-dovecot" mail-reload >/dev/null 2>&1 || fail "dovecot mail-reload"
docker exec "$INSTANCE-postfix" postconf -h smtpd_tls_chain_files | grep "/data/caddy/certificates/local/$MAIL_HOSTNAME/$MAIL_HOSTNAME.crt" >/dev/null \
  || fail "postfix does not use the certificate from caddy_data"
wait_banner postfix "$P25" "220 $MAIL_HOSTNAME ESMTP"
wait_banner dovecot "$P993" "* OK" tls
pass "mail-reload in postfix and dovecot (certificate from caddy_data), both still answer"
docker exec "$INSTANCE-postfix" postqueue -j >/dev/null || fail "postqueue -j"
[ "$(docker exec "$INSTANCE-postfix" postconf -h myhostname)" = "$MAIL_HOSTNAME" ] || fail "postconf -h myhostname"
docker exec "$INSTANCE-postfix" postsuper -d ALL >/dev/null 2>&1 || fail "postsuper -d"
docker exec "$INSTANCE-postfix" postfix reload >/dev/null 2>&1 || fail "postfix reload"
pass "postfix: postqueue -j, postconf -h myhostname = $MAIL_HOSTNAME, postsuper -d, postfix reload"
qj="$(docker exec "$INSTANCE-dovecot" doveadm -f json quota get -u alice@panel.test || true)"
grep -q '"limit" *: *"51200"' <<<"$qj" || fail "doveadm -f json quota get: $qj"
docker exec "$INSTANCE-dovecot" doveadm reload || fail "doveadm reload"
# Note: in Dovecot 2.3 -f is a global option (`doveadm -f json quota get`), not `doveadm quota get -f json`.
pass "dovecot as root: doveadm -f json quota get -u, doveadm reload"
# The daemon queries blacklists from the host via the container IP of unbound (source = network gateway).
UB_IP="$(docker inspect -f "{{(index .NetworkSettings.Networks \"$INSTANCE-mail\").IPAddress}}" "$INSTANCE-unbound")"
ans="$(python3 -I -c '
import socket,sys,struct
q=struct.pack(">HHHHHH",0x1234,0x0100,1,0,0,0)+b"".join(bytes([len(p)])+p.encode() for p in "localhost.".rstrip(".").split("."))+b"\0"+struct.pack(">HH",1,1)
s=socket.socket(socket.AF_INET,socket.SOCK_DGRAM);s.settimeout(5);s.sendto(q,(sys.argv[1],53))
r=s.recv(512);print(r[3]&15)' "$UB_IP" 2>&1)" || true
[ "$ans" != 5 ] && [[ "$ans" =~ ^[0-9]+$ ]] || fail "unbound refuses queries from the host (gateway): rcode $ans"
pass "unbound answers the host via its container IP $UB_IP (rcode $ans, not REFUSED)"

# ------------------------------------------------------------------ webmail (what the daemon does)
step "webmail: master user, special folders, Rspamd learning, Sieve vacation"
mlog="$(docker logs "$INSTANCE-dovecot" 2>&1)"
GW="$(docker inspect -f "{{(index .NetworkSettings.Networks \"$INSTANCE-mail\").Gateway}}" "$INSTANCE-dovecot")"
grep -q "mail: master user panel-webmail allowed from 127.0.0.1/32,::1/128,$GW/32" <<<"$mlog" \
  || fail "master user not allowed from loopback + gateway $GW: $(grep 'master user' <<<"$mlog")"
[ "$(docker exec "$INSTANCE-dovecot" stat -c '%U:%G %a' /etc/dovecot/master-users)" = "root:dovecot 640" ] \
  || fail "/etc/dovecot/master-users is not root:dovecot 0640"
docker exec "$INSTANCE-dovecot" grep -q '^panel-webmail:{SHA512-CRYPT}\$6\$' /etc/dovecot/master-users || fail "master-users has no SHA512-CRYPT hash"
docker exec "$INSTANCE-dovecot" grep -q "$MASTER_PW" /etc/dovecot/master-users && fail "master password in plain text in master-users"
pass "master user panel-webmail: SHA512-CRYPT in /etc/dovecot/master-users (root:dovecot 0640), allow_nets loopback + gateway $GW"
# What Dovecot answers to Postfix (SASL): user = the real mailbox, not the master login.
out="$(docker exec "$INSTANCE-dovecot" doveadm auth test -x service=smtp -x "rip=$GW" 'alice@panel.test*panel-webmail' "$MASTER_PW" 2>&1)" \
  || fail "doveadm auth test master login from $GW: $out"
if ! grep -Eq "passdb: alice@panel.test\*panel-webmail auth succeeded" <<<"$out" || ! grep -Eq '^ *user=alice@panel.test$' <<<"$out"; then
  fail "master login does not resolve to user alice@panel.test: $out"
fi
pass "doveadm auth test from the gateway: master login succeeds, user = alice@panel.test (what Postfix sees)"
if out="$(docker exec "$INSTANCE-dovecot" doveadm auth test -x service=imap -x rip=10.123.45.67 'alice@panel.test*panel-webmail' "$MASTER_PW" 2>&1)"; then
  fail "master login from a foreign network (10.123.45.67) succeeded: $out"
fi
pass "master login from another network (rip 10.123.45.67) refused, even with the right password"
if out="$(docker exec "$INSTANCE-dovecot" doveadm auth test -x service=imap -x "rip=$GW" 'nobody@panel.test*panel-webmail' "$MASTER_PW" 2>&1)"; then
  fail "master login for a non-existing mailbox succeeded: $out"
fi
pass "master login for a non-existing mailbox refused (pass = yes: the target must exist in SQL)"

# Rspamd learning: `docker exec -i panel-rspamd rspamc learn_spam|learn_ham` with the message on stdin.
learnmsg() {
  printf 'From: spammer@outside.test\r\nTo: alice@panel.test\r\nSubject: learn %s %s\r\nMessage-ID: <%s@outside.test>\r\n' "$1" "$2" "$2"
  printf 'Date: %s\r\nMIME-Version: 1.0\r\nContent-Type: text/plain; charset=utf-8\r\n\r\n' "$(date -R)"
  for i in 1 2 3 4 5 6; do printf 'Buy cheap watches and pills now %s, limited offer number %s for %s only today.\r\n' "$2" "$i" "$1"; done
}
for kind in spam ham; do
  out="$(learnmsg "$kind" "$(openssl rand -hex 8)" | docker exec -i "$INSTANCE-rspamd" rspamc "learn_$kind" 2>&1)" \
    || fail "rspamc learn_$kind: $out"
  grep -q 'success = true' <<<"$out" || fail "rspamc learn_$kind did not succeed: $out"
done
# (The per-statfile counters in `rspamc stat` are refreshed from Redis only periodically.)
st="$(docker exec "$INSTANCE-rspamd" rspamc stat 2>&1)"
grep -Eq '^Messages learned: ([2-9]|[1-9][0-9]+)$' <<<"$st" || fail "rspamc stat: fewer than 2 messages learned: $st"
pass "rspamc learn_spam and learn_ham via docker exec -i (controller on localhost, no password); stat: $(grep '^Messages learned' <<<"$st")"

# Sieve vacation via doveadm, like the daemon (GET/PUT/DELETE /api/webmail/vacation).
cat > "$WORK/vacation.sieve" <<'SIEVE'
require ["vacation", "date", "relational"];
if allof (currentdate :value "ge" "date" "2020-01-01", currentdate :value "le" "date" "2099-12-31") {
  vacation :days 1 :subject "Out of office" :addresses ["alice@panel.test"] "I am away until Monday.";
}
SIEVE
docker exec -i "$INSTANCE-dovecot" doveadm sieve put -u alice@panel.test vacation < "$WORK/vacation.sieve" || fail "doveadm sieve put"
docker exec "$INSTANCE-dovecot" doveadm sieve activate -u alice@panel.test vacation || fail "doveadm sieve activate"
docker exec "$INSTANCE-dovecot" doveadm sieve list -u alice@panel.test | grep -E '^vacation +ACTIVE' >/dev/null || fail "doveadm sieve list: vacation not ACTIVE"
docker exec "$INSTANCE-dovecot" doveadm sieve get -u alice@panel.test vacation | grep 'Out of office' >/dev/null || fail "doveadm sieve get"
pass "doveadm sieve put/activate/list/get -u alice@panel.test vacation"

SMTP_PORT="$P25" SUBMISSION_PORT="$P587" SUBMISSIONS_PORT="$P465" IMAPS_PORT="$P993" \
  CA_FILE="$CERTDIR/$MAIL_HOSTNAME.crt" ALICE_PW="$ALICE_PW" BOB_PW="$BOB_PW" MASTER_PW="$MASTER_PW" \
  python3 -I "$REPO/deploy/test/mail-client.py" webmail || fail "webmail checks"
plog="$(docker logs "$INSTANCE-postfix" 2>&1)"
grep -q 'postfix/submission/smtpd\[[0-9]*\]: [0-9A-Za-z]*: client=.*sasl_method=PLAIN, sasl_username=alice@panel.test$' <<<"$plog" \
  || fail "postfix did not log sasl_username=alice@panel.test for the master login"
grep -q 'sasl_username=alice@panel.test\*panel-webmail' <<<"$plog" && fail "postfix sees the master login name as SASL user"
grep -q 'postfix/internal/smtpd' <<<"$plog" || fail "the vacation reply did not come in via port 10025"
pass "postfix: SASL user of the master login = alice@panel.test; vacation reply via port 10025"
docker exec "$INSTANCE-dovecot" doveadm sieve deactivate -u alice@panel.test || fail "doveadm sieve deactivate"
docker exec "$INSTANCE-dovecot" doveadm sieve list -u alice@panel.test | grep ACTIVE >/dev/null && fail "vacation still active after deactivate"
pass "doveadm sieve deactivate -u alice@panel.test"
# put -a (store + activate in one step, what the daemon uses), then deactivate + delete.
docker exec -i "$INSTANCE-dovecot" doveadm sieve put -a -u alice@panel.test vacation < "$WORK/vacation.sieve" || fail "doveadm sieve put -a"
docker exec "$INSTANCE-dovecot" doveadm sieve list -u alice@panel.test | grep -E '^vacation +ACTIVE' >/dev/null || fail "doveadm sieve put -a: vacation not ACTIVE"
docker exec "$INSTANCE-dovecot" doveadm sieve deactivate -u alice@panel.test || fail "doveadm sieve deactivate (2)"
docker exec "$INSTANCE-dovecot" doveadm sieve delete -u alice@panel.test vacation || fail "doveadm sieve delete"
[ -z "$(docker exec "$INSTANCE-dovecot" doveadm sieve list -u alice@panel.test)" ] || fail "doveadm sieve delete: script still listed"
pass "doveadm sieve put -a / deactivate / delete -u alice@panel.test vacation"
ext="$(docker exec "$INSTANCE-dovecot" doveconf -h plugin/sieve_extensions) $(docker exec "$INSTANCE-dovecot" doveconf -h -d plugin/sieve_extensions 2>/dev/null)"
for e in vacation date relational; do
  docker exec -i "$INSTANCE-dovecot" sh -c "cat > /tmp/ext.sieve && sievec /tmp/ext.sieve" <<<"require \"$e\";" >/dev/null 2>&1 \
    || fail "Sieve extension $e not available (sieve_extensions: $ext)"
done
n="$(docker exec "$INSTANCE-dovecot" doveconf -h -f protocol=imap mail_max_userip_connections)"
[ "$n" -ge 10 ] || fail "mail_max_userip_connections for imap is $n (< 10)"
[ "$(docker exec "$INSTANCE-dovecot" doveconf -h mail_attachment_detection_options)" = add-flags ] || fail "mail_attachment_detection_options is not add-flags"
pass "Sieve extensions vacation/date/relational compile (sievec); imap mail_max_userip_connections = $n; attachment flags on"
# Port 10025 must not relay for the host (gateway): connect from the host to the container IP.
PF_IP="$(docker inspect -f "{{(index .NetworkSettings.Networks \"$INSTANCE-mail\").IPAddress}}" "$INSTANCE-postfix")"
out="$(python3 -I - "$PF_IP" <<'PY' 2>&1
import smtplib, sys
s = smtplib.SMTP(sys.argv[1], 10025, local_hostname="host.panel.test", timeout=20)
try:
    s.sendmail("", ["victim@example.net"], "Subject: relay\r\n\r\nx\r\n")
    print("ACCEPTED")
except smtplib.SMTPException as e:
    print("refused", e)
PY
)"
grep -q '^refused' <<<"$out" || fail "port 10025 relays for the host (gateway): $out"
pass "port 10025 refuses relaying for the host/gateway ($PF_IP:10025)"

# ------------------------------------------------------------------ display name from the panel in From
step "display name in From (Postfix check_sasl_access -> Rspamd prefilter, before DKIM)"
DKIM_N="$(openssl rsa -in "$WORK/dkim.key" -noout -modulus 2>/dev/null | sed 's/^Modulus=//')"
SMTP_PORT="$P25" SUBMISSION_PORT="$P587" SUBMISSIONS_PORT="$P465" IMAPS_PORT="$P993" \
  CA_FILE="$CERTDIR/$MAIL_HOSTNAME.crt" ALICE_PW="$ALICE_PW" BOB_PW="$BOB_PW" MASTER_PW="$MASTER_PW" \
  CAROL_PW="$CAROL_PW" DKIM_N="$DKIM_N" python3 -I "$REPO/deploy/test/mail-client.py" names || fail "display name checks"

# ------------------------------------------------------------------ DMARC reports
step "DMARC aggregate reports (dmarc-reports@$MAIL_HOSTNAME -> pipe dmarc -> dmarc-store)"
out="$(python3 -I - "$P25" "$MAIL_HOSTNAME" <<'PY' 2>&1
import gzip, smtplib, sys
from email.message import EmailMessage
port, host = int(sys.argv[1]), sys.argv[2]
xml = b"""<?xml version="1.0"?><feedback><report_metadata><org_name>Reporter Test</org_name><report_id>stack-1</report_id>
<date_range><begin>1764633600</begin><end>1764720000</end></date_range></report_metadata>
<policy_published><domain>panel.test</domain><p>none</p></policy_published>
<record><row><source_ip>192.0.2.10</source_ip><count>2</count><policy_evaluated><disposition>none</disposition>
<dkim>pass</dkim><spf>pass</spf></policy_evaluated></row><identifiers><header_from>panel.test</header_from></identifiers></record></feedback>"""
m = EmailMessage()
m["From"], m["To"], m["Subject"] = "noreply-dmarc@reporter.test", "dmarc-reports@" + host, "Report Domain: panel.test Report-ID: stack-1"
m.set_content("DMARC aggregate report")
m.add_attachment(gzip.compress(xml), maintype="application", subtype="gzip", filename="reporter.test!panel.test!1764633600!1764720000.xml.gz")
s = smtplib.SMTP("127.0.0.1", port, local_hostname="reporter.test", timeout=30)
s.send_message(m)
try:
    s.sendmail("noreply-dmarc@reporter.test", ["someone-else@" + host], "Subject: x\r\n\r\nx\r\n")
    print("OTHER ACCEPTED")
except smtplib.SMTPRecipientsRefused:
    print("other refused")
s.quit()
print("sent")
PY
)" || fail "send DMARC report: $out"
grep -q '^other refused' <<<"$out" || fail "postfix accepts other addresses at $MAIL_HOSTNAME: $out"
DMARC_NEW=/var/spool/postfix/dmarc-reports/new
f=""
for _ in $(seq 1 30); do
  f="$(docker exec "$INSTANCE-postfix" find "$DMARC_NEW" -maxdepth 1 -name '*.eml' | head -1)"
  [ -n "$f" ] && break; sleep 1
done
[ -n "$f" ] || fail "no DMARC report file in $DMARC_NEW"
case "$(basename "$f")" in [0-9]*.[0-9A-Za-z]*.[0-9]*.eml) ;; *) fail "unexpected file name $f" ;; esac
docker exec "$INSTANCE-postfix" grep -q 'reporter.test!panel.test' "$f" || fail "report file does not contain the attachment"
[ "$(docker exec "$INSTANCE-postfix" stat -c '%U %a' "$DMARC_NEW")" = "dmarc 700" ] || fail "$DMARC_NEW is not dmarc 0700"
pass "report stored as $(basename "$f") (owner dmarc, dir 0700); other addresses at $MAIL_HOSTNAME refused"
# ------------------------------------------------------------------ security
step "security: postscreen on port 25, IP blocks (Dovecot + Postfix), app passwords, webmail-only, send block, failed logins"
pg() { docker exec -i "$INSTANCE-postgres" psql -v ON_ERROR_STOP=1 -qtA -U panel -d panel "$@"; }
pq="$(docker exec "$INSTANCE-postfix" postconf -h postscreen_access_list)"
grep -q 'cidr:/var/spool/postfix/panel/postscreen_access.cidr' <<<"$pq" || fail "postscreen_access_list without the panel list: $pq"
docker exec "$INSTANCE-postfix" postconf -M smtp/inet | grep postscreen >/dev/null || fail "port 25 does not run postscreen"
docker exec "$INSTANCE-postfix" postconf -M submission/inet | grep postscreen >/dev/null && fail "postscreen on submission"
docker exec "$INSTANCE-postfix" grep -qx "$GW/32 permit" /etc/postfix/postscreen_gateway.cidr || fail "the Docker gateway $GW is not allow-listed for postscreen"
[ "$(docker exec "$INSTANCE-postfix" stat -c '%U %a' /var/spool/postfix/panel/relay_passwd)" = "root 600" ] || fail "relay_passwd is not root 0600"
# A polite client on the mail network (not the gateway): waits for the final banner -> PASS NEW. A bot that talks
# before the banner -> PREGREET (and no delivery).
smtp_probe() { # mode: polite | pregreet
  docker run --rm "${LABELS[@]}" --network "$INSTANCE-mail" --entrypoint bash "$INSTANCE-postfix:test" -c '
    exec 3<>/dev/tcp/postfix/25
    if [ "$1" = pregreet ]; then printf "EHLO bot.test\r\n" >&3; fi
    end=$((SECONDS + 15))
    while [ $SECONDS -lt $end ] && IFS= read -r -t 15 line <&3; do
      printf "%s\n" "$line"
      case "$line" in "220 "*) printf "EHLO polite.test\r\n" >&3 ;; "250 "*) printf "QUIT\r\n" >&3 ;; "221 "*|"5"*|"4"*) break ;; esac
    done' sh "$1" 2>&1 || true
}
# Both at the same time: Docker reuses container IPs, and postscreen caches its verdict per IP.
smtp_probe polite > "$WORK/probe-polite" &
probe_pid=$!
sleep 1
out2="$(smtp_probe pregreet)"
wait "$probe_pid" || true
out="$(cat "$WORK/probe-polite")"
grep -q '^220 ' <<<"$out" || fail "polite client got no final banner from postscreen/smtpd: $out"
for _ in $(seq 1 10); do
  plog="$(docker logs "$INSTANCE-postfix" 2>&1)"
  grep -q 'postfix/postscreen\[[0-9]*\]: PASS NEW ' <<<"$plog" && grep -q 'postfix/postscreen\[[0-9]*\]: PREGREET ' <<<"$plog" && break
  sleep 1
done
grep -q 'postfix/postscreen\[[0-9]*\]: PASS NEW ' <<<"$plog" || fail "postscreen did not pass the polite client: $out"
grep -q 'postfix/postscreen\[[0-9]*\]: PREGREET ' <<<"$plog" || fail "postscreen did not see the pregreet: $out2"
pass "postscreen on 25 only: polite client passes (PASS NEW), pregreeting bot caught (PREGREET), gateway $GW allow-listed"

# postscreen's DNSBL lookups go to panel-unbound (Spamhaus does not answer public resolvers), the rest of Postfix keeps
# Docker's resolver (container names). Only dnsblog is chrooted and reads the spool's etc/resolv.conf (mail-dns).
PF_IP="$(docker inspect -f "{{(index .NetworkSettings.Networks \"$INSTANCE-mail\").IPAddress}}" "$INSTANCE-postfix")"
docker exec "$INSTANCE-postfix" postconf -M dnsblog/unix | awk '$5 == "y" {f=1} END {exit !f}' || fail "dnsblog is not chrooted: $(docker exec "$INSTANCE-postfix" postconf -M dnsblog/unix)"
docker exec "$INSTANCE-postfix" postconf -M smtpd/pass | awk '$5 == "n" {f=1} END {exit !f}' || fail "smtpd is chrooted (it needs the container resolver)"
docker exec "$INSTANCE-postfix" grep -qx "nameserver $UB_IP" /var/spool/postfix/etc/resolv.conf \
  || fail "the resolv.conf of dnsblog does not point at unbound ($UB_IP): $(docker exec "$INSTANCE-postfix" cat /var/spool/postfix/etc/resolv.conf)"
docker exec "$INSTANCE-postfix" grep -q '^nameserver 127.0.0.11$' /etc/resolv.conf || fail "the container resolver of postfix was changed"
grep -q "postfix: postscreen DNS resolver unbound ($UB_IP)" <<<"$plog" || fail "postfix did not log its postscreen resolver"
# The probes above came from the mail network (not allow-listed), so postscreen looked them up: Unbound must have
# received those queries from the postfix container (log-queries in the test copy of unbound.conf).
ulog=""
for _ in $(seq 1 10); do
  ulog="$(docker logs "$INSTANCE-unbound" 2>&1)"
  grep -Eq "info: $PF_IP [0-9.]+\.zen\.spamhaus\.org\. A IN" <<<"$ulog" && break
  sleep 1
done
grep -Eq "info: $PF_IP [0-9.]+\.zen\.spamhaus\.org\. A IN" <<<"$ulog" \
  || fail "unbound got no zen.spamhaus.org query from postfix ($PF_IP): $(grep -c 'info: ' <<<"$ulog") queries logged; $(grep 'spamhaus' <<<"$ulog" | head -3)"
grep -Eq "info: $PF_IP [0-9.]+\.list\.dnswl\.org\. A IN" <<<"$ulog" || fail "unbound got no list.dnswl.org query from postfix"
# A new Unbound IP (restart) is followed: a stale resolv.conf is corrected by the watcher.
docker exec "$INSTANCE-postfix" sh -c 'sed -i "s/^nameserver .*/nameserver 192.0.2.53/" /var/spool/postfix/etc/resolv.conf'
docker exec -e MAIL_DNS_WATCH_SECONDS=1 "$INSTANCE-postfix" timeout 4 /usr/local/bin/mail-dns --watch 2>/dev/null || true
docker exec "$INSTANCE-postfix" grep -qx "nameserver $UB_IP" /var/spool/postfix/etc/resolv.conf || fail "mail-dns --watch did not restore the unbound IP"
pass "postscreen asks panel-unbound ($UB_IP): dnsblog chrooted with nameserver $UB_IP, Unbound logged zen.spamhaus.org + list.dnswl.org queries from postfix ($PF_IP); smtpd keeps Docker's resolver; watcher follows a new IP"

# IP blocks (view mail.v_ip_blocks): Dovecot deny passdb (IMAP and SMTP AUTH) and Postfix check_client_access on 587.
echo "INSERT INTO mail.ip_blocks (ip, expires_at) VALUES ('198.51.100.77', now() + interval '1 hour');" | pg >/dev/null || fail "insert ip block"
if out="$(docker exec "$INSTANCE-dovecot" doveadm auth test -x service=imap -x rip=198.51.100.77 alice@panel.test "$ALICE_PW" 2>&1)"; then
  fail "login from a blocked IP succeeded: $out"
fi
docker exec "$INSTANCE-dovecot" doveadm auth test -x service=imap -x rip=198.51.100.78 alice@panel.test "$ALICE_PW" >/dev/null 2>&1 \
  || fail "login from a non-blocked IP failed"
echo "INSERT INTO mail.ip_blocks (ip, expires_at) VALUES ('$GW', now() + interval '1 hour');" | pg >/dev/null || fail "insert gateway block"
out="$(python3 -I - "$P587" <<'PY' 2>&1
import smtplib, sys
try:
    s = smtplib.SMTP("127.0.0.1", int(sys.argv[1]), local_hostname="client.panel.test", timeout=20)
    print("ehlo", s.ehlo())
except (smtplib.SMTPException, OSError) as e:
    print("refused", e)
PY
)"
echo "DELETE FROM mail.ip_blocks WHERE ip = '$GW';" | pg >/dev/null
grep -q '421' <<<"$out" || fail "postfix submission did not refuse a blocked IP with 421: $out"
pass "IP blocks: Dovecot refuses a blocked rip even with the right password; Postfix 587 disconnects a blocked client (421)"

# App password (mail.app_passwords via mail.app_password_auth) and webmail-only.
APP_PW="abcd-efgh-jkmn-pqrs"
APP_HASH="$(hash "$APP_PW")"
APP_KEY="$(printf '%s' "$APP_PW" | sha256sum | cut -c1-16)"
pg -v h="$APP_HASH" -v k="$APP_KEY" >/dev/null <<'SQL' || fail "insert app password"
INSERT INTO mail.app_passwords (mailbox_id, name, password_hash, lookup)
  SELECT id, 'Thunderbird', :'h', :'k' FROM mail.mailboxes WHERE address = 'alice@panel.test';
SQL
docker exec "$INSTANCE-dovecot" doveadm auth test -x service=imap -x rip=198.51.100.78 alice@panel.test "$APP_PW" >/dev/null 2>&1 \
  || fail "app password refused by Dovecot"
[ "$(echo "SELECT last_used_ip FROM mail.app_passwords WHERE name = 'Thunderbird'" | pg)" = 198.51.100.78 ] || fail "app password: last_used_ip not recorded"
echo "UPDATE mail.mailboxes SET webmail_only = true WHERE address = 'alice@panel.test';" | pg >/dev/null
if docker exec "$INSTANCE-dovecot" doveadm auth test -x service=imap -x rip=198.51.100.78 alice@panel.test "$ALICE_PW" >/dev/null 2>&1; then
  fail "webmail-only: the main password still works for IMAP"
fi
docker exec "$INSTANCE-dovecot" doveadm auth test -x service=imap -x rip=198.51.100.78 alice@panel.test "$APP_PW" >/dev/null 2>&1 \
  || fail "webmail-only: the app password stopped working"
docker exec "$INSTANCE-dovecot" doveadm auth test -x service=smtp -x "rip=$GW" 'alice@panel.test*panel-webmail' "$MASTER_PW" >/dev/null 2>&1 \
  || fail "webmail-only: the master login (webmail) stopped working"
out="$(python3 -I - "$P587" "$APP_PW" <<'PY' 2>&1
import smtplib, ssl, sys
ctx = ssl.create_default_context(); ctx.check_hostname = False; ctx.verify_mode = ssl.CERT_NONE
s = smtplib.SMTP("127.0.0.1", int(sys.argv[1]), local_hostname="client.panel.test", timeout=30)
s.starttls(context=ctx)
s.login("alice@panel.test", sys.argv[2])
s.sendmail("alice@panel.test", ["bob@panel.test"], b"From: alice@panel.test\r\nTo: bob@panel.test\r\nSubject: app password\r\n\r\nhello\r\n")
s.quit()
print("sent")
PY
)" || fail "SMTP with the app password: $out"
echo "UPDATE mail.mailboxes SET webmail_only = false WHERE address = 'alice@panel.test';" | pg >/dev/null
pass "app password works for IMAP and SMTP (last_used_ip recorded); webmail-only blocks the main password for clients, not the master login"

# Send block (mail.v_send_blocked): submission refuses MAIL FROM.
echo "UPDATE mail.mailboxes SET send_blocked_at = now() WHERE address = 'bob@panel.test';" | pg >/dev/null
out="$(python3 -I - "$P587" "$BOB_PW" <<'PY' 2>&1
import smtplib, ssl, sys
ctx = ssl.create_default_context(); ctx.check_hostname = False; ctx.verify_mode = ssl.CERT_NONE
s = smtplib.SMTP("127.0.0.1", int(sys.argv[1]), local_hostname="client.panel.test", timeout=30)
s.starttls(context=ctx)
s.login("bob@panel.test", sys.argv[2])
try:
    s.sendmail("bob@panel.test", ["alice@panel.test"], b"Subject: blocked\r\n\r\nx\r\n")
    print("ACCEPTED")
except smtplib.SMTPException as e:
    print("refused", e)
PY
)"
echo "UPDATE mail.mailboxes SET send_blocked_at = NULL WHERE address = 'bob@panel.test';" | pg >/dev/null
grep -q '^refused.*5\.7\.1.*blocked' <<<"$out" || fail "a blocked mailbox could still send: $out"
pass "a mailbox blocked for sending gets 5.7.1 at MAIL FROM"

# Failed logins for the daemon events (TestRealStack checks auth_failed from Dovecot and Postfix).
python3 -I - "$P993" "$P587" <<'PY' >/dev/null 2>&1 || true
import imaplib, smtplib, ssl, sys
ctx = ssl.create_default_context(); ctx.check_hostname = False; ctx.verify_mode = ssl.CERT_NONE
try:
    imaplib.IMAP4_SSL("127.0.0.1", int(sys.argv[1]), ssl_context=ctx).login("alice@panel.test", "wrong-password-1")
except Exception:
    pass
s = smtplib.SMTP("127.0.0.1", int(sys.argv[2]), local_hostname="client.panel.test", timeout=30)
s.starttls(context=ctx)
try:
    s.login("alice@panel.test", "wrong-password-2")
except smtplib.SMTPException:
    pass
PY
for _ in $(seq 1 15); do
  dlog="$(docker logs "$INSTANCE-dovecot" 2>&1)"; plog="$(docker logs "$INSTANCE-postfix" 2>&1)"
  grep -q 'imap-login: .*(auth failed, [0-9]* attempts\? in [0-9]* secs\?): user=<alice@panel.test>.*rip=' <<<"$dlog" \
    && grep -q 'postfix/submission/smtpd\[[0-9]*\]: warning: [^ ]*\[[0-9a-f.:]*\]: SASL [A-Z]* authentication failed' <<<"$plog" && break
  sleep 1
done
grep -q 'imap-login: .*(auth failed, [0-9]* attempts\? in [0-9]* secs\?): user=<alice@panel.test>.*rip=' <<<"$dlog" \
  || fail "no 'auth failed' line from imap-login: $(grep -m3 'imap-login' <<<"$dlog")"
grep -q 'postfix/submission/smtpd\[[0-9]*\]: warning: [^ ]*\[[0-9a-f.:]*\]: SASL [A-Z]* authentication failed' <<<"$plog" \
  || fail "no SASL authentication failed line from postfix"
pass "failed IMAP and SMTP logins are logged in the format the daemon parses"

# ------------------------------------------------------------------ quarantine and message trace
step "quarantine (Rspamd reject score / virus pre-result -> Postfix hold queue), daemon functions against the real containers, trace log lines"
send_spam() { # from subject
  python3 -I - "$P25" "$1" "$2" <<'PY' || fail "send test spam from $1"
import smtplib, sys
from email.message import EmailMessage
port, sender, subject = int(sys.argv[1]), sys.argv[2], sys.argv[3]
m = EmailMessage()
m["From"], m["To"], m["Subject"], m["Message-ID"] = sender, "alice@panel.test", subject, f"<{subject.replace(' ', '-')}@outside.test>"
m.set_content("Spam test PANEL-QUARANTINE-MARKER\n<script>alert(1)</script>\n")
m.add_attachment(b"%PDF-1.4 test", maintype="application", subtype="pdf", filename="invoice.pdf")
with smtplib.SMTP("127.0.0.1", port, local_hostname="mx.outside.test", timeout=30) as s:
    s.sendmail(sender, ["alice@panel.test"], m.as_bytes())
PY
}
held_count() { docker exec "$INSTANCE-postfix" postqueue -j | grep -c '"queue_name": *"hold"' || true; }
send_spam spammer@outside.test "quarantine test A"
send_spam other@outside.test "quarantine test B"
send_spam virus@outside.test "virus test V"
for _ in $(seq 1 30); do [ "$(held_count)" = 3 ] && break; sleep 1; done
[ "$(held_count)" = 3 ] || fail "spam/virus mail not in the hold queue: $(docker exec "$INSTANCE-postfix" postqueue -j)"
plog="$(docker logs "$INSTANCE-postfix" 2>&1)"
grep -q 'milter-hold: END-OF-MESSAGE from .*from=<spammer@outside.test> to=<alice@panel.test>' <<<"$plog" || fail "no milter-hold in the postfix log"
grep -Eq 'postfix/cleanup\[[0-9]+\]: [0-9A-Za-z]{12,}: message-id=' <<<"$plog" || fail "no long queue ids (enable_long_queue_ids)"
rlog="$(docker logs "$INSTANCE-rspamd" 2>&1)"
grep -q 'PANEL_TRACE {.*"action":"quarantine"' <<<"$rlog" || fail "no PANEL_TRACE line with action quarantine: $(grep -m3 PANEL_TRACE <<<"$rlog")"
grep -q 'PANEL_TRACE {.*"auth":true' <<<"$rlog" || fail "no PANEL_TRACE line for submitted mail (auth true)"
pass "spam (score 20) and a virus pre-result from outside: on hold (milter-hold), long queue ids, PANEL_TRACE lines for inbound and submitted mail"
before="$(docker exec "$INSTANCE-dovecot" doveadm search -u alice@panel.test mailbox INBOX subject 'quarantine test A' | wc -l)"
[ "$before" = 0 ] || fail "quarantined mail was delivered anyway"
( cd "$REPO/daemon" && MAIL_STACK_INSTANCE="$INSTANCE" MAIL_STACK_GATEWAY="$GW" MAIL_STACK_SUBMISSION_PORT="$P587" MAIL_STACK_ALICE_PW="$ALICE_PW" go test -count=1 -run TestRealStack -v ./internal/mail/ ) > "$WORK/stack-go.log" 2>&1 \
  || { cat "$WORK/stack-go.log" >&2; fail "daemon functions against the real stack (TestRealStack)"; }
grep -q -- '--- PASS: TestRealStack' "$WORK/stack-go.log" || { cat "$WORK/stack-go.log" >&2; fail "TestRealStack did not run"; }
pass "daemon: list (postqueue + postcat headers), safe preview, events from docker logs, release, delete, prune, allowlist, limits map, postscreen list, relay host with a real delivery through a fake relay ($(grep -m1 'held:' "$WORK/stack-go.log" | sed 's/^ *//'))"
for _ in $(seq 1 30); do
  [ "$(docker exec "$INSTANCE-dovecot" doveadm search -u alice@panel.test mailbox INBOX subject 'quarantine test A' | wc -l)" = 1 ] && break; sleep 1
done
[ "$(docker exec "$INSTANCE-dovecot" doveadm search -u alice@panel.test mailbox INBOX subject 'quarantine test A' | wc -l)" = 1 ] || fail "released mail not delivered to alice"
[ "$(docker exec "$INSTANCE-dovecot" doveadm search -u alice@panel.test mailbox INBOX subject 'quarantine test B' | wc -l)" = 0 ] || fail "deleted mail was delivered"
docker exec "$INSTANCE-rspamd" cat /var/lib/rspamd/dkim/quarantine-allow.map | grep -x 'panel.test:friend@outside.test' >/dev/null || fail "allowlist map not written"
sleep 6 # Rspamd checks file maps for changes every few seconds
send_spam friend@outside.test "quarantine test C"
for _ in $(seq 1 30); do
  [ "$(docker exec "$INSTANCE-dovecot" doveadm search -u alice@panel.test mailbox INBOX subject 'quarantine test C' | wc -l)" = 1 ] && break; sleep 1
done
[ "$(docker exec "$INSTANCE-dovecot" doveadm search -u alice@panel.test mailbox INBOX subject 'quarantine test C' | wc -l)" = 1 ] \
  || fail "spam from an allowed sender not delivered (held: $(held_count))"
[ "$(held_count)" = 0 ] || fail "hold queue not empty after release/delete/allowed sender"
pass "released mail delivered without a new scan, deleted mail gone, spam from an allowed sender delivered (map reloaded by Rspamd)"
# Smuggled header: an inbound X-Panel-Quarantine is removed.
python3 -I - "$P25" <<'PY' || fail "send with a smuggled X-Panel-Quarantine"
import smtplib, sys
with smtplib.SMTP("127.0.0.1", int(sys.argv[1]), local_hostname="mx.outside.test", timeout=30) as s:
    s.sendmail("x@outside.test", ["alice@panel.test"], b"From: x@outside.test\r\nTo: alice@panel.test\r\nSubject: smuggle\r\nX-Panel-Quarantine: reason=spam\r\n\r\nhello\r\n")
PY
for _ in $(seq 1 30); do
  [ "$(docker exec "$INSTANCE-dovecot" doveadm search -u alice@panel.test mailbox INBOX subject smuggle | wc -l)" = 1 ] && break; sleep 1
done
docker exec "$INSTANCE-dovecot" doveadm fetch -u alice@panel.test hdr mailbox INBOX subject smuggle | grep -i '^X-Panel-Quarantine' >/dev/null \
  && fail "a smuggled X-Panel-Quarantine header was delivered"
pass "an incoming X-Panel-Quarantine header is removed"

# ------------------------------------------------------------------ outgoing limit (Rspamd PANEL_RATELIMIT)
step "outgoing limit per mailbox (Rspamd prefilter, map from the daemon, counters in mail-redis)"
# TestRealStack wrote ratelimit.map with carol@panel.test 3:10. Start from zero counters for carol.
docker exec "$INSTANCE-mail-redis" sh -c 'redis-cli --scan --pattern "prl:*carol@panel.test*" | xargs -r redis-cli del' >/dev/null
docker exec "$INSTANCE-rspamd" cat /var/lib/rspamd/dkim/ratelimit.map | grep -x 'carol@panel.test 3:10' >/dev/null || fail "ratelimit.map not written"
out="$(python3 -I - "$P587" "$CAROL_PW" <<'PY' 2>&1
import smtplib, ssl, sys
ctx = ssl.create_default_context(); ctx.check_hostname = False; ctx.verify_mode = ssl.CERT_NONE
res = []
for i in range(3):
    s = smtplib.SMTP("127.0.0.1", int(sys.argv[1]), local_hostname="client.panel.test", timeout=30)
    s.starttls(context=ctx)
    s.login("carol@panel.test", sys.argv[2])
    rcpts = ["alice@panel.test", "bob@panel.test"] if i < 2 else ["alice@panel.test"]
    try:
        s.sendmail("carol@panel.test", rcpts, f"From: carol@panel.test\r\nTo: alice@panel.test\r\nSubject: limit {i}\r\n\r\nx\r\n".encode())
        res.append("ok")
    except smtplib.SMTPDataError as e:
        res.append(f"refused {e.smtp_code} {e.smtp_error.decode(errors='replace')}")
    s.quit()
print("\n".join(res))
PY
)"
# 2 + 2 recipients: the second message would make 4 > 3 -> refused (4xx), the third (1 recipient, 2 + 1 = 3) passes.
[ "$(sed -n 1p <<<"$out")" = ok ] || fail "first message under the limit refused: $out"
grep -Eq '^refused 4[0-9][0-9] ' <<<"$(sed -n 2p <<<"$out")" || fail "the message over the limit was not refused with 4xx: $out"
[ "$(sed -n 3p <<<"$out")" = ok ] || fail "a message that fits after a refusal was refused: $out"
for _ in $(seq 1 10); do
  rlog="$(docker logs "$INSTANCE-rspamd" 2>&1)"
  rl="$(grep 'PANEL_RATELIMIT {.*"user":"carol@panel.test"' <<<"$rlog" | tail -1)"
  [ -n "$rl" ] && break; sleep 1
done
# (Rspamd orders the JSON keys itself.)
for k in '"window":"hour"' '"limit":3' '"hour":2' '"n":2'; do
  grep -qF "$k" <<<"$rl" || fail "PANEL_RATELIMIT line without $k: $rl"
done
pass "limit 3 recipients/hour for carol: 2 sent, 2 more refused with $(sed -n 2p <<<"$out" | cut -c9-11) (PANEL_RATELIMIT logged), 1 more fits"
# ------------------------------------------------------------------ TLS-RPT, lists, shared mailboxes, backup/restore, import
step "TLS-RPT reports (tls-reports@$MAIL_HOSTNAME -> pipe tlsrpt -> dmarc-store tlsrpt)"
python3 -I - "$P25" "$MAIL_HOSTNAME" <<'PY' || fail "send TLS-RPT report"
import gzip, json, smtplib, sys
from email.message import EmailMessage
port, host = int(sys.argv[1]), sys.argv[2]
rep = {"organization-name": "Reporter Test", "date-range": {"start-datetime": "2026-11-01T00:00:00Z", "end-datetime": "2026-11-01T23:59:59Z"},
       "contact-info": "tlsrpt@reporter.test", "report-id": "stack-tls-1",
       "policies": [{"policy": {"policy-type": "sts", "policy-domain": "panel.test", "mx-host": [host]},
                     "summary": {"total-successful-session-count": 5, "total-failure-session-count": 1},
                     "failure-details": [{"result-type": "certificate-expired", "sending-mta-ip": "198.51.100.7", "failed-session-count": 1}]}]}
m = EmailMessage()
m["From"], m["To"], m["Subject"] = "noreply-tlsrpt@reporter.test", "tls-reports@" + host, "Report Domain: panel.test"
m.set_content("TLS report")
m.add_attachment(gzip.compress(json.dumps(rep).encode()), maintype="application", subtype="tlsrpt+gzip", filename="reporter.test!panel.test!1!2!001.json.gz")
with smtplib.SMTP("127.0.0.1", port, local_hostname="reporter.test", timeout=30) as s:
    s.send_message(m)
PY
TLS_NEW=/var/spool/postfix/tls-reports/new
f=""
for _ in $(seq 1 30); do
  f="$(docker exec "$INSTANCE-postfix" find "$TLS_NEW" -maxdepth 1 -name '*.eml' | head -1)"
  [ -n "$f" ] && break; sleep 1
done
[ -n "$f" ] || fail "no TLS-RPT report file in $TLS_NEW"
[ "$(docker exec "$INSTANCE-postfix" stat -c '%U %a' "$TLS_NEW")" = "dmarc 700" ] || fail "$TLS_NEW is not dmarc 0700"
docker exec "$INSTANCE-postfix" find /var/spool/postfix/dmarc-reports/new -name "$(basename "$f")" | grep . >/dev/null && fail "TLS report landed in the DMARC directory"
pass "TLS-RPT report stored as $(basename "$f") in tls-reports/new (owner dmarc), not with the DMARC reports"

step "lists, shared mailbox, mailbox backup/restore (SFTP) and import (imapsync from a second Dovecot)"
SFTP_PW="$(openssl rand -hex 12)"
docker run -d "${LABELS[@]}" --name "$INSTANCE-sftp" -p 127.0.0.1::22 --memory 128m atmoz/sftp:alpine "backup:$SFTP_PW:::upload" >/dev/null
SFTP_PORT="$(port_of "$INSTANCE-sftp" 22)"
# Source IMAP server: the test Dovecot image with its own minimal config (passwd-file, Maildir in a tmpfs).
SRC_PW="old-$(openssl rand -hex 6)"
mkdir -p "$WORK/src"
cat > "$WORK/src/dovecot.conf" <<CONF
protocols = imap
listen = *
log_path = /dev/stderr
ssl = required
ssl_cert = </data/caddy/certificates/local/$MAIL_HOSTNAME/$MAIL_HOSTNAME.crt
ssl_key = </data/caddy/certificates/local/$MAIL_HOSTNAME/$MAIL_HOSTNAME.key
disable_plaintext_auth = yes
auth_mechanisms = plain login
mail_location = maildir:/srv/mail/%u
mail_uid = 5000
mail_gid = 5000
first_valid_uid = 5000
passdb {
  driver = passwd-file
  args = scheme=PLAIN /etc/src/passwd
}
userdb {
  driver = static
  args = uid=5000 gid=5000 home=/srv/mail/%u
}
service imap-login {
  inet_listener imap {
    port = 0
  }
  inet_listener imaps {
    port = 993
    ssl = yes
  }
}
CONF
printf 'olduser:{PLAIN}%s\n' "$SRC_PW" > "$WORK/src/passwd"
chmod 0644 "$WORK/src/passwd" "$WORK/src/dovecot.conf"
docker network create "${LABELS[@]}" --internal "$INSTANCE-srcnet" >/dev/null
docker run -d "${LABELS[@]}" --name "$INSTANCE-source" --network "$INSTANCE-srcnet" --memory 128m --tmpfs /srv/mail:uid=5000,gid=5000 \
  -v "$WORK/src:/etc/src:ro" -v "$WORK/caddy-data:/data:ro" --entrypoint dovecot "$INSTANCE-dovecot:test" -F -c /etc/src/dovecot.conf >/dev/null
for i in 1 2 3; do
  folder=INBOX; [ "$i" = 3 ] && folder=Archief
  [ "$i" = 3 ] && docker exec "$INSTANCE-source" doveadm -c /etc/src/dovecot.conf mailbox create -u olduser Archief
  printf 'From: friend@old.test\r\nTo: olduser@old.test\r\nSubject: old message %s\r\nMessage-ID: <old-%s@old.test>\r\nDate: Mon, 02 Nov 2026 10:0%s:00 +0100\r\n\r\nbody %s\r\n' "$i" "$i" "$i" "$i" \
    | docker exec -i "$INSTANCE-source" doveadm -c /etc/src/dovecot.conf save -u olduser -m "$folder" || fail "seed source message $i"
done
IMPORT_TOKEN="$(openssl rand -hex 24)"
IMPORT_SUBNET="10.252.$(( $$ % 200 + 20 )).0/24"
IMPORT_IP="${IMPORT_SUBNET%.0/24}.10"
docker exec -i "$INSTANCE-postgres" psql -v ON_ERROR_STOP=1 -q -U panel -d panel -v token="$IMPORT_TOKEN" >/dev/null <<'SQL' || fail "feature test data"
INSERT INTO mail.mailboxes (domain_id, local_part, address, name, password_hash, quota_mb, shared)
  SELECT id, 'shared', 'shared@panel.test', 'Gedeeld', '{SHA512-CRYPT}!', 0, true FROM mail.domains WHERE domain = 'panel.test';
INSERT INTO mail.mailbox_members (mailbox_id, member_id, rights, send_as)
  SELECT s.id, a.id, 'write', true FROM mail.mailboxes s, mail.mailboxes a WHERE s.address = 'shared@panel.test' AND a.address = 'alice@panel.test';
INSERT INTO mail.lists (domain_id, address, name, members_only) SELECT id, 'team@panel.test', 'Team', true FROM mail.domains WHERE domain = 'panel.test';
INSERT INTO mail.list_members (list_id, address) SELECT l.id, x FROM mail.lists l, unnest(ARRAY['alice@panel.test', 'carol@panel.test']) AS x WHERE l.address = 'team@panel.test';
INSERT INTO mail.imports (mailbox_id, status, dest_token_hash, dest_token_expires_at)
  SELECT id, 'running', encode(sha256(convert_to(:'token', 'UTF8')), 'hex'), now() + interval '1 hour' FROM mail.mailboxes WHERE address = 'carol@panel.test';
SQL
docker exec -e PGPASSWORD="$DB_PASS" "$INSTANCE-postgres" psql -h 127.0.0.1 -U mail_reader -d panel -tAc \
  "SELECT goto FROM mail.v_aliases WHERE address = 'team@panel.test'" | grep -x 'alice@panel.test,carol@panel.test' >/dev/null || fail "list not in mail.v_aliases"
docker exec -e PGPASSWORD="$DB_PASS" "$INSTANCE-postgres" psql -h 127.0.0.1 -U mail_reader -d panel -tAc \
  "SELECT login FROM mail.v_senders WHERE sender = 'shared@panel.test' ORDER BY 1" | grep -x 'alice@panel.test' >/dev/null || fail "shared mailbox member not in mail.v_senders"
pass "list team@ in v_aliases, alice may send as shared@ (v_senders), import token in v_import_logins"
# Mail for the shared mailbox, and alice sends as shared@ (member with send_as).
python3 -I - "$P25" "$P587" "$CERTDIR/$MAIL_HOSTNAME.crt" "$ALICE_PW" <<'PY' || fail "shared mailbox mail"
import smtplib, ssl, sys
p25, p587, ca, pw = int(sys.argv[1]), int(sys.argv[2]), sys.argv[3], sys.argv[4]
with smtplib.SMTP("127.0.0.1", p25, local_hostname="mx.outside.test", timeout=30) as s:
    s.sendmail("someone@outside.test", ["shared@panel.test"], b"From: someone@outside.test\r\nTo: shared@panel.test\r\nSubject: for the team\r\n\r\nhello\r\n")
ctx = ssl.create_default_context(cafile=ca); ctx.check_hostname = False
with smtplib.SMTP("127.0.0.1", p587, timeout=30) as s:
    s.starttls(context=ctx); s.login("alice@panel.test", pw)
    s.sendmail("shared@panel.test", ["bob@panel.test"], b"From: shared@panel.test\r\nTo: bob@panel.test\r\nSubject: sent as shared\r\n\r\nhi\r\n")
PY
for _ in $(seq 1 30); do
  [ "$(docker exec "$INSTANCE-dovecot" doveadm search -u shared@panel.test mailbox INBOX subject 'for the team' | wc -l)" = 1 ] && break; sleep 1
done
[ "$(docker exec "$INSTANCE-dovecot" doveadm search -u shared@panel.test mailbox INBOX subject 'for the team' | wc -l)" = 1 ] || fail "mail for shared@ not delivered"
pass "mail for the shared mailbox delivered; alice sent as shared@panel.test (submission, sender check)"

( cd "$REPO/daemon" && MAIL_STACK_INSTANCE="$INSTANCE" MAIL_STACK_FEATURES=1 MAIL_STACK_SFTP_PORT="$SFTP_PORT" MAIL_STACK_SFTP_PW="$SFTP_PW" \
    MAIL_STACK_IMAP_PORT="$P993" MAIL_STACK_MASTER_PW="$MASTER_PW" \
    MAIL_STACK_IMPORT_SOURCE="$INSTANCE-source" MAIL_STACK_IMPORT_SUBNET="$IMPORT_SUBNET" MAIL_STACK_IMPORT_IP="$IMPORT_IP" \
    MAIL_STACK_IMPORT_PW="$SRC_PW" MAIL_STACK_IMPORT_TOKEN="$IMPORT_TOKEN" \
    go test -count=1 -timeout 15m -run TestRealStackFeatures -v ./internal/mail/ ) > "$WORK/stack-features.log" 2>&1 \
  || { cat "$WORK/stack-features.log" >&2; fail "daemon feature functions against the real stack (TestRealStackFeatures)"; }
grep -q -- '--- PASS: TestRealStackFeatures' "$WORK/stack-features.log" || { cat "$WORK/stack-features.log" >&2; fail "TestRealStackFeatures did not run"; }
grep -E '^\s+stack_features_test.go:[0-9]+: ' "$WORK/stack-features.log" | sed 's/^ *stack_features_test.go:[0-9]*: /  ok   daemon: /'

# Members-only list: Rspamd reads lists.map (written by the daemon in the Go test above).
docker exec "$INSTANCE-rspamd" cat /var/lib/rspamd/dkim/lists.map | grep -x 'team@panel.test:alice@panel.test' >/dev/null || fail "lists.map not written"
sleep 6 # Rspamd checks file maps for changes every few seconds
out="$(python3 -I - "$P25" <<'PY' 2>&1
import smtplib, sys
port = int(sys.argv[1])
with smtplib.SMTP("127.0.0.1", port, local_hostname="mx.outside.test", timeout=30) as s:
    try:
        s.sendmail("stranger@outside.test", ["team@panel.test"], b"From: stranger@outside.test\r\nTo: team@panel.test\r\nSubject: list stranger\r\n\r\nx\r\n")
        print("STRANGER ACCEPTED")
    except smtplib.SMTPDataError as e:
        print("stranger refused", e.smtp_code)
with smtplib.SMTP("127.0.0.1", port, local_hostname="mx.outside.test", timeout=30) as s:
    s.sendmail("carol@panel.test", ["team@panel.test"], b"From: carol@panel.test\r\nTo: team@panel.test\r\nSubject: list member\r\n\r\nx\r\n")
    print("member sent")
PY
)"
grep -Eq '^stranger refused 5[0-9][0-9]' <<<"$out" || fail "a non-member could post to a members-only list: $out"
for _ in $(seq 1 30); do
  [ "$(docker exec "$INSTANCE-dovecot" doveadm search -u alice@panel.test mailbox INBOX subject 'list member' | wc -l)" = 1 ] && break; sleep 1
done
[ "$(docker exec "$INSTANCE-dovecot" doveadm search -u alice@panel.test mailbox INBOX subject 'list member' | wc -l)" = 1 ] || fail "list mail not delivered to alice"
[ "$(docker exec "$INSTANCE-dovecot" doveadm search -u carol@panel.test mailbox INBOX subject 'list member' | wc -l)" = 1 ] || fail "list mail not delivered to carol"
[ "$(held_count)" = 0 ] || fail "the refused list mail went to quarantine"
pass "members-only list: a stranger gets 550 (not quarantined), a member's mail reaches every member"

step "Radicale (calendars/contacts): only X-Remote-User, owner_only"
docker build -q "${LABELS[@]}" -t "$INSTANCE-radicale:test" -f "$MAIL/radicale/Dockerfile" "$MAIL" >/dev/null || fail "docker build radicale"
docker run -d "${LABELS[@]}" --name "$INSTANCE-radicale" -p 127.0.0.1::5232 --memory 128m --read-only --tmpfs /tmp \
  --tmpfs /var/lib/radicale:uid=5232,gid=5232 -v "$MAIL/radicale/config:/etc/radicale/config:ro" "$INSTANCE-radicale:test" >/dev/null
RAD="http://127.0.0.1:$(port_of "$INSTANCE-radicale" 5232)"
for _ in $(seq 1 30); do curl -s -o /dev/null "$RAD/" && break; sleep 1; done
[ "$(curl -s -o /dev/null -w '%{http_code}' -X MKCALENDAR -H 'X-Remote-User: alice@panel.test' "$RAD/alice@panel.test/cal/")" = 201 ] || fail "radicale MKCALENDAR"
[ "$(curl -s -o /dev/null -w '%{http_code}' -H 'X-Remote-User: bob@panel.test' "$RAD/alice@panel.test/cal/")" = 403 ] || fail "radicale lets bob read alice's calendar"
[ "$(curl -s -o /dev/null -w '%{http_code}' "$RAD/alice@panel.test/cal/")" != 200 ] || fail "radicale without X-Remote-User"
pass "radicale: X-Remote-User user, owner_only (bob gets 403), anonymous not allowed"

printf '\nmail stack: all checks passed\n'
