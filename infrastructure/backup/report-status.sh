#!/usr/bin/env bash
# Store Plix — 15-minute backup status snapshot (PHASE-9B-CONTRACT §3.2, §4.4, P9B-9; BackupStatusReportInput).
#
#   report-status.sh [--print]
#
# Reads `pgbackrest info --output=json` (earliest restore point, repository size, full/differential counts, cipher),
# the WAL archive size from `pgbackrest repo-ls`, and pg_stat_archiver + archive_mode through psql, then posts the
# snapshot to $BACKUP_REPORT_URL/status. --print writes the JSON to stdout and sends nothing.
#
# psql uses the standard libpq environment (PGHOST, PGPORT, PGUSER, PGDATABASE, PGPASSWORD); on the database host the
# defaults (unix socket, user postgres) are enough. A missing repository or database is reported as far as it can be
# read; the script exits 75 when the API could not be reached (snapshot spooled).
set -euo pipefail

# shellcheck source=lib.sh
. "$(dirname "$(readlink -f "$0")")/lib.sh"

print_only=0
[ "${1:-}" = "--print" ] && print_only=1

stanza="${PGBACKREST_STANZA}"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT

if ! pgbackrest --stanza="$stanza" --output=json info >"${work}/info.json" 2>"${work}/info.err"; then
  log "pgbackrest info failed: $(last_error_line "${work}/info.err")"
  echo '[]' >"${work}/info.json"
fi
jq -e 'type == "array"' "${work}/info.json" >/dev/null 2>&1 || echo '[]' >"${work}/info.json"

# WAL bytes in the repository (archive/<stanza>/**). An empty or unreadable listing counts as 0.
wal_bytes=0
if pgbackrest --output=json --recurse repo-ls "archive/${stanza}" >"${work}/wal.json" 2>/dev/null; then
  wal_bytes="$(jq '[.[] | select(.type == "file") | .size // 0] | add // 0' "${work}/wal.json" 2>/dev/null || echo 0)"
fi

# pg_stat_archiver (times as ISO UTC). Separator: unit separator, so empty columns survive.
archiver_json='null'
sql="SELECT coalesce(to_char(last_archived_time AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS\"Z\"'), ''),
            coalesce(last_archived_wal, ''), failed_count,
            coalesce(to_char(last_failed_time AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS\"Z\"'), ''),
            coalesce(last_failed_wal, ''), current_setting('archive_mode')
       FROM pg_stat_archiver"
if row="$(psql -X -At -F $'\x1f' -v ON_ERROR_STOP=1 -c "$sql" 2>"${work}/psql.err")"; then
  IFS=$'\x1f' read -r last_archived_at last_archived_wal failed_count last_failed_at last_failed_wal archive_mode <<<"$row"
  archiver_json="$(jq -n \
    --arg la "$last_archived_at" --arg lw "$last_archived_wal" --arg fc "$failed_count" \
    --arg lf "$last_failed_at" --arg fw "$last_failed_wal" --arg am "$archive_mode" \
    'def seg: if test("^[0-9A-F]{24}$") then . else null end;
     def opt: if . == "" then null else . end;
     {
       last_archived_at: ($la | opt),
       last_archived_wal: ($lw | seg),
       failed_count: (if $fc == "" then null else ($fc | tonumber) end),
       last_failed_at: ($lf | opt),
       last_failed_wal: ($fw | seg),
       archive_mode: (if ($am == "on" or $am == "off" or $am == "always") then $am else null end)
     }')"
else
  log "pg_stat_archiver not readable: $(redact "$(tail -n 1 "${work}/psql.err")")"
fi

payload="${work}/status.json"
jq -n \
  --arg reported_at "$(iso_now)" --arg reporter "$(reporter_name)" \
  --argjson wal_bytes "${wal_bytes:-0}" --argjson archiver "$archiver_json" \
  --slurpfile info "${work}/info.json" \
  'def iso: if . == null then null else (todate) end;
   ($info[0][0] // {}) as $s
   | ($s.backup // []) as $b
   | {
       reported_at: $reported_at,
       reporter: $reporter,
       earliest_recovery_at: ([$b[] | .timestamp.start] | min | iso),
       latest_recovery_at: ($archiver.last_archived_at // ([$b[] | .timestamp.stop] | max | iso)),
       repository: {
         size_bytes: ([$b[] | .info.repository.delta // 0] | add // 0),
         full_count: ([$b[] | select(.type == "full")] | length),
         differential_count: ([$b[] | select(.type == "diff")] | length),
         wal_size_bytes: $wal_bytes,
         encrypted: (($s.cipher // "none") != "none")
       },
       archiver: $archiver
     }' >"$payload"

if [ "$print_only" -eq 1 ]; then
  cat "$payload"
  exit 0
fi

save_last status "$payload"
flush_spool
deliver status "$payload"
