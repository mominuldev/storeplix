#!/bin/sh
# PHASE-9C §5.2 correctness check after a load run. Read-only; refuses anything but the isolated load database.
#
#   check.sh RUN_ID EXPECTED_ORDERS EXPECTED_UNITS
#
# Connection from the standard libpq variables: PGHOST, PGPORT, PGDATABASE, PGUSER, and the password from PGPASSWORD,
# PGPASSFILE or ~/.pgpass. Never put the password on the command line. Use the admin role (BYPASSRLS, DML only):
# with forced RLS any other role sees no rows. The three numbers come from the k6 summary (last stdout lines or
# tests/load/results/<script>-<run>.json). Exit 0 = every check passed.
set -eu

usage() { echo "usage: $0 RUN_ID EXPECTED_ORDERS EXPECTED_UNITS" >&2; exit 2; }
[ "$#" -eq 3 ] || usage
run_id=$1 orders=$2 units=$3

printf '%s' "$run_id" | grep -Eq '^[a-z0-9]{6,40}$' || { echo "RUN_ID must be [a-z0-9]{6,40}" >&2; exit 2; }
printf '%s' "$orders" | grep -Eq '^[0-9]{1,9}$' || { echo "EXPECTED_ORDERS must be a whole number" >&2; exit 2; }
printf '%s' "$units" | grep -Eq '^[0-9]{1,9}$' || { echo "EXPECTED_UNITS must be a whole number" >&2; exit 2; }

db=${PGDATABASE:-}
host=${PGHOST:-}
case "$db" in
  *_load) ;;
  *) echo "REFUSED: PGDATABASE must be the isolated load database (a name ending in _load)" >&2; exit 3 ;;
esac
# Same rule as the k6 target guard: local names and compose service names only (no dots except *.localhost).
case "$host" in
  localhost | 127.0.0.1 | *.localhost) ;;
  *.* | *:* | '') echo "REFUSED: PGHOST must be localhost or a compose service name" >&2; exit 3 ;;
  *) ;;
esac
case "$host" in *storeplix.com*) echo "REFUSED: never a storeplix.com host" >&2; exit 3 ;; esac

dir=$(cd "$(dirname "$0")" && pwd)
# Read-only twice: for the whole session and per transaction in check.sql. Ours come last, so a caller's PGOPTIONS
# can't switch it off.
PGOPTIONS="${PGOPTIONS:-} -c default_transaction_read_only=on -c statement_timeout=120s" \
  exec psql -X -q -v ON_ERROR_STOP=1 -v run_id="$run_id" -v expected_orders="$orders" -v expected_units="$units" \
  -f "$dir/check.sql"
