# Phase 9c contract: Load test, read replica, audit-log partitioning, Redis ISR cache (binding for API, SF, INFRA, QA, ARCH)

Status: **Draft, 2026-11-29. Proposed defaults are in effect while the PO reviews** (Q418–Q427; same working rule as
PHASE-9B: nothing blocks, nothing here is recorded as PO-accepted yet).
Branch `feat/phase-9c-scale-load` (from `main` after the 9b merge). Roadmap **9.3** (AC: 200 rps storefront, 50
checkouts/min, **API p95 < 500 ms, no errors**) and **9.5**. ADR **0033**. Migration prefix **`2026_12_18_`**.
**No API surface, response, permission or UI change**: openapi stays **1.29.0**; `packages/*` and both SPAs are untouched.

AGENT-CONTRACTS, all earlier phase contracts and API-CONVENTIONS still apply, in particular PHASE-5B §2 (DB roles, RLS),
PHASE-9A (metrics, redaction, rules parity test) and PHASE-9B (Redis `noeviction`, restore checks, PITR).
**Amends** DATABASE-DESIGN `audit_logs`, SYSTEM-ARCHITECTURE §7, ADR 0010 (how the replica and shared cache work).

**Out of scope** (Q427, never fake): automatic failover / HA, sync replication, PgBouncer, Redis Cluster/Sentinel,
partitioning other tables, dropping or archiving audit partitions, a new health component or alert rule, CDN changes,
`compose.prod.yml` / storefront production image (9.6 go-live blockers), CSP and pentest (9d).

## 1. Decisions

| # | Decision | Why |
|---|---|---|
| P9C-1 | **Explicit replica reads only** (Q418). Never Laravel `read`/`write` arrays on any connection. | The tenant GUC is session state: a hidden read PDO has none (empty reads), and shoppers could miss their own writes |
| P9C-2 | Replica is **off by default** (`DB_REPLICA_HOST` empty → primary). Falls back to the primary when unreachable or lag > `DB_REPLICA_MAX_LAG_SECONDS` (10). | Optional capacity, never an availability dependency |
| P9C-3 | `audit_logs` becomes `PARTITION BY RANGE (created_at)`, monthly UTC, Postgres only; sqlite keeps the plain table (Q419). Existing rows are **attached, not copied**. | No long rewrite of an append-only table |
| P9C-4 | Partitions are kept forever; 3 months are created ahead; a `DEFAULT` partition catches anything else (Q420). | An audit insert must never fail |
| P9C-5 | The app and admin roles get **no direct privileges on any partition**; every partition has RLS enabled + forced with no policy. All access goes through the parent. | Direct partition access skips the parent's policies |
| P9C-6 | ISR/data cache on a **separate Redis** (`STOREFRONT_CACHE_REDIS_URL`; empty = Next default) with `volatile-lru`, a `maxmemory` and no persistence (Q421). | The main Redis is `noeviction` and holds queues; a full cache would stop them |
| P9C-7 | Cache **entries always have a TTL; tag markers never do**. | `volatile-lru` can then evict only entries. Losing a marker would bring stale content back |
| P9C-8 | Cache reads **fail open** (error/timeout = miss). A failed tag invalidation is **not** reported as success. | An outage costs speed, not correctness |
| P9C-9 | Load tests use k6 with open-model arrival rates over **20 seeded shops**; **rate limits stay on at production values** (Q422). | 3,000/min/host = 50 rps per shop; turning limits off would test another system |
| P9C-10 | Load tools refuse production and any target outside an allowlist (Q423). | A load test is a DoS when pointed at the wrong host |
| P9C-11 | 9.3 closes only on a **production-like staging run** (Q424). Local runs prove the scripts and give a baseline. | A laptop running every container cannot prove the AC |

## 2. Read replica (API + INFRA)
### 2.1 Connections and helper (API)
- `pgsql_replica` (app role, RLS applies) and `pgsql_admin_replica` (admin role) in `config/database.php`: host/port from
  `DB_REPLICA_HOST` / `DB_REPLICA_PORT` (5432); database and credentials as `pgsql` / `pgsql_admin`; short connect
  timeout (≤ 2 s). Every session is `default_transaction_read_only=on`, and that must survive a reconnect.
