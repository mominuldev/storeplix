#!/usr/bin/env bash
# Store Plix — timed restore drill (PHASE-9B-CONTRACT §8.1, P9B-14, P9B-15; runbook docs/deployment/BACKUP-RESTORE.md §5).
#
#   restore-drill.sh --run-by "<name>" [--target <YYYY-MM-DDTHH:MM:SSZ | latest-30m>] [--docker] [--keep]
#                    [--set <backup label>] [--compare] [--notes "<text>"] [--no-report]
#   restore-drill.sh --managed --run-by "<name>" --target <time> --clone-seconds <n> [--clone-label <id>] ...
#
# Stages (each timed; total = wall clock from start to report, incl. provisioning and teardown):
#   restore     pgbackrest restore --type=time --target=<T> --target-action=promote --archive-mode=off --delta
#               into an EMPTY scratch data directory (a container with --docker, else $DRILL_PGDATA on this host)
#   wal_replay  start the scratch Postgres 16 and wait until recovery has finished and it has promoted
#   verify      boot the release (DRILL_API_IMAGE, or DRILL_API_PATH = a checkout) against scratch and request
#               /api/v1/health/ready (check api_boots), then `php artisan backups:verify-restore` (ten checks)
# then tears the scratch down (unless --keep) and POSTs the drill to $BACKUP_REPORT_URL/drills, even on failure
# (result failed, stages reached). The API adds `within_rto`. Prints DRILL-n.
#
# The scratch instance never archives (archive_mode=off is forced by the restore) and is never the production
# server. It trusts local connections only from the drill network / this host, so no production password is used;
# the API container gets the scratch address and no production credentials (except DB_ADMIN_* with --compare).
#
# Environment (set -a; . /etc/storeplix/backup.env; set +a — or DRILL_ENV_FILE=<file>):
#   PGBACKREST_REPO1_S3_* / PGBACKREST_REPO1_CIPHER_PASS   repository (a read-only key is enough)
#   BACKUP_REPORT_URL, BACKUP_REPORT_TOKEN                internal report endpoint (nginx :8001 of an app VM)
#   DRILL_API_IMAGE   release image, e.g. registry.example/storeplix-api:<sha>   (or)
#   DRILL_API_PATH    path to apps/api of a checkout with vendor/ installed (CI and local dev)
#   DRILL_IMAGE       postgres-backup image for --docker (default storeplix-postgres-backup:dev)
#   DRILL_DOCKER_NETWORK  network that reaches the repository (default storeplix_default when it exists)
#   DRILL_DB_NAME (storeplix) · DRILL_SCRATCH_PORT (5434) · DRILL_API_PORT (18090) · DRILL_REPLAY_TIMEOUT (2700 s)
#   DRILL_PGDATA (host mode, default /var/lib/storeplix-drill/data) · DRILL_PG_BIN (host mode, dir with pg_ctl)
#   DRILL_HBA_FILE (host mode, default /etc/storeplix/drill_pg_hba.conf, copy of infrastructure/backup/drill_pg_hba.conf)
#   DRILL_VERIFY_USER (default: the scratch's first superuser) · DRILL_RELEASE (default: image tag)
#   DRILL_API_ENV_FILE  extra KEY=value lines for the API container (e.g. read-only media storage settings)
#   DRILL_APP_ENV       APP_ENV of the drill API (default production for an image, `drill` for a checkout whose
#                       .env enables dev fakes that production refuses)
#   Managed mode: DRILL_DB_HOST, DRILL_DB_PORT, DRILL_DB_USERNAME, DRILL_DB_PASSWORD (verify role on the clone) and
#                 DRILL_APP_USERNAME, DRILL_APP_PASSWORD (app role on the clone, for api_boots)
#
# Exit: 0 passed and reported · 1 drill failed · 2 usage/config error · 75 passed but the report was spooled.
set -euo pipefail

here="$(dirname "$(readlink -f "$0")")"
# shellcheck source=lib.sh
. "${here}/lib.sh"

usage() { sed -n '2,8p' "$0" >&2; exit 2; }

# ---------------------------------------------------------------------------------------------------------------
# Arguments
# ---------------------------------------------------------------------------------------------------------------
target="latest-30m" run_by="" docker_mode=0 keep=0 managed=0 compare=0 notes_in="" set_label="" no_report=0
clone_seconds="" clone_label=""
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
  [[ "$clone_seconds" =~ ^[0-9]+$ ]] || die "--managed needs --clone-seconds <seconds the provider clone took>"
