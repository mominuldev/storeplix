#!/usr/bin/env bash
# Store Plix — live check of the `redis-cache` service (PHASE-9C-CONTRACT §4.2, §7 INFRA, P9C-6/P9C-7, S385).
#
# Proves on a RUNNING container, not by reading the config file:
#   1. settings: maxmemory as configured, volatile-lru, no RDB (`save ""`), no AOF;
#   2. a password is required (an unauthenticated PING gets NOAUTH), passwords are not on the command line, and the
#      `storefront` user is limited to spsf:* keys without @dangerous/@admin commands (FLUSHALL, KEYS, CONFIG …);
#   3. under memory pressure, keys WITH a TTL (cache entries) are evicted and keys WITHOUT one (tag markers) all stay.
#
# Run it against a throwaway cache started with a small maxmemory, never against a cache in use (it fills it):
#   REDIS_CACHE_MAXMEMORY=8mb docker compose -p sp9c-infra --profile storefront-cache up -d --wait redis-cache
#   COMPOSE="docker compose -p sp9c-infra --profile storefront-cache" infrastructure/redis-cache/tests/eviction-check.sh
# Expects maxmemory <= 32mb (it writes about 4x that). The password never leaves the container: redis-cli reads it
# from REDISCLI_AUTH inside `sh -c`, so it is in no argument and no output here.
# shellcheck disable=SC2016,SC2015  # $VARs in single quotes are expanded by the container's shell; `ok` never fails.
set -euo pipefail

read -r -a compose <<<"${COMPOSE:-docker compose --profile storefront-cache}"
service="${REDIS_CACHE_SERVICE:-redis-cache}"
markers=200
entries="${EVICTION_ENTRIES:-8000}"
entry_bytes=4096

fail=0
ok() { printf 'ok   %s\n' "$*"; }
bad() { printf 'FAIL %s\n' "$*"; fail=1; }

# redis-cli inside the container as `ops`, authenticated from the container's own environment.
rc() { "${compose[@]}" exec -T "$service" sh -c 'REDISCLI_AUTH="$REDIS_CACHE_OPS_PASSWORD" redis-cli --no-auth-warning --user ops "$@"' rc "$@"; }
# … and as the app user `storefront`.
sf() { "${compose[@]}" exec -T "$service" sh -c 'REDISCLI_AUTH="$REDIS_CACHE_PASSWORD" redis-cli --no-auth-warning --user storefront "$@"' sf "$@" 2>&1; }
cfg() { rc CONFIG GET "$1" | sed -n 2p; }

# 1. Settings, read from the live server.
maxmemory=$(cfg maxmemory)
policy=$(cfg maxmemory-policy)
save=$(cfg save)
aof=$(cfg appendonly)
echo "live: maxmemory=${maxmemory} policy=${policy} save='${save}' appendonly=${aof}"
[ "$policy" = volatile-lru ] && ok 'maxmemory-policy volatile-lru' || bad "maxmemory-policy is ${policy}"
[ "${maxmemory:-0}" -gt 0 ] && ok "maxmemory set (${maxmemory} bytes)" || bad 'maxmemory is 0 (unbounded)'
[ -z "$save" ] && ok 'RDB snapshots off (save "")' || bad "RDB snapshots on: save '${save}'"
[ "$aof" = no ] && ok 'AOF off' || bad 'AOF is on'
if [ "${maxmemory:-0}" -gt $((32 * 1024 * 1024)) ]; then
  echo "maxmemory is above 32mb: start a throwaway cache with REDIS_CACHE_MAXMEMORY=8mb for this check"; exit 2
fi

# 2. Authentication.
noauth=$("${compose[@]}" exec -T "$service" redis-cli PING 2>&1 || true)
case "$noauth" in *NOAUTH*) ok 'unauthenticated PING refused (NOAUTH)' ;; *) bad "unauthenticated PING answered: ${noauth}" ;; esac
args=$("${compose[@]}" exec -T "$service" sh -c 'cat /proc/1/cmdline | tr "\0" " "; echo; stat -c "%a %U" /tmp/redis-cache.conf')
case "$args" in *'>'*) bad 'a password is on the command line' ;; *) ok "passwords not on the command line ($(echo "$args" | head -1 | cut -c1-60))" ;; esac
perm=$(echo "$args" | tail -1)
[ "$perm" = "600 redis" ] && ok 'config file 0600, owned by redis' || bad "config file mode/owner: ${perm}"
# The app user: its own keys work; other keys and dangerous/admin commands are refused.
[ "$(sf SET spsf:aclcheck:e:1 v EX 60)" = OK ] && [ "$(sf GET spsf:aclcheck:e:1)" = v ] \
  && ok 'storefront user: SET/GET on spsf:* works' || bad 'storefront user cannot use spsf:* keys'
