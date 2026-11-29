#!/usr/bin/env bash
# Store Plix — timed restore drill (PHASE-9B-CONTRACT §8.1, P9B-14, P9B-15; runbook docs/deployment/BACKUP-RESTORE.md §5).
#
#   restore-drill.sh --run-by "<name>" [--target <YYYY-MM-DDTHH:MM:SSZ | latest-30m>] [--docker] [--keep]
#                    [--set <backup label>] [--target-timeline <current | latest | N | 0xN>] [--compare]
#                    [--notes "<text>"] [--no-report]
#   restore-drill.sh --managed --run-by "<name>" --target <time> --clone-seconds <n> [--clone-label <id>] ...
#
# Stages (each timed; total = wall clock from start to report, incl. provisioning and teardown):
#   restore     pgbackrest restore --type=time --target=<T> --target-action=promote --archive-mode=off --delta
#               into an EMPTY scratch data directory (a container with --docker, else $DRILL_PGDATA on this host)
#   wal_replay  replay the WAL to the target and promote, in a server that listens on NO network address and is the
#               only one that gets the repository credentials; give the scratch login roles a random password, stop that
#               server cleanly, then start the scratch server for verification (no repository credentials)
#   verify      boot the release (DRILL_API_IMAGE, or DRILL_API_PATH = a checkout) against scratch and request
#               /api/v1/health/ready (check api_boots), then `php artisan backups:verify-restore` (ten checks)
# then tears the scratch down (unless --keep) and POSTs the drill to $BACKUP_REPORT_URL/drills, even on failure
# (result failed, stages reached). The API adds `within_rto`. Prints DRILL-n with the result THE API STORED: it fails a
# drill that misses the RTO or a mandatory check, and this script prints and exits with that result.
#
# The scratch instance never archives (archive_mode=off is forced by the restore) and is never the production server.
# It holds a full copy of production, so it is closed to everything but this drill (tests/drill-probe.sh):
#   - with --docker the verification server and the API run on a network created for this drill and removed with it;
#     the repository network ($DRILL_DOCKER_NETWORK) is joined only by the restore and replay containers;
#   - every TCP login needs the random password of this run (SCRAM; drill_pg_hba.conf). It is never on a command line;
#     --keep writes it to a 0600 file whose path is printed. Only the Unix socket is open without a password: inside the
#     container, or in a 0700 directory in host mode;
#   - the API gets the scratch address and that password and no production credentials (except DB_ADMIN_* with --compare).
# In host mode the scratch server runs as the user who runs this script, so a superuser login could read that user's
# files: keep the drill host single-purpose, or use --docker.
#
# Environment (set -a; . /etc/storeplix/backup.env; set +a — or DRILL_ENV_FILE=<file>):
#   PGBACKREST_REPO1_S3_* / PGBACKREST_REPO1_CIPHER_PASS   repository (a read-only key is enough)
#   BACKUP_REPORT_URL, BACKUP_REPORT_TOKEN                internal report endpoint (nginx :8001 of an app VM)
#   DRILL_API_IMAGE   release image, e.g. registry.example/storeplix-api:<sha>   (or)
#   DRILL_API_PATH    path to apps/api of a checkout with vendor/ installed (CI and local dev)
#   DRILL_IMAGE       postgres-backup image for --docker (default storeplix-postgres-backup:dev)
#   DRILL_DOCKER_NETWORK  existing network to reach a repository that runs in Docker (lab, CI). Unset (production): the
#                     drill's own network, which reaches a public or private S3 endpoint. Never guessed.
#   DRILL_DB_NAME (storeplix) · DRILL_SCRATCH_PORT (5434) · DRILL_API_PORT (18090) · DRILL_REPLAY_TIMEOUT (2700 s)
#   DRILL_PGDATA (host mode, default /var/lib/storeplix-drill/data) · DRILL_PG_BIN (host mode, dir with pg_ctl)
#   DRILL_HBA_FILE (host mode, default /etc/storeplix/drill_pg_hba.conf, copy of infrastructure/backup/drill_pg_hba.conf)
#   DRILL_KEEP_DIR    --keep: parent directory of <drill id>/restore.env (default ~/.storeplix-drill)
#   DRILL_VERIFY_USER (default: the scratch's first superuser) · DRILL_RELEASE (default: image tag)
#   DRILL_API_ENV_FILE  extra KEY=value lines for the API container (e.g. read-only media storage settings)
#   DRILL_APP_ENV       APP_ENV of the drill API (default production for an image, `drill` for a checkout whose
#                       .env enables dev fakes that production refuses)
#   Managed mode: DRILL_DB_HOST, DRILL_DB_PORT, DRILL_DB_USERNAME, DRILL_DB_PASSWORD (verify role on the clone) and
#                 DRILL_APP_USERNAME, DRILL_APP_PASSWORD (app role on the clone, for api_boots)
#
# Passed = every mandatory check present and passed: the ten of backups:verify-restore except
# media_references_resolve (omitted without storage credentials; must pass when present), and api_boots.
#
# Exit: 0 passed (the stored result) and reported · 1 drill failed · 2 usage/config error · 75 passed but the report was spooled.
set -euo pipefail

here="$(dirname "$(readlink -f "$0")")"
# shellcheck source=lib.sh
. "${here}/lib.sh"

usage() { sed -n '2,7p' "$0" >&2; exit 2; }

# ---------------------------------------------------------------------------------------------------------------
# Arguments
# ---------------------------------------------------------------------------------------------------------------
target="latest-30m" run_by="" docker_mode=0 keep=0 managed=0 compare=0 notes_in="" set_label="" no_report=0
clone_seconds="" clone_label="" target_timeline=""
while [ $# -gt 0 ]; do
  case "$1" in
    --target) target="${2:-}"; shift 2 ;;
    --run-by) run_by="${2:-}"; shift 2 ;;
    --docker) docker_mode=1; shift ;;
    --keep) keep=1; shift ;;
    --managed) managed=1; shift ;;
    --compare) compare=1; shift ;;
    --notes) notes_in="${2:-}"; shift 2 ;;
    --set) set_label="${2:-}"; shift 2 ;;
    --target-timeline) target_timeline="${2:-}"; [ -n "$target_timeline" ] || usage; shift 2 ;;
    --clone-seconds) clone_seconds="${2:-}"; shift 2 ;;
    --clone-label) clone_label="${2:-}"; shift 2 ;;
    --no-report) no_report=1; shift ;;
    -h|--help) usage ;;
    *) echo "unknown argument: $1" >&2; usage ;;
  esac
