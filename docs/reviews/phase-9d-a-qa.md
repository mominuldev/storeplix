# QA gate: Phase 9d-A (security headers and CSP, CSP intake, dependency/secret/image gates, pentest tooling)

Date: 2026-12-05 · Branch `feat/phase-9d-security-hardening` (9d-A committed, last commit `4746804`) · Contract
PHASE-9D §11.2 (9d-A rows: AC 1, 2, 3, 4, 8) and S388–S398. Reviewer: QA agent. Heavy lock held for the whole gate.

**Verdict: FAIL** on AC 1. The fault is one Medium (P9DA-QA-1): the storefront's own client bundle raises a
`script-src` **eval** violation on cart, checkout and the editor preview. Checkout still works in enforce mode. But
"zero first-party violations" is not met, and every affected page view sends an `investigate`-class report.

Everything else in 9d-A passes locally:
- Header sets on every surface.
- SPA CSP: zero violations in enforce mode.
- Report intake and limits.
- Pentest tooling (refusals, rotation, clean by marker).
- Cross-tenant probe: 22/22.
- Dependency gate negatives.
- gitleaks full history.
- Full API, Vitest and 9a–9c regressions.

Re-gate needs only P9DA-QA-1 fixed, then `phase9d-headers` re-run in both modes.

## Re-gate (2026-12-05, after `8fd781a`, `dd1ed0b`, `525702f`) — **PASS** for the 9d-A rows

**Verdict: PASS** (AC 1, 2, 8 pass; AC 3 and 4 unchanged: partial / open for the reasons in §3 and §5, none of them a
9d-A code defect). The original gate below stays as it was (FAIL on P9DA-QA-1).

| ID | Status | Commit | Verified by |
|---|---|---|---|
| P9DA-QA-1 | **fixed** | `8fd781a` | `lib/zod.ts` sets `config({ jitless: true })`; all storefront imports go through it (lint rule). Fresh production build: the `Function("")` probe is still in the chunk but no longer runs. `phase9d-headers` zero-violation walk (cart, checkout, thank-you, track, Meta shop) and the framed preview pass in both modes |
| P9DA-QA-2 | **fixed** | `dd1ed0b` | Spec test "API headers over HTTP/1.0" (raw HTTP/1.0 `/auth/me` → `no-store`) passes in all 5 runs; Pest test per main session |
| P9DA-QA-3 | **fixed** | `525702f` | Report-only header of both SPAs has no `upgrade-insecure-requests` (curl); `csp-spa-smoke` in report-only: 0 violations, 0 CSP console messages, 0 page errors for merchant (16 steps) and admin (13 steps), ×2; spec SPA tests pass with nginx in report-only |

Runs (same local stack as §2, storefront rebuilt with `next build` on the new tree, nginx template re-copied):

| Check | Result |
|---|---|
| `phase9d-headers`, `SF_CSP_MODE=report-only` ×2 (SPAs enforce) | **10/10, 10/10** |
| `phase9d-headers`, `SF_CSP_MODE=enforce` ×2 (SPAs enforce) | **10/10, 10/10** (after the spec fix below; the first enforce run was 9/10 on that assertion) |
| `phase9d-headers`, SF report-only + SPAs report-only | 10/10 |
| `csp-spa-smoke.mjs`, both SPAs report-only ×2 | 0 violations, 0 console, 0 page errors. The script exits 1 by design in report-only ("document CSP is not the enforced production policy"): it is the enforce-mode CI check |
| Playwright `phase9a-` `phase9b-` `phase9c-` | 53 passed, 2 skipped (`phase9c-cache`: no `loadtest` stack); the earlier N2 flake did not recur |

**Spec fix (QA, `tests/e2e/specs/phase9d-headers.spec.ts`, preview test).** The final check "without the preview
cookie the page is never frameable" matched `^frame-ancestors 'none'`. That only holds in report-only, where the
enforced header is the short amendment policy; in enforce `frame-ancestors` is at the end of the full policy. It was
never reached before because QA-1 failed the test earlier. Now it parses the policy (`frame-ancestors` = `'none'`)
and also checks `X-Frame-Options: DENY`. Test defect only, no app finding.

Not re-run: Pest full suite and Vitest (main session reports Vitest 734 passed and the new Pest test), ZAP, dependency
audits, gitleaks, pentest tools (no change in those areas).

