# Phase 9a contract: Observability — logs, errors, metrics, health, alerts, incidents (binding for ARCH, API, ADMIN, WEB, SF, INFRA, QA)

Status: **Accepted, 2026-11-28 — PO (product owner) set the Phase 9 split and accepted the proposed defaults for
Q370–Q387**. Q388 (on-call recipients), Q389 (Sentry hosting), Q390 (where the monitoring stack runs in production) and
Q391 (DB CPU source on managed Postgres) stay **open — default in effect**; Q392 is a record-only later row (open).
Branch `feat/phase-9a-observability` (from `main` after the 8.9 merges).
Roadmap task **9.1** "Observability: centralized logs, Sentry, metrics dashboards, alerts" (Figma section `2154:11570`
"Platform · Observability (Phase 9a)", FIGMA-INDEX "Phase 9a — Observability (super admin)"; un-hides Q106). AC: **"Every
log line of the API, workers and storefront is structured JSON with a request id and tenant context, shipped to Loki
with secrets and phone numbers redacted; errors from all four apps reach a Sentry-compatible endpoint; Prometheus scrapes
API, queue, provider and infrastructure metrics and Alertmanager emails on 5xx rate, p95 latency, queue wait, DB CPU,
Redis memory, scheduler heartbeat and provider failures; platform staff see live integration health and work incidents
from open to resolved in the super admin; everything except Loki/Prometheus/Grafana runs with the observability profile
off"** (§14).

Everything in AGENT-CONTRACTS.md, PHASE-2 … PHASE-8-9D contracts and docs/api/API-CONVENTIONS.md still applies.
PHASE-8-1 (platform staff, `platform.can:*`, `pgsql_admin` / `PlatformDb`, platform audit rows), PHASE-8-9B §4.7
(SMS provider health used as an input here), PHASE-8-9C §2.2 / §3 (platform permission pattern, `[P]` platform tables
without RLS, app-role grants) and PHASE-8-9D P89D-17 (`SafeHttpClient`, fixed provider hosts) apply in full. **Amends**
PHASE-8-1 §2.1 (two new platform permissions, §2), PHASE-8-1 nav (Integration health returns to the super-admin sidebar,
Q106), SYSTEM-ARCHITECTURE §8 (replaced by the decided design) and AGENT-CONTRACTS ownership for this phase only (§13:
an **INFRA** builder owns the QA-owned infra paths it lists; QA keeps `tests/e2e/**` and review reports).
Machine-readable spec: `docs/api/openapi.yaml` **v1.28.0** (tags `system`, `internal`, new `admin-observability`).
ADR **0031** (new). Product defaults: OPEN-QUESTIONS **Q370–Q392**.

### Phase 9 split (roadmap, Q370)

| Sub-phase | Roadmap tasks | Contract |
|---|---|---|
| **9a** | 9.1 observability | this file |
| 9b | 9.2 backups / PITR + restore drill, 9.6 runbooks | later |
| 9c | 9.3 load test (k6), 9.5 read replica, audit-log partitioning, Redis ISR cache handler | later |
| 9d | 9.4 security hardening (pentest, dependency audit, CSP) | later |

### Scope

**One API PR, one INFRA PR, one ADMIN PR, one WEB+SF PR, one QA gate.** All build against the types and client written
here (§12).

| Area | Owner | Ships |
|---|---|---|
| **Logs** | API, SF, INFRA | JSON log lines with request id + tenant context + job context; redaction; Loki + Alloy (§3) |
| **Errors** | API, ADMIN, WEB, SF | Sentry SDKs in all four apps, off when the DSN is empty, scrubbed (§3.4) |
| **Health endpoints** | API, SF | `GET /api/v1/health/ready`; storefront `GET /api/health` (§4) |
| **Metrics** | API, INFRA | `GET /api/v1/internal/metrics` (Prometheus text, bearer token); Prometheus, exporters, Alertmanager, Grafana (§4.3, §8) |
| **Health model** | API | `health:check` (active internal checks), passive provider health from outbound calls, 5-minute samples, status logic (§5) |
| **Alert rules** | API, INFRA | Seven rules in `config/observability.php`, mirrored in Prometheus rules; in-app evaluator opens incidents (§6) |
| **Incidents** | API, ADMIN | Two platform tables, open / edit / update / note / resolve, audit, on-call email (§7) |
| **Super-admin screens** | ADMIN | Integration health, Incidents list, Incident detail, three dialogs, sidebar status line, nav badge, dashboard card (§9) |
| **Docs + types** | ARCH | openapi 1.28.0, `packages/types`, `packages/api-client` (**written**, §12), ADR 0031, DATABASE-DESIGN §5.17, SECURITY T48, SYSTEM-ARCHITECTURE §8, OPEN-QUESTIONS, roadmap |
| **QA** | QA | `phase9a-*.spec.ts`, Pest groups `observability`, `incidents` (§14) |

**Out of scope** (hide, never fake; Q387): public or merchant-facing status page; notifying merchants and the incident
merchant message composer; per-merchant impact (affected merchants table, bookings delayed); retry-queue actions (replay,
pause, reroute, replay DLQ); escalate to Pathao / provider status pages; Paperfly, CarryBee, aamarPay cards; SMS delivery
by operator and Meta events breakdowns; maintenance incidents / scheduled maintenance; PagerDuty, Slack, on-call
rotation; tracing (OpenTelemetry — later); log retention beyond the defaults in P9A-14; Sentry source-map upload (Q392);
mobile super-admin frames (desktop-only, cards go 2-up then 1-up below `lg`).

### Conventions in this file
- **Component** = one monitored thing with a status (8 internal + 12 providers, `HEALTH_COMPONENTS`). **Queue component**
  = `queue:{name}` (15 queues), used by alert rules and incidents but shown as queue rows, not cards.
- **Window** = one UTC minute bucket in Redis. **Sample** = one 5-minute row in `health_samples`.
- `[P]` = platform table (no `tenant_id`, no RLS; grants listed per table). **SA** super_admin, **BI** billing, **SU**
  support, **RO** read_only.
- Times: UTC `timestamptz`; super admin shows Asia/Dhaka. Local runs: api **:8010**, super-admin **:5184**, merchant
  **:5183**, storefront **:3010**; observability profile: Grafana **:3011**, Prometheus **:9090**, Alertmanager **:9093**,
  Loki **:3100** (all bound to 127.0.0.1).

### Standing rules for every agent
- Browser checks: Playwright only. Shared working tree: never `git stash`, `git reset`, `git checkout -- <path>`; touch
  only owned files (§13). Re-read shared-read files before each Edit. Never `migrate:fresh` the local dev DB.
- New dependencies (Q374), exact pins released ≥ 14 days before install: **`sentry/sentry-laravel`** (API),
  **`@sentry/react`** (merchant-dashboard, super-admin), **`@sentry/nextjs`** (storefront). Nothing else: metrics,
  redaction, health and the Prometheus text format are in-house (P9A-11). Container images (INFRA) pinned to exact tags
  (no `latest`), ≥ 14 days old: Prometheus 3.x, Alertmanager 0.28+, Grafana 12.x, Loki 3.x, Grafana Alloy 1.x,
  node-exporter, postgres-exporter, redis_exporter.
- **No tenant, store or user label in any metric** (P9A-12). Tenant context lives in log lines and Sentry tags only.
- **Secrets and phone numbers never reach a log line, Sentry event, metric or health response** (P9A-8).
- **Nothing changes for merchants or shoppers**: no merchant route, storefront page or response shape changes except
  the added `X-Request-Id` header.

---

## 0. Summary and goals
Before launch the platform needs to know when it is broken before merchants tell it. 9a adds the four classic signals
(logs, errors, metrics, health) with self-hosted, cheap defaults, and gives platform staff one screen that says what is
broken now and one place to work an incident. Provider health is measured from the calls the platform already makes —
no probing with merchant credentials. The whole super-admin feature works from the API's own checks, so a local stack
without Prometheus shows real data.

## 1. Decisions (with rationale)

