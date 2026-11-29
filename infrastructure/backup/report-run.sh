#!/usr/bin/env bash
# Store Plix — report one pgBackRest run to the API (PHASE-9B-CONTRACT §3.2, §4.2; BackupRunReportInput).
#
#   report-run.sh --kind full|differential|expire|archive_check --status succeeded|failed \
#                 --started <ISO> --finished <ISO> [--label <pgBackRest label>] [--size <bytes>] \
#                 [--error-file <log file>] [--tool-version <x.y.z>]
#
# run_id = <reporter>:<label> for a labelled backup, else <reporter>:<kind>-<finished, compact UTC> (P9B-8: a replay of
# the same run is a 200 with the stored row unchanged). Flushes the spool first. Exit 0 delivered, 1 rejected (422),
# 75 not delivered and spooled (the API may be down; the backup itself is never affected).
set -euo pipefail

# shellcheck source=lib.sh
. "$(dirname "$(readlink -f "$0")")/lib.sh"

kind="" status="" started="" finished="" label="" size="" error_file="" tool_version=""
while [ $# -gt 0 ]; do
  case "$1" in
    --kind) kind="$2"; shift 2 ;;
    --status) status="$2"; shift 2 ;;
    --started) started="$2"; shift 2 ;;
    --finished) finished="$2"; shift 2 ;;
    --label) label="$2"; shift 2 ;;
    --size) size="$2"; shift 2 ;;
    --error-file) error_file="$2"; shift 2 ;;
    --tool-version) tool_version="$2"; shift 2 ;;
    -h|--help) sed -n '2,12p' "$0"; exit 0 ;;
    *) die "unknown argument: $1" ;;
  esac
done

case "$kind" in full|differential|expire|archive_check) ;; *) die "--kind must be full, differential, expire or archive_check" ;; esac
case "$status" in succeeded|failed) ;; *) die "--status must be succeeded or failed" ;; esac
[ -n "$started" ] && [ -n "$finished" ] || die "--started and --finished are required (ISO 8601 UTC)"
# Both strict UTC ISO. The API refuses (422) a run that ends before it starts or lasts more than 7 days: never send one.
jq -ne --arg s "$started" --arg f "$finished" \
  '(($f | fromdateiso8601) - ($s | fromdateiso8601)) as $d | $d >= 0 and $d <= 604800' >/dev/null 2>&1 \
  || die "--started and --finished must be YYYY-MM-DDTHH:MM:SSZ, finished 0 s to 7 days after started; nothing sent"
if [ -n "$label" ] && ! [[ "$label" =~ ^[0-9A-Za-z_-]{1,64}$ ]]; then
  log "ignoring label with unexpected characters"
  label=""
fi
if [ -n "$size" ] && ! [[ "$size" =~ ^-?[0-9]+$ ]]; then
  size=""
fi

reporter="$(reporter_name)"
if [ -n "$label" ]; then
  run_id="${reporter:0:40}:${label}"
else
  run_id="${reporter:0:40}:${kind}-$(printf '%s' "$finished" | tr -d ':-')"
fi
run_id="${run_id//[^A-Za-z0-9._:-]/-}"
run_id="${run_id:0:80}"

error=""
if [ "$status" = failed ] && [ -n "$error_file" ]; then
  error="$(last_error_line "$error_file")"
  [ -n "$error" ] || error="pgbackrest exited with an error (no ERROR line in the log)"
fi

ensure_dirs
payload="$(mktemp)"
trap 'rm -f "$payload"' EXIT
jq -n \
  --arg run_id "$run_id" --arg kind "$kind" --arg status "$status" \
  --arg started "$started" --arg finished "$finished" \
  --arg label "$label" --arg size "$size" --arg error "$error" \
  --arg reporter "$reporter" --arg tool_version "${tool_version:0:32}" \
  '{
     run_id: $run_id, kind: $kind, status: $status, started_at: $started, finished_at: $finished,
     label: (if $label == "" then null else $label end),
     size_bytes: (if $size == "" then null else ($size | tonumber) end),
     error: (if $error == "" then null else $error end),
     reporter: $reporter,
     tool_version: (if $tool_version == "" then null else $tool_version end)
   }' >"$payload"

save_last "run-${kind}" "$payload"
flush_spool
log "reporting run ${run_id} (${kind}, ${status})"
deliver runs "$payload"
