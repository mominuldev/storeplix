#!/usr/bin/env bash
# Unit tests for the backup scripts (no Docker, no database, no network): redaction vectors (S373), what counts as a
# delivered report (lib.sh deliver / flush_spool), and report-status.sh with the repository up, empty and down.
# Run: infrastructure/backup/tests/lib-test.sh   (CI: job backup-restore)
set -uo pipefail

tests_dir="$(cd "$(dirname "$0")" && pwd)"
scripts="$(dirname "$tests_dir")"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
export BACKUP_SPOOL_DIR="${work}/spool" BACKUP_REPORT_RETRY_DELAYS="0 0" BACKUP_REPORTER_NAME=unit
export BACKUP_REPORT_URL=http://127.0.0.1:1/api/v1/internal/backups BACKUP_REPORT_TOKEN=unit-report-token-0123456789
export PGBACKREST_REPO1_S3_KEY=unit-access-key PGBACKREST_REPO1_S3_KEY_SECRET='unit/secret@key+1' \
  PGBACKREST_REPO1_CIPHER_PASS='unit&cipher\pass*1' DRILL_DB_PASSWORD=unit-drill-db-pw DRILL_APP_PASSWORD=unit-drill-app-pw \
  DRILL_SCRATCH_PASSWORD=unit-scratch-pw
unset PGPASSWORD DB_ADMIN_PASSWORD PGBACKREST_STANZA BACKUP_STATE_DIR
# shellcheck source=lib.sh
. "${scripts}/lib.sh"

passed=0 failed=0
ok() { passed=$((passed + 1)); }
bad() { failed=$((failed + 1)); echo "FAILED: $*" >&2; }
check() { if [ "$2" = "$3" ]; then ok; else bad "$1: got '$2', want '$3'"; fi; }

# --- redaction -------------------------------------------------------------------------------------------------
# hidden <secret> <text>: the secret is gone and something was redacted.
hidden() {
  local out
  out="$(redact "$2")"
  if [[ "$out" == *"$1"* ]] || [[ "$out" != *'[redacted]'* ]]; then bad "redact: '$2' → '${out}'"; else ok; fi
}
hidden 's3cr3t' 'redis://:s3cr3t@redis:6379/0'
hidden 's3cr3t' 'postgres://storeplix:s3cr3t@db-1:5432/storeplix'
hidden 'p@ss' 'postgres://u:p@ss/w@rd@db-1:5432/x'
hidden 'w@rd' 'postgres://u:p@ss/w@rd@db-1:5432/x'
hidden 'rd@db' 'postgres://u:p@ss/w@rd@db-1:5432/x'
hidden 'a/b/c' 'connect to redis://:a/b/c@10.0.0.5:6379 failed'
hidden 's3cr3t' 'could not connect: host=db-1 user=postgres password=s3cr3t dbname=storeplix'
hidden 's3cr3t' 'PGPASSWORD=s3cr3t psql -h db-1'
hidden 's3cr3t' 'DB_PASSWORD: s3cr3t'
hidden 's3cr3t' '{"db_password": "s3cr3t", "x": 1}'
hidden 'two words' "password='two words here' sslmode=require"
hidden 'two words' 'password="two words here" sslmode=require'
hidden 'rest' 'password="with \"quote rest" sslmode=require'
hidden 's3cr3t' 'repo1-cipher-pass=s3cr3t'
hidden 's3cr3t' 'repo1-s3-key-secret=s3cr3t'
hidden 's3cr3t' 'passphrase = s3cr3t'
hidden 's3cr3t' 'Authorization: Bearer s3cr3t-token'
hidden 's3cr3t' 'authorization: bearer s3cr3t-token'
hidden 'AKIAABCDEFGHIJKLMNOP' 'key AKIAABCDEFGHIJKLMNOP rejected'
for name in BACKUP_REPORT_TOKEN PGBACKREST_REPO1_S3_KEY PGBACKREST_REPO1_S3_KEY_SECRET PGBACKREST_REPO1_CIPHER_PASS \
  DRILL_DB_PASSWORD DRILL_APP_PASSWORD DRILL_SCRATCH_PASSWORD; do
  hidden "${!name}" "before ${!name} after"
