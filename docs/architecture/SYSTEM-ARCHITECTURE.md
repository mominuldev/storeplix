# System Architecture

Status: Accepted (Phase 0). Related ADRs: 0001, 0002, 0003, 0009, 0010.

## 1. Context diagram

```mermaid
flowchart LR
  Shopper((Shopper)) -->|https any-host| CF[Cloudflare<br/>DNS + CDN + SSL for SaaS]
  Merchant((Merchant)) -->|app.storeplix.com| CF
  Admin((Platform admin)) -->|admin.storeplix.com| CF
  CF --> NGX[Nginx ingress]
  NGX -->|*.storeplix.com + custom hosts| SF[Storefront<br/>Next.js :3000]
  NGX -->|app.| MD[Merchant SPA<br/>static assets]
  NGX -->|admin.| SA[Super-admin SPA<br/>static assets]
  NGX -->|api.storeplix.com| API[Laravel API :8000]
  SF -->|server-to-server<br/>X-Storefront-Host + X-Storefront-Key| API
  MD -->|Bearer + X-Tenant-Id| API
  SA -->|Bearer platform role| API
  API --> PG[(PostgreSQL 16)]
  API --> RD[(Redis<br/>cache, queues, rate limits)]
  API --> S3[(S3-compatible storage)]
  W[Queue workers<br/>Horizon] --> PG
  W --> RD
  W -->|payments, couriers, DNS, SMS, mail| EXT[External providers]
  EXT -->|webhooks| API
  API -->|revalidate tag| SF
  S3 --> CF
```

## 2. Components and responsibilities

| Component | Responsibility | Never does |
|---|---|---|
| `apps/api` | Single source of truth: auth, tenancy, business logic, persistence, provider integrations, webhooks | Render HTML for shoppers |
| Queue workers | Same codebase as API (`php artisan horizon`); DNS checks, emails, courier sync, webhook processing, image processing, revalidation calls | Run without tenant context for tenant data |
| Scheduler | `php artisan schedule:work` single instance; domain re-checks, subscription renewals, abandoned carts | — |
| `apps/storefront` | One Next.js deployment serving every store; resolves store by `Host`, fetches render data from API, renders theme | Hold secrets beyond `STOREFRONT_API_KEY`; query DB; run merchant JS |
| `apps/merchant-dashboard` | Merchant SPA; all writes through tenant routes and `/api/v1/stores/{store}/*` | Call storefront or admin endpoints |
| `apps/super-admin` | Platform admin SPA; `/api/v1/admin/*` | Use merchant tokens |
| PostgreSQL | Shared DB, shared schema, `tenant_id` column + RLS (phased) | — |
| Redis | Cache (tenant-prefixed), queues, rate limiter, locks, sessions for storefront carts (token lookup) | Be the source of truth |
| S3 storage | Media under `tenants/{tenant_id}/...`; served via CDN | Serve executable content |
| Cloudflare | DNS for platform domain, CDN, WAF, SSL for SaaS custom hostnames | — |

## 3. Hostnames

| Host | Target |
|---|---|
| `storeplix.com`, `www.` | Marketing site (out of scope; storefront app can host later) |
| `app.storeplix.com` | Merchant SPA |
| `admin.storeplix.com` | Super-admin SPA (IP allowlist / Cloudflare Access in prod) |
| `api.storeplix.com` | Laravel API |
| `{slug}.storeplix.com` | Storefront (wildcard) |
| merchant custom hosts | Storefront via Cloudflare custom hostname → fallback origin |
| Dev | `api` localhost:8010, merchant :5183, admin :5184, storefront `demo.localhost:3010`; `PLATFORM_DOMAIN=storeplix.test` |

Reserved slugs (cannot be store slugs): `app, admin, api, www, mail, cdn, static, assets, status, help,
docs, blog, shop, store, storeplix, dashboard, billing, support, ns1, ns2`, any slug < 3 chars.

## 4. Key request flows

### 4.1 Storefront page
1. Shopper requests `https://acme.storeplix.com/products/tee`.
2. Next.js `middleware.ts` normalizes host (lowercase, strip port, strip trailing dot, punycode) and
   rewrites to `/_store/[host]/products/tee` (internal segment; host becomes a cache dimension).
3. Server Component calls `GET /api/v1/storefront/config` and `/storefront/products/{slug}` with
   `X-Storefront-Host: acme.storeplix.com` and `X-Storefront-Key`. Fetches are tagged
   `store:{store_id}` / `product:{id}` for on-demand revalidation (see STOREFRONT-ENGINE.md).
4. API resolves store from `store_domains` (Redis-cached 60 s, busted on domain change); 404 → storefront
   renders platform "store not found" page with `noindex`.

### 4.2 Merchant write
SPA → `POST /api/v1/stores/{store}/products` with Bearer + `X-Tenant-Id` → `auth:sanctum` → `tenant` middleware
(membership check, binds `TenantContext`) → `store` middleware (binds `StoreContext`; foreign store → 404) → Form Request → Policy → Action → Eloquent (scoped) →
domain event → listeners (queue) e.g. `RevalidateStorefront`, `WriteAuditLog`.

### 4.3 Checkout & payment
Storefront → `POST /storefront/checkout` (Idempotency-Key) → order `pending_payment` + stock reservation →
gateway `initiate` → redirect shopper → gateway callback/webhook → server-side `verify` with provider →
order `paid` → stock committed → events. Redirect query params are never trusted (ADR 0006, 0007).

## 5. Laravel internal structure