## 0. Findings

Severity: High = isolation or data loss, a secret leak, or a check that can't catch a regression (PENTEST-FINDINGS
§1, P9D-13 overrides apply). ZAP self-check findings are in §4.

| ID | Sev | Owner | Where | Status / failure case |
|---|---|---|---|---|
| P9DA-QA-1 | **Medium** | SF | Zod v4 in the client bundle: `apps/storefront/lib/checkout-form.ts:1` (imported by client `components/inbox/chat-panel.tsx:5` and the checkout code), `components/preview-bridge.tsx` → `lib/editor-bridge.ts`; built chunk `.next/static/chunks/2q1r2uzbeqp0q.js` | **Open.** Zod v4 probes `allowsEval` with `new Function("")` the first time an object schema parses. Under the production policy (no `'unsafe-eval'`) this is a `script-src` eval violation. It happens once per hard load on `/cart` and `/checkout` (both modes), and on the preview home when framed by the editor. Repro: `phase9d-headers` tests "zero violations walk" and "preview framed" fail with `[qa-csp] enforce script-src eval blocked`. Impact: the flow still completes, because Zod falls back to its non-JIT path. But AC 1 fails, and the 14-day enforce window (§8) can never be clean. The SPAs already fixed this with `jitless` (`cspSafeZod`). Fix: `z.config({ jitless: true })` in a client module that loads before any schema (or import zod/mini in client code). Add a Vitest that fails if `Function` is called |
| P9DA-QA-2 | Low | API | `apps/api/app/Domain/Security/Http/SecurityHeaders.php:84-89` (`cacheControlUnset()`) | **Open**, `test.fail` in the spec. An authenticated **HTTP/1.0** request gets `Cache-Control: private, must-revalidate` (+ `Pragma: no-cache`, `Expires: -1`) and **no `no-store`**. Cause: Symfony `Response::prepare()` recomputes the default for 1.0 before the middleware sees it, and the check only treats `no-cache, private` as "unset". Repro: `curl --http1.0 -b <session> http://localhost:8010/api/v1/auth/me -D -`. Production nginx → fastcgi is HTTP/1.1, so it is unaffected. Old clients or an HTTP/1.0 proxy hop are not. Note: nginx `proxy_pass` defaults to 1.0, so any future proxy (not fastcgi) in front of the API would hit this |
| P9DA-QA-3 | Info | INFRA | `infrastructure/nginx/production/templates/spa-security.conf.template:30-31` | **Open.** The report-only header reuses the full policy including `upgrade-insecure-requests`. Chrome logs "'upgrade-insecure-requests' is ignored when delivered in a report-only policy" on every SPA load in report-only, so console-error-clean checks in report-only mode fail. The storefront already drops it in report-only. Fix: build the report-only value without that directive |
| P9DA-QA-N1 | note | — | merchant editor locally | Not a defect. Locally the preview is `http://{shop}.localhost:3010`. The production merchant policy has `frame-src https:`, so the theme editor's iframe is refused on a local nginx stack. Production previews are https. The spec allows exactly that one violation and checks the storefront side with its own frame page |
| P9DA-QA-N2 | note | QA | `tests/e2e/specs/phase9b-backups.spec.ts:350` | Flake, not 9d. Once in two runs the "stale" test landed on "Sign in to Platform admin" after `page.goto(/integration-health)`. The re-run passed 10/10 |

## 1. QA deliverables

- `tests/e2e/specs/phase9d-headers.spec.ts` (new; 10 tests, typecheck clean). It covers storefront header sets per
  mode, nonce, tracking hosts, and zero-violation browser walks with and without a Meta pixel, plus coming soon,
  preview framing, the CSP report routes, API headers (JSON, nginx-proxied, authenticated, PDF download), and the
  SPA routes through nginx in enforce mode. It also covers the CSP intake: rows after flush, 413, 405 and 429, and
  the storefront key limiter. Run it at most once a minute; it spends the `csp-reports` IP minute.
- `docs/development/TESTING.md`: a §2c row for `phase9d-headers` and a new **§2f** (stack and how to run it).

## 2. Runs (2026-12-05, local, scratch sqlite DB + `LARAVEL_STORAGE_PATH`, Redis DBs 9–11)

