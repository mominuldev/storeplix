# Storefront cache Redis (Phase 9c)

The storefront replicas share one ISR / data cache in a **separate** Redis (PHASE-9C-CONTRACT §4, P9C-6/P9C-7), so a
`/api/revalidate` on one replica is seen by every replica on its next request. The handler is in
`apps/storefront/lib/shared-cache/`; the server is configured by `infrastructure/redis-cache/start.sh`.

**ASSUMPTION (Q412, Q421, open).** Production: one small Redis on the DB VM or its own VM, private network only, one per
environment. `compose.prod.yml` does not exist yet ([README §7](README.md#7-go-live-blockers)); the settings below are the
ones proven in the `storefront-cache` profile and the CI job `storefront-cache`.

## 1. What it is, and why it is not the queue Redis

| Setting | Value | Why |
|---|---|---|
| `maxmemory` | 256 MB dev (`REDIS_CACHE_MAXMEMORY`); production §2 | a cache must be bounded |
| `maxmemory-policy` | `volatile-lru` | only keys **with a TTL** can be evicted. Every cache entry has one (capped at `STOREFRONT_CACHE_MAX_TTL`, default 86400 s); tag markers and the build registry have none, so an invalidation is never forgotten (P9C-7) |
| persistence | `save ""`, `appendonly no` | a restart = an empty cache = only misses; nothing to restore |
| ACL | `default` off; `storefront` (keys `spsf:*`, no `@dangerous`/`@admin`: no FLUSHALL, FLUSHDB, KEYS, CONFIG, DEBUG, SHUTDOWN); `ops` (operators only) | a leaked storefront password can't flush, reconfigure or read other keys |
| network | private only; dev 127.0.0.1:6380 | S385 |

The queue/session Redis (`redis`) is `noeviction` with AOF and holds queues, sessions, rate-limit counters and metrics.
**Never point the storefront cache at it, and never point anything else at the cache Redis.** On the queue Redis a full
cache would make every write fail (queues stop, logins fail); with an eviction policy it would drop queued jobs.

Env (storefront): `STOREFRONT_CACHE_REDIS_URL=redis://storefront:<password>@<host>:6379/0` (empty = Next's own
per-replica cache, i.e. no sharing), `STOREFRONT_CACHE_MAX_TTL` (60–604800, default 86400), optional
`STOREFRONT_BUILD_ID` (all replicas of one release must share it; by default it is `.next/BUILD_ID`, which is shared when
they run the same build). Server: `REDIS_CACHE_PASSWORD` (storefront user), `REDIS_CACHE_OPS_PASSWORD` (ops user,
must differ), `REDIS_CACHE_MAXMEMORY`. Secret manager: `storeplix/<env>/storefront-cache/{storefront,ops}`.

Keys: entries `spsf:{buildId}:e:{sha256}` (TTL), tag markers `spsf:{buildId}:t:{tag}` (no TTL), build registry
`spsf:builds` (no TTL).

## 2. Sizing

1. Entries: look at `used_memory` and `evicted_keys` after a day of normal traffic (§3). A healthy cache evicts little.
2. **Headroom for keys without a TTL**: tag markers (one small sorted set per tag per build: stores, products,
   collections …) and `spsf:builds` can never be evicted. Count them:
   `redis-cli --user ops --scan --pattern 'spsf:*:t:*' | wc -l`. Keep their memory well under 10 % of `maxmemory`; if
   markers alone came near `maxmemory`, every write would be refused with OOM (the handler then just stops caching,
   pages still load from the API).
3. Start production at 512 MB–1 GB with the container memory limit about 25 % above `maxmemory`. Raise it when
   `evicted_keys` grows steadily during normal hours; ASSUMPTION until measured on staging (LOAD-TEST.md).
4. Old builds: entries of a previous release expire by TTL (≤ `STOREFRONT_CACHE_MAX_TTL`); their markers stay until
   removed (§4.2). The handler prunes registry entries of old builds.

## 3. Watching it

```bash
redis-cli --user ops -a "$OPS" --no-auth-warning INFO memory | grep -E '^(used_memory_human|maxmemory_human):'
redis-cli --user ops -a "$OPS" --no-auth-warning INFO stats  | grep -E '^(evicted_keys|keyspace_hits|keyspace_misses):'
```
(Use `REDISCLI_AUTH` instead of `-a` on shared hosts, so the password is not in the process list.)

- `evicted_keys` rising slowly = normal LRU. Rising fast and a low hit ratio = too small (§2).
- `OOM command not allowed` in the storefront log (`storefront shared cache problem`, `op: set`) = memory taken by keys
  without a TTL: count markers (§2.2), remove old builds' keys (§4.2).
- Cache down: pages still load (reads fail open after 250 ms, P9C-8), slower and with more API load.
  `/api/revalidate` answers **503 `revalidate_failed`** while it can't write markers. The API's `RevalidateStorefront` job retries it (5 tries, backoff 5/30/120/600 s, about 12.6 min); only `401`/`422` fail at once and `503 revalidate_disabled` is a no-op. If every retry fails, see §4 "Failed invalidation".

## 4. Flushing safely

Flushing is **safe for correctness**: every entry becomes a miss, and the storefronts refetch from the API. Cost: a
burst of API traffic until the cache is warm again (do it outside peak). One caveat from the handler: a fetch already
in flight when you flush can still store and return pre-flush data for up to its revalidate window (60–300 s).

Failed invalidation: if `/api/revalidate` keeps answering 503 and every Laravel retry fails, nothing waits for the 24 h
entry TTL: each cached fetch still has its own revalidate window, so the change appears at most that window (≤ 300 s)
plus one request later. Fix the cache Redis; no flush is needed for correctness.

### 4.1 Everything (only when needed)
```bash
redis-cli --user ops --no-auth-warning FLUSHDB    # with REDISCLI_AUTH=<ops password>; the storefront user can't
```
### 4.2 Preferred: one old build only
```bash
OLD=<old build id>   # from `ZRANGE spsf:builds 0 -1 WITHSCORES`, never the running one
redis-cli --user ops --no-auth-warning --scan --pattern "spsf:${OLD}:*" | xargs -r -n 500 redis-cli --user ops --no-auth-warning UNLINK
redis-cli --user ops --no-auth-warning ZREM spsf:builds "$OLD"
```
Never `FLUSHALL` on a host that also runs another Redis database, and never any flush on the **queue** Redis.

## 5. Local use

```bash
# Cache only (127.0.0.1:6380):
docker compose -p storeplix-cache --profile storefront-cache up -d --wait redis-cache
# The dev storefront (next dev) against it, and back:
docker compose -f docker-compose.yml -f infrastructure/redis-cache/compose.dev-storefront.yml --profile storefront-cache up -d redis-cache storefront
docker compose up -d storefront
# Live check of settings, ACL and eviction (start it with REDIS_CACHE_MAXMEMORY=8mb in a throwaway project):
COMPOSE="docker compose -p storeplix-cache --profile storefront-cache" infrastructure/redis-cache/tests/eviction-check.sh
```
The `loadtest` profile has its own instance, `redis-cache-load` (internal network, no port), so a load run never
shares, fills or flushes the dev cache.

## 6. What was proven

Live (lab + CI job `storefront-cache`): maxmemory, `volatile-lru`, no RDB/AOF on the running server; NOAUTH without a
password; passwords not in the process arguments, config file 0600; the `storefront` user allowed every command the
handler sends (GET, SET … EX, UNLINK, TIME, ZADD, ZMSCORE, ZRANGE, ZSCORE, ZREMRANGEBYSCORE, SCAN, CLIENT SETINFO) and
refused other keys, FLUSHALL, FLUSHDB, KEYS, CONFIG, SHUTDOWN, ACL; with 8 MB and ~32 MB written, 6 600+ entries evicted,
all 200 TTL-less markers kept, no OOM. SF's real-Redis tests (`tests/shared-cache-redis.test.ts`) passed against the
ACL'd load instance as the `storefront` user; both load storefronts connected as `storefront` (`CLIENT LIST`).
**Not proven**: production sizing (needs staging traffic), behaviour under a network partition.