done

if [ -n "${DRILL_ENV_FILE:-}" ]; then
  [ -r "$DRILL_ENV_FILE" ] || die "DRILL_ENV_FILE ${DRILL_ENV_FILE} is not readable"
  set -a
  # shellcheck disable=SC1090
  . "$DRILL_ENV_FILE"
  set +a
fi

[ -n "$run_by" ] || die "--run-by \"<your name>\" is required"
run_by="${run_by:0:80}"
[ -n "${DRILL_API_IMAGE:-}" ] || [ -n "${DRILL_API_PATH:-}" ] || die "set DRILL_API_IMAGE (release image) or DRILL_API_PATH (apps/api checkout)"
if [ "$managed" -eq 1 ]; then
  [ "$docker_mode" -eq 0 ] || die "--managed and --docker are exclusive"
  [ -n "${DRILL_DB_HOST:-}" ] && [ -n "${DRILL_DB_USERNAME:-}" ] || die "--managed needs DRILL_DB_HOST and DRILL_DB_USERNAME (the clone)"
  [[ "$clone_seconds" =~ ^[0-9]{1,5}$ ]] || die "--managed needs --clone-seconds <seconds the provider clone took>"
  clone_seconds=$((10#$clone_seconds))
fi
[ -z "$set_label" ] || [[ "$set_label" =~ ^[0-9A-Za-z_-]+$ ]] || die "--set must be a pgBackRest backup label"
# The values pgBackRest 2.60 and PostgreSQL 16 both accept: current (the backup's own timeline), latest (the default),
# or a timeline number (decimal, or hexadecimal with 0x as in WAL file names).
[ -z "$target_timeline" ] || [[ "$target_timeline" =~ ^(current|latest|[1-9][0-9]{0,8}|0x[0-9A-Fa-f]{1,8})$ ]] \
  || die "--target-timeline must be current, latest, a timeline number (2) or its hex form (0x2)"
[ -z "$target_timeline" ] || [ "$managed" -eq 0 ] || die "--target-timeline does not apply to --managed"
for tool in jq curl; do command -v "$tool" >/dev/null || die "$tool is required"; done
if [ "$docker_mode" -eq 1 ] || [ -z "${DRILL_API_PATH:-}" ]; then
  command -v docker >/dev/null || die "docker is required (--docker or DRILL_API_IMAGE)"
fi

started_epoch="$(epoch_now)"
started_at="$(iso_from_epoch "$started_epoch")"

# Target time: strict UTC ISO (…Z) or latest-30m (now − 30 min, P9B-14).
if [ "$target" = "latest-30m" ]; then
  target_iso="$(iso_from_epoch $((started_epoch - 1800)))"
elif [[ "$target" =~ ^([0-9]{4}-[0-9]{2}-[0-9]{2})T([0-9]{2}:[0-9]{2}:[0-9]{2})Z$ ]]; then
  target_iso="$target"
  [[ "$target_iso" < "$started_at" ]] || [ "$target_iso" = "$started_at" ] || die "--target must not be in the future (UTC)"
else
  die "--target must be YYYY-MM-DDTHH:MM:SSZ (UTC) or latest-30m"
fi
# pgBackRest / recovery_target_time format: "YYYY-MM-DD HH:MM:SS+00".
pg_target="${target_iso/T/ }"
pg_target="${pg_target%Z}+00"

db="${DRILL_DB_NAME:-storeplix}"
scratch_port="${DRILL_SCRATCH_PORT:-5434}"
api_port="${DRILL_API_PORT:-18090}"
replay_timeout="${DRILL_REPLAY_TIMEOUT:-2700}"
image="${DRILL_IMAGE:-storeplix-postgres-backup:dev}"
drill_id="drill-$(date -u +%Y%m%dT%H%M%SZ)"
prefix="storeplix-$(printf '%s' "$drill_id" | tr '[:upper:]' '[:lower:]')"
vol="${prefix}-pgdata" scratch="${prefix}-pg" replay="${prefix}-replay" api="${prefix}-api" net="${prefix}-net"
repo_net="${DRILL_DOCKER_NETWORK:-$net}" net_created=0
pgdata="${DRILL_PGDATA:-/var/lib/storeplix-drill/data}"
pg_bin="${DRILL_PG_BIN:-}"
work="$(mktemp -d)"
chmod 700 "$work"
# Where the 0600 connection file (and, in host mode, the 0700 socket directory) live: kept only with --keep.
state_dir="$work"
[ "$keep" -eq 0 ] || state_dir="${DRILL_KEEP_DIR:-${HOME:-/tmp}/.storeplix-drill}/${drill_id}"
socket_dir="${state_dir}/socket"
if [ "$managed" -eq 0 ]; then
  (umask 077 && mkdir -p "$socket_dir") || die "cannot create ${state_dir}"
fi
# Password of every scratch login role, for this run only (hex: needs no quoting in SQL or env files).
DRILL_SCRATCH_PASSWORD="$(od -An -N24 -tx1 /dev/urandom | tr -d ' \n')"
[ "${#DRILL_SCRATCH_PASSWORD}" -eq 48 ] || die "could not generate the scratch password"

log "drill ${drill_id}: target ${target_iso} (${pg_target}), run by ${run_by}, timeline ${target_timeline:-default (latest)}, mode $(
  if [ "$managed" -eq 1 ]; then echo managed; elif [ "$docker_mode" -eq 1 ]; then echo docker; else echo host; fi)"

# ---------------------------------------------------------------------------------------------------------------
# Teardown (always, unless --keep)
# ---------------------------------------------------------------------------------------------------------------
torn_down=0 pgdata_ours=0
api_pid=""
teardown() {
  [ "$torn_down" -eq 0 ] || return 0
  torn_down=1
  if [ -n "$api_pid" ]; then kill "$api_pid" 2>/dev/null || true; wait "$api_pid" 2>/dev/null || true; fi
  if [ "$docker_mode" -eq 1 ] || [ -z "${DRILL_API_PATH:-}" ]; then
    docker rm -f "$api" >/dev/null 2>&1 || true
  fi
  if [ "$keep" -eq 1 ]; then
    # The replay server holds the repository credentials: never kept.
    [ "$docker_mode" -eq 0 ] || docker rm -f "$replay" "${scratch}-restore" >/dev/null 2>&1 || true
    if [ "$managed" -eq 1 ]; then
      log "--keep: the clone is left running"
    elif [ "$docker_mode" -eq 1 ]; then
      log "--keep: scratch left running: container ${scratch}, network ${net}, volume ${vol}, 127.0.0.1:${scratch_port}"
      [ ! -f "${state_dir}/restore.env" ] || log "--keep: login (0600, contains the password): ${state_dir}/restore.env"
      log "--keep: remove it with: docker rm -f ${scratch}; docker volume rm ${vol}; docker network rm ${net}; rm -r ${state_dir}"
    else
      log "--keep: scratch left running: ${pgdata}, 127.0.0.1:${scratch_port}, socket directory ${socket_dir}"
      [ ! -f "${state_dir}/restore.env" ] || log "--keep: login (0600, contains the password): ${state_dir}/restore.env"
      log "--keep: remove it with: ${pg_bin:+${pg_bin}/}pg_ctl -D ${pgdata} -m immediate stop; then empty ${pgdata} and rm -r ${state_dir}"
    fi
    return 0
  fi
  if [ "$managed" -eq 1 ]; then
    log "managed mode: delete the provider clone by hand now (BACKUP-RESTORE.md §11)"
  elif [ "$docker_mode" -eq 1 ]; then
    docker rm -f "$scratch" "$replay" "${scratch}-restore" >/dev/null 2>&1 || true
    docker volume rm -f "$vol" >/dev/null 2>&1 || true
    [ "$net_created" -eq 0 ] || docker network rm "$net" >/dev/null 2>&1 || true
  elif [ "$pgdata_ours" -eq 1 ]; then
    # Host mode: only a directory this drill found empty and restored into is stopped and emptied.
    if [ -f "${pgdata}/postmaster.pid" ]; then
      "${pg_bin:+${pg_bin}/}pg_ctl" -D "$pgdata" -m immediate -w stop >/dev/null 2>&1 || true
    fi
    find "$pgdata" -mindepth 1 -delete 2>/dev/null || true
  fi
}
# Exit 0 means "passed": only a drill that reached its verdict may return it. Bash can enter this trap with status 0
# after a syntax error (the script was replaced while it ran, e.g. by a git pull).
verdict=""
# shellcheck disable=SC2317,SC2329  # invoked by the EXIT trap
on_exit() {
  local code=$?
  if [ "$code" -eq 0 ] && [ "$verdict" != passed ]; then
    log "the drill ended without a verdict: not passed"
    code=1
  fi
  teardown
  rm -rf "$work"
  exit "$code"
}
trap on_exit EXIT
trap 'log "interrupted"; exit 130' INT TERM

# Pass-through of the repository settings to containers by NAME (values never on a command line).
pass_env=()
while IFS= read -r name; do
  case "$name" in PGBACKREST_*) pass_env+=(-e "$name") ;; esac