The stack:
- **API**: `php -S` on :8010 with the fakes, `PENTEST_TOOLS_ENABLED=true` and `TRACKING_FAKE=true`.
- **Storefront**: production `next build` + `next start` on :3010.
- **SPAs**: `vite build` served by `nginx:1.27.5-alpine` (pinned digest) with the repo's production templates on
  :18080. The only change is that fastcgi is swapped for `proxy_pass` HTTP/1.1 to the host API.

| Check | Result |
|---|---|
| `phase9d-headers`, `SF_CSP_MODE=report-only` ×2 | 8 passed, 2 failed each (both P9DA-QA-1); the HTTP/1.0 test is an expected fail (QA-2) |
| `phase9d-headers`, `SF_CSP_MODE=enforce` ×2 | 8 passed, 2 failed each (both P9DA-QA-1) |
| SPA tests with nginx `CSP_MODE_*=report-only` | Both fail only on the console warning in QA-3; no violation |
| Report sampling at default rate 0.1 | `report-uri` on 25/200 robots and 8/100 track responses (expected ~10 %) |
| `infrastructure/nginx/tests/security-headers.py` (scratch dists) | 0 failures |
| `csp-spa-smoke.mjs` (CI-style container), ×2 | exit 0 both; merchant 16 steps, admin 13 steps, 0 violations |
| `composer audit` (composer:2.11.1) | 0 advisories, 132 packages |
| `pnpm audit --prod` / all | 0 / 0 (419 / 504 deps) |
| `dependency-audit.py` gate on fresh output + `check-exceptions` | pass; 0 exceptions, 0 problems |
| AC 3 negatives (local, gate script) | Planted High composer advisory → FAIL exit 1. Valid exception expiring in 10 d → pass. Expired → FAIL. Expiry more than 30 days ahead → FAIL |
| gitleaks v8.30.1 (pinned digest), full history, repo config + `.gitleaksignore` | 109 commits, **no leaks** |
| Same without `.gitleaksignore` | 46 historic hits, all in the 46-entry ignore list: generic-api-key 37, private-key 4 (Nagad test fixtures, one test string), aws-access-token 2 (`infrastructure/backup/tests/lib-test.sh:50`, redaction test), jwt 1 (`RedactionTest.php:35`) |
| gitleaks `dir` over the working tree (not the CI mode) | 337 hits, all in git-ignored or vendor content, or in test fixtures. The git-ignored content: dev file sessions (`storage/framework/sessions`), `.next` build output, vendor `standard-webhooks`, and the dev `laravel.log` (8 invite links from the `log` mailer). Nothing tracked outside fixtures |
| `php artisan test` (serial; ParaTest not installed) | **2009 passed, 146 skipped, 0 failed** (174 s) |
| Storefront Vitest | 44 files passed, 1 skipped; 732 tests passed, 2 skipped |
| Playwright `phase9a-` `phase9b-` `phase9c-` | 51 passed, 1 failed (flake N2; re-run 10/10), 2 skipped (`phase9c-cache`: no `loadtest` stack, skip is not a pass) |

**Pentest tools (S398).** All of the following passed:
- **Refusals**: production refused with "Refusing: the pentest tools never run in production." (exit 1); the
  disabled flag is refused; an `http:` webhook URL is refused.
- **Seed**: exit 0. It creates 2 shops × owner/admin/staff/limited, 4 API keys, a pending domain, and an https
  webhook. It creates 4 platform accounts (super_admin, billing, support, read_only) with TOTP.
- **Credentials file**: 0600 in a 0700 dir; only the path is printed.
- **No secret leaks**: 0 hits across command output, `laravel.log`, the API log, `audit_logs.meta` and `jobs`.
- **Re-seed**: rotated 24/24 secrets with ids stable. The old password gets 422, the old API key 401, and the old
  session 401.
- **Clean**: removed 2 tenants, 12 users and the files. The decoys (forged marker, unmarked "Pentest Shop A") were
  kept. A second clean removed 0/0/0. Audit rows: `pentest.seeded` 4, `pentest.cleaned` 3.

**Cross-tenant probe** with the seeded accounts: **22/22** as expected.
- **Shop A credentials on Shop B data**: Shop B's store, orders, order, product and customer → 404. B's variant
  through A's store → 422.