- One helper (e.g. `App\Domain\Tenancy\Support\ReplicaDb`) is the only way to reach them. **Use the primary** when: the
  replica is not configured; the driver is not pgsql; the default or platform connection is in a transaction; this
  request or job has already written; the replica is unreachable, not in recovery, or lagging. Cache the health verdict
  ≤ 5 s, and back off 30 s after a failure. A read that fails on the replica connection itself is retried **once** on the
  primary; other query errors are not swallowed.
- **Lag**: `0` when receive LSN = replay LSN **and** the WAL receiver is streaming; otherwise
  `now() - pg_last_xact_replay_timestamp()`. Null or unknown = unhealthy. An idle primary must not read as lag, and a
  disconnected standby must not read as `0`.
- **Tenant reads**: `pgsql_replica` gets `app.tenant_id` / `app.user_id` from `RlsSession` **before the first query**,
  again after every reconnect and tenant switch, and they are cleared wherever they are cleared on the default
  connection. No tenant context → tenant tables return zero rows. The Eloquent tenant scope still applies.
- Cross-tenant reads use `pgsql_admin_replica` only where `PlatformDb` is already allowed (extend the arch test).
### 2.2 Allowlist (Q425; an arch test pins the call sites)
Admin audit log list, admin analytics **reads**, merchant audit log list, merchant analytics/report **reads**.
If a listed endpoint can't move safely, leave it on the primary and say so in the report.
**Never**: auth, sessions, membership or permission checks, tenant/host resolution, the storefront API, cart, checkout,
stock, payments, billing, credits, idempotency, webhooks, aggregators, backup checks, or any read that decides a write.
### 2.3 Metrics
In `/internal/metrics`, only when a replica is configured: `storeplix_db_replica_up` (0/1) and
`storeplix_db_replica_lag_seconds` (absent when unknown). Counter `storeplix_db_replica_fallbacks_total{reason}` with a
fixed reason list. No tenant or host labels. A scrape never fails or hangs because the replica is down.
- **As built (API, 2026-12-02):** `ReplicaDb::tenantRead()` / `platformRead()`, pinned by `ReplicaArchTest`. Call sites:
  merchant `/audit-logs`, merchant `/stores/{store}/reports/{sales,profit,delivery}` (report build on a cache miss),
  admin `/admin/audit-logs` and `/admin/tenants/{tenant}/audit-logs`, admin analytics overview/revenue/tenant metrics.
  **Left on the primary:** the merchant dashboard (mixes stock and plan-limit reads), admin tenant lookup and lists,
  report permission/feature/expense checks. Lag uses `pg_stat_wal_receiver.status`, which needs `pg_read_all_stats`
  on `storeplix_admin` (granted in `infrastructure/replica/replication.sql`); without it the probe falls back to a
  receiver-pid check. Fallback reasons: `in_transaction`, `after_write`, unreachable/not standby/`lagging`/unknown,
  `read_error`. The replica connections don't read `DB_URL`; they use `DB_*` / `DB_REPLICA_*`. Replica Pest tests
  simulate the standby with a second read-only connection; only the probe was checked against a real standby.
### 2.4 Infrastructure (INFRA)
Compose profile **`replica`**: `postgres-replica` (127.0.0.1:**5435**, volume `pgdata_replica`), a streaming standby
made with `pg_basebackup -R`, a physical replication slot, and a least-privilege `REPLICATION` role with no table access.
- Default `docker compose up` must not change. Never recreate or wipe the dev `pgdata`. If the dev primary would need
  risky changes, give the profile its own primary (`postgres-replica-primary`, own volume) and say why.
- A slot for a dead standby retains WAL until the disk fills: set `max_slot_wal_keep_size` and document recovery.
- `pg_hba` limited to the compose network, SCRAM only, password from env and never on a command line.

