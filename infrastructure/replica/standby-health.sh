#!/usr/bin/env bash
# Store Plix — health check of the streaming standby (PHASE-9C-CONTRACT §2.4). `pg_isready` is not enough: a standby
# whose replication stopped still answers queries, with old data. Healthy means all of:
#   - in recovery (read-only);
#   - the WAL receiver is streaming through the expected slot, and heard from the primary in the last 20 s
#     (with wal_receiver_timeout = 10 s an idle primary still answers about every 5 s);
#   - replay is not paused, and is not more than REPLICA_HEALTH_MAX_LAG_SECONDS (60) behind what was received.
# Prints one line (docker inspect shows it). The password comes from the environment, never from an argument.
# PGCONNECT_TIMEOUT and statement_timeout keep it inside the health check's own timeout.
set -euo pipefail

max_lag="${REPLICA_HEALTH_MAX_LAG_SECONDS:-60}"
case "$max_lag" in '' | *[!0-9]*) echo 'REPLICA_HEALTH_MAX_LAG_SECONDS must be a number'; exit 1 ;; esac

verdict="$(
  PGPASSWORD="${POSTGRES_PASSWORD:?}" PGCONNECT_TIMEOUT=3 PGOPTIONS='-c statement_timeout=3000' \
    psql -X -At -v ON_ERROR_STOP=1 -v slot="${STOREPLIX_REPLICATION_SLOT:?}" -v max_lag="$max_lag" \
    -U "${POSTGRES_USER:?}" -d "${POSTGRES_DB:?}" <<'SQL'
SELECT CASE
  WHEN NOT pg_is_in_recovery() THEN 'not in recovery: this copy is writable'
  WHEN r.pid IS NULL THEN 'no WAL receiver: not connected to the primary'
  WHEN r.status IS DISTINCT FROM 'streaming' THEN 'WAL receiver is ' || coalesce(r.status, 'unknown')
  WHEN r.slot_name IS DISTINCT FROM :'slot' THEN 'WAL receiver uses another slot'
  WHEN r.last_msg_receipt_time IS NULL OR clock_timestamp() - r.last_msg_receipt_time > interval '20 seconds'
    THEN 'nothing received from the primary for 20 s'
  WHEN pg_get_wal_replay_pause_state() <> 'not paused' THEN 'replay is paused'
  WHEN pg_last_wal_replay_lsn() < pg_last_wal_receive_lsn()
   AND clock_timestamp() - pg_last_xact_replay_timestamp() > make_interval(secs => :max_lag)
    THEN 'replay is more than ' || :max_lag || ' s behind'
  ELSE 'ok' END
FROM (SELECT 1) AS one LEFT JOIN pg_stat_wal_receiver r ON true;
SQL
)"
echo "$verdict"
[ "$verdict" = ok ]