done < <(compgen -e)

# ---------------------------------------------------------------------------------------------------------------
# Scratch helpers
# ---------------------------------------------------------------------------------------------------------------
# psql in a scratch server over its Unix socket (no password, see drill_pg_hba.conf); reads SQL from stdin, prints rows
# (-At). $1 = server: the replay server or the verification server (docker mode: the container name).
scratch_psql() {
  local server="$1" role="$2"
  if [ "$docker_mode" -eq 1 ]; then
    docker exec -i -u postgres "$server" psql -X -q -At -v ON_ERROR_STOP=1 -U "$role" -d "$db" -f -
  else
    "${pg_bin:+${pg_bin}/}psql" -X -q -At -v ON_ERROR_STOP=1 -h "$socket_dir" -p "$scratch_port" -U "$role" -d "$db" -f -
  fi
}

# Host mode: start the scratch server on $pgdata, listening on $1 ('' = socket only). Extra settings never hold secrets.
host_start() {
  "${pg_bin:+${pg_bin}/}pg_ctl" -D "$pgdata" -l "${work}/scratch.log" -w -t 60 -o "-p ${scratch_port} \
    -c hba_file=${DRILL_HBA_FILE:-/etc/storeplix/drill_pg_hba.conf} -c listen_addresses='$1' -c archive_mode=off \
    -c unix_socket_directories='${socket_dir}' -c unix_socket_permissions=0700" start >/dev/null
}

# Is the scratch server (container $1, or the host one) still running?
scratch_running() {
  if [ "$docker_mode" -eq 1 ]; then
    [ "$(docker inspect -f '{{.State.Running}}' "$1" 2>/dev/null || echo false)" = true ]
  else
    [ -f "${pgdata}/postmaster.pid" ]
  fi
}

# Copies the scratch server's last log lines to scratch.log (host mode logs there already).
scratch_log() {
  [ "$docker_mode" -eq 0 ] || docker logs --tail 40 "$1" >"${work}/scratch.log" 2>&1 || true
}

