# QA gate: Phase 9c (read replica, audit partitions, shared ISR cache, load tests)

Date: 2026-12-02 · Branch `feat/phase-9c-scale-load` (shared tree, uncommitted) · Contract PHASE-9C §7 (AC 1–5,
S378–S387). Reviewer: QA agent.

- First pass: 09:59–10:05 UTC. The other agents were still building, so most items were not run.
- **Re-gate: 10:48–11:35 UTC**, on the final tree. INFRA was still editing `ci.yml` at the time; I did not review it.

**Verdict.** No defect open in API, SF or INFRA code at High or Medium. The load scripts, the correctness check and
the two-storefront cache checks pass on a local `loadtest` stack at a small scale (baseline only).

Still open:
- **AC 4** waits for a production-like staging run (P9C-11).
- **AC 1 and AC 2** were not run by QA: no replica drill, no 1 M-row migration.

## 0. Findings

Severity: High = isolation or data loss, a secret leak, or a check that can't catch a regression.

| ID | Sev | Owner | Where | Status / failure case |
|---|---|---|---|---|
| P9C-QA-R1 | Medium → **fixed** | API + INFRA | `apps/api/app/Domain/Tenancy/Replica/PgReplicaProbe.php:31`, `infrastructure/replica/replication.sql:73` | Was: an idle primary read as lag, so the replica was never used on a quiet system. Now `storeplix_admin` gets `pg_read_all_stats` (and `storeplix_app` is refused it), and the probe uses `pg_stat_wal_receiver.status`. **Residual (Low):** without the grant the probe falls back to "a receiver pid exists". A standby whose receiver process exists but isn't streaming (waiting or restarting), with receive LSN = replay LSN, then reads lag 0 for up to the 5 s verdict TTL. §2.1 says a disconnected standby must not read 0. This is acceptable only because the grant is mandatory; READ-REPLICA.md should state that production needs it. |
| P9C-QA-I1 | Low → **fixed** | INFRA | `docker-compose.yml` `redis-cache-load` | The load stack now has its own cache Redis on the `load` network only. ACL checked live: `default` user off; `storefront` limited to `~spsf:*`, without `@admin` / `@dangerous` (`FLUSHALL` → `NOPERM`); a separate `ops` user. |
| P9C-QA-S1 | Low | SF | `apps/storefront/lib/shared-cache/handler.ts:197,207` (`lookup` + `markersFor`) | On a **slow** cache Redis (not down) a hit can take 2 × 250 ms: one round trip for the lookup, one for markers of tags stored in the entry. A page with several sequential cached fetches then slows by up to 0.5 s per fetch before it fails open. A down Redis fails at once (measured below), so this only matters for a degraded Redis. |
| P9C-QA-S2 | Info | SF / INFRA docs | `app/api/revalidate/route.ts:37-48`, Laravel `RevalidateStorefront` | When Redis rejects every retry (5 tries, about 12.6 min), the change still shows **within the fetch's own `revalidate` (300 s for catalog and config) plus one request**. The 24 h entry TTL does not set the limit. Worth one sentence in STOREFRONT-CACHE.md. |
| P9C-QA-A1 | Info | ARCH | parent ACL `storeplix_admin=arwd` | S381 append-only holds for the app role. The admin role keeps UPDATE/DELETE through the parent, inherited "as today". |
| P9C-QA-Q1 | Low → **fixed** (QA) | QA | `tests/load/lib/scenarios.js` | My own bug. `storefront.js` at 20 rps **dropped 8 of ~13,000 iterations**: too few VUs were pre-allocated, and k6 drops iterations while it starts new VUs. Now `max(20, 2 × rps)` pre-allocated (checkout `max(10, n)`). `mixed.js` afterwards: 0 dropped. |

**SF handler review, no defect found:**

- **Stale content after an invalidation and the in-flight race.**
  - An entry stores the Redis `TIME` taken at its lookup. It is a miss when any tag (stored, explicit or implicit) has
    `x ≥ start`. A fetch started before an invalidation and stored after it therefore misses.
  - A ties-or-later rule makes equal times miss.
  - The marker `ZADD GT` never moves a marker backwards.
  - A `set` without a recorded start is never stored, and the old copy is removed.
  - A late `SET` after a client timeout still carries its old start.
- **Rolling deploys.** The build registers in the same pipeline, before `TIME`, so any later invalidation reads a
  registry that contains it. Markers are written for every build registered in the last 8 days. The prune race is
  documented.
- **Two hosts.** Next's fetch key includes `X-Storefront-Host`. Proven live below.
- **Per visitor.** Cart, checkout, order, availability and preview requests are `no-store` at the source
  (`buildCommerceRequest`, `buildStorefrontRequest`). The handler also refuses `no-store` and `Set-Cookie` values.
- **Fail-open.** Get errors return a miss. Invalidation errors return 503 `revalidate_failed`, which Laravel retries.
  The build never needs Redis. Logs are redacted.

## 1. QA deliverables