fi
[ -z "$set_label" ] || [[ "$set_label" =~ ^[0-9A-Za-z_-]+$ ]] || die "--set must be a pgBackRest backup label"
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
vol="${prefix}-pgdata" scratch="${prefix}-pg" api="${prefix}-api" net="" own_net=0
pgdata="${DRILL_PGDATA:-/var/lib/storeplix-drill/data}"
pg_bin="${DRILL_PG_BIN:-}"
work="$(mktemp -d)"
chmod 700 "$work"

log "drill ${drill_id}: target ${target_iso} (${pg_target}), run by ${run_by}, mode $(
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
    log "--keep: scratch left running (docker: ${scratch}, volume ${vol}; host: ${pgdata}, port ${scratch_port})"
    return 0
  fi
  if [ "$managed" -eq 1 ]; then
    log "managed mode: delete the provider clone by hand now (BACKUP-RESTORE.md §11)"
  elif [ "$docker_mode" -eq 1 ]; then
    docker rm -f "$scratch" "${scratch}-restore" >/dev/null 2>&1 || true
    docker volume rm -f "$vol" >/dev/null 2>&1 || true
    [ "$own_net" -eq 0 ] || docker network rm "$net" >/dev/null 2>&1 || true
  elif [ "$pgdata_ours" -eq 1 ]; then
    # Host mode: only a directory this drill found empty and restored into is stopped and emptied.
    if [ -f "${pgdata}/postmaster.pid" ]; then
      "${pg_bin:+${pg_bin}/}pg_ctl" -D "$pgdata" -m immediate -w stop >/dev/null 2>&1 || true
    fi
    find "$pgdata" -mindepth 1 -delete 2>/dev/null || true
  fi
}
# shellcheck disable=SC2317,SC2329  # invoked by the EXIT trap
on_exit() {
  local code=$?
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
# psql against scratch as a local trusted role; prints rows (-At).
scratch_sql() {
  local role="$1" sql="$2"
  if [ "$docker_mode" -eq 1 ]; then
    docker exec -u postgres "$scratch" psql -X -At -v ON_ERROR_STOP=1 -U "$role" -d "$db" -c "$sql"
  elif [ "$managed" -eq 1 ]; then
    PGPASSWORD="${DRILL_DB_PASSWORD:-}" psql -X -At -v ON_ERROR_STOP=1 -h "$DRILL_DB_HOST" -p "${DRILL_DB_PORT:-5432}" \
      -U "$DRILL_DB_USERNAME" -d "$db" -c "$sql"
  else
    "${pg_bin:+${pg_bin}/}psql" -X -At -v ON_ERROR_STOP=1 -h /tmp -p "$scratch_port" -U "$role" -d "$db" -c "$sql"
  fi
}

restore_log="${work}/restore.log"
stage_restore() {
  if [ "$docker_mode" -eq 1 ]; then
    if [ -n "${DRILL_DOCKER_NETWORK:-}" ]; then
      net="$DRILL_DOCKER_NETWORK"
    elif docker network inspect storeplix_default >/dev/null 2>&1; then
      net=storeplix_default
    else
      net="${prefix}-net"
      docker network create "$net" >/dev/null || return 1
      own_net=1
    fi
    [ -n "${PGBACKREST_REPO1_S3_BUCKET:-}" ] || { log "PGBACKREST_REPO1_S3_* not set in this shell (source the backup env first)"; return 1; }
    docker volume create "$vol" >/dev/null || return 1
    # The image's entrypoint renders /etc/pgbackrest/pgbackrest.conf from the PGBACKREST_* env, then runs bash.
    docker run --rm --name "${scratch}-restore" --network "$net" -v "${vol}:/var/lib/postgresql/data" \
      ${pass_env[@]+"${pass_env[@]}"} -e "DRILL_PGBR_TARGET=${pg_target}" -e "DRILL_PGBR_SET=${set_label}" "$image" \
      bash -c 'set -euo pipefail
        chown postgres:postgres "$PGDATA" && chmod 700 "$PGDATA"
        set_arg=(); [ -z "${DRILL_PGBR_SET:-}" ] || set_arg=(--set="$DRILL_PGBR_SET")
        exec su-exec postgres pgbackrest --stanza="${PGBACKREST_STANZA:-storeplix}" --type=time \
          --target="$DRILL_PGBR_TARGET" --target-action=promote --archive-mode=off --delta \
          "${set_arg[@]}" --log-level-console=info restore' >"$restore_log" 2>&1
  else
    command -v pgbackrest >/dev/null || { log "pgbackrest not found (host mode runs on a drill host with pgBackRest)"; return 1; }
    if [ -d "$pgdata" ] && [ -n "$(ls -A "$pgdata" 2>/dev/null)" ]; then
      log "${pgdata} is not empty: refusing to restore over it"
      return 1
    fi
    mkdir -p "$pgdata" && chmod 700 "$pgdata" || return 1
    pgdata_ours=1
    set_arg=()
    [ -z "$set_label" ] || set_arg=(--set="$set_label")
    pgbackrest --stanza="$PGBACKREST_STANZA" --pg1-path="$pgdata" --type=time --target="$pg_target" \
      --target-action=promote --archive-mode=off --delta ${set_arg[@]+"${set_arg[@]}"} --log-level-console=info \
      restore >"$restore_log" 2>&1
  fi
}

stage_replay() {
  local deadline state running
  if [ "$docker_mode" -eq 1 ]; then
    local ports=()
    if [ "$keep" -eq 1 ] || [ -n "${DRILL_API_PATH:-}" ]; then
      ports=(-p "127.0.0.1:${scratch_port}:5432")
    fi
    docker run -d --name "$scratch" --network "$net" ${ports[@]+"${ports[@]}"} -v "${vol}:/var/lib/postgresql/data" \
      ${pass_env[@]+"${pass_env[@]}"} "$image" \
      postgres -c hba_file=/etc/storeplix/drill_pg_hba.conf -c listen_addresses='*' >/dev/null || return 1
  else
    "${pg_bin:+${pg_bin}/}pg_ctl" -D "$pgdata" -l "${work}/scratch.log" -o "-p ${scratch_port} \
      -c hba_file=${DRILL_HBA_FILE:-/etc/storeplix/drill_pg_hba.conf} -c listen_addresses=127.0.0.1 \
      -c unix_socket_directories=/tmp" \
      start >/dev/null || return 1
  fi
  deadline=$(($(epoch_now) + replay_timeout))
  while [ "$(epoch_now)" -lt "$deadline" ]; do
    state="$(scratch_sql storeplix_owner 'SELECT pg_is_in_recovery()' 2>/dev/null || true)"
    if [ "$state" = "f" ]; then
      return 0
    fi
    if [ "$docker_mode" -eq 1 ]; then
      running="$(docker inspect -f '{{.State.Running}}' "$scratch" 2>/dev/null || echo false)"
      if [ "$running" != "true" ]; then
        docker logs --tail 20 "$scratch" >"${work}/scratch.log" 2>&1 || true
        log "scratch Postgres stopped during recovery"
        return 1
      fi
    elif [ ! -f "${pgdata}/postmaster.pid" ]; then
      log "scratch Postgres stopped during recovery"
      return 1
    fi
    sleep 2
  done
  log "recovery did not finish within ${replay_timeout} s"
  return 1
}

# ---------------------------------------------------------------------------------------------------------------
# API runner: the release image (docker) or a checkout (DRILL_API_PATH)
# ---------------------------------------------------------------------------------------------------------------
db_host="" db_port=""
api_env=()
build_api_env() {
  local app_user=storeplix_app app_pass=drill owner_pass=drill admin_pass=drill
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

api_boots_detail=""
check_api_boots() {
  local code="000" deadline
  deadline=$(($(epoch_now) + 90))
  if [ -n "${DRILL_API_PATH:-}" ]; then
    (cd "$DRILL_API_PATH" && exec env "${api_env[@]}" php -S "127.0.0.1:${api_port}" -t public \
      vendor/laravel/framework/src/Illuminate/Foundation/resources/server.php) >"${work}/api.log" 2>&1 &
    api_pid=$!
    while [ "$(epoch_now)" -lt "$deadline" ]; do
      code="$(curl -s -o "${work}/ready.json" -w '%{http_code}' --max-time 10 "http://127.0.0.1:${api_port}/api/v1/health/ready" || true)"
      [ "$code" = "200" ] && break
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
    docker run -d --name "$api" "${net_args[@]}" --env-file "${work}/api.env" "$DRILL_API_IMAGE" \
      php -S "0.0.0.0:${api_port}" -t public vendor/laravel/framework/src/Illuminate/Foundation/resources/server.php \
      >/dev/null || { api_boots_detail="API container did not start"; return 1; }
    while [ "$(epoch_now)" -lt "$deadline" ]; do
      code="$(docker exec "$api" php -r '
        $c = stream_context_create(["http" => ["ignore_errors" => true, "timeout" => 10]]);
        @file_get_contents("http://127.0.0.1:'"$api_port"'/api/v1/health/ready", false, $c);
        echo isset($http_response_header[0]) ? explode(" ", $http_response_header[0])[1] : "000";' 2>/dev/null || echo 000)"
      [ "$code" = "200" ] && break
      sleep 2
    done
    docker logs --tail 30 "$api" >"${work}/api.log" 2>&1 || true
    docker rm -f "$api" >/dev/null 2>&1 || true
  fi
  if [ "$code" = "200" ]; then
    api_boots_detail="GET /api/v1/health/ready returned 200"
    return 0
  fi
  api_boots_detail="GET /api/v1/health/ready returned ${code}"
  return 1
}

verify_out="${work}/verify.json"
run_verify() {
  local verify_user="$1" args env_list
  args=(artisan backups:verify-restore --connection=pgsql_restore "--target=${target_iso}" --json)
  env_list=("${api_env[@]}"
    "DB_RESTORE_HOST=${db_host}" "DB_RESTORE_PORT=${db_port}" "DB_RESTORE_DATABASE=${db}"
    "DB_RESTORE_USERNAME=${verify_user}" "DB_RESTORE_PASSWORD=${DRILL_DB_PASSWORD:-drill}"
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
    (cd "$DRILL_API_PATH" && exec env "${env_list[@]}" php "${args[@]}") >"$verify_out" 2>"${work}/verify.err"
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
      failure_note="WAL replay failed: $(last_error_line "${work}/scratch.log")"
    fi
    replay_seconds=$(($(epoch_now) - t0))
    log "stage wal_replay: $([ "$replay_ok" -eq 1 ] && echo ok || echo FAILED) in ${replay_seconds} s"
  fi
fi

checks_file="${work}/checks.json"
echo '[]' >"$checks_file"
if [ "$replay_ok" -eq 1 ]; then
  reached="verify"
  recovered_to="$(scratch_sql storeplix_owner "SELECT coalesce(to_char(pg_last_xact_replay_timestamp() AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS\"Z\"'), '')" 2>/dev/null || true)"
  verify_user="${DRILL_VERIFY_USER:-}"
  if [ -z "$verify_user" ]; then
    if [ "$managed" -eq 1 ]; then
      verify_user="$DRILL_DB_USERNAME"
    else
      verify_user="$(scratch_sql storeplix_owner 'SELECT rolname FROM pg_roles WHERE rolsuper AND rolcanlogin ORDER BY oid LIMIT 1' 2>/dev/null || true)"
    fi
  fi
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

result=failed
if [ "$restore_ok" -eq 1 ] && [ "$replay_ok" -eq 1 ] && [ "$api_ok" -eq 1 ] && [ "$verify_ok" -eq 1 ] \
  && [ "$(jq '[.[] | select(.passed | not)] | length' "$checks_file")" -eq 0 ] \
  && [ "$(jq length "$checks_file")" -ge 2 ]; then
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
  [ "$result" = passed ] && exit 0 || exit 1
fi

save_last drill "$payload"
flush_spool
report_code=0
deliver drills "$payload" "${work}/response.json" || report_code=$?
if [ "$report_code" -eq 0 ]; then
  reference="$(jq -r '.data as $d | ($d.reference // (($d.number // empty | tostring) as $n
      | ($n | length) as $l | "DRILL-" + (if $l >= 4 then $n else ("0000"[0:(4 - $l)] + $n) end)))' "${work}/response.json" 2>/dev/null || true)"
  echo "${reference:-DRILL-?} ${result} (total ${total_seconds} s)"
else
  echo "drill ${result} (total ${total_seconds} s) — NOT reported (exit ${report_code}); see the spool"
fi

if [ "$result" != passed ]; then
  exit 1
fi
[ "$report_code" -eq 0 ] || exit "$REPORT_SPOOLED"
exit 0
