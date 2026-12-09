#!/usr/bin/env bash
# Store Plix — the local `loadtest` stack (PHASE-9C-CONTRACT §5.3, docs/deployment/LOAD-TEST.md).
#
# Runs the profile as a compose project of its own (default `storeplix-load`) and always NAMES the services, so a
# plain `up` can never start or recreate the dev stack. Seeding is a separate, explicit step.
#
#   load-stack.sh up                 build the API image + storefront, start everything, run migrations (no seed)
#   load-stack.sh seed [args]        php artisan load:seed (default --shops=20 --products=50)
#   load-stack.sh clean              php artisan load:clean (only the seeder's own tenants)
#   load-stack.sh inspect            k6 inspect every tests/load/*.js
#   load-stack.sh run <script> [k6 args]   e.g. run smoke.js, run mixed.js --summary-export results/mixed.json
#   load-stack.sh metrics            API metrics snapshot (the 9a histograms) from nginx-load:8001, to stdout
#   load-stack.sh rebuild-storefront new `next build`, then restart both storefronts on it
#   load-stack.sh ps | logs [svc]    status / logs
#   load-stack.sh down               stop and remove the containers (volumes kept)
#   load-stack.sh destroy            down + delete this project's volumes (refused for the dev project)
#
# Environment: LOAD_PROJECT (default storeplix-load), LOAD_SCALE, LOAD_ALLOWED_HOST, LOAD_* secrets and ports
# (docker-compose.yml, x-load-* blocks). The repo root is found from this file's location.
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
project="${LOAD_PROJECT:-storeplix-load}"
case "$project" in
  storeplix | storeplix-lab | '') echo "LOAD_PROJECT=${project} is a dev/lab project: use a project of its own" >&2; exit 2 ;;
esac
compose=(docker compose --project-directory "$root" -f "${root}/docker-compose.yml" -p "$project" --profile loadtest)
backend=(postgres-load redis-load redis-cache-load api-load queue-load nginx-load)   # api-load-migrate runs first (dependency)
storefronts=(storefront-load-a storefront-load-b)

say() { printf 'load-stack: %s\n' "$*" >&2; }

cmd="${1:-}"
[ $# -gt 0 ] && shift
case "$cmd" in
  up)
    say "project ${project}: building the API image (Dockerfile target app)"
    "${compose[@]}" build api-load
    say 'starting the back end (migrations run as the schema owner; nothing is seeded)'
    "${compose[@]}" up -d --wait "${backend[@]}"
    say 'storefront: one production build for both replicas (a few minutes)'
    "${compose[@]}" stop "${storefronts[@]}" >/dev/null 2>&1 || true
    "${compose[@]}" run --rm --no-deps storefront-load-build
    "${compose[@]}" up -d --wait --no-deps "${storefronts[@]}"
    "${compose[@]}" ps --format 'table {{.Name}}\t{{.Status}}\t{{.Ports}}'
    say 'next: load-stack.sh seed'
    ;;
  rebuild-storefront)
    "${compose[@]}" stop "${storefronts[@]}"
    "${compose[@]}" run --rm --no-deps storefront-load-build
    "${compose[@]}" up -d --wait --no-deps --force-recreate "${storefronts[@]}"
    ;;
  seed)
    [ $# -gt 0 ] || set -- --shops=20 --products=50
    "${compose[@]}" exec -T api-load php artisan load:seed "$@"
    ;;
  clean)
    "${compose[@]}" exec -T api-load php artisan load:clean "$@"
    ;;
  inspect)
    shopt -s nullglob
    scripts=("${root}"/tests/load/*.js)
    [ ${#scripts[@]} -gt 0 ] || { say 'no scripts in tests/load/*.js'; exit 1; }
    for s in "${scripts[@]}"; do
      say "k6 inspect $(basename "$s")"
      "${compose[@]}" run --rm --no-deps k6 inspect "$(basename "$s")" >/dev/null
    done
    say "${#scripts[@]} script(s) inspected"
    ;;
  run)
    script="${1:?usage: load-stack.sh run <script.js> [k6 args]}"
    shift
    mkdir -p "${root}/tests/load/results"
    "${compose[@]}" run --rm --no-deps k6 run "$@" "$script"
    ;;
  metrics)
    # The token is read inside the container from its own environment; it is not on this command line.
    # shellcheck disable=SC2016  # PHP code, expanded by PHP inside the container
    "${compose[@]}" exec -T api-load sh -c \
      'php -r '\''$c=stream_context_create(["http"=>["header"=>"Authorization: Bearer ".getenv("METRICS_TOKEN"),"ignore_errors"=>true]]); echo file_get_contents("http://nginx-load:8001/api/v1/internal/metrics", false, $c);'\'''
    ;;
  ps) "${compose[@]}" ps --format 'table {{.Name}}\t{{.Status}}\t{{.Ports}}' ;;
  logs) "${compose[@]}" logs --no-color --tail "${LOAD_LOG_LINES:-200}" "$@" ;;
  down) "${compose[@]}" down --remove-orphans ;;
  destroy)
    say "deleting the containers AND volumes of project ${project}"
    "${compose[@]}" down -v --remove-orphans
    ;;
  *)
    sed -n '2,20p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'
    exit 2
    ;;
esac