done
# Ordinary messages stay readable.
for text in 'ERROR: [082]: WAL segment 0000000100000000000000A1 was not archived before the 60000ms timeout' \
  'GET http://backup-s3:9000/storeplix-backups-dev/storeplix/backup returned 503' \
  'report to /runs: HTTP 401, BACKUP_REPORT_TOKEN differs from the API'"'"'s' \
  "unable to find backup set with stop time less than '2026-11-29 08:41:00+00'"; do
  check "redact leaves a normal message alone" "$(redact "$text")" "$text"
done

# --- delivery --------------------------------------------------------------------------------------------------
# A curl stand-in: answers $FAKE_CODE with the body in $FAKE_BODY and counts its calls.
mkdir -p "${work}/bin"
cat >"${work}/bin/curl" <<'SH'
#!/usr/bin/env bash
cat >/dev/null
out=/dev/null
while [ $# -gt 0 ]; do case "$1" in --output) out="$2"; shift 2 ;; *) shift ;; esac; done
[ "$FAKE_CODE" = 000 ] || printf '%s' "$FAKE_BODY" >"$out"
echo x >>"$FAKE_CALLS"
printf '%s' "$FAKE_CODE"
SH
chmod +x "${work}/bin/curl"
export PATH="${work}/bin:${PATH}" FAKE_CALLS="${work}/calls" FAKE_CODE FAKE_BODY
echo '{"run_id":"unit:payload-1"}' >"${work}/payload.json"
run_row='{"data":{"id":"01jqa0000000000000000000aa","kind":"full"}}'
drill_row='{"data":{"id":"01jqa0000000000000000000ab","number":7,"result":"passed"}}'
api_error='{"error":{"code":"validation_failed","message":"The given data was invalid."}}'

count() { find "$1" -maxdepth 1 -name '*.json' 2>/dev/null | wc -l | tr -d ' '; }

# outcome <what> <endpoint> <code> <body> <want exit> <want spooled> <want rejected>: deliver, then the same for a
# report that is already in the spool (flush_spool must keep exactly what deliver would not accept).
outcome() {
  local what="$1" endpoint="$2" code="$3" body="$4" want="$5" spooled="$6" rejected="$7" rc=0
  FAKE_CODE="$code" FAKE_BODY="$body"
  rm -rf "$BACKUP_SPOOL_DIR"
  deliver "$endpoint" "${work}/payload.json" "${work}/response" 2>>"${work}/log" || rc=$?
  check "deliver ${endpoint} ${code} ${what}: exit" "$rc" "$want"
  check "deliver ${endpoint} ${code} ${what}: spooled" "$(count "$BACKUP_SPOOL_DIR")" "$spooled"
  check "deliver ${endpoint} ${code} ${what}: rejected" "$(count "${BACKUP_SPOOL_DIR}/rejected")" "$rejected"
  if [ "$spooled" = 1 ]; then
    check "deliver ${endpoint} ${code} ${what}: payload intact" "$(cat "$BACKUP_SPOOL_DIR"/*.json)" "$(cat "${work}/payload.json")"
  fi
  rm -rf "$BACKUP_SPOOL_DIR"
  spool "$endpoint" "${work}/payload.json" 2>>"${work}/log"
  flush_spool 2>>"${work}/log"
  check "flush ${endpoint} ${code} ${what}: still spooled" "$(count "$BACKUP_SPOOL_DIR")" "$spooled"
  check "flush ${endpoint} ${code} ${what}: rejected" "$(count "${BACKUP_SPOOL_DIR}/rejected")" "$rejected"
}
outcome 'stored' runs 201 "$run_row" 0 0 0
outcome 'replay' runs 200 "$run_row" 0 0 0
outcome 'stored' drills 201 "$drill_row" 0 0 0
outcome 'replay' drills 200 "$drill_row" 0 0 0
outcome 'accepted' status 202 '' 0 0 0
outcome 'PHP error page with 200' runs 200 '<br />Fatal error: Uncaught Error' 75 1 0
outcome 'proxy page with 201' runs 201 '<html>ok</html>' 75 1 0
outcome 'empty 201' runs 201 '' 75 1 0
outcome 'other JSON' runs 200 '{"data":{"status":"ok"}}' 75 1 0
outcome 'wrong 2xx' runs 202 "$run_row" 75 1 0
outcome 'wrong 2xx' runs 204 '' 75 1 0
outcome 'row without a number' drills 201 "$run_row" 75 1 0
outcome 'row without a result' drills 201 '{"data":{"id":"01jqa0000000000000000000ab","number":7}}' 75 1 0
outcome 'wrong 2xx' drills 202 "$drill_row" 75 1 0
outcome 'PHP error page with 200' status 200 'Fatal error' 75 1 0
outcome 'wrong 2xx' status 204 '' 75 1 0
outcome 'redirect' status 302 '' 75 1 0
outcome 'bad token' runs 401 '{"error":{"code":"unauthenticated","message":"Unauthenticated."}}' 75 1 0
outcome 'down' runs 000 '' 75 1 0
outcome 'server error' runs 500 '' 75 1 0
outcome 'rate limited' status 429 '' 75 1 0
outcome 'validation' runs 422 "$api_error" 1 0 1
outcome 'a 400 that is not from the API' runs 400 '<html>400 Bad Request</html>' 75 1 0

# 5 retries by default (P9B-7), here 2; a wrong 2xx is not retried in the same run.
: >"$FAKE_CALLS"
FAKE_CODE=503 FAKE_BODY=''
deliver runs "${work}/payload.json" 2>/dev/null
check "retries on 503" "$(wc -l <"$FAKE_CALLS" | tr -d ' ')" 3
: >"$FAKE_CALLS"
FAKE_CODE=200 FAKE_BODY='nope'
deliver runs "${work}/payload.json" 2>/dev/null
check "no retry on a wrong 200" "$(wc -l <"$FAKE_CALLS" | tr -d ' ')" 1

# --- report-run.sh: numbers are JSON integers (S7), times the API would refuse are never sent (A4) ---------------
FAKE_CODE=201 FAKE_BODY="$run_row"
rm -rf "$BACKUP_SPOOL_DIR"
run_args=(--kind expire --status succeeded --finished 2026-11-29T08:00:00Z --tool-version 2.60.0)
"${scripts}/report-run.sh" "${run_args[@]}" --started 2026-11-29T07:59:00Z --size -9007199254740991 2>>"${work}/log"
check "report-run: size is a JSON integer" "$(grep -c '"size_bytes": -9007199254740991,' "${BACKUP_SPOOL_DIR}/last/last-run-expire.json")" 1
"${scripts}/report-run.sh" "${run_args[@]}" --started 2026-11-22T08:00:00Z 2>>"${work}/log"
check "report-run: exactly 7 days is sent" "$?" 0
for started in 2026-11-22T07:59:59Z 2026-11-29T08:00:01Z '2026-11-29 08:00' yesterday; do
  : >"$FAKE_CALLS"
  "${scripts}/report-run.sh" "${run_args[@]}" --started "$started" 2>>"${work}/log"
  check "report-run: started ${started}: exit" "$?" 2
  check "report-run: started ${started}: nothing sent" "$(wc -l <"$FAKE_CALLS" | tr -d ' ')" 0
done

# --- report-status.sh ------------------------------------------------------------------------------------------
cat >"${work}/bin/pgbackrest" <<'SH'
#!/usr/bin/env bash
case " $* " in
  *" info "*) printf '%s' "$FAKE_INFO"; exit "${FAKE_INFO_EXIT:-0}" ;;
  *" repo-ls "*) printf '%s' "$FAKE_LS"; exit "${FAKE_LS_EXIT:-0}" ;;
