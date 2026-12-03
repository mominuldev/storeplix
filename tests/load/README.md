# Load tests (Phase 9c, roadmap 9.3)

k6 scripts for PHASE-9C-CONTRACT §5.2. Plain JavaScript, no npm dependency. Owner: QA. Run them **only** against the
`loadtest` compose profile or a production-like staging stack named in `LOAD_ALLOWED_HOST`. AC 4 (roadmap 9.3) closes
only on staging (P9C-11, Q424); a laptop run is a baseline.

| File | What |
|---|---|
| `smoke.js` | 20 s at 4 page views/s and 4 checkouts/min. Proves the scripts and the stack fit together (CI: `k6 inspect` only). |
| `storefront.js` | 2-minute ramp, then **200 page views/s for 10 min** over the 20 seeded shops (home 40 %, collection 25 %, product 30 %, search 5 %), round-robin, so each host gets 10 rps of its 50 rps limit. |
| `checkout.js` | **50 complete COD checkouts/min for 10 min**, each with a new cart and its own `Idempotency-Key`. Counts orders created. |
| `mixed.js` | Both at once: **the acceptance run**. Checkouts start when the page-view ramp ends. |
| `lib/target-guard.js` | The target guard (pure; unit-tested with `node --test`). |
| `lib/prom.js`, `lib/api-latency.js` | API p95 from the API's own histogram, before/after the run. |
| `lib/checkout.js`, `lib/browse.js`, `lib/shops.js` | The shopper flows and shop discovery. |
| `correctness/check.sh` + `check.sql` | The read-only correctness check after a run. |
| `test/*.test.mjs` | Unit tests for the guard, the histogram maths and the synthetic identities. |

## 1. Run

The `loadtest` profile (INFRA, `docker-compose.yml`, `docs/deployment/LOAD-TEST.md`) starts a php-fpm API behind Nginx
(`nginx-load`, :8000 API, :8001 internal metrics), two production-mode storefronts (`storefront-load-a` :3020,
`storefront-load-b` :3021) sharing `redis-cache`, its own Postgres (`storeplix_load`) and Redis, and the pinned k6.

```bash
infrastructure/loadtest/load-stack.sh up            # build + start (nothing seeded)
infrastructure/loadtest/load-stack.sh seed          # php artisan load:seed --shops=20 --products=50
infrastructure/loadtest/load-stack.sh run smoke.js  # then storefront.js / checkout.js / mixed.js
LOAD_SCALE=0.25 infrastructure/loadtest/load-stack.sh run mixed.js   # local baseline at a quarter of the rate
```

Without the wrapper: `docker compose -p <load project> --profile loadtest run --rm k6 run smoke.js` (the k6 service
already sets every variable below from the load env). `k6 inspect <script>` needs no variable at all.

| Variable | Meaning |
|---|---|
| `LOAD_STOREFRONT_URLS` | Comma-separated storefront origins, e.g. `http://storefront-load-a:3020,http://storefront-load-b:3021`. |
| `LOAD_API_URL` | API origin the storefronts use (`http://nginx-load:8000`). Checkout's Server Action calls go here. |
| `LOAD_METRICS_URL` | Internal metrics listener (`http://nginx-load:8001`). Required: no p95 without it. |
| `STOREFRONT_API_KEY` | The stack's storefront key. Env only; never in a file, argument, log or result. |
| `METRICS_TOKEN` | Bearer token for `/api/v1/internal/metrics`. Env only. |
| `LOAD_ALLOWED_HOST` | Optional: one exact `host` or `host:port` of a staging stack. |
| `LOAD_ENVIRONMENT` | `local` (default) or e.g. `staging`. Anything starting with `prod` is refused. |
| `LOAD_SCALE` | `0 < s <= 1`, default 1. Scales both rates and the order target; written into the result. |

Never add `--http-debug`: it prints request headers, i.e. the key and the token.

## 2. Target guard (S386)

`setup()` calls `checkConfig()` before the first request. Every origin must be `localhost`, `*.localhost`, a `loadtest`
service name (`storefront-load-a`, `storefront-load-b`, `nginx-load`) or exactly `LOAD_ALLOWED_HOST` on its port.
`storeplix.com` and every subdomain are refused first, even when `LOAD_ALLOWED_HOST` names them. The guard is a strict
recogniser, not a URL parser: userinfo, IPv6 literals, `%`, backslashes, spaces, non-ASCII, trailing dots, empty or
leading-zero ports are refused. Requests never follow redirects; a 3xx is a failure, and one pointing off the stack
aborts the run. Shop hosts (`Host`, `X-Storefront-Host`) must be `load-NN.localhost`. `localhost` / `*.localhost` are
pinned to 127.0.0.1 with k6's `hosts` option. Rate limits are never touched: the scripts spread shoppers over synthetic
IPs from 198.18.0.0/15 (`X-Forwarded-For` to the storefronts, which the load storefronts trust; `X-Storefront-Client-Ip`
on the direct API calls, as the storefront server sends it).

## 3. How checkout is driven, and what that leaves untested

Per checkout, in the shopper's order: PDP page → `/api/availability/{slug}` → **addToCart** → `/cart` page →
`/checkout` page → `/api/shipping-quote` → **saveCheckoutContact** → **requestCheckoutOtp** → **placeOrder** →
`/checkout/thank-you` page; one in ten checkouts then repeats placeOrder with the same key (must replay the same order).