## 3. Audit-log partitioning (API)
### 3.1 Migration (`2026_12_18_*`, forward-only, Postgres only, no-op on sqlite)
1. Create the partitioned parent with **exactly the current columns, types, defaults and nullability** (read the live
   catalogue; keep the existing `created_at` type). The PK becomes `(id, created_at)`, because Postgres requires the
   partition key in it. IDs are still app-generated ULIDs. Keep every index (`tenant_id,created_at`;
   `subject_type,subject_id`; `tenant_id,action,created_at`; `tenant_id,actor_id,created_at`; `action,created_at`;
   `actor_id,created_at`), the tenant FK with **SET NULL**, and the `actor_type` CHECK, all under names that don't collide.
2. Rename the old table `audit_logs_legacy` and attach it as `FROM (MINVALUE) TO (B)`. `B` is the first month boundary
   after both now and the newest existing row. To keep the `ACCESS EXCLUSIVE` window short, build the matching indexes
   and validate a CHECK on the bound first, so `ATTACH` skips its scan. `CREATE INDEX CONCURRENTLY` can't run inside a
   transaction: if the migration can't be both atomic and online, choose **atomic**, set a `lock_timeout`, measure it
   on ≥ 1 M rows and document the maintenance window. A failure must leave the old table working.
3. Create monthly partitions from `B` (at least 3 months ahead) plus `audit_logs_default`.
4. On the parent: `RlsPolicies::enable`, grants as today (app `SELECT, INSERT` only; admin as today).
   On **every** partition, including legacy and default: RLS enabled + forced, no policies, `REVOKE ALL` from
   `storeplix_app`, `storeplix_admin` and `PUBLIC`. Default privileges grant access to new tables, so this must be an
   explicit step. Roles may be missing in dev.
`down()` may refuse. Never drop data.
### 3.2 Maintenance
- `audit:ensure-partitions {--months=3}` (1–12), scheduled daily on one server. The scheduler's role has no DDL rights, so
  it calls a **SECURITY DEFINER** function owned by the schema owner: fixed `search_path = pg_catalog, public, pg_temp`,
  schema-qualified names, one bounded integer argument (checked again in SQL), table names built only from dates with
  `format('%I')`, `EXECUTE` revoked from PUBLIC and granted to `storeplix_admin` only. Idempotent, with an advisory lock.
  Applies the §3.1 step 4 partition rules to each new partition.
- If `audit_logs_default` holds rows for a month, creating that month fails. The command then exits non-zero, logs a
  fixed event, and **moves or deletes nothing**. The fix is a reviewed manual step (INFRA runbook).
- Gauges: `storeplix_audit_partition_months_ahead`, `storeplix_audit_default_partition_rows` (capped or estimated, so a
  scrape never counts a huge table). Absent on sqlite.
- **As built (API, 2026-12-02):** migration `2026_12_18_000100_partition_audit_logs`, functions installed by
  `AuditPartitions` (`audit_logs_ensure_partitions(int)`, `audit_logs_partition_status()`, admin-only EXECUTE), command
  scheduled daily 02:50 UTC `onOneServer`; a default-partition conflict raises SQLSTATE `SP901`. The default-rows gauge
  stops at 10,000 and is cached 60 s. The migration is **atomic, not online**: audit writes wait for it, and the bound
  CHECK scan runs under ACCESS EXCLUSIVE. Measured on 1 M rows (tmpfs, fsync off, so production is slower): 1 s total,
  longest concurrent read wait 0.25 s, write wait 1.07 s, 0 errors, no rows lost. `storeplix_admin` keeps its existing
  UPDATE/DELETE on the parent; append-only is enforced for the app role only (S381 covers the app role).
### 3.3 Code that must keep working
`AuditLogger` (`create()`, all connections), both audit lists incl. cursor paging, `tenancy:*` RLS enable/re-enable,
`RlsTables` coverage and the forced-RLS catalogue test, `backups:verify-restore` (also check partition RLS and
privileges), `backups:export-tenant-rows`, FK validation, and deleting a tenant (SET NULL on every partition). Catalogue
tests must **recognise** partitions through `pg_inherits` and assert the P9C-5 rules; don't just exempt them.

