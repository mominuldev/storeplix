#!/usr/bin/env bash
# Store Plix — entrypoint of the streaming standby (`postgres-replica`, PHASE-9C-CONTRACT §2.4).
#
#   First start (empty volume): pg_basebackup -R through the replication slot, into <PGDATA>.partial, then one rename.
#     An interrupted copy is thrown away and taken again; it is never started.
#   Later starts: starts the existing copy. It REFUSES a data directory without standby.signal: that is a promoted or
#     foreign database, and starting it would give a second writable copy (READ-REPLICA.md §5).
#
# The replication password goes into a 0600 password file that is written again on every start (so a new password only
# needs a restart). It is never on a command line, never in postgresql.auto.conf (-R records only the file's path) and
# not in the server's environment. PGPASSWORD must not reach the server either: libpq prefers it to the password file,
# so the WAL receiver would log in with the wrong password.
#
# Environment: REPLICA_PRIMARY_HOST, REPLICA_PRIMARY_PORT (5432), REPLICA_NAME (application_name),
#              STOREPLIX_REPLICATION_PASSWORD, STOREPLIX_REPLICATION_SLOT, PGDATA (a subdirectory of the volume).
set -euo pipefail
umask 077

passfile=/run/storeplix-replica/pgpass
replication_user=storeplix_replicator

say() { printf 'standby-entrypoint: %s\n' "$*" >&2; }
die() { say "ERROR: $*"; exit 1; }

if [ "$(id -u)" = 0 ]; then
  password="${STOREPLIX_REPLICATION_PASSWORD:?STOREPLIX_REPLICATION_PASSWORD is required}"
  case "$password" in *$'\n'*) die 'the replication password must be one line' ;; esac
  # Password file format: \ and : are escaped with a backslash.
  password="${password//\\/\\\\}"
  password="${password//:/\\:}"
  mkdir -p "$(dirname "$passfile")" "$(dirname "$PGDATA")"
  printf '*:*:*:%s:%s\n' "$replication_user" "$password" >"$passfile"
  chown -R postgres:postgres "$(dirname "$passfile")"
  chown postgres:postgres "$(dirname "$PGDATA")"
  chmod 0700 "$(dirname "$passfile")" "$(dirname "$PGDATA")"
  unset STOREPLIX_REPLICATION_PASSWORD POSTGRES_PASSWORD PGPASSWORD password
  exec gosu postgres "${BASH_SOURCE[0]}" "$@"
fi

: "${REPLICA_PRIMARY_HOST:?}" "${STOREPLIX_REPLICATION_SLOT:?}" "${PGDATA:?}"
port="${REPLICA_PRIMARY_PORT:-5432}"
partial="${PGDATA}.partial"

if [ ! -s "${PGDATA}/PG_VERSION" ]; then
  if [ -d "$PGDATA" ] && [ -n "$(ls -A "$PGDATA")" ]; then
    die "${PGDATA} is not empty and is not a database: nothing was changed, look at it first"
  fi
  for i in $(seq 1 60); do
    pg_isready -q -h "$REPLICA_PRIMARY_HOST" -p "$port" && break
    [ "$i" -lt 60 ] || die "the primary ${REPLICA_PRIMARY_HOST}:${port} is not ready after 120 s"
    sleep 2
  done
  rm -rf "$partial"
  say "empty volume: copying the primary ${REPLICA_PRIMARY_HOST}:${port} (slot ${STOREPLIX_REPLICATION_SLOT})"
  pg_basebackup --no-password --checkpoint=fast --wal-method=stream --write-recovery-conf \
    --slot="$STOREPLIX_REPLICATION_SLOT" --pgdata="$partial" \
    --dbname="host=${REPLICA_PRIMARY_HOST} port=${port} user=${replication_user} passfile=${passfile} application_name=${REPLICA_NAME:-storeplix_replica}"
  [ -f "${partial}/standby.signal" ] || die 'pg_basebackup did not write standby.signal'
  grep -q '^primary_slot_name' "${partial}/postgresql.auto.conf" || die 'pg_basebackup did not record the slot'
  rmdir "$PGDATA" 2>/dev/null || true
  mv "$partial" "$PGDATA"
  say 'base backup complete'
fi

[ -f "${PGDATA}/standby.signal" ] \
  || die "${PGDATA} has no standby.signal: this copy was promoted or is not a standby. Not started (READ-REPLICA.md §5)"

# The official entrypoint finds an existing database and only starts it.
exec docker-entrypoint.sh "$@"