restore_log="${work}/restore.log"
stage_restore() {
  if [ "$docker_mode" -eq 1 ]; then
    [ -n "${PGBACKREST_REPO1_S3_BUCKET:-}" ] || { log "PGBACKREST_REPO1_S3_* not set in this shell (source the backup env first)"; return 1; }
    # A network of this drill only (verification, API). The repository network is joined by restore and replay alone.
    docker network create "$net" >/dev/null || return 1
    net_created=1
    docker volume create "$vol" >/dev/null || return 1
    # The image's entrypoint renders /etc/pgbackrest/pgbackrest.conf from the PGBACKREST_* env, then runs bash.
    docker run --rm --name "${scratch}-restore" --network "$repo_net" -v "${vol}:/var/lib/postgresql/data" \
      ${pass_env[@]+"${pass_env[@]}"} -e "DRILL_PGBR_TARGET=${pg_target}" -e "DRILL_PGBR_SET=${set_label}" \
      -e "DRILL_PGBR_TIMELINE=${target_timeline}" "$image" \
      bash -c 'set -euo pipefail
        chown postgres:postgres "$PGDATA" && chmod 700 "$PGDATA"
        opt=(); [ -z "${DRILL_PGBR_SET:-}" ] || opt+=(--set="$DRILL_PGBR_SET")
        [ -z "${DRILL_PGBR_TIMELINE:-}" ] || opt+=(--target-timeline="$DRILL_PGBR_TIMELINE")
        exec su-exec postgres pgbackrest --stanza="${PGBACKREST_STANZA:-storeplix}" --type=time \
          --target="$DRILL_PGBR_TARGET" --target-action=promote --archive-mode=off --delta \
          "${opt[@]}" --log-level-console=info restore' >"$restore_log" 2>&1
  else
    command -v pgbackrest >/dev/null || { log "pgbackrest not found (host mode runs on a drill host with pgBackRest)"; return 1; }
    if [ -d "$pgdata" ] && [ -n "$(ls -A "$pgdata" 2>/dev/null)" ]; then
      log "${pgdata} is not empty: refusing to restore over it"
      return 1
    fi
    mkdir -p "$pgdata" && chmod 700 "$pgdata" || return 1
    pgdata_ours=1
    local opt=()
    [ -z "$set_label" ] || opt+=(--set="$set_label")
    [ -z "$target_timeline" ] || opt+=(--target-timeline="$target_timeline")
    pgbackrest --stanza="$PGBACKREST_STANZA" --pg1-path="$pgdata" --type=time --target="$pg_target" \
      --target-action=promote --archive-mode=off --delta ${opt[@]+"${opt[@]}"} --log-level-console=info \
      restore >"$restore_log" 2>&1
  fi
}

verify_user="" stage_error=""
# Logs why the wal_replay stage failed and keeps it for the report.
stage_failed() {
  stage_error="$*"
  log "$*"
}

stage_replay() {
  local deadline state=""
  # 1. Replay to the target and promote. This server needs the repository credentials (restore_command) and therefore
  #    listens on no address: only its own Unix socket is open.
  if [ "$docker_mode" -eq 1 ]; then
    docker run -d --name "$replay" --network "$repo_net" -v "${vol}:/var/lib/postgresql/data" \
      ${pass_env[@]+"${pass_env[@]}"} "$image" \
      postgres -c hba_file=/etc/storeplix/drill_pg_hba.conf -c listen_addresses='' -c port=5432 -c archive_mode=off \
      -c unix_socket_directories=/var/run/postgresql >/dev/null || return 1
  else
    # A server still replaying may not accept connections within pg_ctl's wait: the loop below decides.
    host_start '' || [ -f "${pgdata}/postmaster.pid" ] || return 1
  fi
  deadline=$(($(epoch_now) + replay_timeout))
  while [ "$(epoch_now)" -lt "$deadline" ]; do
    state="$(printf 'SELECT pg_is_in_recovery();\n' | scratch_psql "$replay" storeplix_owner 2>/dev/null || true)"
    [ "$state" != "f" ] || break
    if ! scratch_running "$replay"; then
      scratch_log "$replay"
      stage_failed "scratch Postgres stopped during recovery"
      return 1
    fi
    sleep 2
  done
  if [ "$state" != "f" ]; then
    scratch_log "$replay"
    stage_failed "recovery did not finish within ${replay_timeout} s"
    return 1
  fi

  # 2. Read what only this server knows, then give the scratch's login roles the password of this run (SCRAM). The
  #    statements go through stdin; statement logging is off in the session, so the password reaches no server log.
  recovered_to="$(printf '%s\n' "SELECT coalesce(to_char(pg_last_xact_replay_timestamp() AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS\"Z\"'), '');" \
    | scratch_psql "$replay" storeplix_owner 2>/dev/null || true)"
  local superuser
  superuser="$(printf 'SELECT rolname FROM pg_roles WHERE rolsuper AND rolcanlogin ORDER BY oid LIMIT 1;\n' \
    | scratch_psql "$replay" storeplix_owner 2>/dev/null || true)"
  [ -n "$superuser" ] || { stage_failed "the restored copy has no superuser that can log in"; return 1; }
  verify_user="${DRILL_VERIFY_USER:-$superuser}"
  if ! scratch_psql "$replay" "$superuser" >/dev/null 2>"${work}/roles.err" <<SQL
SET log_statement = 'none';
SET log_min_duration_statement = -1;
SET log_min_error_statement = 'panic';
SET password_encryption = 'scram-sha-256';
SELECT format('ALTER ROLE %I PASSWORD %L', rolname, '${DRILL_SCRATCH_PASSWORD}')
  FROM pg_roles WHERE rolcanlogin ORDER BY oid
\\gexec
SQL
  then
    stage_failed "could not set the scratch passwords: $(tail -n 1 "${work}/roles.err" 2>/dev/null)"
    return 1
  fi

  # 3. Stop it cleanly, then start the verification server: no repository settings in its environment, on the drill's
  #    own network, password required for every network login.
  if [ "$docker_mode" -eq 1 ]; then
    docker stop -t "${DRILL_STOP_TIMEOUT:-600}" "$replay" >/dev/null || return 1
    if [ "$(docker inspect -f '{{.State.ExitCode}}' "$replay" 2>/dev/null)" != 0 ]; then
      scratch_log "$replay"
      stage_failed "the replay server did not shut down cleanly"
      return 1
    fi
    docker rm "$replay" >/dev/null || return 1
    local ports=()
    if [ "$keep" -eq 1 ] || [ -n "${DRILL_API_PATH:-}" ]; then
      ports=(-p "127.0.0.1:${scratch_port}:5432")
    fi
    docker run -d --name "$scratch" --network "$net" ${ports[@]+"${ports[@]}"} -v "${vol}:/var/lib/postgresql/data" \
      "$image" postgres -c hba_file=/etc/storeplix/drill_pg_hba.conf -c listen_addresses='*' -c port=5432 \
      -c archive_mode=off -c restore_command='' -c unix_socket_directories=/var/run/postgresql >/dev/null || return 1
  else
    "${pg_bin:+${pg_bin}/}pg_ctl" -D "$pgdata" -m fast -w -t "${DRILL_STOP_TIMEOUT:-600}" stop >/dev/null || return 1
    (
      while IFS= read -r name; do
        case "$name" in PGBACKREST_* | BACKUP_* | DB_* | AWS_* | DRILL_*PASSWORD) unset "$name" ;; esac
      done < <(compgen -e)
      host_start 127.0.0.1
    ) || return 1
  fi
  deadline=$(($(epoch_now) + 120))
  while [ "$(epoch_now)" -lt "$deadline" ]; do
    # Over the socket first answers only when the server (not an init phase) accepts connections.
    if [ "$(printf 'SELECT pg_is_in_recovery();\n' | scratch_psql "$scratch" storeplix_owner 2>/dev/null || true)" = "f" ]; then
      write_restore_env
      return 0
    fi
    if ! scratch_running "$scratch"; then break; fi
    sleep 1
  done
  scratch_log "$scratch"
  stage_failed "the verification server did not start"
  return 1
}