## 4. Redis ISR / data cache handler (SF + INFRA)
### 4.1 Handler (SF)
- **First read the installed Next 16.4.6 docs** in `node_modules/next/dist/docs/` (`apps/storefront/AGENTS.md`). Use the API
  that backs `fetch` `next.tags` and ISR in this version (`cacheHandler` vs `cacheHandlers`) and cite the doc in the report.
  Set `cacheMaxMemorySize: 0` when the handler is on, so no replica keeps a private copy that others can't invalidate.
- Keys `spsf:{buildId}:e:{sha256(key)}` and `spsf:{buildId}:t:{tag}`. The build id stops two releases reading each other's
  entries; every replica of a release must share it (state how). During a rolling deploy `/api/revalidate` must still
  reach **both** builds, or the staleness must be bounded by TTL: pick one, test it, document it.
- `get`: miss when any of the entry's tags (stored **and** implicit/soft) was invalidated at or after the entry's
  **start** time. A response fetched before an invalidation but stored after it must also miss. Use Redis `TIME`, not
  replica clocks, for ordering where the API allows it; document any race that remains.
- `revalidateTag` honours this Next version's profile/`expire` semantics; `{ expire: 0 }` takes effect on every replica
  on the next request. Entry TTL = Next's expiry capped at `STOREFRONT_CACHE_MAX_TTL` (default 86400; 60–604800).
- Safe round trip of Buffers and Maps for every entry kind (explicit tagged encoding, never `eval` / `v8.deserialize`);
  an unknown or corrupt value is a miss. Entries over 2 MB aren't stored.
- 250 ms per operation, bounded reconnect backoff, no unbounded offline queue, lazy connection (a build never needs
  Redis). Errors are logged at most once a minute, with no URL, password, key or tag.
- If invalidation fails, `/api/revalidate` returns **503** `{error:{code:"revalidate_failed"}}`. If Next doesn't pass the
  handler's error on, make the route detect it. Check that Laravel's caller retries a 503 (read only) and report it.
- **Preview, draft, cart, checkout, order and other per-visitor responses never enter the cache** (existing rule; test it
  against the handler). Keys stay host-separated because the host header is part of Next's fetch key: **prove it with a
  test for two hosts on the same URL**.
- One Redis client dependency is allowed: exact version, released ≥ 14 days ago, no install scripts. SF may edit
  `pnpm-lock.yaml` **for that dependency only**.
- **As built (SF, 2026-12-02):** `cacheHandler` (singular) in `apps/storefront/lib/shared-cache/`; `@redis/client` 6.3.1.
  Third key added: `spsf:builds` (ZSET, no TTL), the build registry that makes invalidations reach both builds during
  a rolling deploy. Shared-mode `/api/revalidate` awaits the Redis write directly, because Next 16.4 doesn't pass the
  handler's error to the route. `next.config.ts` is now a function of the phase (no handler during `next build`).
  Optimised images stay per replica. Details and remaining races: STOREFRONT-ENGINE §5.1.
### 4.2 Infrastructure (INFRA)
Compose profile **`storefront-cache`**: `redis-cache` (127.0.0.1:**6380**): `maxmemory` (256 MB dev), `volatile-lru`,
`save ""`, `appendonly no`, password from env, not published beyond localhost. Add runbook text for sizing, evictions,
flushing (safe: every entry becomes a miss) and why it must never share the queue Redis.

## 5. Load test (QA + API + INFRA)
### 5.1 Data (API) — `load:seed {--shops=20} {--products=50}` and `load:clean`
Shops `load-01` … `load-20` (host `load-NN.localhost`), active, published, with stock for a 10-minute run and working COD
checkout. Idempotent, and goes through the domain Actions where they exist. Both commands **refuse production** whatever
flags are passed, and need `LOAD_TOOLS_ENABLED=true`. `load:clean` deletes only tenants carrying the seeder's own marker,
never by name pattern alone. No real SMS, email, courier or payment calls: refuse unless those drivers are fake/log.
- **As built (API, 2026-12-02):** `app/Domain/LoadTest/**`, `config/loadtest.php`. The seeder's marker is an HMAC of the
  tenant id (keyed by `APP_KEY`) inside the tenant name, so there is no schema change; `load:clean` deletes a tenant only
  when the marker matches its own id. Both commands also require `COURIERS_FAKE=true` and `PAYMENTS_FAKE=true`, besides
  SMS fake/log and `MAIL_MAILER` log/array. Seeded shops keep the fraud guard on, with OTP and advance payment off, so
  load checkouts need distinct phone numbers. Growth plan (no monthly order cap), categories `load-cat-a`/`load-cat-b`,
  products with 100,000 stock topped up on re-run.
