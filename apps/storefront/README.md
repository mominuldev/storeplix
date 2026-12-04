# @storeplix/storefront

One shared Next.js (App Router) app that renders every merchant's store. The tenant is resolved
from the request hostname; store config comes from Laravel `GET /api/v1/storefront/config`.

## Run locally (demo.localhost:3010)

1. Start the API (`apps/api`) on port 8010 and seed it: `php artisan db:seed`
   (creates store slug `demo` with domains `demo.localhost` and `demo.storeplix.test`).
2. Configure the storefront:
   ```sh
   cp apps/storefront/.env.example apps/storefront/.env.local
   # set STOREFRONT_API_KEY to the same value as the API's STOREFRONT_API_KEY
   ```
3. From the repo root: `pnpm install && pnpm dev:storefront`
4. Open **http://demo.localhost:3010** (`*.localhost` resolves to 127.0.0.1 in modern browsers;
   with curl use `curl -H 'Host: demo.localhost' http://127.0.0.1:3010/`).

Useful checks:

| URL | Expected |
|---|---|
| http://demo.localhost:3010/ | Demo store homepage (modern-commerce theme) |
| http://nope.localhost:3010/ | 404 "Store not found" (Store Plix branded) |
| http://demo.localhost:3010/robots.txt, /sitemap.xml | Per-host robots / sitemap |
| `curl -H 'Host: bad_host' http://127.0.0.1:3010/` | 400 invalid host |

Revalidate after publishing (Laravel calls this):

```sh
curl -X POST http://demo.localhost:3010/api/revalidate \
  -H "Authorization: Bearer $REVALIDATE_SECRET" -H 'content-type: application/json' \
  -d '{"host":"demo.localhost"}'        # or {"hosts":["a.example.com","b.example.com"]}
```

## Environment (server-only; never prefix with NEXT_PUBLIC_)

| Var | Purpose |
|---|---|
| `STOREFRONT_API_URL` | Laravel base URL (default `http://localhost:8010`) |
| `STOREFRONT_API_KEY` | Sent as `X-Storefront-Key` |
| `REVALIDATE_SECRET` | Bearer secret for `POST /api/revalidate` (endpoint returns 503 when unset) |
| `STOREFRONT_CONFIG_REVALIDATE` | Config cache TTL in seconds (default 60) |
| `TRUSTED_PROXY` | `true` only behind our own proxy that overwrites `X-Forwarded-Host` |
| `STOREFRONT_MEDIA_ORIGINS` | Exact media origins (e.g. `http://localhost:8010,https://cdn.storeplix.com`) for `next/image` remotePatterns — read at **build** time; also the only origins where http logo/icon URLs are accepted |
| `STOREFRONT_LOCAL_PORT` | Port used in canonical URLs for `*.localhost` / `*.test` hosts (default 3010) |
| `STOREFRONT_CACHE_REDIS_URL` | Phase 9c: shared ISR/data cache Redis (`redis://storefront:password@redis-cache:6379/0`; ACL user `storefront`, the `default` user is off). Empty = Next's default per-process cache. Read when `next start` loads its config; never used by `next build` |
| `STOREFRONT_CACHE_MAX_TTL` | Cap on a cache entry's TTL in seconds (default 86400, clamped 60–604800) |
| `STOREFRONT_BUILD_ID` | Optional build id (e.g. the git sha) when replicas of one release are built separately; otherwise ship one `.next` output to every replica |
| `CSP_MODE_STOREFRONT` | Phase 9d: `off` \| `report-only` (default) \| `enforce`. Per-request nonce CSP from `proxy.ts` + `lib/csp.ts`; `frame-ancestors` stays enforced in every mode |
| `CSP_REPORT_SAMPLE_RATE` | Share of responses (0–1, default 0.1) that carry `report-uri`/`report-to` → `POST /api/csp-report` → API `POST /storefront/csp-reports` |
| `HSTS_ENABLED` | `true` only on staging/production over HTTPS (forwarded proto counts only with `TRUSTED_PROXY`); never on `*.localhost` |
| `PLATFORM_DOMAIN` | Platform shop domain: `*.PLATFORM_DOMAIN` gets HSTS 1 year + includeSubDomains, other (custom) hosts 90 days |

## How it works

- **`proxy.ts`** normalizes the host (lowercase, strip port + trailing dot), rejects malformed
  hosts with 400 and overwrites the internal `x-storeplix-host` request header.
  `X-Forwarded-Host` is ignored unless `TRUSTED_PROXY=true`. Logic: `lib/host.ts`.
- **`lib/storefront-api.ts`** fetches config with `X-Storefront-Host` / `X-Storefront-Key`,
  cached with fetch tag `store:{host}` (revalidate 60s) and validated with Zod.
- **Theme engine** (`themes/`): `registry.ts` maps theme id → `{version, Zod schemas, Layout,
  sections}`. `resolve.ts` validates merchant JSON and falls back to defaults per field /
  section; unknown themes use `modern-commerce`, other major versions use defaults.
  Colors (hex/rgb only) and fonts (allowlist) become CSS variables on `<html>`
  (`themes/css-vars.ts`); derived tones use `color-mix()` in `themes/modern-commerce/theme.css`.
  Merchant data is rendered as text only: no merchant HTML/JS/CSS is ever executed.
- **modern-commerce v1.0.0**: header, footer, `hero`, `featured-products` sections, matching
  Figma (file `2W1wMKN79hhcr1czQS63oN`, pages Storefront `1:9207` / Storefront – Mobile `2:6`).
  Hero, featured and flash-sale sections read `GET /storefront/products` (`lib/products.ts`; public: tag
  `store:{host}` + 300 s, preview: `no-store`). A store with no active products, or a failing feed, shows
  placeholder cards. Prices are paisa, formatted by `lib/format.ts`. Cards have no links until the PDP (Phase 5).
- Pages read request headers, so they're rendered dynamically: `next build` never calls the API.
- **Shared cache** (`lib/shared-cache/`, PHASE-9C §4.1): with `STOREFRONT_CACHE_REDIS_URL` set, Next's `cacheHandler`
  stores tagged fetch entries in a separate Redis so every replica sees the same entries and one
  `POST /api/revalidate` expires a shop on all of them (503 `revalidate_failed` if Redis didn't confirm). Reads fail
  open (a Redis outage = cache misses). Keys `spsf:{buildId}:e:{sha256}` (TTL) and tag markers `spsf:{buildId}:t:{tag}`
  (no TTL), ordered by Redis `TIME`.

## Scripts

`pnpm --filter @storeplix/storefront <dev|build|start|typecheck|test>`