| Path | Content |
|---|---|
| `tests/load/{smoke,storefront,checkout,mixed}.js` + `lib/` | k6 2.x, open model, 20 shops, thresholds per §5.2 |
| `tests/load/lib/target-guard.js` + `test/target-guard.test.mjs` | Allowlist guard. `storeplix.com` is always refused, redirects are never followed, `*.localhost` is pinned to loopback |
| `tests/load/lib/{prom,api-latency}.js` | API p95 from the 9a histogram (before and after the run) |
| `tests/load/correctness/check.{sh,sql}` | Read-only checks after a run (`*_load` database, BYPASSRLS role) |
| `tests/e2e/specs/phase9c-cache.spec.ts` | Host separation + publish-on-both. Skips (never passes) without the stack. `LOAD_API_CONTAINER` added at the re-gate |
| `tests/load/README.md`, `docs/development/TESTING.md` §2c and §2e, `.gitignore` | How to run, what is left untested, limits of the p95 method |

**Checkout.** Pages and route handlers go through the storefronts. The four Server Actions call the API directly with
the storefront key, using the same headers and bodies. Left untested: the action layer, the storefront CPU those
POSTs cost, the browser, and the OTP flow (README §3). `load:seed` turns OTP and advance off through
`GuardSettings::update`. The guard stays on. Every checkout uses a distinct phone number, so the duplicate and
daily-limit rules don't trigger.

**API p95.** Measured as `after − before` of `storeplix_http_request_duration_seconds_bucket`, shopper routes only.
0.5 s is a bucket bound, so the count is exact. Limits:
- inclusive (≤ 500 ms);
- Nginx and the php-fpm queue are not timed;
- routes are pooled;
- the figure is only clean on an isolated API (README §4).

## 2. Re-gate runs (heavy lock held 10:48–11:35 UTC; project `sp9c-qa-load`, destroyed afterwards)

Stack: `infrastructure/loadtest/load-stack.sh up`, then `seed`. 20 shops × 50 products, in 42 s.

| Run | Run id | Rate | API p95 (histogram) | Storefront p95 / p99 (k6) | Orders / units / errors / replays | Failed / checks / dropped / 429 | Thresholds | Correctness |
|---|---|---|---|---|---|---|---|---|
| `smoke.js` | mx60ehnjfuq0 | 4 rps + 4/min, 20 s | ≤ 500 ms, est. 93 ms, 294 req, 0 non-2xx | 541 / 914 ms (cold) | 2 / 3 / 0 / 1 | 0 / 100 % / 0 / 0 | all passed | 11/11 PASS |
| `storefront.js` | mx60fme2peyh | 0.1 = 20 rps, 2 + 10 min | ≤ 500 ms, est. 148 ms, 8,779 req, 0 non-2xx | 298 / 720 ms | none (no checkout) | 0 / 100 % / **8** / 0 | **dropped crossed** → P9C-QA-Q1, fixed | 11/11 PASS (0 orders) |
| `checkout.js` | mx60xbqo7m6z | 0.2 = 10/min, 10 min | ≤ 500 ms, est. 146 ms, 1,472 req, 0 non-2xx | 175 / 196 ms | **101** / 151 / 0 / 11 | 0 / 100 % / 0 / 0 | all passed | 11/11 PASS |
| `mixed.js` (after the fix) | mx61atzvxm41 | 0.1 = 20 rps + 5/min | ≤ 500 ms, est. 96 ms, 9,498 req, 0 non-2xx | 146 / 212 ms | **51** / 76 / 0 / 6 | 0 / 100 % / 0 / 0 | all passed | 11/11 PASS |

Correctness covers: orders = checkouts, units, no duplicate per key, completed idempotency rows = orders, none stuck,
storefront COD only, no negative or oversold stock, `committed` = open order lines on every load-shop stock row, and no
ledger rows during the run. The check ran as `storeplix_admin` on `storeplix_load`, read-only.

Cache checks:
- **Spec, chromium, Playwright 1.65.1 image `@sha256:1507cbfc…`.** "Two shops on the same URL never see each other
  through either storefront" **passed**: `/` and `/search?q=a`, each host twice through each storefront. "Published
  change shows on both" was **skipped** by the spec: running it in a container needs the Docker socket, and the
  sandbox refused to mount it. So I ran the same steps from the host (below).
- **Publish on both, from the host.** I renamed `load-product-050` on `load-01` through Eloquent
  (`docker exec … tinker`), which drives the real observer → job → queue → `/api/revalidate` on storefront A only.
  Both storefronts were warmed on the old name first. New name visible after **552 ms (A) and 84 ms (B)**; then 596 ms
  and 156 ms on a second round. The old name stayed absent on 4 more rounds of both. `load-02` on the same path and on
  search never showed the new name. Restoring the name was visible on both within 230 ms.
- **Cache Redis stopped.** `/`, a PDP and `/c/load-cat-a` on `load-03` returned 200 with the right shop on both
  storefronts in 196–243 ms. `POST /api/revalidate` → **503 `revalidate_failed`**. After restart → 200, and both pages
  came back.