esac
SH
cat >"${work}/bin/psql" <<'SH'
#!/usr/bin/env bash
[ -n "$FAKE_ARCHIVER" ] || { echo 'psql: error: connection refused' >&2; exit 2; }
printf '%b\n' "$FAKE_ARCHIVER"
SH
chmod +x "${work}/bin/pgbackrest" "${work}/bin/psql"
export FAKE_INFO FAKE_INFO_EXIT=0 FAKE_LS FAKE_LS_EXIT=0 FAKE_ARCHIVER
seg=0000000100000000000000A1 newest=0000000100000000000000A3
archiver() { printf '2026-11-29T08:00:00Z\\x1f%s\\x1f2\\x1f2026-11-29T07:00:00Z\\x1f%s\\x1fon' "$1" "$2"; }
info() { # info <code> <message> <backups>
  printf '[{"name":"storeplix","cipher":"aes-256-cbc","status":{"code":%s,"message":"%s"},"repo":[{"key":1,"cipher":"aes-256-cbc","status":{"code":%s,"message":"%s"}}],"archive":[{"id":"16-1","min":"%s","max":"%s"}],"backup":%s}]' \
    "$1" "$2" "$1" "$2" "$seg" "$newest" "$3"
}
one_full='[{"label":"20261129-010203F","type":"full","timestamp":{"start":1796000000,"stop":1796000060},"info":{"repository":{"delta":1234}}}]'
status_print() { "${scripts}/report-status.sh" --print 2>>"${work}/log"; }
field() { status_print | jq -c "$1"; }

