#!/usr/bin/env bash
# Store Plix — DEV/CI ONLY: create the backup bucket on the local S3-compatible server and turn versioning on
# (PHASE-9B-CONTRACT §9.1, compose service `backup-s3-init`). Production buckets are created in the provider console
# of the separate backup account (docs/deployment/BACKUP-RESTORE.md §2).
#
# Uses curl's built-in SigV4 signing; the key and secret reach curl through a config on stdin, never argv.
# Env: PGBACKREST_REPO1_S3_ENDPOINT (http://backup-s3:9000), PGBACKREST_REPO1_S3_BUCKET, PGBACKREST_REPO1_S3_REGION,
#      PGBACKREST_REPO1_S3_KEY, PGBACKREST_REPO1_S3_KEY_SECRET, BACKUP_S3_VERSIONING (default true).
set -euo pipefail

endpoint="${PGBACKREST_REPO1_S3_ENDPOINT:?}"
bucket="${PGBACKREST_REPO1_S3_BUCKET:?}"
region="${PGBACKREST_REPO1_S3_REGION:-us-east-1}"
case "$endpoint" in http://*|https://*) ;; *) endpoint="https://${endpoint}" ;; esac
url="${endpoint%/}/${bucket}"

s3() {
  # s3 <method> <url> [data] → prints the HTTP status
  local method="$1" target="$2" data="${3:-}"
  printf 'user = "%s:%s"\n' "${PGBACKREST_REPO1_S3_KEY:?}" "${PGBACKREST_REPO1_S3_KEY_SECRET:?}" | curl --config - \
    --silent --output /dev/stderr --write-out '%{http_code}' --max-time 20 \
    --aws-sigv4 "aws:amz:${region}:s3" -X "$method" ${data:+--data-binary "$data"} "$target" || true
}

for i in $(seq 1 60); do
  if curl -s -o /dev/null --max-time 3 "${endpoint%/}/healthz"; then
    break
  fi
  [ "$i" -lt 60 ] || { echo "backup-s3-init: ${endpoint} not reachable after 120 s" >&2; exit 1; }
  sleep 2
done

# The S3 gateway can answer before its filer is ready: retry the create for up to 60 s.
code=000
for _ in $(seq 1 30); do
  code="$(s3 PUT "$url")"
  case "$code" in 200|409) break ;; esac
  sleep 2
done
case "$code" in
  200) echo "backup-s3-init: bucket ${bucket} created" ;;
  409) echo "backup-s3-init: bucket ${bucket} already exists" ;;
  *) echo "backup-s3-init: creating bucket ${bucket} failed (HTTP ${code})" >&2; exit 1 ;;
esac

if [ "${BACKUP_S3_VERSIONING:-true}" = "true" ]; then
  body='<VersioningConfiguration xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><Status>Enabled</Status></VersioningConfiguration>'
  code="$(s3 PUT "${url}?versioning" "$body")"
  if [ "$code" = 200 ]; then
    echo "backup-s3-init: versioning enabled on ${bucket}"
  else
    # Dev/CI convenience only; production versioning is a provider-console setting checked in the runbook.
    echo "backup-s3-init: WARNING enabling versioning returned HTTP ${code}" >&2
  fi
fi