- **Tenant and admin spoofing**: a spoofed `X-Tenant-Id` → 403. A merchant session on `/admin` → 403.
- **Limited role**: orders 200, staff 403, settings write 403.
- **API keys**: Shop A's key on Shop B's resources → 404; a read-only key write → 403.

**Dry-run read of `docs/deployment/SECURITY-INCIDENT.md`** (step 6):
- **Present, with the documented flags**: `platform:revoke` / `platform:reset-2fa` (`--reason`, `--force`),
  `integrations:rotate-key` (`--dry-run`) and `security:flush-csp-reports`. The referenced sections also exist:
  RUNBOOK §4.2, §11.4 and §11.5, DEPLOY §9, BACKUP-RESTORE §10, INCIDENT-RESPONSE.md, ROLLBACK.md and
  `/api/v1/health/ready`.
- **Missing, because they are 9d-B work** (the playbook must not be used for these steps until 9d-B lands):
  `security:pull-dependency-audit`, `security:findings-import`, `audit:seal` and `audit:verify-chain`.
- **`compose.prod.yml` is not in the repo.** It is a known go-live blocker, stated at the top of DEPLOY.md.

## 3. Acceptance criteria (§11.2, 9d-A rows)

| # | Result | Evidence |
|---|---|---|
| 1 Header set everywhere; SF report-only with zero first-party violations, pixels on/off; enforce breaks nothing | **FAIL** | Header sets pass on every surface and both modes (§2). Violations: P9DA-QA-1 (cart, checkout, preview). Enforce breaks no flow: checkout → thank-you → track completes |
| 2 Both SPAs pass `csp-spa` in enforce | **pass** | `csp-spa-smoke.mjs` ×2 exit 0, 0 violations; the spec's 17 merchant + 15 admin routes clean in enforce (N1 artefact only) |
| 3 CI fails on planted High advisory, planted secret, fixable-High image; expired exception fails | **partial** | Advisory, expired and too-long exceptions → fail (local gate script). Planted secret: not planted; gitleaks history clean and config/ignore verified. Image gate: not run by QA; known open `gosu` Critical in the backup image (base bump to postgres:16.16-alpine3.24 pending PO) keeps `image-scan` red, as expected |
| 4 `pentest:seed` accounts on staging; scope/process/SLA approved | **pass (local)** / **open** | All accounts of PENTEST-SCOPE §4 created locally. Staging run and PO approval of the scope (blanks marked _PO_, Q438) are outside QA |
| 8 S388–S398 each have a test or CI check; suites green | **pass** for 9d-A rows | Table below. API 2009/0 failed, Vitest green, 9a–9c Playwright green after the flake re-run |

## 4. Security checklist (S388–S398) and ZAP self-check

| Item | Result | Evidence |
|---|---|---|
| S388 SF nonce CSP, no unsafe-inline/eval, tracking hosts per shop | **pass** (policy) | Spec: fresh 128-bit nonce per response, on every script; policy has no `unsafe-*` or `strict-dynamic`; the Meta host only on the Meta shop. Runtime eval attempt = QA-1 |
| S389 SPA `script-src 'self'`, zero violations | **pass** | §2, AC 2 |
| S390 preview framing kept, rest unframeable | **pass** | The preview from an allowed editor origin carries that origin in `frame-ancestors` (not 18091) and no XFO. Pages otherwise have `frame-ancestors 'none'` + XFO DENY |
| S391 intake keeps groups only, bounded, limited, no oracle | **pass** | Rows after flush: `[storefront,img-src,/products/[slug],1]` and `[storefront,script-src-elem,/pay/[token],1]`. No query, token, slug, UA or host in the rows. 204 for garbage; 413 by length and chunked; 405 GET; 60/min per IP then 429. Retention: Pest only |
| S392 header set incl. 400/404/download, no duplicates | **pass** | Spec: 400 bad host, 404, PDF receipt (own `sandbox` CSP kept), nginx-proxied JSON with each header once |
| S393 HSTS only on HTTPS outside local; custom domains without includeSubDomains | **pass** | Spec: no HSTS on http/localhost. HTTPS cases: `security-headers.py` and SF unit tests (`phase9d-csp`, `phase9d-proxy-headers`) |
| S394 dependency gates, exceptions expire | **pass** | AC 3 negatives |
| S395 gitleaks every PR, history clean | **pass** | §2 |
| S396 Trivy gate on images; actions pinned by SHA | **partial** | Pinning: CI read. Trivy: not run by QA; `gosu` Critical known open |
| S397 trusted proxies from config; per-IP limits | **pass** | Spec: storefront-key limiter is per forwarded shopper IP (60 → 429 ×3, other IP 204). Proxies read from config at request time: `SecurityHeadersTest::test_trusted_proxies_come_from_config_at_request_time` (Pest, green); a real `config:cache` run not done by QA |
| S398 pentest tools | **pass** | §2 |

