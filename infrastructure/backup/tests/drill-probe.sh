#!/usr/bin/env bash
# TEST ONLY (PHASE-9B §8.1): attacks a restore drill the way another container could. A scratch server holds a copy of
# production, and a superuser login can read its environment (COPY ... FROM PROGRAM), so:
#
#   drill-probe.sh replay <container>   while the replay server (repository credentials, no TCP listener) still runs:
#                                       a container on the same (repository) network cannot connect. Called by the
#                                       docker shim of argv-shims.sh, so it always runs at the right moment.
#   drill-probe.sh verify <container>   on the verification server kept by --keep: a container on the repository
#                                       network cannot reach it; no login without the password even on its own network
#                                       or through the published port; no repository secret in its environment; the
#                                       repository network is not attached.
# Env: PROBE_IMAGE (an image with psql, default storeplix-postgres-backup:dev), DRILL_DOCKER_NETWORK (the repository
#      network), DRILL_SCRATCH_PORT, PROBE_SUPERUSER (default storeplix), PROBE_DB (default storeplix).
set -euo pipefail

mode="${1:?replay|verify}" target="${2:?container}"
image="${PROBE_IMAGE:-storeplix-postgres-backup:dev}"
repo_net="${DRILL_DOCKER_NETWORK:?the repository network}"
user="${PROBE_SUPERUSER:-storeplix}" db="${PROBE_DB:-storeplix}"
failed=0

ok() { echo "ok: $*"; }
bad() { echo "FAILED: $*"; failed=1; }

# login <network> <host> <port> → prints psql's answer; succeeds only when a passwordless login worked.
login() {
  docker run --rm --network "$1" --add-host host.docker.internal:host-gateway -e PGCONNECT_TIMEOUT=5 --entrypoint psql \
    "$image" -w -X -At -h "$2" -p "$3" -U "$user" -d "$db" -c 'select 1' 2>&1
}

# refused <what> <wanted message (regex)> <network> <host> <port>
refused() {
  local what="$1" want="$2" out
  shift 2
  if out="$(login "$@")"; then
    bad "${what}: logged in without a password"
  elif [[ "$out" =~ $want ]]; then
    ok "${what}: refused (${BASH_REMATCH[0]})"
  else
    bad "${what}: no login, but for another reason than expected: $(printf '%s' "$out" | tail -n 1)"
  fi
}

address_on() {
  docker inspect -f "{{with index .NetworkSettings.Networks \"$2\"}}{{.IPAddress}}{{end}}" "$1"
}

networks="$(docker inspect -f '{{range $name, $_ := .NetworkSettings.Networks}}{{$name}} {{end}}' "$target")"
echo "probe ${mode}: ${target} is on: ${networks}"

case "$mode" in
  replay)
    ip="$(address_on "$target" "$repo_net")"
    [ -n "$ip" ] || bad "the replay server is not on ${repo_net}"
    refused "second container on ${repo_net}, replay server by name" 'Connection refused' "$repo_net" "$target" 5432
    refused "second container on ${repo_net}, replay server by address" 'Connection refused' "$repo_net" "$ip" 5432
    ;;
  verify)
    own_net="${target%-pg}-net"
    if [ "$networks" = "${own_net} " ]; then
      ok "only on its own network"
    else
      bad "expected only ${own_net}, got ${networks}"
    fi
    members="$(docker network inspect -f '{{range .Containers}}{{.Name}} {{end}}' "$own_net")"
    if [ "$members" = "${target} " ]; then ok "no other container on ${own_net}"; else bad "also on ${own_net}: ${members}"; fi
    ip="$(address_on "$target" "$own_net")"
    refused "second container on ${repo_net}, by name" 'could not translate host name' "$repo_net" "$target" 5432
    # Docker on Linux drops traffic between bridges (timeout); OrbStack and some desktop setups route it, and then the
    # password is what stops the login.
    refused "second container on ${repo_net}, by address" \
      'timeout expired|No route to host|Network is unreachable|Host is unreachable|no password supplied' "$repo_net" "$ip" 5432
    refused "second container on ${repo_net}, through the published port" \
      'no password supplied|Connection refused|timeout expired|could not translate host name' \
      "$repo_net" host.docker.internal "${DRILL_SCRATCH_PORT:-5434}"
    refused "a container put on ${own_net} on purpose, without the password" 'no password supplied' "$own_net" "$target" 5432
    env_names="$(docker inspect -f '{{range .Config.Env}}{{println .}}{{end}}' "$target" | cut -d= -f1)"
    if printf '%s\n' "$env_names" | grep -Eq '^(PGBACKREST_|BACKUP_|AWS_|DB_|APP_KEY)'; then
      bad "configured environment has: $(printf '%s\n' "$env_names" | grep -E '^(PGBACKREST_|BACKUP_|AWS_|DB_|APP_KEY)' | tr '\n' ' ')"
    else
      ok "no repository, report or database variable in the configured environment"
    fi
    # What a superuser would really see: COPY FROM PROGRAM runs as the server, with the server's environment.
    seen="$(docker exec -i -u postgres "$target" psql -X -q -At -v ON_ERROR_STOP=1 -U "$user" -d "$db" -f - <<'SQL'
CREATE TEMP TABLE probe_env (line text);
COPY probe_env FROM PROGRAM 'env | cut -d= -f1';
SELECT count(*) || '/' || count(*) FILTER (WHERE line ~ '^(PGBACKREST_|BACKUP_|AWS_|DB_|APP_KEY)') FROM probe_env;
SQL
)" || seen='psql failed'
    if [[ "$seen" =~ ^[1-9][0-9]*/0$ ]]; then
      ok "COPY FROM PROGRAM 'env' sees ${seen%/*} variables, none of them a secret"
    else
      bad "COPY FROM PROGRAM 'env' (all/secret variables): ${seen}"
    fi
    ;;
  *) echo "unknown mode: ${mode}" >&2; exit 2 ;;
esac

[ "$failed" -eq 0 ] && echo "probe ${mode}: PASSED" || echo "probe ${mode}: FAILED"
exit "$failed"