FAKE_INFO="$(info 0 ok "$one_full")" FAKE_LS='{"archive.info":{"type":"file","size":10},"16-1":{"type":"path"},"16-1/x":{"type":"file","size":90}}'
FAKE_ARCHIVER="$(archiver "$seg" "$seg")"
check "status: repository numbers" "$(field '[.repository.size_bytes,.repository.full_count,.repository.wal_size_bytes,.repository.encrypted]')" '[1234,1,100,true]'
check "status: a plain segment is reported as it is" "$(field '[.archiver.last_archived_wal,.archiver.last_failed_wal]')" "[\"${seg}\",\"${seg}\"]"
for name in "${seg}.00000028.backup" 00000002.history "${seg}.partial"; do
  FAKE_ARCHIVER="$(archiver "$name" "$name")"
  check "status: last archived ${name} → newest segment in the repository, failed → null" \
    "$(field '[.archiver.last_archived_wal,.archiver.last_failed_wal]')" "[\"${newest}\",null]"
done
FAKE_ARCHIVER="$(archiver "$seg" "$seg")"
check "status: every number is a JSON integer" "$(status_print | jq -c '[.repository.size_bytes, .repository.full_count,
  .repository.differential_count, .repository.wal_size_bytes, .archiver.failed_count] | all(type == "number" and floor == .)')" true
FAKE_ARCHIVER="$(archiver '' '')"
check "status: nothing archived yet → null" "$(field '[.archiver.last_archived_wal,.archiver.last_failed_wal]')" '[null,null]'
FAKE_ARCHIVER=''
check "status: database not readable → archiver null" "$(field '.archiver')" null

FAKE_ARCHIVER="$(archiver "$seg" '')"
FAKE_INFO="$(info 2 'no valid backups' '[]')" FAKE_LS='{}'
check "status: an empty stanza is a real 0" "$(field '[.repository.size_bytes,.repository.full_count,.repository.encrypted]')" '[0,0,true]'

# none <what>: exit 69, nothing printed, nothing sent or spooled.
none() {
  local rc=0 out
  out="$(status_print)" || rc=$?
  check "status: ${1}: exit" "$rc" 69
  check "status: ${1}: no snapshot" "$out" ''
  : >"$FAKE_CALLS"
  rm -rf "$BACKUP_SPOOL_DIR"
  rc=0
  "${scripts}/report-status.sh" 2>>"${work}/log" || rc=$?
  check "status: ${1}: exit (send)" "$rc" 69
  check "status: ${1}: nothing sent" "$(wc -l <"$FAKE_CALLS" | tr -d ' ')" 0
  check "status: ${1}: nothing spooled" "$(count "$BACKUP_SPOOL_DIR")" 0
}
FAKE_INFO="$(info 99 '[HostConnectError] unable to connect' '[]')"
none 'repository down (info exits 0 with code 99)'
FAKE_INFO="$(info 1 'missing stanza path' '[]')"
none 'stanza missing'
FAKE_INFO='[]'
none 'empty info'
FAKE_INFO='' FAKE_INFO_EXIT=103
none 'info failed'
FAKE_INFO="$(info 0 ok "$one_full")" FAKE_INFO_EXIT=0 FAKE_LS_EXIT=49
none 'WAL listing failed'

echo "lib-test: ${passed} passed, ${failed} failed"
if grep -F -e "$BACKUP_REPORT_TOKEN" -e "$PGBACKREST_REPO1_S3_KEY_SECRET" "${work}/log" >/dev/null; then
  echo "FAILED: a secret is in the script output" >&2
  exit 1
fi
[ "$failed" -eq 0 ]
