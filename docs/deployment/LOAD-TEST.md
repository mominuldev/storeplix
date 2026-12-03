# Load test (Phase 9c)

Roadmap 9.3: **200 rps storefront, 50 checkouts/min, API p95 < 500 ms, no errors**, 10 minutes after a 2-minute ramp
(PHASE-9C-CONTRACT §5, P9C-9 – P9C-11). Scripts (QA): `tests/load/` (`storefront.js`, `checkout.js`, `mixed.js` = the
acceptance run, `smoke.js`), see `tests/load/README.md`. Seed/clean (API): `php artisan load:seed` / `load:clean`.

**9.3 closes only on a production-like staging run (P9C-11).** A laptop run proves the scripts and gives a baseline; it
can't prove the AC. **No staging environment exists yet** (Q412; [README §7](README.md#7-go-live-blockers)): §4 is the
procedure for when it does, and the staging topology there is an ASSUMPTION.

Safety rules (S386), whatever the environment:
- The scripts refuse any target that is not `localhost`, `*.localhost`, a load-profile service name
  (`storefront-load-a`, `storefront-load-b`, `nginx-load`) or exactly `LOAD_ALLOWED_HOST`; any `storeplix.com` host is
  always refused. `load:seed` / `load:clean` refuse production and need `LOAD_TOOLS_ENABLED=true`.
- Rate limits stay at their production values. Never raise or disable a limit to make a run pass: a 429 is a failure.
- No real SMS, mail, courier, payment, webhook or billing call: fakes / `log` only.
- **Never point a load run at production.** Not with a flag, not "just the smoke test".

## 1. The local stack (`loadtest` profile)

| Service | What | Port (127.0.0.1) |
|---|---|---|
| `postgres-load` | own Postgres 16 (volume `pgdata_load`), roles from 01-roles.sql | — |
| `redis-load` | queues/sessions/limits, `noeviction` + AOF (volume `redisdata_load`) | — |
| `redis-cache-load` | the storefronts' shared cache (same settings as `redis-cache`, its own instance) | — |
| `api-load-migrate` | one-shot `migrate --force` as `storeplix_owner` | — |
| `api-load` | **php-fpm** (Dockerfile target `app`, code baked in, `APP_DEBUG=false`, `APP_ENV=staging`, opcache without timestamp checks), `PHP_FPM_MAX_CHILDREN` static workers (default 12) | — |
| `queue-load` | one worker: notifications, default, media, documents, webhooks-out, tracking, sms | — |
| `nginx-load` | the unchanged `api.conf` + `metrics.conf`; :8001 metrics only inside the network | `LOAD_API_PORT` 8020 |
| `storefront-load-build` | one-shot `next build` into volume `load_sf_build` (sources from a read-only repo mount) | — |
| `storefront-load-a` / `-b` | `next start` from the **same** read-only build (one build id), private tmpfs `.next/cache`, cache in `redis-cache-load` | 3020 / 3021 |
| `k6` | `grafana/k6:2.4.0` pinned by digest, on demand only | — |

Isolation: every back-end service and k6 sit on the **internal** network `load` (no route out of the host: a load run
cannot reach a real provider or the internet; checked live: a TCP connect from `api-load` gets "Network unreachable").
Only `nginx-load` and the storefronts are also on `load-edge` (for their published ports), and the build container
(npm registry). No dev volume is mounted; every provider switch is set literally in `x-load-api-env`, so a root `.env`
can't turn on a real one. Seeding is a separate, explicit step.

Memory: about 1 GB idle; plan 3–4 GB during a run (Docker on a laptop) and 3 GB during the storefront build.

### 1.1 Start, seed, run (QA)

```bash
infrastructure/loadtest/load-stack.sh up        # project `storeplix-load`; build API image + storefront (~5 min first time)
infrastructure/loadtest/load-stack.sh seed      # php artisan load:seed --shops=20 --products=50 (explicit)
infrastructure/loadtest/load-stack.sh inspect   # k6 inspect every tests/load/*.js
infrastructure/loadtest/load-stack.sh run smoke.js
LOAD_SCALE=0.25 infrastructure/loadtest/load-stack.sh run mixed.js   # a laptop baseline at a quarter of the rate
infrastructure/loadtest/load-stack.sh metrics > /tmp/api-metrics-after.txt   # the 9a histograms (token stays in the container)
infrastructure/loadtest/load-stack.sh clean     # load:clean, only the seeder's own tenants
infrastructure/loadtest/load-stack.sh down      # keep volumes;  `destroy` = delete this project's volumes too
```
- Inside the network the scripts use `LOAD_STOREFRONT_URLS=http://storefront-load-a:3020,http://storefront-load-b:3021`,
  `LOAD_API_URL=http://nginx-load:8000`, `LOAD_METRICS_URL=http://nginx-load:8001` (set in the `k6` service), and the
  load stack's `STOREFRONT_API_KEY` / `METRICS_TOKEN` (`LOAD_STOREFRONT_API_KEY`, `LOAD_METRICS_TOKEN`).
- Summaries go to `tests/load/results/` (git-ignored). k6 runs as uid 12345: on Linux, make that directory writable
  for it first.
- Change code → `load-stack.sh up` again (rebuilds both images); storefront only → `load-stack.sh rebuild-storefront`.
- Run several profiles in **separate projects** (`LOAD_PROJECT`, `-p`): `docker compose -p X --profile replica down -v`
  removes *every* container and volume of project X, the load stack included.
