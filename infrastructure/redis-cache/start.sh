#!/bin/sh
# Store Plix — start the storefront ISR / data cache Redis (`redis-cache`, PHASE-9C-CONTRACT §4.2, P9C-6, P9C-7).
#
# A CACHE, never a store: `maxmemory` + `volatile-lru` (only keys WITH a TTL can be evicted; the handler gives every
# entry a TTL and no tag marker one), no RDB, no AOF. It must never be the queue/session Redis (`redis`, noeviction):
# a full cache would then evict or refuse queue writes. docs/deployment/STOREFRONT-CACHE.md.
#
# ACL (S385): `default` is OFF (an unauthenticated client gets NOAUTH). Two users:
#   storefront  what the cache handler needs, nothing more: keys `spsf:*` only, every command except @dangerous and
#               @admin (no FLUSHALL/FLUSHDB/KEYS/CONFIG/DEBUG/MONITOR/SHUTDOWN), plus CLIENT SETINFO/SETNAME for the client
#               library. URL: redis://storefront:<REDIS_CACHE_PASSWORD>@redis-cache:6379/0
#   ops         operators and the CI check (CONFIG GET, INFO, the safe flush in STOREFRONT-CACHE.md §4). Never given to an app.
# Passwords are written into a 0600 config file owned by `redis`; never a command-line argument (it would show in
# `ps` and `docker inspect … Args`). The image's own entrypoint then drops to the `redis` user.
#
# Environment:
#   REDIS_CACHE_PASSWORD      required, the `storefront` user; 16+ characters, no whitespace, quotes or backslash
#   REDIS_CACHE_OPS_PASSWORD  required, the `ops` user; same rules, must differ from the storefront password
#   REDIS_CACHE_MAXMEMORY     default 256mb (dev). Production sizing: STOREFRONT-CACHE.md §2.
set -eu
umask 077

die() { printf 'redis-cache: ERROR: %s\n' "$*" >&2; exit 1; }

check_pw() { # check_pw <name> <value>
  [ "${#2}" -ge 16 ] || die "$1 must be set (16 characters or more)"
  case "$2" in *[[:space:]\"\'\\]*) die "$1 must not contain whitespace, quotes or a backslash" ;; esac
}
pw="${REDIS_CACHE_PASSWORD:-}"
ops_pw="${REDIS_CACHE_OPS_PASSWORD:-}"
check_pw REDIS_CACHE_PASSWORD "$pw"
check_pw REDIS_CACHE_OPS_PASSWORD "$ops_pw"
[ "$pw" != "$ops_pw" ] || die 'REDIS_CACHE_OPS_PASSWORD must differ from REDIS_CACHE_PASSWORD'

maxmemory="${REDIS_CACHE_MAXMEMORY:-256mb}"
printf '%s' "$maxmemory" | grep -Eqx '[1-9][0-9]{0,5}(kb|mb|gb)' || die 'REDIS_CACHE_MAXMEMORY must look like 256mb'

conf=/tmp/redis-cache.conf
cat >"$conf" <<CONF
bind 0.0.0.0
port 6379
protected-mode yes
user default off resetpass resetkeys resetchannels -@all
user storefront on >${pw} ~spsf:* resetchannels +@all -@dangerous -@admin +client|setinfo +client|setname
user ops on >${ops_pw} ~* &* +@all
maxmemory ${maxmemory}
maxmemory-policy volatile-lru
maxmemory-samples 10
save ""
appendonly no
lazyfree-lazy-eviction yes
lazyfree-lazy-expire yes
dir /data
CONF
chown redis:redis "$conf"
chmod 0600 "$conf"
unset REDIS_CACHE_PASSWORD REDIS_CACHE_OPS_PASSWORD pw ops_pw

exec docker-entrypoint.sh redis-server "$conf"
