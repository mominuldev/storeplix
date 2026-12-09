#!/usr/bin/env bash
# Store Plix — live check of the compose `replica` profile (PHASE-9C-CONTRACT §2.4, §7 INFRA, ADR 0033).
#
# Against a RUNNING postgres-replica-primary + postgres-replica pair (never the dev `postgres`), it proves:
#   1. the standby is in recovery, streams through its slot, and the primary sees it as `streaming`;
#   2. a row written on the primary is replayed on the standby;
#   3. the standby rejects writes (read-only transaction), and the replication role cannot open an SQL session;
#   4. the slot is capped (max_slot_wal_keep_size is not -1) and no password is in a process argument or in
#      postgresql.auto.conf;
#   5. after a standby restart it streams and replays again;
#   6. when the primary stops, the standby's health check FAILS (no silent "healthy but stale"), and after the primary
#      is back the standby catches up by itself.
#
#   docker compose -p sp9c-infra --profile replica up -d --wait postgres-replica-primary postgres-replica
#   COMPOSE="docker compose -p sp9c-infra --profile replica" infrastructure/replica/tests/replica-check.sh
#
# Passwords stay inside the containers: psql reads PGPASSWORD from the container's own environment in `sh -c`.
# shellcheck disable=SC2016,SC2015,SC2329  # $VARs in single quotes are expanded by the container's shell; `ok` never
# fails, so `test && ok || bad` is an if/else; healthy/replayed/unhealthy are called through wait_for.
set -euo pipefail

read -r -a compose <<<"${COMPOSE:-docker compose --profile replica}"
primary=postgres-replica-primary
standby=postgres-replica
fail=0
ok() { printf 'ok   %s\n' "$*"; }
bad() { printf 'FAIL %s\n' "$*"; fail=1; }

# psql as the cluster superuser, in the given container, over the local socket.
q() {
  local svc=$1; shift
  "${compose[@]}" exec -T "$svc" sh -c \
    'PGPASSWORD="$POSTGRES_PASSWORD" psql -X -At -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB" -c "$1"' q "$1"
}
health() { "${compose[@]}" exec -T "$standby" /etc/storeplix/replica/standby-health.sh 2>&1 || true; }
wait_for() { # wait_for <seconds> <description> <command...>
  local secs=$1 what=$2; shift 2
  for _ in $(seq 1 "$secs"); do "$@" >/dev/null 2>&1 && return 0; sleep 1; done
  echo "timed out after ${secs} s: ${what}"; return 1
}
replayed() { [ "$(q "$standby" "SELECT count(*) FROM storeplix_replica_probe WHERE token = '$1'" 2>/dev/null)" = 1 ]; }
healthy() { [ "$(health)" = ok ]; }

slot=$("${compose[@]}" exec -T "$standby" sh -c 'printf %s "$STOREPLIX_REPLICATION_SLOT"')

# 1. Roles and streaming.
[ "$(q "$standby" 'SELECT pg_is_in_recovery()')" = t ] && ok 'standby is in recovery' || bad 'standby is NOT in recovery'
[ "$(q "$primary" 'SELECT pg_is_in_recovery()')" = f ] && ok 'primary is not in recovery' || bad 'primary is in recovery'
wait_for 30 'standby health ok' healthy && ok "standby health check: ok" || bad "standby health check: $(health)"
rep=$(q "$primary" "SELECT application_name || ' ' || state || ' ' || sync_state FROM pg_stat_replication")
echo "primary pg_stat_replication: ${rep}"
case "$rep" in *' streaming async') ok 'primary sees one async streaming standby' ;; *) bad "unexpected pg_stat_replication: ${rep}" ;; esac
slotinfo=$(q "$primary" "SELECT active::text || ' ' || coalesce(wal_status, '-') FROM pg_replication_slots WHERE slot_name = '${slot}' AND slot_type = 'physical'")
[ "$slotinfo" = 'true reserved' ] && ok "slot ${slot} is active, wal_status reserved" || bad "slot ${slot}: '${slotinfo}'"
recv=$(q "$standby" "SELECT status || coalesce(' slot=' || slot_name, '') FROM pg_stat_wal_receiver")
[ "$recv" = "streaming slot=${slot}" ] && ok "standby WAL receiver: ${recv}" || bad "standby WAL receiver: '${recv}'"

# The API's lag probe runs as storeplix_admin: it must see the receiver's status (pg_read_all_stats), the app role not.
admin_status=$("${compose[@]}" exec -T "$standby" sh -c \
  'PGPASSWORD="$STOREPLIX_ADMIN_PASSWORD" psql -X -At -h 127.0.0.1 -U storeplix_admin -d "$POSTGRES_DB" -c "SELECT coalesce(status, '"'"'<null>'"'"') FROM pg_stat_wal_receiver"' 2>&1 || true)
[ "$admin_status" = streaming ] && ok 'storeplix_admin sees pg_stat_wal_receiver.status = streaming (lag probe)' \
  || bad "storeplix_admin sees WAL receiver status '${admin_status}'"
app_stats=$(q "$primary" "SELECT pg_has_role('storeplix_app', 'pg_read_all_stats', 'MEMBER')")
[ "$app_stats" = f ] && ok 'storeplix_app is not a member of pg_read_all_stats' || bad 'storeplix_app can read all stats'