### 5.2 Scripts (QA) — `tests/load/**` (k6, plain JS, no npm dependency)
- `storefront.js`: `constant-arrival-rate` **200 rps for 10 min** after a 2-min ramp (home 40 %, collection 25 %, product
  30 %, search/other 5 %), over 20 hosts so no host passes 50 rps.
- `checkout.js`: **50 complete checkouts/min for 10 min** through the same public flow a shopper uses, each with a new
  cart and its own idempotency key. Count **orders created**, not just 2xx responses.
- `mixed.js`: both at once (**the acceptance run**). `smoke.js`: ≤ 30 s, low rate, for CI.
- Thresholds that **fail the run**: API p95 < 500 ms, `http_req_failed` = 0, checks = 100 %, `dropped_iterations` = 0,
  and completed checkouts ≥ 99 % of target with **zero** errors. A 429 is an error, not an ignored status. The AC is about
  **API** latency, so get it from API-side timing (the 9a histograms, compared before and after the run) and report
  storefront latency separately; never present storefront time as the API figure.
- After a run, check correctness: orders = successful checkouts, no duplicate order per idempotency key, stock never
  negative, stock movement = quantity sold.
- Shopper IPs: synthetic `X-Forwarded-For` from documentation/benchmark ranges (`198.18.0.0/15`), only against the
  allowlisted stack. The real per-IP and per-host limits stay on.
- Every script aborts in `setup()` unless the target host is `localhost`, `*.localhost`, a service name of the load
  compose profile, or exactly equals `LOAD_ALLOWED_HOST`. Any `storeplix.com` host is **always** refused.
- Summaries go to the git-ignored `tests/load/results/`, with no tokens, phone numbers or cookies.
### 5.3 Runner and CI (INFRA)
Compose profile **`loadtest`**: `grafana/k6` pinned by version **and digest**, plus two production-mode storefronts
(`next build` + `next start`, never `next dev`) on 127.0.0.1:**3020/3021** with one build id and `redis-cache`, and a
multi-worker API (php-fpm + Nginx, **not** `artisan serve`). `ci.yml` runs `k6 inspect` on each script plus a replica
check and a cache check (§7). The full load is **never** run in CI.

## 6. File ownership (this phase)

| Agent | Owns |
|---|---|
| **API** | `apps/api/**` (incl. `.env.example`, Pest tests) |
| **SF** | `apps/storefront/**`; `pnpm-lock.yaml` for the one Redis client |
| **INFRA** | `infrastructure/**`, `docker-compose.yml`, `.github/**`, `docs/deployment/**` |
| **QA** | `tests/load/**`, `tests/e2e/**`, `docs/development/TESTING.md`, `docs/reviews/phase-9c-*.md`, root `.gitignore` (the results line only) |
| **ARCH** (orchestrator) | this file, every other `docs/**` file, `packages/**`, root `package.json` |

Need a change outside your files? **Put it in your report; don't make it.** Seams between agents:
- API → INFRA: env names in §2.1; the replica needs both app roles. INFRA → SF: `STOREFRONT_CACHE_REDIS_URL`.
- API → QA: the `load:seed` hosts and data in §5.1. INFRA → QA: the `loadtest` service names and ports in §5.3.

### 6.1 Working rules
- Shared working tree: **no** commit, push, branch switch, `git stash`, `git reset`, `git checkout -- <path>` or
  `git clean`. Re-read shared files before each edit. Browser checks use Playwright only.