Pages and route handlers go through the storefronts. The four **bold** steps are Next.js Server Actions
(`app/actions/commerce.ts`). Their ids change per build and their wire format is internal to Next, so k6 can't call them
reliably. k6 makes their API calls directly to `LOAD_API_URL` with the storefront key, the same headers as
`buildCommerceRequest()` and the same bodies as the actions (phone normalised to `8801…`, `toCheckoutInput()`, total =
cart estimate + quote), then hands the cart and order tokens back to the storefront as the `sp_cart` / `sp_order`
cookies the actions would have set. **Not tested by these scripts:**

- the Server Action layer itself: action routing, Next's origin check (S12), the actions' Zod validation, cookie writes
  (`setCartCookie`, `setOrderCookie`, `clearCartCookie`, pending coupon), `refresh()`, error-to-form mapping;
- the storefront servers' CPU and latency for the 4 action POSTs per checkout (so the storefront figure is low by that);
- the browser: client JS, debounce, double-submit guard, hydration;
- the phone-code (OTP) flow: the shops must not ask new numbers for a code (below), so SMS send/verify is not loaded;
- online payments, coupons, tracking context, order messages.

The Playwright specs (`phase5*.spec.ts`, `phase8-8*`) cover the action layer functionally, not under load.

**Fake-order guard (Phase 8.8).** For a guarded store (plan feature `fake_order_guard` + `enabled`) with `otp_enabled`,
every new number on COD gets `otp_required` (`FraudGuard::beforeCheckout`), and `/storefront/checkout/otp` answers
`required: true` and sends an SMS. The scripts never bypass this: the OTP step **fails the checkout** unless the API
answers `required: false`. `load:seed` must use the store's own supported setting: `otp_enabled = false` (through
`GuardSettings::update`, as the merchant settings page does) or a plan without the guard. Unique phone numbers per
checkout keep the daily limit and duplicate rules out of the way; holds and advance asks don't block an order.
`load:seed` must also give each shop COD without an advance (`payment: null` in the answer), categories that list
products, and names that don't contain each other.

## 4. API p95 (the AC figure) and its limits

`setup()` (after shop discovery) and `teardown()` (after a 3 s pause) scrape `/api/v1/internal/metrics`. The run's
figure is `after − before` of `storeplix_http_request_duration_seconds_bucket{route,le}` summed over shopper routes
(`storefront.*`, `geo.bd`), plus non-2xx from `storeplix_http_requests_total{status_class}`. Buckets are
0.025 … 0.25, **0.5**, 1 … 10 s (`Histogram::HTTP_BUCKETS`), so "95 % of requests within 500 ms" is an exact count, not
an estimate; the millisecond figure is a linear estimate inside its bucket. The run fails (gauge threshold +
`exec.test.fail`) when p95 > 0.5 s, when any shopper request was non-2xx, or when it can't be measured.

Limits: the bound is inclusive (a request of exactly 500 ms counts as within); the histogram times the request from
Laravel's first global middleware to `terminate()`, so **Nginx, the php-fpm listen queue and framework boot are not
in it** (`api_client_duration`, k6's view of the direct API calls, shows the gap); routes are pooled, not per route;
storefront background revalidation counts as shopper traffic; the store is global, so any other traffic to the same API
during the run pollutes it (use the isolated stack); a metrics store reset during the run is refused when a counter
goes down, but not when it grows back past its old value; a failed metrics write (Redis) undercounts. The token is
never printed or saved; the scrape body is never logged.

Storefront latency (`storefront_duration`, k6 side) is reported separately and is never the AC figure.

## 5. Results

`handleSummary` writes `results/<script>-<run id>.json` (git-ignored) and a short text block. They hold metric values,
thresholds and counts only: `setup_data` is dropped, the `url` tag is off, and no header, body, cookie, phone or token is
kept. Thresholds that fail the run: `http_req_failed` = 0, checks = 100 %, `dropped_iterations` = 0, no 429,
API p95 within 500 ms, no non-2xx at the API, and for checkout scripts zero checkout errors and orders created ≥ 99 %
of the iterations the scenario was asked to start (495 at full scale).

## 6. Correctness check (after every load run)

Read-only, and only against the isolated load database (`*_load`), as the admin role (BYPASSRLS; any other role sees no
rows under forced RLS and is refused). The numbers come from the summary's last line.

```bash
docker compose -p <load project> --profile loadtest run --rm --no-deps \
  -e PGHOST=postgres-load -e PGDATABASE=storeplix_load -e PGUSER=storeplix_admin -e PGPASSWORD \
  -v "$PWD/tests/load/correctness:/c:ro" --entrypoint sh postgres-load /c/check.sh RUN_ID EXPECTED_ORDERS EXPECTED_UNITS
```

It checks: orders = successful checkouts; units = units sold; no duplicate order per (shop, key) or per key; one
completed idempotency row per order and none stuck in `processing`; every run order is storefront COD; no negative
stock; nothing oversold; **every load-shop stock row's `committed` equals the quantity of its open order lines**; no
ledger row written since the run started. Checkout only reserves stock (`committed`); `on_hand` and the ledger move when
an order ships, so that is how "stock movement = quantity sold" is proven. Committed stock grows with every run: re-seed
(or `load:clean` + `load:seed`) when the shops run low.

## 7. Unit tests

```bash
docker run --rm --network none --read-only -v "$PWD/tests/load":/load:ro -w /load \
  node:24.22.3-alpine@sha256:116b800c3754b440ee0aa3ed2f20f5bf3d99a554bfd9adeea09ea8017f6e85f5 node --test 'test/*.test.mjs'
for s in smoke storefront checkout mixed; do
  docker run --rm --network none -v "$PWD/tests/load":/s:ro -w /s \
    grafana/k6:2.4.0@sha256:d41bb79cd8de5a7ad619b53570e3712633e8bff0937010a5c6c57a4747e7a276 inspect $s.js >/dev/null || echo "FAIL $s"
done
```