[ "$(sf TIME | wc -l | tr -d ' ')" = 2 ] && ok 'storefront user: TIME works' || bad 'storefront user: TIME refused'
# Every command the SF handler sends (apps/storefront/lib/shared-cache/store.ts) must be allowed on spsf:* keys.
for allowed in 'ZADD spsf:aclcheck:t:x GT 1 s' 'ZMSCORE spsf:aclcheck:t:x s x p' 'ZRANGE spsf:aclcheck:t:x 0 -1 WITHSCORES' \
  'ZSCORE spsf:aclcheck:t:x s' 'ZREMRANGEBYSCORE spsf:aclcheck:t:x -inf 0' 'SCAN 0 MATCH spsf:aclcheck:* COUNT 10' \
  'UNLINK spsf:aclcheck:t:x' 'CLIENT SETINFO LIB-NAME check'; do
  # shellcheck disable=SC2086  # the command is split into words on purpose
  out=$(sf $allowed)
  case "$out" in *NOPERM* | *ERR*) bad "storefront user refused a handler command: ${allowed} -> ${out}" ;; *) ok "storefront user allowed: ${allowed%% *}" ;; esac
done
set -f  # 'KEYS *' must reach Redis, not the shell's glob
for refused in 'SET other:key v' 'GET other:key' 'FLUSHALL' 'FLUSHDB' 'KEYS *' 'CONFIG GET maxmemory' 'DEBUG SLEEP 0' 'SHUTDOWN NOSAVE' 'ACL LIST'; do
  # shellcheck disable=SC2086  # the command is split into words on purpose
  out=$(sf $refused)
  case "$out" in *NOPERM* | *'command not allowed'*) ok "storefront user refused: ${refused}" ;; *) bad "storefront user was allowed: ${refused} -> ${out}" ;; esac
done
set +f
rc DEL spsf:aclcheck:e:1 >/dev/null

# 3. Memory pressure. Markers first (no TTL), then far more TTL'd entries than fit.
rc FLUSHDB >/dev/null
rc CONFIG RESETSTAT >/dev/null
"${compose[@]}" exec -T "$service" sh -c '
  i=0; while [ "$i" -lt "$1" ]; do echo "SET spsf:evictcheck:t:tag-$i 1700000000000"; i=$((i + 1)); done \
    | REDISCLI_AUTH="$REDIS_CACHE_PASSWORD" redis-cli --no-auth-warning --user storefront >/dev/null' sh "$markers"
oom=$("${compose[@]}" exec -T "$service" sh -c '
  v=$(head -c "$2" /dev/zero | tr "\0" x)
  i=0; while [ "$i" -lt "$1" ]; do echo "SET spsf:evictcheck:e:$i $v EX 3600"; i=$((i + 1)); done \
    | REDISCLI_AUTH="$REDIS_CACHE_PASSWORD" redis-cli --no-auth-warning --user storefront | grep -c "^OOM" || true' sh "$entries" "$entry_bytes")

evicted=$(rc INFO stats | tr -d '\r' | sed -n 's/^evicted_keys://p')
used=$(rc INFO memory | tr -d '\r' | sed -n 's/^used_memory://p')
kept_markers=$(rc EVAL "return #redis.call('KEYS', 'spsf:evictcheck:t:*')" 0)
kept_entries=$(rc EVAL "return #redis.call('KEYS', 'spsf:evictcheck:e:*')" 0)
no_ttl_entries=$(rc EVAL "local n=0 for _,k in ipairs(redis.call('KEYS','spsf:evictcheck:e:*')) do if redis.call('TTL',k) < 0 then n=n+1 end end return n" 0)
marker_ttls=$(rc EVAL "local n=0 for _,k in ipairs(redis.call('KEYS','spsf:evictcheck:t:*')) do if redis.call('TTL',k) ~= -1 then n=n+1 end end return n" 0)
echo "wrote ${markers} markers + ${entries} x ${entry_bytes} B entries: evicted_keys=${evicted} used_memory=${used}" \
  "entries_left=${kept_entries} markers_left=${kept_markers} oom_replies=${oom}"

[ "${evicted:-0}" -gt 0 ] && ok "entries were evicted under pressure (${evicted})" || bad 'nothing was evicted'
[ "$kept_markers" = "$markers" ] && ok "every tag marker (no TTL) is still there (${kept_markers}/${markers})" \
  || bad "tag markers lost: ${kept_markers}/${markers}"
[ "${marker_ttls}" = 0 ] && ok 'markers still have no TTL' || bad "${marker_ttls} markers have a TTL"
[ "${kept_entries:-0}" -lt "$entries" ] && [ "${kept_entries:-0}" -gt 0 ] && ok "some entries kept, some evicted (${kept_entries}/${entries})" \
  || bad "unexpected number of entries left: ${kept_entries}/${entries}"
[ "${no_ttl_entries}" = 0 ] && ok 'every entry left has its TTL' || bad "${no_ttl_entries} entries lost their TTL"
[ "$oom" = 0 ] && ok 'no write was refused (OOM) while TTL keys could be evicted' || bad "OOM replies: ${oom}"
[ "${used:-0}" -le $(( maxmemory + maxmemory / 10 )) ] && ok 'used_memory stays at maxmemory' || bad "used_memory ${used} > maxmemory ${maxmemory}"

rc FLUSHDB >/dev/null
[ "$fail" = 0 ] && echo 'redis-cache eviction check: PASS' || echo 'redis-cache eviction check: FAIL'
exit "$fail"