- Browser checks (QA, Playwright): `http://load-01.localhost:3020` and `:3021`.

### 1.2 Reading a local result

The AC figure is **API** p95 from the API's own histograms (`storeplix_http_request_duration_seconds`), compared before
and after the run; storefront time is reported separately and is never the API figure. On a laptop every container
shares the same CPUs, k6 included: a failed threshold locally is a hint, a pass is not the AC.

## 2. CI

`load-scripts` runs `k6 inspect` on each `tests/load/*.js` (fails when there is none), the target-guard tests
(`node --test`, no network) and the static profile checks. The full load test **never** runs in CI.

## 3. Tuning knobs (local)

`LOAD_PHP_FPM_MAX_CHILDREN` (12), `LOAD_CACHE_MAXMEMORY` (256mb), `LOAD_LOG_LEVEL` (info), `LOAD_SCALE` (≤ 1). Nothing
here changes a rate limit.

`LOAD_API_OPTIMIZE` stays **off** (default `false`). It runs `php artisan optimize` (config + route + event + view
caches) before php-fpm. The API confirms route caching is safe, but **config caching is not**: `bootstrap/app.php`
reads `env('TRUSTED_PROXIES')` directly, and a value that exists only in a `.env` file is not read once the config is
cached. Turn it on only where `TRUSTED_PROXIES` is a real process environment variable (in this profile it is, through
`x-api-env`), and say so in the result; never compare an optimized run with an unoptimized one as if they were the same.
Production: RUNBOOK §4.1 (same rule).

PHP extension GD is not in the API image (apps/api/Dockerfile, API-owned, out of scope for 9c): image resizing is not
exercised by the load stack.

## 4. Staging run (the acceptance run, AC 4)

**ASSUMPTION (Q412, Q424): staging = the production topology at production size (2 app VMs behind the load balancer,
db-1, the cache Redis, Cloudflare in front or bypassed — decide and write it down), its own database, fakes on.** It
does not exist yet; until it does, AC 4 stays **open**.

Before (one day ahead, 30 min):
1. Staging only: `APP_ENV=staging`, `LOAD_TOOLS_ENABLED=true` **on staging only**, every provider fake/log (PAYMENTS_FAKE,
   COURIERS_FAKE, DOMAINS_FAKE, WEBHOOKS_OUT_FAKE, BILLING_FAKE true; SMS_DRIVER and mailers `log`). Check them on the
   VMs, not in a ticket.
2. Tell the provider/CDN owner: 200 rps from one source for 15 min (Cloudflare may challenge it; allowlist the runner's
   IP or bypass the CDN to the load balancer, and record which).
3. The k6 runner: a separate VM in the same region (not an app VM), `grafana/k6:2.4.0@sha256:d41bb79c…` (the
   `k6` image of `docker-compose.yml`), the repo's `tests/load/`. `LOAD_ALLOWED_HOST=<exact staging host[:port]>`.
4. Seed: `php artisan load:seed --shops=20 --products=50` on one staging app VM (load hosts `load-NN.localhost` must
   resolve to staging for the runner: hosts entries on the runner VM, or the staging equivalents QA documents).
5. Snapshot the API metrics (`/api/v1/internal/metrics` via :8001 from the monitoring VM) and Grafana time range.

Run (20 min): `k6 run mixed.js` with `LOAD_ENVIRONMENT=staging` (scale 1). Watch Grafana: API p95, 5xx, queue ages,
DB CPU, Redis memory (queue and cache), `storeplix_db_replica_*` if the replica is on.

After (30 min): metrics snapshot again; QA's correctness checks (orders = successful checkouts, no duplicate per
idempotency key, stock never negative, stock moved = quantity sold); `php artisan load:clean`; set
`LOAD_TOOLS_ENABLED=false`; attach the k6 summary, the two metric snapshots and the Grafana screenshots to the QA report.
If a threshold fails, do not raise a limit or a threshold: file the bottleneck (DB, php-fpm workers, cache size) and
re-run after the fix.

## 5. What was run locally (INFRA, 2026-12-02)

On a laptop (Docker, x86_64, shared with other work): `load-stack.sh up` end to end (API image built with target
`app`, migrations incl. the audit-log partitioning, 12 php-fpm workers, one `next build`, both storefronts on the same
build id and healthy, connected to `redis-cache-load` as the `storefront` ACL user); `/api/v1/health` and
`/health/ready` 200; `/api/v1/internal/metrics` 404 on the public port and 200 with the token on :8001; no egress from
`api-load`; `k6 inspect` of the four scripts passed; `load-stack.sh seed` created load-01 … load-20 (48 s);
`load-stack.sh run smoke.js` passed every threshold (20 s, API p95 estimate 98 ms over 278 requests, 0 non-2xx,
2 orders, 0 checkout errors, 0 429s, storefront p95 434 ms k6-side); afterwards `redis-cache-load` held 196 entries
(TTL ≤ 86400) and 40 tag markers (no TTL). **Not run**: `storefront.js`, `checkout.js`, `mixed.js` at any scale,
QA's correctness queries, any staging run. The smoke numbers are not an AC figure.

## 6. Production sizing

Not decided here. php-fpm workers, Postgres `max_connections`, cache `maxmemory` and VM sizes come from the staging run
(ASSUMPTION until then).