- **Live Redis.** `volatile-lru`, `save ""`, `appendonly no`. 200 sampled entries all had a TTL; 40 tag markers all had
  none. One build in the registry.
- **Logs and metrics after all runs** (`api-load` 42k lines, `queue-load`, `nginx-load`, both storefronts, cache
  Redis): 0 BD phone numbers, 0 storefront keys, 0 metrics tokens, 0 `Bearer`, 0 `sp_cart=`. The metrics scrape has no
  host, tenant or phone label. The result files contain none of these either.
- **Unit tests and inspect.** `node --test` 32/32. `k6 inspect` on all four scripts after the fix: all OK.
- **`load:clean`:** 20 tenants and 20 users deleted. Then `destroy` for `sp9c-qa-load` only: no `sp9c-qa*` container,
  volume or network is left. The image `storeplix-api:load` was rebuilt by `up` (a shared tag).

First pass, still valid:
- Guard refusals: five unsafe configurations exit 107 before any request is sent.
- Correctness check on a throwaway Postgres: pass case, fail cases and refusal cases all behave.
- Partition probes on INFRA's load DB (below).

## 3. Acceptance criteria (§7.2)

| # | Result | Evidence |
|---|---|---|
| 1 Replica reads, fallback, isolation | **not run** | No replica drill or Pest run by QA. R1 fixed in code and grant; INFRA's `replica-check.sh` / `api-live-check.php` cover it (not run by QA) |
| 2 ≥ 1 M audit rows migrated, lock time, routing, direct access denied | **not run** | No 1 M-row copy migrated by QA. Direct access denied: S380 |
| 3 Two storefronts: one revalidate updates both; cache down → pages load | **pass** (local) | §2: publish visible on A and B within 0.6 s, old content never returned, other shop untouched; cache Redis stopped → pages 200 on both, revalidate 503 |
| 4 `mixed.js` thresholds + correctness on staging | **not run** (open, P9C-11) | Local baseline at 0.1 scale: all thresholds and correctness passed (mx61atzvxm41). Not evidence for the AC |
| 5 S378–S387 covered; suites green | **not run** | Table below. Pest, Vitest and CI were not run by QA |

## 4. Security checklist (§7.1)

| Item | Result | Evidence |
|---|---|---|
| S378 replica tenant isolation | **not run** | Code review, no defect. `ReplicaDbTest` not run by QA |
| S379 replica read-only, allowlist only | **not run** | Read-only `server_options`; 4 call sites = Q425; arch test not run |
| S380 no direct partition access, RLS forced | **pass** | Load DB, PG 16.15, 10:03 UTC: 5 partitions forced with 0 policies and owner-only ACL; direct `SELECT` denied for app and admin; the parent works |
| S381 append-only; maintenance moves/drops nothing | **not run** | App role `ar` only. Admin `arwd` is inherited (A1). SP901 path not exercised |
| S382 definer bounded, fixed search_path, admin-only | **pass** | `prosecdef`, `search_path=pg_catalog, public, pg_temp`, ACL owner + admin, app EXECUTE denied, `months=13` → 22023 |
| S383 no personal/draft/preview data cached; hosts never share | **pass** (local) | Spec test 1 passed. `load-02` never saw `load-01`'s change on the same path. Code: per-visitor fetches are `no-store`, plus the handler refusal. Preview not exercised live |
| S384 safe decode, size cap | **not run** | Code review only (plain `JSON.parse` plus type checks, 2 MB cap). SF Vitest not run by QA |
| S385 cache Redis password, private, separate | **pass** (load stack) | ACL live: `default` off, `storefront` → `NOPERM` on `FLUSHALL`. `load` network only. Separate from `redis-load` (noeviction) |
| S386 load tools refuse production / unlisted targets; limits on | **pass** | Guard 32/32 plus five live refusals. k6 on the internal network. Production rate limits held: 0 × 429 across all runs. `load:seed` / `load:clean` refusals not run by QA (API Pest) |
| S387 no secrets or personal data in logs, metrics, results | **pass** (load stack) | §2 log, metrics and results scan: 0 hits |

## 5. Not run, and why

- Staging run (AC 4). Full 200 rps (not on a shared 8 GB laptop).
- Replica drill (AC 1) and 1 M-row migration (AC 2): INFRA and API own these.
- Pest, Vitest, `next build`: the other agents own these.
- `ci.yml`: still being edited at the re-gate.
- The spec's publish test **inside** Playwright: the Docker socket mount was refused, so it ran host-side with the same
  steps (§2).

## 6. Needed from others

- **API / INFRA docs:** state in READ-REPLICA.md that the `pg_read_all_stats` grant is required in production (R1
  residual).
- **SF:** optionally cap the hit path at one 250 ms budget (S1); add the S2 sentence to STOREFRONT-CACHE.md.
- **INFRA:** none blocking. `ci.yml` already runs `k6 inspect` and `node --test tests/load/test`.
