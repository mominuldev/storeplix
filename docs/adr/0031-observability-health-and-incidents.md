# ADR 0031 — Observability: structured logs, Sentry, in-house metrics, passive provider health and platform incidents

Status: Accepted (Phase 9a; PO (product owner) Phase 9 split and defaults Q370–Q387 accepted, 2026-11-28; Q388 on-call
recipients, Q389 Sentry hosting, Q390 monitoring host and Q391 DB CPU source open, defaults in effect) · Date:
2026-11-28 · Binding detail: PHASE-9A-CONTRACT §1 (P9A-1 – P9A-34), §3–§11, §14.2 (S350–S363)
Builds on: ADR 0010 (horizontal scaling, deploy smoke test, scale signals), 0012 (Postgres RLS, `pgsql_admin`), 0015
(platform staff and the admin surface), 0027 (platform SMS provider health), 0030 (`SafeHttpClient`, fixed provider
hosts).

## Context
Before launch (roadmap 9.1) the platform must notice outages before merchants do. Today the API logs plain text to a
file, there is no error tracker, `GET /api/v1/health` is a liveness stub and the super admin's Integration health,
incidents and "all systems normal" line are hidden (Q106) because nothing measures them. The team is small and
cost-sensitive (ADR 0010): a hosted APM per GB or per host is out of budget, and the deployment is Docker Compose on a
few VMs. Many incidents are not ours but a provider's (Pathao, bKash, the SMS gateway), and the only honest signal for
those is the calls we already make — probing a provider with a merchant's credentials would misuse them.

## Decision
1. **Logs are JSON on stdout, shipped by Grafana Alloy to Loki.** Every API, worker and scheduler line carries a request
   id (accepted from `X-Request-Id` when well-formed, else a ULID, returned on every response) and tenant / store / user
   / job context through Laravel `Context`, which follows queued jobs. The storefront writes the same shape with the same
   request id. Loki labels are only `service` and `level`; tenant ids are fields, never labels. Promtail is not used
   (end of life); Better Stack is the managed alternative.
2. **One redaction rule set, two implementations.** A PHP `Redactor` (Monolog processor, Sentry `before_send`) and the
   TS `redactForTelemetry` in `@storeplix/types` remove secret keys (and `_token` / `_secret` / `_password` suffixes),
   token patterns, secret query parameters, card numbers, OTPs, and mask Bangladeshi mobile numbers. Request bodies are
   never logged.
3. **Sentry-compatible error tracking in all four apps, off unless a DSN is set**, with no default PII, user id only,
   tenant/store/request tags, release = git SHA, no tracing in 9a.
4. **Metrics are in-house.** Counters and histograms live in a dedicated Redis database so all php-fpm workers and
   replicas share them; `GET /api/v1/internal/metrics` renders the Prometheus text format behind a bearer token, served
   only on an internal Nginx listener. Labels come only from fixed sets (route name, status class, queue, provider,
   component); never tenant, store, user, host or IP. Prometheus, Alertmanager (email + one webhook), Grafana and the
   node/postgres/redis exporters run in a compose `observability` profile.
5. **Health is measured two ways.** Internal components (API, storefront, merchant dashboard, scheduler heartbeat,
   PostgreSQL, Redis, Gotenberg, object storage, each queue) are actively checked every minute by `health:check`.
   Providers are measured **passively**: every outbound call the platform already makes records outcome and latency per
   provider, mapped by configured host, into one-minute Redis windows; merchant-supplied hosts are never in the map. A
   rollup writes 5-minute samples to a platform table kept 30 days, which drives uptime and sparklines. Readiness
   (`/api/v1/health/ready`) returns check names and outcomes only.
6. **Alerting has two paths with one set of thresholds.** Prometheus rules page humans through Alertmanager even when the
   API is down; an in-app evaluator computes the same seven rules from the API's own data every minute and opens one
   incident per firing rule + component (partial unique index), annotates clears and refires, and never resolves on its
   own. Thresholds live in `config/observability.php`; a test keeps the Prometheus rule file equal to them.
7. **Incidents are platform records**: `incidents` and `incident_updates` (no tenant id, no RLS, app role has no grant;
   staff and scheduler use `pgsql_admin`), numbered INC-n, severity sev1–sev3, four statuses, cause and resolution
   summary, optimistic concurrency (`incident_conflict`), every action audited. Platform permissions
   `view_system_health` (every staff role) and `manage_incidents` (super admin, support).
8. **Everything works without the observability stack.** The super-admin screens read the API's own checks; a dev-only
   `health:fake` seeds providers, samples and incidents for local demos and Playwright.

## Consequences
+ Cheap, self-hosted, one compose file; the apps only write JSON and expose one endpoint.
+ Provider outages are visible with zero extra provider traffic and no use of merchant credentials.
+ The incident record exists even when nobody watches the dashboards.
− One more Redis round trip per request (pipelined, after the response is sent) and a few Redis keys per minute.
− Passive provider health says "No data" for quiet providers; a provider can be down for minutes before enough calls
  prove it.
− Self-hosted Loki/Prometheus need disk and an owner; the stack should run apart from the app hosts (Q390), else it
  fails with them.
− Two alert paths must be kept in sync (parity test).

## Alternatives
- **Hosted APM (Datadog, New Relic, Better Stack for everything)**: fastest to start, but per-host/per-GB cost and
  tenant data leaving our infrastructure; kept as a swap for log shipping only.
- **`promphp/prometheus_client_php`**: its Redis adapter does what ours does with more code and a dependency; rejected.
- **Active synthetic probes of providers**: would need merchant credentials or create fake bookings/payments; rejected.
- **Alertmanager webhook into the API as the only incident source**: couples incidents to the monitoring stack being up
  and configured; the in-app evaluator keeps screens working with the profile off.
- **OpenTelemetry tracing now**: valuable, but a collector, sampling and storage decision of its own; later (Q392).
