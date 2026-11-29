#!/usr/bin/env bash
# Store Plix — render pgbackrest.conf.tmpl from the environment (PHASE-9B-CONTRACT §3.1).
#
#   render-pgbackrest-conf.sh [template] [output]
#   defaults: /etc/pgbackrest/pgbackrest.conf.tmpl → /etc/pgbackrest/pgbackrest.conf
#
# Replaces ${NAME} with the value of NAME. A line whose variables are all empty is dropped (optional settings such as
# repo1-storage-ca-file). Only the variables below are expanded, so a secret can never be written into the file.
set -euo pipefail

tmpl="${1:-/etc/pgbackrest/pgbackrest.conf.tmpl}"
out="${2:-/etc/pgbackrest/pgbackrest.conf}"

: "${PGBACKREST_STANZA:=storeplix}"
: "${PGBACKREST_REPO1_S3_URI_STYLE:=host}"
: "${PGDATA:=/var/lib/postgresql/data}"
allowed=(PGBACKREST_REPO1_S3_BUCKET PGBACKREST_REPO1_S3_ENDPOINT PGBACKREST_REPO1_S3_REGION PGBACKREST_REPO1_S3_URI_STYLE
  PGBACKREST_REPO1_STORAGE_CA_FILE PGBACKREST_STANZA PGBACKREST_PG1_USER PGDATA)

tmp="$(mktemp)"
trap 'rm -f "$tmp"' EXIT
while IFS= read -r line || [ -n "$line" ]; do
  if [[ "$line" == \#* ]]; then
    printf '%s\n' "$line" >>"$tmp"
    continue
  fi
  # shellcheck disable=SC2016  # a literal "${" is what we look for
  if [[ "$line" == *'${'* ]]; then
    rendered="$line"
    had_value=0
    for name in "${allowed[@]}"; do
      if [[ "$rendered" == *"\${${name}}"* ]]; then
        value="${!name:-}"
        [ -z "$value" ] || had_value=1
        rendered="${rendered//"\${${name}}"/$value}"
      fi
    done
    # shellcheck disable=SC2016
    if [[ "$rendered" == *'${'* ]]; then
      echo "render-pgbackrest-conf: unknown variable in: ${line}" >&2
      exit 1
    fi
    [ "$had_value" -eq 1 ] || continue
    printf '%s\n' "$rendered" >>"$tmp"
  else
    printf '%s\n' "$line" >>"$tmp"
  fi
done <"$tmpl"

for required in PGBACKREST_REPO1_S3_BUCKET PGBACKREST_REPO1_S3_ENDPOINT PGBACKREST_REPO1_S3_REGION; do
  if [ -z "${!required:-}" ]; then
    echo "render-pgbackrest-conf: WARNING ${required} is empty; pgBackRest cannot reach the repository" >&2
  fi
done

mkdir -p "$(dirname "$out")"
install -m 0644 "$tmp" "$out"