# --keep: how to connect to the scratch from a container on its network (0600; used by BACKUP-RESTORE.md §6). From this
# host use 127.0.0.1 and the published port instead of DB_RESTORE_HOST / DB_RESTORE_PORT.
write_restore_env() {
  [ "$keep" -eq 1 ] || return 0
  local host=127.0.0.1 port="$scratch_port"
  if [ "$docker_mode" -eq 1 ]; then host="$scratch" port=5432; fi
  (
    umask 077
    printf '%s\n' "DB_RESTORE_HOST=${host}" "DB_RESTORE_PORT=${port}" "DB_RESTORE_DATABASE=${db}" \
      "DB_RESTORE_USERNAME=${verify_user}" "DB_RESTORE_PASSWORD=${DRILL_SCRATCH_PASSWORD}" \
      "DB_CONNECTION=pgsql" "DB_URL=" "DB_HOST=drill-default-connection.invalid" "DB_PORT=1" \
      "CACHE_STORE=array" "QUEUE_CONNECTION=sync" "SESSION_DRIVER=array" "LOG_CHANNEL=stderr" \
      "APP_KEY=base64:$(head -c 32 /dev/urandom | base64 | tr -d '\n')" >"${state_dir}/restore.env"
  )
}

# ---------------------------------------------------------------------------------------------------------------
# API runner: the release image (docker) or a checkout (DRILL_API_PATH)
# ---------------------------------------------------------------------------------------------------------------
db_host="" db_port=""
api_env=()
build_api_env() {
  local app_user=storeplix_app app_pass="$DRILL_SCRATCH_PASSWORD" owner_pass="$DRILL_SCRATCH_PASSWORD"
  local admin_pass="$DRILL_SCRATCH_PASSWORD"
  if [ "$managed" -eq 1 ]; then
    db_host="$DRILL_DB_HOST" db_port="${DRILL_DB_PORT:-5432}"
    app_user="${DRILL_APP_USERNAME:-storeplix_app}" app_pass="${DRILL_APP_PASSWORD:-}"
    owner_pass="" admin_pass=""
  elif [ -n "${DRILL_API_PATH:-}" ] || [ "$docker_mode" -eq 0 ]; then
    db_host=127.0.0.1 db_port="$scratch_port"
  else
    db_host="$scratch" db_port=5432
  fi
  local app_env=production
  [ -z "${DRILL_API_PATH:-}" ] || app_env=drill
  api_env=(
    "APP_ENV=${DRILL_APP_ENV:-$app_env}" "APP_DEBUG=false" "APP_KEY=base64:$(head -c 32 /dev/urandom | base64 | tr -d '\n')"
    "APP_RELEASE=${release}" "LOG_CHANNEL=stderr" "LOG_LEVEL=warning" "LOG_STACK=single"
    # No URL may override the host, and a checkout's cached config must not replace these settings.
    "APP_CONFIG_CACHE=/tmp/storeplix-drill-no-config-cache.php" "DB_URL=" "DB_OWNER_URL=" "DB_ADMIN_URL="
    "DB_CONNECTION=pgsql" "DB_HOST=${db_host}" "DB_PORT=${db_port}" "DB_DATABASE=${db}"
    "DB_USERNAME=${app_user}" "DB_PASSWORD=${app_pass}"
    "DB_OWNER_USERNAME=storeplix_owner" "DB_OWNER_PASSWORD=${owner_pass}"
    "DB_ADMIN_USERNAME=storeplix_admin" "DB_ADMIN_PASSWORD=${admin_pass}"
    "TENANCY_RLS=true" "CACHE_STORE=array" "QUEUE_CONNECTION=sync" "SESSION_DRIVER=array"
    "DOCUMENTS_DRIVER=html" "BACKUPS_MONITORED=false" "METRICS_TOKEN=" "BACKUP_REPORT_TOKEN="
    "SENTRY_LARAVEL_DSN=" "STOREFRONT_REVALIDATE_URL="
  )
}

# Media disk without storage credentials (release image, no DRILL_API_ENV_FILE): readiness probes a local disk and
# verify-restore omits media_references_resolve (an s3 media disk without a key). With DRILL_API_ENV_FILE (read-only
# storage credentials) or DRILL_API_PATH (a checkout with its own media) the media settings are left alone.
no_storage_credentials() {
  [ -z "${DRILL_API_PATH:-}" ] && [ -z "${DRILL_API_ENV_FILE:-}" ]
}