| # | Decision | Why |
|---|---|---|
| P9A-1 | **Scope and split** (Q370): 9a = roadmap 9.1 only; 9b/9c/9d per the table above | Each part has its own reviewers and risk |
| P9A-2 | **Self-hosted by default** (Q372): Grafana **Loki** for logs, **Grafana Alloy** as the shipper (Promtail reached end of life in 2026; Alloy is its supported successor and reads the same Docker logs), Prometheus + Alertmanager + Grafana, all in a docker compose **`observability` profile**. Better Stack is the documented managed alternative (swap the shipper target; no app change) | Cheap, no per-GB bill, one compose file; the app only writes JSON to stdout |
| P9A-3 | **JSON logs on every line** (Q371): API and workers log through a `json` channel (Monolog `JsonFormatter`, one line per record, to `stderr`), `LOG_CHANNEL=stack`, `LOG_STACK=json` in containers (`single` stays the local default outside Docker). Fields: `time`, `level`, `message`, `context`, plus `request_id`, `tenant_id`, `store_id`, `user_id` or `platform_user_id`, `route`, and for jobs `job`, `job_id`, `queue`, `attempt` | Loki queries by field (`| json`) without labels per tenant |
| P9A-4 | **Request id**: middleware `AssignRequestId` (first in the global stack) keeps an inbound `X-Request-Id` matching `REQUEST_ID_PATTERN` (`^[A-Za-z0-9._-]{8,64}$`), else makes a ULID; puts it in Laravel `Context` (so it follows queued jobs automatically) and returns it on **every** response (incl. errors, 204, health). Nginx forwards the inbound value or its `$request_id`. The storefront proxy does the same and forwards it on every API call; the api-client exposes it as `ApiError.requestId` | One id ties nginx, API, job and storefront lines and Sentry events together |
| P9A-5 | **Tenant context in logs**: `TenantContext` set/clear hooks write `tenant_id` / `store_id` into `Context`; auth sets `user_id` (merchant) or `platform_user_id` (admin surface); `TenantAware` jobs restore them through the tenant job middleware. Context is cleared at request end and after each job (Octane/worker safe) | Every line is attributable without hand-written fields |
| P9A-6 | **Access log**: one `http.request` line per API request at terminate: method, route name (or `unmatched`), status, `duration_ms`, `request_id`, tenant/user ids, client IP (trusted proxy aware), response bytes. No query string, body or headers | Enough to debug; nothing secret |
| P9A-7 | **Job log**: `job.processed` / `job.failed` lines (name, queue, attempt, duration, exception class + redacted message) from queue events | Worker problems visible in Loki without Horizon |
| P9A-8 | **Redaction is mandatory and tested** (Q373): `App\Support\Observability\Redactor` (Monolog processor + Sentry `before_send` + exception context) and the shared TS `redactForTelemetry` (`@storeplix/types`) apply the same rules: keys in `OBSERVABILITY_REDACT_KEYS` (passwords, tokens, API keys/secrets, authorization, cookies, storefront key, CSRF, credentials, private keys, SSLCommerz store password, signatures, OTP / TOTP / recovery codes, PIN, card number/PAN/CVV, DSN, metrics token) and suffixes `_token`, `_secret`, `_password`, `_private_key`, `_api_key` → `[redacted]`; phone keys digit-masked; inside any string: `Bearer`/`Basic` credentials, Sanctum tokens, `sp_live_` keys, JWTs, secret query params (`token`, `key`, `signature`, `code`, `otp`, `password`, `secret`), Luhn-valid card numbers and BD mobiles (`01712345678` → `017******78`). Request bodies are never logged. SMS bodies and OTP texts are never logged (already a rule since 8.9a) | Secrets and phone numbers in logs are a breach; one rule set for PHP and TS |
| P9A-9 | **Sentry everywhere, off by default** (Q374): `sentry/sentry-laravel` (API, workers, scheduler), `@sentry/react` (merchant dashboard, super admin), `@sentry/nextjs` (storefront server + browser). Any Sentry-compatible DSN (sentry.io or self-hosted GlitchTip, Q389). Empty DSN = SDK not initialised (SPAs don't even load the chunk). `sendDefaultPii` / `send_default_pii` **false**; user = `{id}` only; tags `tenant_id`, `store_id`, `request_id`, `surface`; `release` = git SHA; `environment` = APP_ENV; `traces_sample_rate` / `tracesSampleRate` **0** (no tracing in 9a); SQL breadcrumbs and bindings off; `before_send` / `beforeSend` = redaction. Not reported: validation (422), auth (401/419), 403/404, throttling, domain `ApiException`s with status < 500, aborted requests; SPAs report render errors and API 5xx / network errors only | Errors with context, without PII or noise |
| P9A-10 | **Health endpoints** (Q375): `GET /api/v1/health` stays liveness (no dependency touched). New `GET /api/v1/health/ready` (§4.2) checks database (write + read), Redis (cache + queue), queue connection, storage, Gotenberg when enabled; 200 / 503 `not_ready` with per-check name, outcome and duration only. Storefront `GET /api/health` liveness (§4.4). Laravel's default `/up` stays for the container healthcheck | Load balancers and deploy smoke tests need readiness; no hostnames leak |
| P9A-11 | **Metrics are in-house** (Q376): counters and histograms are kept in Redis (connection `observability`, DB `REDIS_OBSERVABILITY_DB` = 2) so every php-fpm worker and replica adds to one set; `GET /api/v1/internal/metrics` renders the Prometheus text format from Redis plus live gauges. No Prometheus client library (its Redis adapter would be the same thing with more surface) | Shared counters across FPM processes; ~10 families; one less dependency |
| P9A-12 | **Cardinality rules**: labels only from fixed sets — route **name** (never the URI), method, status class (`2xx`…`5xx`), queue, provider, outcome, component, status, rule. Never tenant, store, user, host, IP or error text | A label per merchant would melt Prometheus |
| P9A-13 | **Metrics endpoint protection**: bearer `METRICS_TOKEN` (constant-time compare; empty → route 404); `/api/v1/internal/*` already answers 404 on the public Nginx (PHASE-6 P6-17); Prometheus scrapes the internal listener `nginx:8001` (new `metrics.conf`, never published to the host or the load balancer). Throttle `metrics` 60/min per IP | Metrics reveal traffic shape; defence in depth |
| P9A-14 | **Retention** (Q386): Loki **14 days** (compactor retention), Prometheus **15 days** (TSDB), `health_samples` **30 days** (`health:prune`), Redis windows **2 hours** (TTL), incidents and updates **kept** (small, audit value), Sentry per its project setting (recommend 30 days). Longer retention is a later decision | Enough for incident review; cheap disks |
| P9A-15 | **Alerting paths** (Q377, Q378): (a) **Prometheus rules → Alertmanager → email + one generic webhook** (pages humans, works even when the API is down); (b) **in-app evaluator** `alerts:evaluate` (every minute) computes the same seven rules from the API's own data and opens/annotates incidents (§6). Thresholds live in `config/observability.php`; the Prometheus rule file mirrors the defaults (parity test, §14). No PagerDuty/Slack in 9a | External path for paging; internal path for the incident record and the screen |
| P9A-16 | **Provider health is passive** (Q379): every outbound call the platform already makes records outcome + latency per provider into Redis 1-minute windows: Laravel HTTP client events (`ResponseReceived`, `ConnectionFailed`) mapped to a provider by **host** from `ProviderHostMap` (built from the drivers' configured sandbox + live base URLs); explicit `ProviderCallRecorder::record()` where a client is not Laravel's (Anthropic SDK, mailer events, platform SMS sender). Merchant-supplied hosts (GTM tagging server, outbound webhook URLs, SMS generic endpoint) are never in the map, so never counted. No active probe ever uses merchant credentials | Real traffic is the truth; no credential misuse |
| P9A-17 | **Outcome classes**: `ok` = HTTP < 500 except 429 (a 4xx is usually our or the merchant's input, not provider health), `error` = 5xx or 429, `timeout` = connect/read timeout or connection failure. Latency = transfer total time | 401 from a merchant's stale token must not mark bKash down |
| P9A-18 | **Provider status** (per provider, recomputed every minute): **down** when the 3 most recent windows with ≥ 3 calls in the last 15 min each had ≥ 50 % error+timeout; **degraded** when the last 5 min (≥ 5 calls) had ≥ 10 % error+timeout or p95 above the provider's slow threshold (default 3,000 ms; SMS and email 5,000 ms; Anthropic 45,000 ms); **operational** with ≥ 1 call in 30 min otherwise; **unknown** ("No calls in 30 min") without calls | "3 consecutive failed windows" without flapping on quiet providers |
| P9A-19 | **Internal components are actively checked** (Q380) by `health:check` every minute (§5.1): API (its own `/health/ready` through Nginx + Redis HTTP windows), storefront and merchant dashboard (internal URLs, 3 s), scheduler (heartbeat), PostgreSQL (latency, connections), Redis (latency, memory), Gotenberg (`/health`, only when the PDF driver is `gotenberg`, else the card is omitted), object storage (put/get/delete of a platform probe object), and each queue (size, oldest ready job age, failed jobs 24 h) | The platform's own parts are cheap to probe |
| P9A-20 | **Samples**: `health:rollup` (every 5 min) writes one `health_samples` row per component and queue component for each finished 5-minute bucket (backfills ≤ 1 h of missed buckets). Sample status: **down** if ≥ 3 of its minutes were down, else **degraded** if any minute was not operational, else **operational**; **unknown** without known minutes. Uptime % = (operational + degraded) / known samples in the range, one decimal; null = "No data". Sparkline = 24 equal slices of the range (worst status, mean p95) | Uptime and sparklines from Postgres without Prometheus |
| P9A-21 | **Status logic** (Q381): `overall_status` = worst known component state (down > degraded > operational), queue components included; `unknown` components never win; **stale** = the latest `health:check` finished more than **3 minutes** ago → `overall_status = unknown`, banner "Health data is stale". Sidebar line `healthStatusLine()`; dashboard card rows = non-operational first, then platform services, then providers (≤ 6); nav badge = open incidents | One rule for every surface |
| P9A-22 | **Thresholds per component** (config `observability.components`): API degraded at 5xx > 1 % (5 min, ≥ 100 requests) or p95 > 500 ms (10 min, ≥ 100 requests), down at 5xx ≥ 25 % (≥ 20 requests) or readiness failing; storefront / merchant dashboard down after 2 consecutive failed probes, degraded > 1,500 ms; scheduler degraded heartbeat > 90 s, down > 180 s; PostgreSQL degraded latency > 200 ms or connections ≥ 80 % of `max_connections`, down on failure; Redis degraded memory ≥ 85 % or latency > 50 ms; Gotenberg / storage degraded > 2,000 ms; queues warn ≥ 180 s, over threshold ≥ 300 s | Same numbers as the alert rules where they overlap |
| P9A-23 | **Alert rules** (Q377, §6.1): `api_5xx_rate` > 1 % / 5 min; `api_p95_latency` > 500 ms / 10 min (the 9.3 target); `queue_wait` oldest job > 5 min (per queue); `db_cpu` > 80 % for 10 min; `redis_memory` > 85 %; `scheduler_heartbeat` missing > 3 min; `provider_down` (P9A-18). States ok / firing / **no_data** (input unavailable — e.g. `db_cpu` without `OBSERVABILITY_PROMETHEUS_URL`) | PO thresholds; honest "No data" |
| P9A-24 | **Auto-incidents**: when a rule starts firing for a component and **no open incident exists for that rule + component**, the evaluator opens one (source `alert`, severity from config, status investigating, owner none, opened by System, `started_at` = when the condition began) and emails on-call. While it stays open: refire after clear → system update "Alert firing again"; clear → system update "Alert cleared" + `alert_cleared_at`. **Never auto-resolves**. Resolving while still firing → the next evaluation opens a new incident (Figma copy). Uniqueness by a partial unique index (race-safe) | Every page has a record; humans decide when it is over |
| P9A-25 | **Scheduler gap**: the evaluator stores its last run; a gap > 3 min on the next run opens (or annotates) the `scheduler_heartbeat` incident with `started_at` = last run and immediately posts "Alert cleared" (Prometheus pages in real time, P9A-15) | The in-app path can't page on its own death, but it records it |
| P9A-26 | **Incidents** (Q382): `[P]` tables `incidents` + `incident_updates`; number from a global sequence shown as `INC-0042`; severity sev1/sev2/sev3 (SEV-1 Major, SEV-2 Partial, SEV-3 Minor); status investigating → identified → monitoring → resolved, any open status can follow any other (moving back clears the later status timestamps); resolve is final; cause provider / code_or_deploy / infrastructure / unknown; components = `MonitoredComponentKey[]` (1–20) | Figma `2151:11595`, `2152:11027`, dialogs `2153:*` |
| P9A-27 | **Concurrency**: every state-changing write carries `revision` → stale 409 **`incident_conflict`**; writes on a resolved incident → 409 **`incident_resolved`**; notes are append-only, need no revision and are allowed after resolve; incident row `FOR UPDATE` on every write | Two staff on one incident |
| P9A-28 | **Audit** every action (`INCIDENT_AUDIT_ACTIONS`: `incident.opened` (staff or system), `incident.details_updated` (changed field names), `incident.update_posted`, `incident.note_added`, `incident.resolved`), platform actor, `tenantId: false`; meta = number, severity, status, components, changed fields — never bodies | Figma footer "saved to the audit log" |
| P9A-29 | **merchants_connected** (Q385): platform-wide count of tenants with a connected account per provider (couriers `courier_accounts`, gateways `payment_gateway_accounts`, Meta `store_integrations` meta_pixel ∪ meta_catalog, Google `google_merchant`, Anthropic `ai_writer` on, Cloudflare stores with an active custom domain; SMS and email null), one query per provider on `pgsql_admin` marked `// cross-tenant: provider health card count`, cached 5 min under a platform key | A size-of-blast-radius hint without per-merchant data |
| P9A-30 | **Permissions** (Q384): new **`view_system_health`** for **every** platform role (SA, BI, SU, RO) — every staff member sees the status line and the dashboard card, and status is not sensitive; new **`manage_incidents`** for **SA and SU** — support is the operations role (already domains, impersonation, help content, support tickets) and is who answers merchants during an outage; billing has no operational duty; read-only reads | Matches the 8.1/8.9c role intent |
| P9A-31 | **On-call email** (Q388, default in effect): incident opened (manual or alert) and resolved → plain-text mail to `OBSERVABILITY_ONCALL_EMAILS` (comma list), else `SUPPORT_TEAM_EMAIL`, else none; queue `notifications`; one mail per incident per event | Figma "on-call emailed" without an on-call product |
| P9A-32 | **Fake / dev path**: everything in the super admin works with the observability profile off — `health:check` runs against the local stack, providers show "No data" until fakes are seeded. `php artisan health:fake {--scenario=normal|degraded|outage} {--days=30} {--hold} {--clear}` (refused when `APP_ENV=production`) writes 30 days of samples, provider windows, queue snapshots and two incidents; `--hold` makes `health:check` replay the scenario's provider windows every minute until `--clear` | Screens demo-able and Playwright-testable without Prometheus |
| P9A-33 | **Readiness never leaks**: no host, port, DSN, driver name, exception class or message in `/health/ready` or any admin health response; component reasons are fixed strings ("p95 2.4 s", "Connection failed", "No calls in 30 min") | Health endpoints are reconnaissance targets |
| P9A-34 | **No probing of merchant endpoints and no per-merchant attribution** (Q387) | Scope; privacy |

### 1.1 Product-owner questions (OPEN-QUESTIONS Q370–Q392)
**Answered 2026-11-28: proposed defaults accepted** for Q370–Q387. Q388–Q391 **open — default in effect**; Q392 record
only (open). One line each here; full rows in OPEN-QUESTIONS.md.

| Q | Topic | Default |
|---|---|---|
| Q370 | Phase 9 split and 9a scope | 9a 9.1 · 9b 9.2+9.6 · 9c 9.3+9.5 · 9d 9.4 (P9A-1) |
| Q371 | Structured logs | JSON every line; request id, tenant, store, user, job (P9A-3–P9A-7) |
| Q372 | Log shipping | Loki + Grafana Alloy (Promtail EOL), compose `observability` profile; Better Stack alternative (P9A-2) |
| Q373 | Redaction | Shared key/pattern rules in PHP and TS, tested (P9A-8) |
| Q374 | Error tracking + dependencies | Sentry-compatible SDKs in 4 apps, DSN empty = off, no PII, no tracing (P9A-9) |
| Q375 | Health endpoints | Liveness kept, `/health/ready`, storefront `/api/health` (P9A-10) |
| Q376 | Metrics | In-house Prometheus text from Redis, bearer token, internal only (P9A-11–P9A-13) |
| Q377 | Alert thresholds | Seven rules, config + Prometheus mirror (P9A-23) |
| Q378 | Alert channels | Alertmanager email + one generic webhook; no PagerDuty/Slack (P9A-15) |
| Q379 | Provider health | Passive from own calls, host-mapped, no merchant credentials (P9A-16–P9A-18) |
| Q380 | Internal checks + samples | `health:check` every minute; 5-min samples 30 days (P9A-19, P9A-20) |
| Q381 | Status logic | Worst known wins; stale after 3 min (P9A-21) |
| Q382 | Incidents | Two platform tables, INC-n, sev1–3, four statuses, cause, summary (P9A-26) |
| Q383 | Auto-incidents | Open on fire, annotate on clear, never auto-resolve (P9A-24) |
| Q384 | Permissions | `view_system_health` all roles; `manage_incidents` SA + SU (P9A-30) |
| Q385 | merchants_connected | Platform-wide count, cross-tenant, cached 5 min (P9A-29) |
| Q386 | Retention | Logs 14 d, metrics 15 d, samples 30 d, incidents kept (P9A-14) |
| Q387 | Out of scope | See "Out of scope" |
| Q388 | On-call recipients | **Open — default in effect**: `OBSERVABILITY_ONCALL_EMAILS` → `SUPPORT_TEAM_EMAIL` (P9A-31) |
| Q389 | Sentry hosting | **Open — default in effect**: DSN env only; nothing reported until chosen |
| Q390 | Monitoring stack host in production | **Open — default in effect**: compose profile on a separate small VM |
| Q391 | DB CPU source on managed Postgres | **Open — default in effect**: node-exporter on a self-run DB host, else `no_data` |
| Q392 | Later observability items (record) | Tracing (OTel), source maps, status page, PagerDuty/Slack, longer retention |

## 2. Permissions
`PlatformPermission::ViewSystemHealth = 'view_system_health'` (SA, BI, SU, RO) and `PlatformPermission::ManageIncidents
= 'manage_incidents'` (SA, SU) (P9A-30). `PlatformRole::permissions()`, `PlatformRoleMatrix` and `AdminPermissionTest`
gain both columns. Route map §10.1. Merchant tokens → 401/403 on every `/admin/*` route (8.1 rule). Super-admin nav:
**Integration health** `/integration-health` (`view_system_health`, badge = open incidents) at its PlatformSidebar
`15:2` position; the sidebar status line and dashboard card for every staff member.

## 3. Logs and errors (owner API, SF, ADMIN, WEB; shipping INFRA)

### 3.1 API (`App\Support\Observability\*`)
- `config/logging.php`: channel `json` (`stream` → `php://stderr`, `JsonFormatter` with `includeStacktraces` true,
  newline per record, processors `ContextProcessor` (adds `Context::all()` fields), `RedactionProcessor`). `.env.example`
  keeps `LOG_STACK=single`; `docker-compose.yml` / production set `LOG_STACK=json`.
- Middleware (global, first): `AssignRequestId` (P9A-4), `RecordHttpMetrics` (terminate: Redis pipeline, §4.3) and
  `LogRequest` (terminate: `http.request`, P9A-6). `X-Request-Id` added to CORS `exposed_headers`.
- Listeners: `JobProcessing` / `JobProcessed` / `JobFailed` → Context job fields + `job.*` lines (P9A-7) + failed-jobs
  counter; `TenantContext` hooks (P9A-5).
- Exceptions: `ApiExceptionRenderer` keeps its envelope; reportable exceptions go to the log (redacted) and Sentry.

### 3.2 Storefront (owner SF)
`lib/logger.ts` (JSON lines to stdout: `time`, `level`, `msg`, `request_id`, `host`, `path`, `store_id` when known,
`status`, `duration_ms`; values through `redactForTelemetry`); `lib/request-id.ts`; `proxy.ts` sets/keeps `x-request-id`
on the request and the response; every server-side API call (`lib/storefront-api.ts`, `commerce-request.ts`,
`config-request.ts`) forwards `X-Request-Id` and logs `api.call` (path template, status, duration) on error or > 1 s.

### 3.3 Shipping (owner INFRA)
Grafana Alloy (`infrastructure/observability/alloy/config.alloy`) reads container logs via the Docker socket
(read-only), keeps only Store Plix services, parses JSON, sets labels **`service`, `level`** only (never tenant/request
ids), pushes to Loki (`infrastructure/observability/loki/loki.yml`: single binary, filesystem storage, compactor
retention 336 h). Non-JSON lines (nginx, postgres) ship as raw text with `service`.

### 3.4 Sentry (API, ADMIN, WEB, SF)
| App | Package | Init | Env |
|---|---|---|---|
| API | `sentry/sentry-laravel` | `bootstrap/app.php` `withExceptions(Integration::handles)`, `config/sentry.php` | `SENTRY_LARAVEL_DSN`, `SENTRY_ENVIRONMENT`, `APP_RELEASE` |
| Merchant dashboard | `@sentry/react` | `src/lib/sentry.ts` lazy-imported from `main.tsx` only when the DSN is set; error boundary + TanStack `QueryCache.onError` for status 0 / ≥ 500 | `VITE_SENTRY_DSN`, `VITE_SENTRY_ENVIRONMENT`, `VITE_APP_RELEASE` |
| Super admin | `@sentry/react` | same pattern (`src/lib/sentry.ts`) | same names in its own env |
| Storefront | `@sentry/nextjs` | `instrumentation.ts` (server, `register()`), `instrumentation-client.ts` (browser), `onRequestError` export; no tunnel route, no `withSentryConfig` source-map upload | `SENTRY_DSN` (server), `NEXT_PUBLIC_SENTRY_DSN` (browser), `SENTRY_ENVIRONMENT`, `NEXT_PUBLIC_APP_RELEASE` |

All: P9A-9 settings; tags from session/config (`tenant_id`, `store_id`) and `ApiError.requestId`; `beforeSend` =
`redactForTelemetry` (TS) / `Redactor` (PHP); breadcrumbs: no console, no fetch bodies, URLs through `redactText`. A DSN
in an SPA bundle is public by design; nothing else Sentry-related is.

## 4. Endpoints for machines (owner API, SF)

### 4.1 Liveness — unchanged `GET /api/v1/health`.
### 4.2 Readiness `GET /api/v1/health/ready` (public, `security: []`)
Checks in order, each ≤ 2 s, total ≤ 5 s: `database` (UPSERT + SELECT on `health_probes` through the **app** connection,
row key = `OBSERVABILITY_NODE_ID` or a hash of the hostname), `redis` (PING on cache and queue connections), `queue`
(`size('default')` on the default queue connection), `storage` (put/get/delete `platform/health/probe-{node}` on the
media disk; result cached 30 s per node), `gotenberg` (`GET {GOTENBERG_URL}/health` when `documents.driver =
gotenberg`, cached 30 s; else `skipped`). 200 `{data: ReadinessStatus}`; any `fail` → 503 `{error: {code: not_ready,
message, details: {checks}}}`. `Cache-Control: no-store`; throttle `health-ready` 120/min per IP; not counted in the
access log at `info` (debug only) to keep log volume down. Used by the deploy smoke test (ADR 0010) and INFRA's
compose healthcheck.

### 4.3 Metrics `GET /api/v1/internal/metrics` (P9A-11–P9A-13)
Families (prefix `storeplix_`; counters/histograms cumulative in Redis, gauges computed at scrape):

| Metric | Type | Labels |
|---|---|---|
| `http_requests_total` | counter | `route`, `method`, `status_class` |
| `http_request_duration_seconds` | histogram (0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10) | `route` |
| `queue_size`, `queue_oldest_job_age_seconds` | gauge | `queue` |
| `failed_jobs_total` | counter | `queue` |
| `scheduler_heartbeat_timestamp_seconds` | gauge | — |
| `provider_calls_total` | counter | `provider`, `outcome` |
| `provider_call_duration_seconds` | histogram (0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30, 60) | `provider` |
| `component_status` | gauge (1 for the current status) | `component`, `kind`, `status` |
| `redis_memory_used_ratio` | gauge | — |
| `alert_rule_firing` | gauge | `rule`, `component` |
| `build_info` | gauge 1 | `version`, `release` |

Recording happens in `terminate()` (after the response is sent), one pipelined Redis round trip per request; a Redis
failure is swallowed (logged once per minute), never fails the request. The same terminate step increments the global
minute window `obs:http:{minute}` (total, 5xx, latency buckets) used by the in-app rules.

### 4.4 Storefront `GET /api/health` (owner SF)
`app/api/health/route.ts`: `{data: {status: 'ok', version, time}}`, `dynamic = 'force-dynamic'`, no API call, no tenant
resolution; excluded from `proxy.ts` host handling. Used by `health:check` (storefront component) and the compose
healthcheck.

## 5. Health model (owner API; `App\Domain\Observability\*`, all on the platform connection)

### 5.1 `health:check` (every minute, `onOneServer`, `withoutOverlapping`, `runInBackground`, 50 s budget)
Runs each internal check (P9A-19, P9A-22) with its own timeout, derives provider statuses from the Redis windows
(P9A-18), snapshots queues (sizes via `LLEN`, oldest ready job age from the head job's `pushedAt` — added to every
payload with `Queue::createPayloadUsing`; `feeds` read on the `redis-feeds` connection; failed jobs 24 h from
`failed_jobs`), writes the minute state `obs:minute:{component}:{yyyymmddHHii}` (status, reason, metric values; TTL 2 h)
and the current state hash `obs:current` + `obs:checked_at`. Each check is isolated: one failing check never stops the
others. Internal probe URLs come from config (`OBSERVABILITY_STOREFRONT_HEALTH_URL` default
`http://storefront:3010/api/health`, `OBSERVABILITY_MERCHANT_DASHBOARD_URL` default `http://merchant-dashboard:5183/`,
`OBSERVABILITY_API_READY_URL` default `http://nginx:8000/api/v1/health/ready`) through a plain HTTP client with 3 s
timeout and no redirects (internal hosts are allowed here because they come only from env, never from input).
Scheduler heartbeat: a separate `Schedule::call(Heartbeat::beat)->everyMinute()->name('observability:heartbeat')`.

### 5.2 Cards (`HealthComponent`)
Metric rows per component: **API** p95 (10 min), 5xx rate (5 min), requests/min · **Storefront**, **Merchant
dashboard**, **Gotenberg**, **Object storage** response ms, last check · **Scheduler** last heartbeat, missed minutes
24 h · **PostgreSQL** query ms, connections % · **Redis** latency ms, memory % · **Providers** p95 (1 h), error rate
(1 h), merchants connected (couriers, gateways, Meta, Google, Anthropic, Cloudflare) or calls · 1 h (SMS, email).
`tone` warning/danger when the value crosses the component's degraded/down threshold. Subtitles are fixed strings in
`config/observability.php` (e.g. "Laravel · /api/v1", "Steadfast courier API").

### 5.3 Summary (`GET /admin/health/summary`, polled 60 s by ADMIN) — P9A-21; served from Redis; when Redis is
unreachable: latest samples from Postgres, `stale: true`, Redis component down.
### 5.4 Queues block — the 15 queues in `QUEUE_NAMES` order with descriptions from config; `warn_seconds` 180,
`threshold_seconds` 300; header count `over_threshold_count`; footer `failed_jobs_24h`.
### 5.5 Overview (`GET /admin/health?range=24h|7d|30d`) — summary, four groups (Figma order), queues, alert rules,
incidents started in the last 7 days (≤ 10, newest first), stats (incidents 7 d, MTTR 7 d = mean resolved_at −
started_at of incidents resolved in 7 d, platform uptime 30 d = share of 5-minute buckets where API, storefront,
PostgreSQL and Redis were all up), links (`OBSERVABILITY_SENTRY_URL`, `OBSERVABILITY_GRAFANA_URL`; null hides the
button). Throttle `admin-health` 60/min per staff. Response cached 15 s per range.

## 6. Alert rules and the evaluator (owner API; mirror INFRA)

### 6.1 Rules (`config('observability.alerts')`; keys, defaults, severity)
| Key | Name | In-app input | Default condition | Severity |
|---|---|---|---|---|
| `api_5xx_rate` | API 5xx rate | `obs:http` windows | > 1 % of ≥ 100 requests over 5 min | sev1 |
| `api_p95_latency` | API p95 latency | `obs:http` windows | p95 > 500 ms over 10 min (≥ 100 requests) | sev3 |
| `queue_wait` | Queue wait | queue snapshot | oldest ready job > 300 s, per queue | sev2 |
| `db_cpu` | Database CPU | Prometheus query (`OBSERVABILITY_PROMETHEUS_URL`, `OBSERVABILITY_DB_CPU_QUERY`) | > 80 % averaged over 10 min; no URL → `no_data` | sev2 |
| `redis_memory` | Redis memory | `INFO memory` (`used_memory` / `maxmemory`, else `total_system_memory`) | > 85 % | sev2 |
| `scheduler_heartbeat` | Scheduler heartbeat | heartbeat key + evaluator gap (P9A-25) | missing > 180 s | sev2 |
| `provider_down` | Provider health | provider status (P9A-18) | status down | sev2 |

### 6.2 `alerts:evaluate` (every minute, after `health:check`; `onOneServer`, `withoutOverlapping`)
Computes each rule → `obs:alerts` (rule → {state, since, firing components, value}) → for every (rule, component) that
turned firing: insert incident `ON CONFLICT DO NOTHING` on the partial unique index (P9A-24), first update kind
`status_change` by System with the measured value ("API 5xx rate 3.2 % over 5 min (threshold 1 %)"), audit
`incident.opened` (system), on-call mail; that cleared: system update "Alert cleared at …", `alert_cleared_at`; that
refired on an open incident: system update "Alert firing again", `alert_cleared_at` = null. Gauges
`storeplix_alert_rule_firing` read the same hash.

### 6.3 Prometheus mirror (owner INFRA) `infrastructure/observability/prometheus/rules/storeplix.rules.yml`
Groups `storeplix-api`, `storeplix-queues`, `storeplix-infra`, `storeplix-providers` with the §6.1 thresholds expressed
in PromQL over §4.3 metrics (`db_cpu` from node-exporter on the DB host, `redis_memory` from redis_exporter or
`storeplix_redis_memory_used_ratio`, `scheduler_heartbeat` = `time() - storeplix_scheduler_heartbeat_timestamp_seconds >
180`, `provider_down` = `storeplix_component_status{kind="provider",status="down"} == 1`), plus `StoreplixScrapeDown`
(`up == 0` for 2 min). Labels `severity` (sev1–sev3), annotations `summary`, `runbook` (RUNBOOK §13 anchor). Parity test
§14.

## 7. Incidents (owner API/ADMIN; `App\Domain\Observability\Incidents\*`, `routes/admin-observability.php`)

### 7.1 Detail `GET /admin/incidents/{incident}` → `Incident` (`view_system_health`): summary fields, opened_by, status
timestamps, impact_ended_at, cause, resolution summary, alert_cleared_at, time to identify (identified_at −
started_at), `steps` (four, from status-change updates: reached_at + by), `updates` oldest first incl. notes, `revision`,
`can` (from `manage_incidents` and status).
### 7.2 List `GET /admin/incidents` — filters `filter[status]` ongoing|resolved, `filter[severity]`; order `started_at
DESC, id DESC`; cursor (25, ≤ 100); meta counts + stats (`IncidentListMeta`).
### 7.3 Open `POST /admin/incidents` (`manage_incidents`) — `OpenIncidentInput` (title 5–120, severity, components 1–20
distinct valid keys, status investigating|identified, body 10–5,000) → number from the sequence, owner = opened_by = you,
started_at = now, first update `status_change`; identified → `identified_at` = now; 201; audit; mail. Limiter
`admin-incident-write` 30/min per staff.
### 7.4 Edit details `PATCH …/{incident}` — `UpdateIncidentInput`; owner must be active staff holding
`manage_incidents` (422 `incident_owner_invalid`); `GET /admin/incidents/owners` lists them (you first). No timeline
entry; audit `incident.details_updated` with changed field names.
### 7.5 Post update `POST …/updates` — `status` null or current → kind `update`; another open status → kind
`status_change`, sets that status's timestamp, clears later ones (P9A-26); `last_update_at`, `revision + 1`.
### 7.6 Note `POST …/notes` — body 1–5,000, kind `note`, status = current; no revision; allowed when resolved.
### 7.7 Resolve `POST …/resolve` — `impact_ended_at` ∈ [started_at floored to the minute, now] (422 otherwise; a value inside started_at's minute is stored as started_at, P9A-QA-2), cause, summary 10–5,000 →
status resolved, `resolved_at` = now, `resolved_by`, final `status_change` update with the summary; mail; audit.
### 7.8 Metrics `GET …/metrics` → `IncidentMetrics`: first affected component with error/p95 series (API or a provider);
72 five-minute points from `health_samples` over 6 h ending at resolved_at + 30 min or now; `normal_p95_ms` = median
sample p95 of the 7 days before `started_at`; thresholds from config.
### 7.9 Rules: all writes on the platform connection (`PlatformDb`) in one transaction with the incident row `FOR
UPDATE`; 409 per P9A-27; bodies plain text (escaped on render, no Markdown); ids validated as ULIDs (404 otherwise).

## 8. Infrastructure (owner INFRA)

### 8.1 docker compose `observability` profile (`docker-compose.yml`)
Services `prometheus`, `alertmanager`, `grafana`, `loki`, `alloy`, `node-exporter`, `postgres-exporter`,
`redis-exporter`, all `profiles: ["observability"]`, ports bound to `127.0.0.1` only (§Conventions), named volumes,
healthchecks. `docker compose up` without the profile is unchanged. Prometheus scrapes `nginx:8001` (`/api/v1/internal/
metrics`, bearer from `METRICS_TOKEN` via `credentials_file`), the exporters, itself and Alertmanager; retention
`--storage.tsdb.retention.time=15d`. Alertmanager config rendered from `alertmanager.yml.tmpl` at start (`envsubst`):
route by `severity`, receivers `email` (`ALERTMANAGER_SMTP_*`, `ALERTMANAGER_EMAIL_TO`) and `webhook`
(`ALERTMANAGER_WEBHOOK_URL`, omitted when empty), `group_wait` 30 s, `repeat_interval` 4 h. Grafana provisioning:
datasources Prometheus + Loki; dashboards **Store Plix · API & queues**, **Store Plix · Providers**, **Store Plix ·
Infrastructure** (node/postgres/redis), **Store Plix · Logs** (request-id variable); admin password from env; anonymous
access off.
### 8.2 Nginx: new `infrastructure/nginx/conf.d/metrics.conf` (`listen 8001`, only `location = /api/v1/internal/metrics`
→ php-fpm, `allow` the compose network, `deny all`); public `api.conf` keeps `/api/v1/internal/` 404; nginx passes
`X-Request-Id` (`$http_x_request_id` if valid else `$request_id`) to php-fpm and the storefront upstream and logs it.
### 8.3 Env and compose wiring: `REDIS_OBSERVABILITY_DB`, `METRICS_TOKEN`, `LOG_STACK=json`, the `OBSERVABILITY_*` URLs
for the scheduler, Sentry DSNs (empty), `APP_RELEASE` / `VITE_APP_RELEASE` / `NEXT_PUBLIC_APP_RELEASE` build args from
`GIT_SHA`.
### 8.4 CI (`.github/workflows/ci.yml`): job `observability-config` — `promtool check rules` and `promtool check config`
(prom/prometheus image entrypoint), `amtool check-config` on the template rendered with sample env, `docker compose
--profile observability config -q`, `loki -config.file … -verify-config`, `alloy fmt` check. Pest groups
`observability`, `incidents` run on sqlite and Postgres; incident races in `api-rls` and `api-perf` race lists.
### 8.5 RUNBOOK §13 "Observability": enabling the profile, where to look first (Grafana → Logs by request id), each alert
with first checks and links, rotating `METRICS_TOKEN`, Sentry DSN setup, disk sizing for 14/15-day retention, what to do
when the monitoring host is down, Better Stack switch.

## 9. Super-admin screens (owner ADMIN; Figma section `2154:11570`)
Routes (lazy, `src/health/**`): `/integration-health` (Integration health `2149:10653`), `/integration-health/incidents`
(list `2152:11027`), `/integration-health/incidents/:id` (detail `2151:11595`). Dialogs: Open incident `2153:11184`
(also Edit details without Starting status + First update, adds Owner), Post update `2153:11336`, Resolve `2153:11477`.
States from `2154:11198` (loading skeleton, error with Try again / Open Sentry, no checks yet, no incidents, filters no
results, 409 action error with Reload, stale banner, success toast). Card states `2154:11368`. Sidebar status line
`2154:11498` from `healthStatusLine(summary)` (success / warning / danger / muted dot), linking to `/integration-health`;
nav badge = `open_incidents_count`. Dashboard card `15:490` built as `2154:11511` from `summary.highlights`, whole card
links to `/integration-health`; replaces the hidden-card comment in `DashboardPage.tsx`. Range tabs drive
`overview(range)`; summary polled every 60 s and on window focus; overview refetched every 60 s while visible.
Buttons needing `manage_incidents` are hidden without it. "Open Sentry" / Grafana links open in a new tab
(`rel="noopener noreferrer"`), hidden when null. No mobile frames: cards 2-up then 1-up below `lg`, tables scroll in their
card.

## 10. API surface and errors (openapi 1.28.0 binding)

### 10.1 Routes
| Method | Path | Auth | Notes |
|---|---|---|---|
| GET | `/health` | public | liveness, unchanged |
| GET | `/health/ready` | public, `health-ready` 120/min/IP | §4.2 |
| GET | `/internal/metrics` | bearer `METRICS_TOKEN`; internal listener only | §4.3 |
| GET | `/admin/health` · `/admin/health/summary` | `view_system_health` | §5 |
| GET | `/admin/incidents` · `/admin/incidents/{incident}` · `/{incident}/metrics` | `view_system_health` | §7 |
| POST | `/admin/incidents` | `manage_incidents` | §7.3 |
| GET | `/admin/incidents/owners` | `manage_incidents` | §7.4 |
| PATCH | `/admin/incidents/{incident}` | `manage_incidents` | §7.4 |
| POST | `/admin/incidents/{incident}/updates` · `/notes` · `/resolve` | `manage_incidents` | §7.5–§7.7 |
Admin routes: `surface:admin`, `platform`, `platform.ip`, `platform.can:*` (8.1 stack); never read `X-Tenant-Id`.

### 10.2 Error codes (new): `not_ready` (503), `incident_conflict` (409), `incident_resolved` (409),
`incident_owner_invalid` (422). Existing: `validation_failed`, `unauthenticated`, `forbidden`, `not_found`,
`rate_limited`.

### 10.3 Scheduled commands (`routes/console.php`)
| Command | Frequency | Notes |
|---|---|---|
| `observability:heartbeat` (closure) | every minute | heartbeat key |
| `health:check` | every minute | §5.1, `onOneServer`, `runInBackground` |
| `alerts:evaluate` | every minute | §6.2 |
| `health:rollup` | every 5 min | §5, P9A-20 |
| `health:prune` | daily 03:55 UTC | samples > 30 d, probes rows not seen for 7 d |
| `health:fake` | manual, never in production | P9A-32 |

### 10.4 Environment (defaults)
| Var | Default | App |
|---|---|---|
| `LOG_STACK` | `single` (`json` in compose/prod) | API |
| `REDIS_OBSERVABILITY_DB` | `2` | API |
| `METRICS_TOKEN` | empty (route off) | API, Prometheus |
| `OBSERVABILITY_NODE_ID` | hostname hash | API |
| `OBSERVABILITY_API_READY_URL` | `http://nginx:8000/api/v1/health/ready` | API scheduler |
| `OBSERVABILITY_STOREFRONT_HEALTH_URL` | `http://storefront:3010/api/health` | API scheduler |
| `OBSERVABILITY_MERCHANT_DASHBOARD_URL` | `http://merchant-dashboard:5183/` | API scheduler |
| `OBSERVABILITY_PROMETHEUS_URL` | empty (`db_cpu` → no_data) | API scheduler |
| `OBSERVABILITY_DB_CPU_QUERY` | node-exporter CPU expression for `job="node-db"` | API scheduler |
| `OBSERVABILITY_ONCALL_EMAILS` | empty → `SUPPORT_TEAM_EMAIL` | API |
| `OBSERVABILITY_SENTRY_URL`, `OBSERVABILITY_GRAFANA_URL` | empty (buttons hidden) | API |
| `OBSERVABILITY_ALERT_*` overrides | §6.1 defaults | API |
| `SENTRY_LARAVEL_DSN`, `SENTRY_ENVIRONMENT`, `APP_RELEASE` | empty, APP_ENV, `dev` | API |
| `VITE_SENTRY_DSN`, `VITE_SENTRY_ENVIRONMENT`, `VITE_APP_RELEASE` | empty | merchant, super admin |
| `SENTRY_DSN`, `NEXT_PUBLIC_SENTRY_DSN`, `SENTRY_ENVIRONMENT`, `NEXT_PUBLIC_APP_RELEASE` | empty | storefront |
| `GRAFANA_ADMIN_PASSWORD`, `ALERTMANAGER_SMTP_*`, `ALERTMANAGER_EMAIL_TO`, `ALERTMANAGER_WEBHOOK_URL` | dev-only values / empty | INFRA |
Production boot refusal: `health:fake` hold flag present or `METRICS_TOKEN` shorter than 32 characters while set.

## 11. Data (owner API; forward-only; migrations prefix **`2026_12_16_`**; platform tables, no RLS)
DATABASE-DESIGN §5.17 is the long form. Added to `RlsTables::PLATFORM` (no `tenant_id`, so the forced-RLS catalogue
check and `RlsCoverageTest` need no exemption — unlike the `PLATFORM_SUBJECT` tables of a3759cf). App-role grants:
**SELECT, INSERT, UPDATE on `health_probes` only** (readiness runs on web); `incidents`, `incident_updates`,
`health_samples`: `REVOKE ALL` from the app role (admin routes and the scheduler use `pgsql_admin`, like
`platform_daily_metrics`). `ObservabilityRlsTest` (group `rls`, Postgres; pattern of `PlatformSmsRlsTest`) asserts both.
- **incidents** `[P]` (`000100`): id · number bigint **U** (sequence `incident_number_seq`; sqlite max + 1 in the
  transaction) · title varchar(120) · severity varchar(4) CHECK `IN ('sev1','sev2','sev3')` · status varchar(16) CHECK
  `IN ('investigating','identified','monitoring','resolved')` · source varchar(8) CHECK `IN ('manual','alert')` ·
  alert_rule varchar(32) null · alert_component varchar(40) null (CHECK `(source = 'alert') = (alert_rule IS NOT
  NULL)`) · components jsonb (array, 1–20) · owner_id / opened_by / resolved_by null FK users SET NULL · started_at ·
  identified_at · monitoring_at · resolved_at (CHECK `(status = 'resolved') = (resolved_at IS NOT NULL)`) ·
  impact_ended_at · cause varchar(16) null CHECK `IN ('provider','code_or_deploy','infrastructure','unknown')` ·
  resolution_summary text null · alert_cleared_at null · last_update_at · revision int default 1 · timestamps.
  Partial **U(alert_rule, alert_component) WHERE status <> 'resolved' AND source = 'alert'**; IX(started_at DESC, id
  DESC); IX(status, started_at DESC); IX(severity, started_at DESC).
- **incident_updates** `[P]` (`000100`): id · incident_id FK CASCADE · kind varchar(16) CHECK `IN ('status_change',
  'update','note')` · status varchar(16) CHECK (4 values) · body text CHECK `char_length(body) BETWEEN 1 AND 5000` ·
  author_id null FK users SET NULL (null = System) · created_at. IX(incident_id, created_at, id). Immutable.
- **health_samples** `[P]` (`000200`): id · component varchar(40) (`MonitoredComponentKey`) · bucket_start timestamptz
  (5-minute aligned) · status varchar(12) CHECK (4 values) · observations smallint · up_observations smallint · calls int
  null · errors int null · p95_ms int null · metrics jsonb default `{}` (component values: `memory_ratio`,
  `connections_ratio`, `requests_per_min`, `error_rate_bp`, `jobs`, `oldest_job_age_seconds`, …) · created_at.
  **U(component, bucket_start)**; IX(bucket_start). Upsert on conflict (re-running a rollup is harmless).
- **health_probes** `[P]` (`000300`): node varchar(64) PK · checked_at timestamptz. Readiness UPSERT.
Locking: incident row `FOR UPDATE`; evaluator inserts rely on the partial unique index; rollup upserts.

## 12. ARCH: types and client (owner ARCH — done in this change)
openapi **1.28.0**. `packages/types`: `PlatformPermission` + `view_system_health`, `manage_incidents`;
`ReadinessCheck(Name)`, `ReadinessStatus`; observability block (component status/group/kind/keys + `HEALTH_COMPONENTS`,
`QUEUE_NAMES`, `MonitoredComponentKey`, queue/health/summary/overview types, `healthStatusLine`, alert rule types +
`ALERT_RULE_KEYS`, incident types, labels, `incidentReference`, `INCIDENT_LIMITS`, inputs, errors,
`INCIDENT_AUDIT_ACTIONS`, `REQUEST_ID_HEADER`, `REQUEST_ID_PATTERN`, redaction constants + `isRedactedKey`,
`maskPhones`, `redactText`, `redactForTelemetry`). `packages/api-client`: `client.readiness()`, `admin.health.*`,
`admin.incidents.*`, `adminIncidentQuery`, `ApiError.requestId` (from `X-Request-Id` on every error path); tests
`phase9a.test.ts`. Super-admin `src/lib/permissions.ts` gained the two permission labels so it keeps type-checking
(as 8.9c did). No other app breaks.

## 13. File ownership

| Agent | Owns (create/edit) |
|---|---|
| **API** | `apps/api/**`: `app/Support/Observability/**` (request id, context, redaction, metrics registry + renderer, provider call recorder + host map, Monolog processors), `app/Domain/Observability/**` (health checks, provider status, rollup, summary/overview presenters, alert rules + evaluator, incidents service/models/requests/policies/controllers/mail, `health:fake`), `app/Domain/Shared/Http/HealthController.php` (+ readiness), `app/Domain/Admin/Authorization/{PlatformPermission,PlatformRole}.php`, hook lines in `TenantContext`, `SafeHttpClient`, `AnthropicDescriptionWriter`, the platform SMS sender and `CloudflareCustomHostnames` (recording only), `bootstrap/app.php` (middleware, Sentry), `config/{observability,logging,sentry,database,cors}.php`, `routes/admin-observability.php`, `routes/api.php` include + readiness + metrics lines, `routes/console.php` lines, migrations `2026_12_16_*`, `RlsTables::PLATFORM`, `composer.json/lock` (`sentry/sentry-laravel`), `.env.example`, Pest tests |
| **ADMIN** | `apps/super-admin/**`: `src/health/**` (three screens, dialogs, cards, states), `layout/Sidebar.tsx` status line, `layout/nav.ts` item + badge, `pages/DashboardPage.tsx` card, `App.tsx` routes, `src/lib/sentry.ts` + `main.tsx` line, `package.json` (`@sentry/react`), fixtures/tests |
| **WEB** | `apps/merchant-dashboard/**`: `src/lib/sentry.ts`, `main.tsx` line, error boundary + QueryCache hook, `package.json` (`@sentry/react`), tests |
| **SF** | `apps/storefront/**`: `lib/logger.ts`, `lib/request-id.ts`, `proxy.ts` (request id), API call sites (header + log), `app/api/health/route.ts`, `instrumentation.ts`, `instrumentation-client.ts`, `package.json` (`@sentry/nextjs`), tests |
| **INFRA** | `docker-compose.yml` (profile, env wiring), `infrastructure/observability/{prometheus,alertmanager,grafana,loki,alloy}/**`, `infrastructure/nginx/conf.d/{metrics.conf,api.conf,storefront.conf}` (request id + internal listener), `infrastructure/docker/.env.example`, `.github/workflows/ci.yml` (`observability-config` job, new Pest groups, race lists), `docs/deployment/RUNBOOK.md` §13 |
| **ARCH** | `docs/**` except RUNBOOK §13, TESTING.md and `docs/reviews/**`; `packages/types/**`, `packages/api-client/**` (done) |
| **QA** | `tests/e2e/**` (`phase9a-*.spec.ts`), `docs/development/TESTING.md`, `docs/reviews/phase-9a-*.md` |
Shared-read: re-read `bootstrap/app.php`, `routes/api.php`, `routes/console.php`, `TenantContext.php`,
`SafeHttpClient.php`, `docker-compose.yml`, `Sidebar.tsx` and `DashboardPage.tsx` before each Edit.

### 13.1 Order of work
1. ARCH: types + client + openapi (done), this file, ADR 0031, docs.
2. API: request id + context + JSON channel + redaction → readiness → metrics registry + endpoint → provider recording
   → migrations → `health:check` + rollup + summary/overview → alert evaluator → incidents → Sentry → `health:fake`.
   INFRA in parallel: compose profile, configs, nginx, CI job, RUNBOOK. ADMIN after the API overview endpoint (build
   against `health:fake` data). WEB + SF: Sentry + storefront logger/request id/health in parallel.
3. QA gate.

## 14. Definition of done / acceptance

### 14.1 Tests
**API (Pest)** groups `observability`, `incidents` (+ `security`, `rls`, `race`): request id kept/replaced/returned on
200, 4xx, 5xx, 204 and propagated into a queued job's log context; every log line JSON with the context fields (log
capture); **redaction vectors** (each key and suffix, bearer, Sanctum token, `sp_live_`, JWT, query params, Luhn card,
BD phone; a failing payment driver exception message; an SMS send never logging the body) for the Monolog processor and
Sentry `before_send`; readiness 200, each check failing → 503 with no host/DSN/exception text, Gotenberg skipped when
not configured, limiter; metrics: 404 without token, 401 wrong token, exposition parses (promtool-compatible format
test), no tenant/store/user/host label (static + output scan), counters shared across two simulated workers; provider
recording via `Http::fake` (host map, outcome classes, merchant hosts ignored) — **VERIFY** that faked responses fire
`ResponseReceived` on the pinned Laravel version; provider status matrix (down after 3 failed windows, degraded by rate
and by latency, unknown without calls); internal checks with fakes; rollup status rules, backfill, idempotent upsert;
uptime/sparkline maths; summary stale/unknown and Redis-down fallback; overview shape per range; every alert rule
ok/firing/no_data; evaluator opens once per rule+component (**Postgres race test**: two evaluators at once → one
incident), posts cleared / firing-again, never resolves, opens a new one after a resolve while firing, scheduler gap;
incidents: open/edit/update/note/resolve happy paths, validation, status moves back and forth with timestamps,
`incident_conflict`, `incident_resolved`, notes after resolve, owner rules, impact_ended_at bounds, audit rows,
on-call mail recipients and fallback; permission matrix for every §10.1 route × SA/BI/SU/RO + merchant token +
impersonation session; RLS: tables in `RlsTables::PLATFORM`, app-role grants (`health_probes` only); **rules parity**
test: `config/observability.php` thresholds equal the numbers in `infrastructure/observability/prometheus/rules/
storeplix.rules.yml`; `health:fake` refused in production; S350–S363.
**ADMIN (Vitest)**: status line variants, nav badge, dashboard card rows order, cards per state, queue rows (amber/red),
alert rules incl. No data, range tabs, incidents list filters + Load more, detail stepper/timeline/tiles, three
dialogs (validation, keep-status option, resolve bounds), 409 state with Reload, permission-hidden buttons, Sentry init
only with a DSN. **WEB/SF (Vitest)**: Sentry init gated by DSN and `beforeSend` redaction; storefront logger JSON +
redaction; request id kept/created by `proxy.ts` and forwarded; `/api/health` 200 without API.
**QA (Playwright)** on seeded data (`php artisan health:fake --scenario=degraded --hold`): `phase9a-health.spec.ts`
(status line "1 degraded" → page → banner → Pathao card degraded, queues, alert rule firing, dashboard card links;
`--scenario=normal` → "all systems normal"; stale banner after stopping the scheduler hold), `phase9a-incidents.spec.ts`
(open → post update to identified → note → edit owner → resolve; list filters; 409 by editing in two tabs; read_only
staff sees no action buttons). Screenshots at 1440 and 1024 px.

### 14.2 Security checklist (SECURITY T48, S350–S363; each has a test)
- **S350** redaction: no secret key, token pattern, OTP, card number or unmasked BD phone in any log line or Sentry
  event (vectors above + a log-scan of the whole Pest run's captured log for known secrets).
- **S351** request id: inbound ids outside `REQUEST_ID_PATTERN` are replaced (no log injection: newlines, quotes, > 64
  chars); the id is never used as a cache or DB key.
- **S352** readiness and health responses carry no hostnames, ports, DSNs, driver names or exception text.
- **S353** metrics: bearer required, constant-time compare, empty token = 404, never on the public Nginx, no tenant /
  store / user / host / IP labels.
- **S354** admin routes: `view_system_health` / `manage_incidents` matrix; merchant token 401/403; impersonation session
  cannot reach `/admin/*`.
- **S355** incident writes: revision required, 409 stale, resolved final, owner must hold `manage_incidents`, bodies
  plain text rendered escaped (no `dangerouslySetInnerHTML`), ≤ 5,000 chars, limiter.
- **S356** audit: every incident action writes `audit_logs` (platform actor or system); meta never holds bodies.
- **S357** passive provider health: no request with merchant credentials is made for health; merchant-supplied hosts
  are never recorded; no merchant identifier in Redis keys or metric labels.
- **S358** cross-tenant reads only in the `merchants_connected` query (marker allowlisted in the arch test), counts only.
- **S359** internal probes: URLs only from config; no redirect following; 3 s timeout; failure text never surfaced.
- **S360** Sentry: `send_default_pii` false; user id only; no request bodies, cookies or headers; disabled with an
  empty DSN (no network call — tested with a transport spy).
- **S361** Loki labels: only `service`, `level`; Grafana, Prometheus, Alertmanager, Loki bound to 127.0.0.1 / private
  network, Grafana anonymous off (compose config test in CI).
- **S362** `health:fake` and its hold flag refused in production (command + boot check).
- **S363** platform tables: app role has no grant on incidents / updates / samples; `health_probes` SELECT/INSERT/UPDATE
  only.

### 14.3 Acceptance criteria
1. API, worker and scheduler output is one JSON object per line with `request_id`, tenant/store/user (when known) and job
   fields; the storefront logs JSON with the same request id; Alloy ships them to Loki; secrets and phones are redacted.
2. With a DSN set, an unhandled exception in each of the four apps appears in Sentry with release, environment,
   tenant/store/request tags and no PII; with no DSN nothing is sent.
3. `/api/v1/health/ready` answers 200 / 503 per §4.2; the storefront answers `/api/health`.
4. Prometheus (profile on) scrapes the metrics endpoint through the internal listener; Grafana dashboards load; each
   Prometheus rule fires in a forced test and Alertmanager emails it.
5. Super admin shows live integration health for 8 platform services, 12 providers and 15 queues with uptime and
   sparklines per range; the sidebar line, nav badge and dashboard card follow it; stale data shows "status unknown".
6. A firing rule opens exactly one incident; staff with `manage_incidents` update, annotate and resolve it; every action
   is audited; read-only staff can only read.
7. Everything in 5–6 works with the observability profile off (`health:fake` seeds the providers).
8. S350–S363 pass; `pnpm -r test`, `pnpm -r typecheck`, Pest (sqlite + Postgres + `api-rls`), Playwright `phase9a-*`,
   `observability-config` CI job green; `npx --yes @redocly/cli@1.25.11 lint docs/api/openapi.yaml` passes.

## 15. Figma notes for the PO
- Alert rules show a third state **"No data"** (e.g. Database CPU until Prometheus is connected, Q391).
- The **Gotenberg** card is hidden when PDFs use another driver (local fake).
- **Uptime counts degraded as up**; "No data" when a provider had no calls in the range.
- "On-call emailed" in the Open incident summary goes to the Q388 recipients; Notify merchants, status page and
  maintenance stay hidden (Q387).
- **Open Sentry** / Grafana buttons appear only when their URLs are configured.
- The status line turns to "status unknown" when checks are older than **3 minutes** (FIGMA-INDEX said ~2).
