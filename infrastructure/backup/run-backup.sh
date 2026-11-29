#!/usr/bin/env bash
# Store Plix — run one pgBackRest operation, time it and report it (PHASE-9B-CONTRACT §3.2, P9B-4).
#
#   run-backup.sh full | differential | check | expire
#
#   full          pgbackrest backup --type=full     (systemd: Sunday 02:00 Asia/Dhaka)
#   differential  pgbackrest backup --type=diff     (Monday..Saturday 02:00 Asia/Dhaka)
#   check         pgbackrest check                  (hourly at :17; reported as kind archive_check)
#   expire        pgbackrest expire                 (by hand; backups expire automatically after each backup)
#
# Runs as the `postgres` user on the database host (or inside the postgres-backup image). The tool's output goes to
# stderr as it runs. After the tool finishes, report-run.sh posts the run to the API; a failed report (API down) is
# spooled and logged but never changes the outcome: this script exits with pgBackRest's exit code.
set -euo pipefail

here="$(dirname "$(readlink -f "$0")")"
# shellcheck source=lib.sh
. "${here}/lib.sh"

op="${1:-}"
case "$op" in
  full) kind=full; args=(backup --type=full) ;;
  differential|diff) kind=differential; args=(backup --type=diff) ;;
  check) kind=archive_check; args=(check) ;;
  expire) kind=expire; args=(expire) ;;
  *) echo "usage: $(basename "$0") full|differential|check|expire" >&2; exit 2 ;;
esac

stanza="${PGBACKREST_STANZA}"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT

# Sum of the repository bytes of every backup in the stanza (used for the size of an expire run).
repo_bytes() {
  pgbackrest --stanza="$stanza" --output=json info 2>/dev/null \
    | jq '[.[0].backup[]?.info.repository.delta // 0] | add // 0' 2>/dev/null || echo ""
}

before_bytes=""
if [ "$kind" = expire ]; then
  before_bytes="$(repo_bytes)"
fi

log "pgbackrest ${args[*]} (stanza ${stanza}) starting"
started="$(iso_now)"
set +e
pgbackrest --stanza="$stanza" "${args[@]}" 2>&1 | tee "${work}/tool.log" >&2
code="${PIPESTATUS[0]}"
set -e
finished="$(iso_now)"
log "pgbackrest ${args[*]} finished with exit code ${code}"

status=succeeded
[ "$code" -eq 0 ] || status=failed

label="" size=""
case "$kind" in
  full|differential)
    if [ "$status" = succeeded ]; then
      want="full"
      [ "$kind" = differential ] && want="diff"
      info="$(pgbackrest --stanza="$stanza" --output=json info 2>/dev/null || echo '[]')"
      label="$(printf '%s' "$info" | jq -r --arg t "$want" '[.[0].backup[]? | select(.type == $t)] | last | .label // empty' 2>/dev/null || true)"
      size="$(printf '%s' "$info" | jq -r --arg t "$want" '[.[0].backup[]? | select(.type == $t)] | last | .info.repository.delta // empty' 2>/dev/null || true)"
    fi
    ;;
  expire)
    after_bytes="$(repo_bytes)"
    if [ -n "$before_bytes" ] && [ -n "$after_bytes" ]; then
      size=$((after_bytes - before_bytes))
    fi
    ;;
esac

report_args=(--kind "$kind" --status "$status" --started "$started" --finished "$finished"
  --tool-version "$(pgbackrest_version)" --error-file "${work}/tool.log")
[ -n "$label" ] && report_args+=(--label "$label")
[ -n "$size" ] && report_args+=(--size "$size")

set +e
"${here}/report-run.sh" "${report_args[@]}"
report_code=$?
set -e
if [ "$report_code" -ne 0 ]; then
  log "WARNING: the run was not delivered to the API (report-run exit ${report_code}); the backup result is unaffected"
fi

exit "$code"