# KEY=value lines → 0600 env file for `docker run --env-file`.
write_env_file() {
  local file="$1"
  shift
  : >"$file"
  chmod 600 "$file"
  if [ -n "${DRILL_API_ENV_FILE:-}" ] && [ -r "$DRILL_API_ENV_FILE" ]; then
    grep -E '^[A-Z][A-Z0-9_]*=' "$DRILL_API_ENV_FILE" >>"$file" || true
  fi
  printf '%s\n' "$@" >>"$file"
}

# Laravel's built-in-server router. It takes the CURRENT DIRECTORY as the public path (getcwd()), so `php -S` must run
# from public/; from the app root every request dies in a PHP error page that still answers 200.
readonly LARAVEL_ROUTER=../vendor/laravel/framework/src/Illuminate/Foundation/resources/server.php

# Is this body the readiness answer (PHASE-9A §4.2), with the scratch database really checked?
is_ready() {
  jq -e '.data.status == "ready" and ([.data.checks[]? | select(.name == "database") | .status] == ["ok"])' "$1" >/dev/null 2>&1
}

# Names of the readiness checks that did not pass, from a 200 or a 503 body (empty when the body is something else).
failed_ready_checks() {
  jq -r '[(.data.checks // .error.details.checks // [])[] | select(.status == "fail") | .name] | join(", ")' "$1" 2>/dev/null || true
}

api_boots_detail=""
check_api_boots() {
  local code="000" deadline ready=0 body="${work}/ready.json"
  : >"$body"
  deadline=$(($(epoch_now) + 90))
  if [ -n "${DRILL_API_PATH:-}" ]; then
    # Settings are exported inside the subshell, never passed as `env KEY=value` arguments (S373). variables_order: the
    # web server must see LARAVEL_STORAGE_PATH when the caller sets it.
    (
      cd "${DRILL_API_PATH}/public" || exit 1
      export "${api_env[@]}"
      exec php -d variables_order=EGPCS -S "127.0.0.1:${api_port}" "$LARAVEL_ROUTER"
    ) >"${work}/api.log" 2>&1 &
    api_pid=$!
    while [ "$(epoch_now)" -lt "$deadline" ]; do
      code="$(curl -s -o "$body" -w '%{http_code}' --max-time 10 "http://127.0.0.1:${api_port}/api/v1/health/ready" || true)"
      if [ "$code" = "200" ] && is_ready "$body"; then
        ready=1
        break
      fi
      kill -0 "$api_pid" 2>/dev/null || break
      sleep 2
    done
    kill "$api_pid" 2>/dev/null || true
    wait "$api_pid" 2>/dev/null || true
    api_pid=""
  else
    local net_args=(--network "$net")
    [ "$docker_mode" -eq 1 ] || net_args=(--network host)
    local boot_env=("${api_env[@]}")
    if no_storage_credentials; then boot_env+=("MEDIA_DISK=local"); fi
    write_env_file "${work}/api.env" "${boot_env[@]}"
    # php -S directly (not `artisan serve`, which drops non-allowlisted env vars from its worker processes).
    # shellcheck disable=SC2016  # expanded by the container's shell
    docker run -d --name "$api" "${net_args[@]}" --env-file "${work}/api.env" "$DRILL_API_IMAGE" \
      sh -c 'cd public && exec php -S "$1" "$2"' sh "0.0.0.0:${api_port}" "$LARAVEL_ROUTER" \
      >/dev/null || { api_boots_detail="API container did not start"; return 1; }
    while [ "$(epoch_now)" -lt "$deadline" ]; do
      # First line: the HTTP status; the rest: the body.
      docker exec "$api" php -r '
        $c = stream_context_create(["http" => ["ignore_errors" => true, "timeout" => 10]]);
        $b = @file_get_contents("http://127.0.0.1:'"$api_port"'/api/v1/health/ready", false, $c);
        echo isset($http_response_header[0]) ? explode(" ", $http_response_header[0])[1] : "000", "\n", $b;' \
        >"${body}.raw" 2>/dev/null || echo 000 >"${body}.raw"
      code="$(head -n 1 "${body}.raw")"
      tail -n +2 "${body}.raw" >"$body"
      if [ "$code" = "200" ] && is_ready "$body"; then
        ready=1
        break
      fi
      [ "$(docker inspect -f '{{.State.Running}}' "$api" 2>/dev/null)" = true ] || break
      sleep 2
    done
    docker logs --tail 30 "$api" >"${work}/api.log" 2>&1 || true
    docker rm -f "$api" >/dev/null 2>&1 || true
  fi
  if [ "$ready" -eq 1 ]; then
    api_boots_detail="GET /api/v1/health/ready returned 200 ready (database ok)"
    return 0
  fi
  local failed
  failed="$(failed_ready_checks "$body")"
  if [ -n "$failed" ]; then
    api_boots_detail="GET /api/v1/health/ready returned ${code}, failed checks: ${failed}"
  elif [ "$code" = "200" ]; then
    api_boots_detail="GET /api/v1/health/ready returned 200 without the readiness JSON"
  else
    api_boots_detail="GET /api/v1/health/ready returned ${code}"
  fi
  return 1
}