- **Never** run `migrate:fresh`, `db:wipe`, `down -v` or a volume prune on the dev stack. Use throwaway databases and
  containers. Other projects' containers run on this machine: **never touch one you didn't create.**
- The host has no Node, pnpm, k6 or PHP 8.4, and no `vendor`/`node_modules`. Run tools in containers. Install
  dependencies in **your own copy** under the scratchpad or in your own named volume, never in the shared tree.
- Prefix your containers, volumes and networks `sp9c-<agent>-` (compose: `-p sp9c-<agent>`), don't publish ports unless you
  need them, and remove **only your own** when you finish.
- Docker has about 8 GB of RAM for everyone. Before a heavy step (Next build, full Pest, ≥ 1 M-row migration, load run)
  take the lock with `mkdir <scratchpad>/sp9c-heavy.lock`, write your agent name to a file inside it, and remove it when
  done. Never remove another agent's lock; if it stays held, do other work and report what you couldn't run.
- Images and packages are pinned exactly and ≥ 14 days old. No secrets in files, command lines or output.
- **Report only what you ran**: the command, its result, and what did not run and why. Not run is never "pass".

## 7. Definition of done
**API (Pest, group `scale` + `rls` / `security`)**: every §2.1 fallback; idle primary ≠ lag; disconnected standby ≠ 0;
replica tenant isolation (tenant A, tenant B, no tenant, reconnect, tenant switch, reset between requests); writes through
the replica fail; call-site arch test; no connection has `read`/`write` arrays. Partitioning on real Postgres: existing
rows, columns, indexes, FK and CHECK preserved; month-boundary routing; default partition; direct partition access denied
to both roles; parent isolation and append-only; function bounds, privileges and repeat runs; default-partition conflict
changes nothing; tenant delete; verifier and exporter; sqlite unaffected. Load commands refuse every unsafe setup.
**SF (Vitest)**: round trip per entry kind; corrupt and oversized values; TTL cap; tag markers have no TTL; hard and soft
tag invalidation; in-flight race; two handlers on one Redis agree; two hosts stay separate; personal responses never
stored; Redis down on read (miss) and on invalidation (503); unset URL = Next default; log redaction. Typecheck, lint and
`next build` pass without Redis.
**INFRA**: `docker compose config` with and without each profile (default unchanged); the standby streams, replays, rejects
writes and recovers after a restart; Redis settings verified live, with entries evicted under pressure and tag markers
kept; runbooks (replica, partitions, cache, load test); CI jobs added to `ci-ok`.
**QA**: scripts pass `k6 inspect`; the target guard is tested, refusals included; e2e spec `phase9c-cache.spec.ts` (publish
shows on both storefronts); QA report `docs/reviews/phase-9c-qa.md` with an AC table (pass / fail / **not run**).

### 7.1 Security checklist (SECURITY T50)
- **S378** replica tenant reads are isolated, also after reconnects and tenant switches; no tenant = no rows.
- **S379** replica sessions are read-only and limited to the allowlist. · **S380** no direct partition access; RLS forced on all.
- **S381** audit rows stay append-only; maintenance never moves or drops them. · **S382** the definer function is bounded, has a fixed search path and is admin-only.
- **S383** the cache never stores personal, draft or preview data, and hosts never share an entry.
- **S384** cached values are decoded safely and capped in size. · **S385** the cache Redis has a password, is private and is separate from the queues.
- **S386** load tools refuse production and unlisted targets; limits stay on. · **S387** no secrets or personal data in logs, metrics or results.

### 7.2 Acceptance criteria
1. Allowlisted reads use a healthy replica. Stopping it or making it lag moves them to the primary with no user-visible
   error, and tenants stay isolated throughout.
2. On a copy with ≥ 1 M audit rows, the migration keeps every row and records its lock time; new rows land in the right
   month; direct partition access is denied.
3. With two storefronts, one `/api/revalidate` call updates both on the next request; with the cache Redis stopped, pages
   still load.
4. `mixed.js` passes every threshold and the correctness checks on production-like staging (Q424). **Open until that run
   exists**; a local run is only a baseline.
5. S378–S387 each have a test or CI check; existing suites stay green.