# 2. Replay.
q "$primary" 'CREATE TABLE IF NOT EXISTS storeplix_replica_probe (token text PRIMARY KEY, at timestamptz NOT NULL DEFAULT now())' >/dev/null
token="probe-$(date +%s)-$RANDOM"
q "$primary" "INSERT INTO storeplix_replica_probe (token) VALUES ('${token}')" >/dev/null
wait_for 15 'row replayed' replayed "$token" && ok 'a row written on the primary is replayed on the standby' || bad 'row not replayed in 15 s'

# 3. Writes rejected; the replication role has no SQL access.
w=$(q "$standby" "INSERT INTO storeplix_replica_probe (token) VALUES ('must-fail')" 2>&1 || true)
case "$w" in *'read-only transaction'*) ok 'standby rejects writes (read-only transaction)' ;; *) bad "standby write was not rejected: ${w}" ;; esac
d=$(q "$standby" 'CREATE TABLE storeplix_replica_must_fail (id int)' 2>&1 || true)
case "$d" in *'read-only transaction'*) ok 'standby rejects DDL' ;; *) bad "standby DDL was not rejected: ${d}" ;; esac
r=$("${compose[@]}" exec -T "$standby" sh -c \
  'PGPASSWORD="$STOREPLIX_REPLICATION_PASSWORD" PGCONNECT_TIMEOUT=5 psql -X -At -h postgres-replica-primary -U storeplix_replicator -d "$POSTGRES_DB" -c "select 1"' 2>&1 || true)
case "$r" in *'pg_hba.conf rejects connection'*) ok 'replication role: SQL session refused by pg_hba' ;; *) bad "replication role SQL session: ${r}" ;; esac
attrs=$(q "$primary" "SELECT rolreplication::text || rolsuper::text || rolbypassrls::text || (SELECT count(*) FROM pg_auth_members m WHERE m.member = r.oid) FROM pg_roles r WHERE rolname = 'storeplix_replicator'")
[ "$attrs" = truefalsefalse0 ] && ok 'storeplix_replicator: REPLICATION, not superuser, no BYPASSRLS, member of no role' || bad "storeplix_replicator attributes: ${attrs}"
grants=$(q "$primary" "SELECT count(*) FROM information_schema.role_table_grants WHERE grantee = 'storeplix_replicator'")
[ "$grants" = 0 ] && ok 'storeplix_replicator has no table privileges' || bad "storeplix_replicator has ${grants} table grants"
hba=$(q "$primary" "SELECT count(*) FROM pg_hba_file_rules WHERE auth_method IN ('trust', 'password', 'md5') OR error IS NOT NULL")
[ "$hba" = 0 ] && ok 'pg_hba: no trust/password/md5 rule and no error' || bad "pg_hba has ${hba} weak or broken rule(s)"

# 4. Slot cap and no password in arguments or files.
keep=$(q "$primary" 'SHOW max_slot_wal_keep_size')
[ "$keep" != -1 ] && ok "max_slot_wal_keep_size = ${keep}" || bad 'max_slot_wal_keep_size is unlimited (-1)'
leak=$("${compose[@]}" exec -T "$standby" sh -c '
  n=0
  for p in /proc/[0-9]*; do tr "\0" " " < "$p/cmdline" 2>/dev/null | grep -qF -- "$STOREPLIX_REPLICATION_PASSWORD" && n=$((n + 1)); done
  grep -qF -- "$STOREPLIX_REPLICATION_PASSWORD" "$PGDATA/postgresql.auto.conf" && n=$((n + 100))
  grep -q "passfile=" "$PGDATA/postgresql.auto.conf" || n=$((n + 1000))
  echo "$n"')
[ "$leak" = 0 ] && ok 'replication password in no process argument and not in postgresql.auto.conf (passfile is used)' \
  || bad "replication password exposure code ${leak}"

# 5. Standby restart.
"${compose[@]}" restart "$standby" >/dev/null
wait_for 60 'standby healthy after restart' healthy && ok 'standby healthy again after a restart' || bad "after restart: $(health)"
token2="probe-$(date +%s)-$RANDOM"
q "$primary" "INSERT INTO storeplix_replica_probe (token) VALUES ('${token2}')" >/dev/null
wait_for 15 'row replayed after restart' replayed "$token2" && ok 'replays again after a standby restart' || bad 'no replay after restart'

# 6. Primary down: the health check must fail; primary back: catch up.
"${compose[@]}" stop "$primary" >/dev/null
unhealthy() { ! healthy; }
if wait_for 40 'standby health check fails without its primary' unhealthy; then
  ok "health check fails while the primary is down: $(health)"
else
  bad 'standby still reports healthy 40 s after its primary stopped'
fi
"${compose[@]}" start "$primary" >/dev/null
wait_for 60 'primary back' q "$primary" 'SELECT 1' || true
token3="probe-$(date +%s)-$RANDOM"
q "$primary" "INSERT INTO storeplix_replica_probe (token) VALUES ('${token3}')" >/dev/null
wait_for 60 'standby streams again' healthy && ok 'standby reconnects to the restarted primary by itself' || bad "after primary restart: $(health)"
wait_for 30 'row replayed after primary restart' replayed "$token3" && ok 'replays again after a primary restart' || bad 'no replay after primary restart'

q "$primary" 'DROP TABLE IF EXISTS storeplix_replica_probe' >/dev/null
[ "$fail" = 0 ] && echo 'replica check: PASS' || echo 'replica check: FAIL'
exit "$fail"