verify_out="${work}/verify.json"
run_verify() {
  local user="$1" password="$DRILL_SCRATCH_PASSWORD" args env_list
  [ "$managed" -eq 0 ] || password="${DRILL_DB_PASSWORD:-}"
  args=(artisan backups:verify-restore --connection=pgsql_restore "--target=${target_iso}" --json)
  env_list=("${api_env[@]}"
    "DB_RESTORE_HOST=${db_host}" "DB_RESTORE_PORT=${db_port}" "DB_RESTORE_DATABASE=${db}"
    "DB_RESTORE_USERNAME=${user}" "DB_RESTORE_PASSWORD=${password}"
    # The default connection must never resolve to the scratch (the command refuses) nor to production.
    "DB_HOST=drill-default-connection.invalid" "DB_PORT=1")
  if no_storage_credentials; then env_list+=("MEDIA_DISK=s3" "AWS_ACCESS_KEY_ID=" "AWS_SECRET_ACCESS_KEY="); fi
  if [ "$compare" -eq 1 ]; then
    # Counts only, from an app VM: the production platform role, read from this shell's env by name.
    [ -n "${DB_ADMIN_PASSWORD:-}" ] || { log "--compare needs DB_HOST, DB_DATABASE, DB_ADMIN_USERNAME, DB_ADMIN_PASSWORD"; return 1; }
    args+=(--compare-connection=pgsql_admin)
  fi
  if [ -n "${DRILL_API_PATH:-}" ]; then
    if [ "$compare" -eq 1 ]; then
      # pgsql_admin uses DB_HOST/DB_PORT: keep the operator's values for them.
      env_list+=("DB_HOST=${DB_HOST:-}" "DB_PORT=${DB_PORT:-5432}" "DB_DATABASE=${DB_DATABASE:-$db}"
        "DB_ADMIN_USERNAME=${DB_ADMIN_USERNAME:-storeplix_admin}" "DB_ADMIN_PASSWORD=${DB_ADMIN_PASSWORD}")
    fi
    (
      cd "$DRILL_API_PATH" || exit 1
      export "${env_list[@]}"
      exec php "${args[@]}"
    ) >"$verify_out" 2>"${work}/verify.err"
  else
    local net_args=(--network "$net")
    [ "$docker_mode" -eq 1 ] || net_args=(--network host)
    write_env_file "${work}/verify.env" "${env_list[@]}"
    if [ "$compare" -eq 1 ]; then
      # Appended last so they win; values come from this shell and go only into the 0600 file.
      printf '%s\n' "DB_HOST=${DB_HOST:-}" "DB_PORT=${DB_PORT:-5432}" "DB_DATABASE=${DB_DATABASE:-$db}" \
        "DB_ADMIN_USERNAME=${DB_ADMIN_USERNAME:-storeplix_admin}" "DB_ADMIN_PASSWORD=${DB_ADMIN_PASSWORD}" >>"${work}/verify.env"
    fi
    docker run --rm "${net_args[@]}" --env-file "${work}/verify.env" "$DRILL_API_IMAGE" \
      php "${args[@]}" >"$verify_out" 2>"${work}/verify.err"
  fi
}

# ---------------------------------------------------------------------------------------------------------------
# Run the stages
# ---------------------------------------------------------------------------------------------------------------
release="${DRILL_RELEASE:-}"
if [ -z "$release" ] && [ -n "${DRILL_API_IMAGE:-}" ]; then
  release="${DRILL_API_IMAGE##*:}"
  [ "$release" != "$DRILL_API_IMAGE" ] || release=""
fi
if [ -z "$release" ] && [ -n "${DRILL_API_PATH:-}" ]; then
  release="$(git -C "$DRILL_API_PATH" rev-parse --short HEAD 2>/dev/null || true)"
fi
release="${release:0:64}"

reached="provisioning" failure_note=""
restore_seconds="" replay_seconds="" verify_seconds="" restored_from="" recovered_to=""
restore_ok=0 replay_ok=0 verify_ok=0 api_ok=0

if [ "$managed" -eq 1 ]; then
  restore_seconds="$clone_seconds"
  restored_from="${clone_label:0:64}"
  restore_ok=1 replay_ok=1
  reached="verify"
else
  reached="restore"
  t0="$(epoch_now)"
  if stage_restore; then
    restore_ok=1
  else
    failure_note="restore failed: $(last_error_line "$restore_log")"
  fi
  restore_seconds=$(($(epoch_now) - t0))
  restored_from="$(grep -oE 'restore backup set [0-9A-Za-z_-]+' "$restore_log" 2>/dev/null | tail -n 1 | awk '{print $4}' || true)"
  log "stage restore: $([ "$restore_ok" -eq 1 ] && echo ok || echo FAILED) in ${restore_seconds} s (backup set ${restored_from:-?})"

  if [ "$restore_ok" -eq 1 ]; then
    reached="wal_replay"
    t0="$(epoch_now)"
    if stage_replay; then
      replay_ok=1
    else
      failure_note="$(last_error_line "${work}/scratch.log")"
      failure_note="WAL replay failed: ${stage_error}${stage_error:+${failure_note:+ · }}${failure_note}"
    fi
    replay_seconds=$(($(epoch_now) - t0))
    log "stage wal_replay: $([ "$replay_ok" -eq 1 ] && echo ok || echo FAILED) in ${replay_seconds} s"
  fi
fi