```
app/
  Domain/<Module>/            Catalog, Orders, Customers, Inventory, Checkout, Payments, Shipping,
                              Stores, Domains, Themes, Billing, Identity, Audit
    Models/ Actions/ Events/ Listeners/ Policies/ Data/ (DTOs) Enums/ Jobs/
  Http/
    Controllers/Api/V1/{Merchant,Storefront,Admin,Auth}/
    Requests/ Resources/ Middleware/
  Support/Tenancy/            TenantContext, TenantScope, BelongsToTenant, middleware, job middleware
  Integrations/{Payments,Couriers,Sms,Dns}/   driver contracts + implementations
```
Modules communicate via Actions and domain events, not by reaching into each other's tables.

## 6. Environments
`local` (Docker Compose: postgres, redis, minio, mailpit) · `ci` (ephemeral Postgres/Redis services) ·
`staging` (prod-like, separate Cloudflare zone `storeplix-staging.com`) · `production`.
Config strictly via env; `packages/config` holds frontend env schemas (Zod) that fail build on missing vars.

## 7. Scaling posture (ADR 0010)
Stateless API and storefront containers behind Nginx/load balancer, horizontally scaled. Horizon workers
scaled per queue (`default`, `webhooks`, `notifications`, `domains`, `media`). Postgres primary + an
optional read replica (Phase 9c, ADR 0033) used only by explicit, allowlisted reads, never by Laravel `read`/`write`
connections (they would lose the tenant setting). Redis single primary with persistence (`noeviction`); separate
logical DBs for cache vs queues. The shared storefront ISR cache has its own Redis (`volatile-lru`, no persistence, ACL user `storefront` limited to `spsf:*` keys; STOREFRONT-ENGINE §5.1). Laravel config caching (`php artisan optimize`) is not yet safe: `bootstrap/app.php` reads `TRUSTED_PROXIES` with `env()` (Q428). Storefront HTML cached at Cloudflare edge with short TTL + tag revalidation.

## 8. Observability (decided in Phase 9a: PHASE-9A-CONTRACT, ADR 0031)
- **Logs:** every API, worker, scheduler and storefront line is one JSON object on stdout with `request_id`
  (`X-Request-Id` accepted when well-formed, else a ULID, returned on every response and forwarded storefront → API),
  `tenant_id`, `store_id`, `user_id` / `platform_user_id`, route, and job name/queue/attempt for queued work (Laravel
  `Context`, which follows jobs). One shared redaction rule set (PHP `Redactor`, TS `redactForTelemetry`) removes secrets
  and masks phone numbers. Grafana Alloy ships container logs to **Grafana Loki** (labels `service`, `level` only;
  14-day retention). Better Stack is the managed alternative.
- **Errors:** Sentry-compatible SDKs in the API, both SPAs and the storefront; off without a DSN; no default PII,
  tenant/store/request tags, release = git SHA; no tracing yet (OpenTelemetry later).
- **Metrics:** in-house Prometheus text at `/api/v1/internal/metrics` (bearer token, internal Nginx listener only),
  counters shared through a dedicated Redis DB; labels from fixed sets (route name, status class, queue, provider,
  component), never tenants. Phase 9c adds `storeplix_db_replica_up`, `storeplix_db_replica_lag_seconds`,
  `storeplix_db_replica_fallbacks_total{reason}` (only when a replica is configured),
  `storeplix_audit_partition_months_ahead` and `storeplix_audit_default_partition_rows`. Prometheus (15 days), node/postgres/redis exporters, Alertmanager (email + webhook) and
  Grafana dashboards run in the docker compose `observability` profile, ideally on their own VM.
- **Health:** `GET /api/v1/health` (liveness), `GET /api/v1/health/ready` (DB write+read, Redis, queue, storage,
  Gotenberg; 200/503, names and outcomes only), storefront `GET /api/health`. `health:check` actively checks internal
  components and queues every minute; provider health is **passive**, from the platform's own outbound calls (host-mapped,
  1-minute Redis windows). 5-minute `health_samples` (30 days) drive uptime and sparklines.
- **Alerts and incidents:** seven rules (5xx rate, p95, queue wait, DB CPU, Redis memory, scheduler heartbeat, provider
  down) in `config/observability.php`, mirrored in Prometheus rules (paging path) and evaluated in-app every minute,
  which opens one platform incident per firing rule + component. Staff work incidents in the super admin
  (`view_system_health`, `manage_incidents`).

## 9. Backups and recovery (decided in Phase 9b: PHASE-9B-CONTRACT, ADR 0032)
- **PostgreSQL** (system of record): self-run 16 with **pgBackRest** (managed provider PITR is the documented
  alternative, Q410) — continuous WAL archiving (`archive_timeout` 30 s, RPO ≤ 5 min), full backup Sunday + differential
  daily at 02:00 Asia/Dhaka, 14-day PITR window, repository in an S3-compatible bucket in a **separate account**,
  encrypted (aes-256-cbc). RTO target < 1 h, proven by a **monthly timed restore drill** into a scratch database with
  twelve checks (`backups:verify-restore`).
- **Reporting:** the backup host posts every run, drill and a 15-minute status snapshot to internal endpoints
  (`BACKUP_REPORT_TOKEN`, internal Nginx listener only). The API turns them into the `backups` health component and three
  alert rules (base backup > 26 h, WAL failing/lag > 10 min, drill > 35 days) that open incidents like any 9a rule; staff
  see a read-only Backups page. No backup or restore can be started from any web surface.
- **Redis** is not backed up (AOF everysec); its loss costs queued jobs, sessions and caches, recovered by scheduled
  sweeps. **Object storage** uses bucket versioning (30 days) and replication to the backup account.
- **Runbooks:** `docs/deployment/` (DEPLOY, ROLLBACK, BACKUP-RESTORE, INCIDENT-RESPONSE, ALERTS) for on-call;
  RUNBOOK.md is the per-phase reference.
