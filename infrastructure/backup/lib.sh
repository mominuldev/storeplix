#!/usr/bin/env bash
# Store Plix backup tooling — shared helpers (PHASE-9B-CONTRACT §3.2, P9B-7, P9B-8, S373). Sourced, never executed.
#
# Secrets (repository key, key secret, cipher passphrase, BACKUP_REPORT_TOKEN, DB passwords) are read from the
# environment only. They never appear on a command line (curl reads the bearer from stdin), in a report, in a spooled
# file or in a log line: every free-text value passes through `redact` before it is written anywhere.
#
# Environment
#   BACKUP_REPORT_URL           base URL of the internal endpoints, e.g. http://nginx:8001/api/v1/internal/backups
#   BACKUP_REPORT_TOKEN         bearer (same value as the API's BACKUP_REPORT_TOKEN)
#   BACKUP_REPORTER_NAME        reporter id in run ids and reports (default: hostname)
#   BACKUP_SPOOL_DIR            undelivered reports (default /var/spool/storeplix-backup)
#   BACKUP_STATE_DIR            copy of the last payload per kind, no secrets (default $BACKUP_SPOOL_DIR/last)
#   BACKUP_REPORT_RETRY_DELAYS  seconds between tries (default "2 4 8 16 32" = 5 retries, P9B-7)
#   PGBACKREST_STANZA           stanza (default storeplix)

# shellcheck disable=SC2034  # variables below are used by the scripts that source this file
STOREPLIX_BACKUP_LIB=1

: "${PGBACKREST_STANZA:=storeplix}"
: "${BACKUP_SPOOL_DIR:=/var/spool/storeplix-backup}"
: "${BACKUP_STATE_DIR:=${BACKUP_SPOOL_DIR}/last}"
: "${BACKUP_REPORT_RETRY_DELAYS:=2 4 8 16 32}"

# Exit code of a reporter whose report was spooled instead of delivered (EX_TEMPFAIL).
readonly REPORT_SPOOLED=75

log() {
  printf '%s %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$(redact "$*")" >&2
}

die() {
  log "ERROR: $*"
  exit 2
}

iso_now() {
  date -u +%Y-%m-%dT%H:%M:%SZ
}

epoch_now() {
  date -u +%s
}

# Epoch seconds → ISO 8601 UTC. GNU date (-d @n) and BusyBox date both accept "@<epoch>".
iso_from_epoch() {
  date -u -d "@$1" +%Y-%m-%dT%H:%M:%SZ 2>/dev/null || date -u -r "$1" +%Y-%m-%dT%H:%M:%SZ
}

# Reporter id: [A-Za-z0-9._-], at most 64 characters (BackupRunReportInput.reporter).
reporter_name() {
  local name="${BACKUP_REPORTER_NAME:-$(hostname 2>/dev/null || echo backup-host)}"
  name="${name//[^A-Za-z0-9._-]/-}"
  printf '%s' "${name:0:64}"
}

# Removes every known secret value and AWS-style access keys from a string (S373, P9A-8 style).
redact() {
  local s="$*" v
  for v in "${PGBACKREST_REPO1_S3_KEY:-}" "${PGBACKREST_REPO1_S3_KEY_SECRET:-}" "${PGBACKREST_REPO1_CIPHER_PASS:-}" \
    "${BACKUP_REPORT_TOKEN:-}" "${PGPASSWORD:-}" "${DRILL_DB_PASSWORD:-}" "${DB_ADMIN_PASSWORD:-}"; do
    if [ "${#v}" -ge 4 ]; then
      s="${s//"$v"/[redacted]}"
    fi
  done
  # AWS access key ids, bearer tokens and passwords embedded in URLs.
  printf '%s' "$s" | sed -E \
    -e 's/(AKIA|ASIA|AGPA|AIDA|AROA|ANPA)[A-Z0-9]{16}/[redacted]/g' \
    -e 's/([Bb]earer )[A-Za-z0-9._~+\/=-]+/\1[redacted]/g' \
    -e 's#(://[^:/@ ]+:)[^@ ]+@#\1[redacted]@#g'
}

# Truncates to N characters (default 500).
truncate_text() {
  local n="${2:-500}"
  printf '%s' "${1:0:$n}"
}

# Last "ERROR: [nnn]: ..." line of a pgBackRest log, redacted and truncated; empty when there is none.
last_error_line() {
  local file="$1" line
  line="$(grep -E 'ERROR: \[[0-9]+\]' "$file" 2>/dev/null | tail -n 1 || true)"
  if [ -z "$line" ]; then
    line="$(grep -E 'ERROR|FATAL' "$file" 2>/dev/null | tail -n 1 || true)"
  fi
  # Drop pgBackRest's "<date> <time> P00  " / "P00  " prefix.
  line="$(printf '%s' "$line" | sed -E 's/^([0-9-]+ [0-9:.]+ +)?P[0-9]+ +//')"
  truncate_text "$(redact "$line")" 500
}

# `pgbackrest version` → "2.60.0" (empty when the binary is missing).
pgbackrest_version() {
  pgbackrest version 2>/dev/null | awk '{print $2}' | head -n 1
}

