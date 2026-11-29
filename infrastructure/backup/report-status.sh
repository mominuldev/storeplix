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
# defaults (unix socket, user postgres) are enough. When the database cannot be read, `archiver` is null (the contract
# allows it: unknown). When the REPOSITORY cannot be read, or the stanza does not exist, nothing is sent: the contract
# has no "unknown" for sizes, counts and encryption, so a snapshot would claim 0 backups and 0 bytes. The missing
# snapshot shows as "No report from the backup host" after 30 min (P9B-9). A stanza that exists and has no backup yet
# is a real 0 and is reported.
#
# Exit: 0 delivered · 1 rejected by the API · 69 repository not readable, no snapshot sent · 75 not delivered, spooled.
set -euo pipefail

# shellcheck source=lib.sh
. "$(dirname "$(readlink -f "$0")")/lib.sh"

print_only=0
[ "${1:-}" = "--print" ] && print_only=1

stanza="${PGBACKREST_STANZA}"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT

# Exit code when no truthful snapshot can be built (EX_UNAVAILABLE).
readonly NO_SNAPSHOT=69
no_snapshot() {
  log "no status snapshot sent: $1"
  [ "$print_only" -eq 1 ] || flush_spool
  exit "$NO_SNAPSHOT"
}

# `pgbackrest info` exits 0 with the repository down and says so only in the JSON (stanza and repo status codes):
# 0 ok and 2 "no valid backups" are facts; 1 missing stanza path, 3, 4, 5, 6 and 99 (other: repository error) are not.
if ! pgbackrest --stanza="$stanza" --output=json info >"${work}/info.json" 2>"${work}/info.err"; then
  no_snapshot "pgbackrest info failed: $(last_error_line "${work}/info.err")"
fi
if ! jq -e --arg stanza "$stanza" 'type == "array" and length == 1 and .[0].name == $stanza
    and (.[0].status.code | type) == "number" and (.[0].backup | type) == "array"' "${work}/info.json" >/dev/null 2>&1; then
  no_snapshot "pgbackrest info printed no usable JSON for stanza ${stanza}"
fi
if ! jq -e '[.[0].status.code, (.[0].repo[]?.status.code)] | all(. == 0 or . == 2)' "${work}/info.json" >/dev/null; then
  reason="$(jq -r '[(.[0].repo[]?.status | select(.code != 0 and .code != 2)), .[0].status][0]
    | "repository status \(.code): \(.message)"' "${work}/info.json")"
  no_snapshot "$(truncate_text "${reason//$'\n'/ }" 300)"
fi

# WAL bytes in the repository (archive/<stanza>/**). An empty listing is 0; an unreadable one is unknown.
if ! pgbackrest --output=json --recurse repo-ls "archive/${stanza}" >"${work}/wal.json" 2>"${work}/wal.err"; then
  no_snapshot "pgbackrest repo-ls failed: $(last_error_line "${work}/wal.err")"
fi
wal_bytes="$(jq 'if type == "object" or type == "array" then [.[] | select(.type == "file") | .size // 0] | add // 0
  else error("not a listing") end' "${work}/wal.json" 2>/dev/null)" || no_snapshot "pgbackrest repo-ls printed no usable JSON"

# Newest WAL segment in the repository, per the newest archive id (null when nothing is archived).
repo_wal_max="$(jq -r '[.[0].archive[]?.max // empty] | last // ""' "${work}/info.json")"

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
    --arg rw "$repo_wal_max" \
    '# WAL_SEGMENT_PATTERN. pg_stat_archiver also names files that are not segments: after a backup or a promotion the
     # last archived file is "<segment>.<offset>.backup" or "<tli>.history". Its prefix is not the newest segment, so the
     # newest one the repository holds is reported instead. A FAILED .backup/.history/.partial has no segment: null.
     def seg: if test("^[0-9A-F]{24}$") then . else null end;
     def opt: if . == "" then null else . end;
     {
       last_archived_at: ($la | opt),
       last_archived_wal: (if $lw == "" then null else (($lw | seg) // ($rw | seg)) end),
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
  --argjson wal_bytes "$wal_bytes" --argjson archiver "$archiver_json" \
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