**OWASP ZAP baseline** (passive, `ghcr.io/zaproxy/zaproxy:2.17.1@sha256:d0fa70b1d435b883ed66ab97f8b50a5406dc75e9fbaeef80a8884293c8f9437c`, 2-minute spider): no FAIL anywhere.

| Surface | WARN | PASS |
|---|---|---|
| Storefront `demo.localhost:3010` | 9 | 59 |
| Merchant `app.localhost:18080` | 6 | 62 |
| Admin `admin.localhost:18080` | 6 | 62 |

Triage: no new finding above Info. Each warning:

| ZAP alert | Triage |
|---|---|
| 10055 CSP wildcard / unsafe-inline / no fallback on SF `/api` (404) | False positive. Route handlers and their 404 carry only `frame-ancestors 'none'` by design (`wantsPageCsp`). The 404 HTML has 31 Next scripts but is the route-handler namespace; no user content |
| 10055 CSP Notices (SF pages) | Info: `report-uri` deprecation notice; `report-to` is also sent |
| 10055 `style-src 'unsafe-inline'` (SPAs) | Accepted by contract §2 (Radix / inline styles); `script-src` has no unsafe source |
| 10055 wildcard (merchant) | `frame-src https:` / `img-src https:`, accepted by contract for previews and media |
| 90003 SRI missing (SPAs) | Google Fonts stylesheet: dynamic CSS, SRI impossible. Info; record for a self-hosted-fonts decision |
| 90004 COEP / CORP missing; COOP `same-origin-allow-popups` on SF | Accepted: COEP would break third-party images and pixels; `allow-popups` is needed for payment popups |
| 10063 Permissions-Policy / 10021 nosniff missing on `/_next/static` | Info: static assets are outside the proxy matcher. Production nginx `storefront.conf` adds no headers either. Hashed JS/CSS/fonts served with correct types, so the risk is negligible. Optional: add both in `next.config` `headers()` for `/_next/static` |
| 10202 no anti-CSRF token on `/track` | False positive: a Next Server Action (origin-checked by Next), lookup only |
| 10031 user-controllable attribute on POST `/track` | Info: Server Action ids reflected by React, escaped |
| 10019 Content-Type missing | 308 redirects (`/collections/*` → `/c/*`, `/api/` → `/api`) with empty bodies |
| 10027 suspicious comments | Strings inside minified vendor code (react-router, lucide) |
| 10049, 10109 | Info only (`no-store` on dynamic pages, immutable hashed assets) |

## 5. Not run, and why

- **Trivy image scan**: not run; the `gosu` Critical is known and open (PO), so `image-scan` is red for the backup image.
- **AC 3 planted secret / fixable-High image in CI**: CI was not triggered (no pushes by QA). The advisory and
  exception negatives were run locally with the gate script.
- **Pentest on staging and PO approval**: outside QA. The pentest platform accounts' TOTP sign-in was not
  exercised in the browser.
- **14-day enforce window (§8)** and Sentry/alert wiring of CSP counts: needs staging time.
- **A/B against `main`**: no regression failure needed it. The only failure was a flake that passed on re-run.
- **ParaTest** is not installed, so `php artisan test --parallel` is unavailable; the suite ran serially.

## 6. Needed from others

- **SF**: fix P9DA-QA-1 (Zod `jitless` on the client) and add a regression test; QA re-runs `phase9d-headers` ×2 per mode.
- **API**: P9DA-QA-2: treat any Symfony-computed default (`private, must-revalidate` included) as unset, or set
  `no-store` after `prepare()`.
- **INFRA**: P9DA-QA-3: drop `upgrade-insecure-requests` from the report-only value. Optional: nosniff and
  Permissions-Policy on `/_next/static`.
- **PO**: the backup image base bump (`gosu`); fill PENTEST-SCOPE blanks (Q438).