ensure_dirs() {
  mkdir -p "$BACKUP_SPOOL_DIR" "$BACKUP_STATE_DIR" 2>/dev/null || true
  chmod 0700 "$BACKUP_SPOOL_DIR" 2>/dev/null || true
}

# Keeps a copy of the last payload of a kind (no secrets in it) for replay checks and debugging.
save_last() {
  local name="$1" file="$2"
  ensure_dirs
  cp "$file" "${BACKUP_STATE_DIR}/last-${name}.json" 2>/dev/null || true
}

# POSTs a JSON file once. Prints the HTTP status ("000" when the API was unreachable). The bearer goes to curl
# through a config on stdin, so it is never on a command line (ps) or in the environment of curl's children.
post_once() {
  local endpoint="$1" file="$2" out="${3:-/dev/null}"
  if [ -z "${BACKUP_REPORT_URL:-}" ]; then
    printf '000'
    return 0
  fi
  printf 'header = "Authorization: Bearer %s"\n' "${BACKUP_REPORT_TOKEN:-}" | curl --config - \
    --silent --show-error --output "$out" --write-out '%{http_code}' \
    --connect-timeout 5 --max-time 30 \
    -H 'Content-Type: application/json' -H 'Accept: application/json' \
    -X POST --data-binary "@${file}" "${BACKUP_REPORT_URL%/}/${endpoint}" 2>/dev/null || true
}

# Moves a payload into the spool for the next run: <endpoint>-<utc>-<pid>.json, 0600.
spool() {
  local endpoint="$1" file="$2" dest
  ensure_dirs
  dest="${BACKUP_SPOOL_DIR}/${endpoint}-$(date -u +%Y%m%dT%H%M%SZ)-$$-${RANDOM}.json"
  if cp "$file" "$dest" 2>/dev/null; then
    chmod 0600 "$dest" 2>/dev/null || true
    log "report spooled: $(basename "$dest") (sent again by the next reporter run)"
  else
    log "could not spool the report into ${BACKUP_SPOOL_DIR}"
  fi
}

# Delivers a report with retries (P9B-7: 5 tries after the first, 2/4/8/16/32 s), else spools it.
#   0  delivered (201 or 200 replay; 202 for status)
#   1  rejected by the API (400/422): kept under rejected/ for a human, never retried
#   75 not delivered (API down, 401/404 token problem, 429, 5xx): spooled
# The response body is written to $3 when given (the drill prints its DRILL-n from it).
deliver() {
  local endpoint="$1" file="$2" out="${3:-/dev/null}" code delay
  code="$(post_once "$endpoint" "$file" "$out")"
  for delay in $BACKUP_REPORT_RETRY_DELAYS; do
    case "$code" in
      2??|400|422) break ;;
      401|403|404) break ;;  # token or listener misconfigured: retrying now will not help
    esac
    log "report to /${endpoint}: HTTP ${code}, retrying in ${delay} s"
    sleep "$delay"
    code="$(post_once "$endpoint" "$file" "$out")"
  done
  case "$code" in
    2??)
      log "report to /${endpoint}: HTTP ${code}"
      return 0
      ;;
    400|422)
      ensure_dirs
      mkdir -p "${BACKUP_SPOOL_DIR}/rejected" 2>/dev/null || true
      cp "$file" "${BACKUP_SPOOL_DIR}/rejected/${endpoint}-$(date -u +%Y%m%dT%H%M%SZ)-$$.json" 2>/dev/null || true
      log "report to /${endpoint} REJECTED (HTTP ${code}); payload kept in ${BACKUP_SPOOL_DIR}/rejected/"
      return 1
      ;;
    000) log "report to /${endpoint}: API unreachable (${BACKUP_REPORT_URL:-BACKUP_REPORT_URL unset})" ;;
    401) log "report to /${endpoint}: HTTP 401, BACKUP_REPORT_TOKEN differs from the API's" ;;
    404) log "report to /${endpoint}: HTTP 404, BACKUP_REPORT_TOKEN empty on the API or wrong URL/listener" ;;
    *) log "report to /${endpoint}: HTTP ${code}" ;;
  esac
  spool "$endpoint" "$file"
  return "$REPORT_SPOOLED"
}

# Sends spooled reports, oldest first, one try each. Stops at the first undeliverable one (API still down).
flush_spool() {
  local f name endpoint code
  [ -d "$BACKUP_SPOOL_DIR" ] || return 0
  for f in "$BACKUP_SPOOL_DIR"/*.json; do
    [ -e "$f" ] || continue
    name="$(basename "$f")"
    endpoint="${name%%-*}"
    case "$endpoint" in runs | drills | status) ;; *) continue ;; esac
    code="$(post_once "$endpoint" "$f")"
    case "$code" in
      2??)
        log "spooled report delivered: ${name} (HTTP ${code})"
        rm -f "$f"
        ;;
      400|422)
        mkdir -p "${BACKUP_SPOOL_DIR}/rejected" 2>/dev/null || true
        mv "$f" "${BACKUP_SPOOL_DIR}/rejected/${name}" 2>/dev/null || rm -f "$f"
        log "spooled report rejected: ${name} (HTTP ${code}), moved to rejected/"
        ;;
      *)
        log "spool not flushed: HTTP ${code} for ${name}"
        return 0
        ;;
    esac
  done
}