checks_file="${work}/checks.json"
echo '[]' >"$checks_file"
if [ "$replay_ok" -eq 1 ]; then
  reached="verify"
  [ "$managed" -eq 0 ] || verify_user="${DRILL_VERIFY_USER:-$DRILL_DB_USERNAME}"
  t0="$(epoch_now)"
  build_api_env
  if check_api_boots; then
    api_ok=1
  else
    failure_note="api_boots: ${api_boots_detail}"
  fi
  log "check api_boots: $([ "$api_ok" -eq 1 ] && echo passed || echo FAILED) (${api_boots_detail})"
  if run_verify "${verify_user:-storeplix_owner}"; then verify_ok=1; fi
  verify_seconds=$(($(epoch_now) - t0))

  # verify-restore prints {checks: [...]} or a bare array; keep known keys only (the API rejects others).
  if jq -e . "$verify_out" >/dev/null 2>&1; then
    jq '(if type == "array" then . elif (.checks? | type) == "array" then .checks elif (.data.checks? | type) == "array" then .data.checks else [] end)
        | map(select(.key | IN("migrations_current", "rls_enabled", "roles_present", "row_counts_sane",
                               "latest_row_before_target", "tenant_reads_isolated", "foreign_keys_valid",
                               "sequences_ahead", "extensions_present", "media_references_resolve"))
              | {key, passed: (.passed == true), detail: ((.detail // null) | if . == null then null else tostring | .[0:200] end)})
        | unique_by(.key)' "$verify_out" >"$checks_file" 2>/dev/null || echo '[]' >"$checks_file"
  else
    failure_note="${failure_note:+${failure_note}; }verify-restore printed no JSON: $(redact "$(tail -n 1 "${work}/verify.err" 2>/dev/null)")"
  fi
  if [ "$verify_ok" -ne 1 ] && [ -z "$failure_note" ]; then
    failure_note="verify-restore reported failed checks"
  fi
  log "stage verify: $(jq '[.[] | select(.passed)] | length' "$checks_file")/$(jq length "$checks_file") checks passed, in ${verify_seconds} s"
  jq --arg passed "$api_ok" --arg detail "$api_boots_detail" \
    '. + [{key: "api_boots", passed: ($passed == "1"), detail: $detail}]' "$checks_file" >"${checks_file}.tmp" \
    && mv "${checks_file}.tmp" "$checks_file"
fi

# Every check the API requires for a passed drill (media_references_resolve is optional, within_rto is the API's own).
missing_checks="$(jq -r '["migrations_current", "rls_enabled", "roles_present", "row_counts_sane",
    "latest_row_before_target", "tenant_reads_isolated", "foreign_keys_valid", "sequences_ahead", "extensions_present",
    "api_boots"] - [.[].key] | join(", ")' "$checks_file" 2>/dev/null || echo unknown)"
if [ "$replay_ok" -eq 1 ] && [ -n "$missing_checks" ]; then
  failure_note="${failure_note:+${failure_note}; }checks missing: ${missing_checks}"
fi

result=failed
if [ "$restore_ok" -eq 1 ] && [ "$replay_ok" -eq 1 ] && [ "$api_ok" -eq 1 ] && [ "$verify_ok" -eq 1 ] \
  && [ "$(jq '[.[] | select(.passed | not)] | length' "$checks_file")" -eq 0 ] \
  && [ -z "$missing_checks" ]; then
  result=passed
fi
if [ "$result" = failed ] && [ -z "$failure_note" ]; then
  failure_note="failed at stage ${reached}"
fi

teardown
finished_epoch="$(epoch_now)"
total_seconds=$((finished_epoch - started_epoch))
if [ "$managed" -eq 1 ]; then
  total_seconds=$((total_seconds + clone_seconds))
fi

notes="$notes_in"
if [ -n "$target_timeline" ]; then
  notes="${notes:+${notes}
}Target timeline: ${target_timeline}."
fi
if [ -n "$failure_note" ]; then
  notes="${notes:+${notes}
}Stage reached: ${reached}. ${failure_note}"
fi
notes="$(truncate_text "$(redact "$notes")" 2000)"

host="$(hostname 2>/dev/null || echo drill-host)"
host="${host//[^A-Za-z0-9._-]/-}"
payload="${work}/drill.json"
jq -n \
  --arg run_id "$(reporter_name | cut -c1-40):${drill_id}" \
  --arg started_at "$started_at" --arg finished_at "$(iso_from_epoch "$finished_epoch")" --arg target "$target_iso" \
  --arg result "$result" --arg run_by "$run_by" --arg host "${host:0:64}" \
  --arg label "$restored_from" --arg recovered_to "$recovered_to" \
  --arg rs "$restore_seconds" --arg ws "$replay_seconds" --arg vs "$verify_seconds" --argjson total "$total_seconds" \
  --slurpfile checks "$checks_file" --arg notes "$notes" --arg release "$release" \
  'def num: if . == "" then null else tonumber end;
   def opt: if . == "" then null else . end;
   {
     run_id: $run_id, started_at: $started_at, finished_at: $finished_at, target_time: $target,
     result: $result, run_by: $run_by, host: ($host | opt), restored_from_label: ($label | opt),
     recovered_to: ($recovered_to | opt),
     durations: {restore_seconds: ($rs | num), wal_replay_seconds: ($ws | num), verify_seconds: ($vs | num),
                 total_seconds: $total},
     checks: $checks[0], notes: ($notes | opt), release: ($release | opt)
   }' >"$payload"

log "drill ${result}: restore ${restore_seconds:-–} s, WAL replay ${replay_seconds:-–} s, verify ${verify_seconds:-–} s, total ${total_seconds} s"
if [ "$no_report" -eq 1 ]; then
  cat "$payload"
  verdict="$result"
  [ "$result" = passed ] && exit 0 || exit 1
fi

save_last drill "$payload"
if [ "$total_seconds" -gt 86400 ]; then
  log "drill took ${total_seconds} s: the API accepts at most 24 h, not reported (payload in ${BACKUP_STATE_DIR}/last-drill.json)"
  echo "drill failed (total ${total_seconds} s, over 24 h): NOT reported"
  exit 1
fi
flush_spool
report_code=0
deliver drills "$payload" "${work}/response.json" || report_code=$?
if [ "$report_code" -eq 0 ]; then
  reference="$(jq -r '.data as $d | ($d.reference // (($d.number // empty | tostring) as $n
      | ($n | length) as $l | "DRILL-" + (if $l >= 4 then $n else ("0000"[0:(4 - $l)] + $n) end)))' "${work}/response.json" 2>/dev/null || true)"
  # The stored result wins (report_outcome guarantees it is there).
  stored_result="$(jq -r '.data.result' "${work}/response.json")"
  if [ "$stored_result" != "$result" ]; then
    log "the API stored this drill as ${stored_result} (this script: ${result}); checks not passed: $(
      jq -r '[(.data.checks // [])[] | select(.passed | not) | .key] | join(", ") | if . == "" then "none (a mandatory check is missing)" else . end' "${work}/response.json" 2>/dev/null || true)"
    result="$stored_result"
  fi
  echo "${reference:-DRILL-?} ${result} (total ${total_seconds} s)"
else
  echo "drill ${result} (total ${total_seconds} s) — NOT reported (exit ${report_code}); see the spool"
fi

verdict="$result"
if [ "$result" != passed ]; then
  exit 1
fi
[ "$report_code" -eq 0 ] || exit "$REPORT_SPOOLED"
exit 0
