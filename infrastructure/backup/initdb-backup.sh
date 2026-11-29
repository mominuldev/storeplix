#!/usr/bin/env bash
# Store Plix — runs once on a fresh data directory (docker-entrypoint-initdb.d/00-storeplix-backup.sh, as postgres):
# include the archiving settings, which take effect when the entrypoint restarts the server after init.
set -euo pipefail
include="include_if_exists = '/etc/postgresql/postgresql.backup.conf'"
if ! grep -qF "$include" "${PGDATA}/postgresql.conf"; then
  printf '\n# Store Plix Phase 9b: WAL archiving with pgBackRest\n%s\n' "$include" >>"${PGDATA}/postgresql.conf"
fi
