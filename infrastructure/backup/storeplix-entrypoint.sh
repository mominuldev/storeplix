#!/usr/bin/env bash
# Store Plix — entrypoint of the postgres-backup image (PHASE-9B-CONTRACT §3.1).
# 1. Renders /etc/pgbackrest/pgbackrest.conf from the environment (no secret in the file).
# 2. Makes sure an existing data directory includes postgresql.backup.conf (a fresh one gets it from
#    /docker-entrypoint-initdb.d/00-storeplix-backup.sh).
# 3. `postgres …` → the official docker-entrypoint.sh; anything else is run as given (bash, run-backup.sh, …).
set -euo pipefail

if [ "$(id -u)" = "0" ]; then
  /usr/local/bin/render-pgbackrest-conf.sh
  include="include_if_exists = '/etc/postgresql/postgresql.backup.conf'"
  conf="${PGDATA:-/var/lib/postgresql/data}/postgresql.conf"
  if [ -f "$conf" ] && ! grep -qF "$include" "$conf"; then
    printf '\n# Store Plix Phase 9b: WAL archiving with pgBackRest\n%s\n' "$include" >>"$conf"
  fi
fi

if [ "${1:-}" = "postgres" ] || [ "${1:0:1}" = "-" ]; then
  exec docker-entrypoint.sh "$@"
fi
exec "$@"
