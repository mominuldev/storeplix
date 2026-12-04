# Phase 9d contract: Security hardening — headers and CSP, dependency audit, pentest readiness, hash-chained audit log (binding for API, SF, WEB, ADMIN, INFRA, QA, ARCH)

Status: **Draft, 2026-12-04. Proposed defaults are in effect while the PO reviews** (Q430–Q452; same working rule as
PHASE-9B/9C: nothing blocks; nothing here is recorded as PO-accepted yet).
Roadmap **9.4** "Security: external pentest, dependency audit, CSP hardening" (AC: **no high findings open**), plus the
deferred **Q100** (hash-chained audit log, "Verify chain", before/after diffs, Figma `39:16118`) and the security-incident
playbook promised by SECURITY §4 and INCIDENT-RESPONSE. ADR **0034**. Migration prefix **`2026_12_20_`**.
OpenAPI **1.30.0** (written with this contract, §9). SECURITY **T51** (S388–S407). Figma section **`2167:11865`**
"Platform · Security (Phase 9d)" (FIGMA-INDEX "Phase 9d"), plus the existing Audit log `39:16118` / AuditLogRow `43:3961`.

AGENT-CONTRACTS, all earlier phase contracts and API-CONVENTIONS still apply, in particular PHASE-5B §2 (DB roles, RLS),
PHASE-8-1 (platform staff, `platform.can`, platform audit rows), PHASE-8-9D §6 (tracking base tags, `TRACKING_SCRIPT_HOSTS`),
PHASE-9A (metrics, alert rules + parity test, incidents, `Redactor`), PHASE-9B (internal listener, runbooks, fake
commands) and PHASE-9C (audit partitions P9C-3 – P9C-5, replica allowlist, shared ISR cache).
**Amends**: SECURITY §4 (headers, CSP, HSTS, dependency policy), DATABASE-DESIGN `audit_logs`, PHASE-9C §2.2 (replica
allowlist gains the chain verifier), PHASE-9C §3.2 (`storeplix_admin` loses UPDATE/DELETE on `audit_logs`), PHASE-9A §6
(two alert rules), PHASE-8-1 §6.5 (platform audit log gains chain, diff, verify, export), STOREFRONT-ENGINE (CSP),
Q428 (trusted proxies move into config), Q100 (answered by this phase).

### Parts and branches (Q430)

| Part | Ships | Branch | Owners |
|---|---|---|---|
| **9d-A** | Security headers + CSP (report-only → enforce) on storefront, SPAs and API; CSP report intake; dependency, secret and image scanning in CI + Dependabot; pentest readiness (scope, seed tools, SLA); trusted-proxy config fix; SECURITY-INCIDENT playbook | `feat/phase-9d-security-hardening` (this branch) | API, SF, WEB, ADMIN, INFRA, QA |
| **9d-B** | Hash-chained `audit_logs` (sealer, guard, anchors), chain verification, diffs, request id, CSV export; super-admin **Security** page (dependency audit, advisories, CSP reports, pentest findings + drawer) and the audit-log chain/verify/diff UI | `feat/phase-9d-audit-chain` (from 9d-A, or `main` after 9d-A merges) | API, ADMIN, INFRA, QA |

One QA gate per part. Both parts build against the openapi 1.30.0 / `packages/types` / `packages/api-client` written here.
**The external pentest itself is human work outside these PRs** (§6): 9d makes the platform ready for it and gives
findings a tracked path to closure. Roadmap 9.4 closes only when the vendor's retest shows no open Critical/High (P9D-14).

**Out of scope** (Q452, hide, never fake): performing the pentest; a WAF rule set or bot management (Cloudflare is 9.6
go-live work); Trusted Types enforcement; SRI on third-party scripts; HSTS preload submission (Q434); merchant-facing
audit-log diff or chain UI (merchant `AuditLog` shape unchanged, Q449); external notarisation / WORM storage of chain
anchors (Q442); backfilling hashes for pre-9d rows (Q441); re-hashing or moving audit rows; uploading the vendor PDF;
creating or deleting pentest findings from the web (import only, P9D-25); editing dependency advisories or exceptions from
the web (they live in git); a bug-bounty programme (Q448); self-hosting the SPA fonts (Q437); the "Platform settings –
Security" screen `47:7183` (2FA policy, IP allowlist, retention — unchanged); session column in the audit row (hidden).

## 1. Decisions

| # | Decision | Why |
|---|---|---|
| P9D-1 | **Two parts** (Q430): A = headers/CSP/scanning/pentest readiness, B = audit chain + Security page | Each part stays reviewable; B carries all new UI |
| P9D-2 | **Storefront CSP is nonce-based, built per request in `proxy.ts`** (Q431): `script-src 'self' 'nonce-{n}' <tracking hosts of this store>`; **no** `'unsafe-inline'`, `'unsafe-eval'` (production) or `'strict-dynamic'`. Storefront pages already render dynamically (host from `headers()`), so a nonce costs no static optimisation; the 9c data cache stores API data, never HTML | Next 16 nonce flow (`node_modules/next/dist/docs/01-app/02-guides/content-security-policy.md`); without `strict-dynamic` a pixel can't pull in hosts we never listed (T47 promise) |
| P9D-3 | **SPA CSP has no nonce**: `script-src 'self'` (Vite production builds emit no inline script), set by nginx from one snippet; dev keeps a separate relaxed policy for Vite HMR | Static files, nothing to nonce |
| P9D-4 | **Report-only first, enforce by env per surface, no code change** (Q432): `CSP_MODE_STOREFRONT`, `CSP_MODE_MERCHANT`, `CSP_MODE_ADMIN` = `off` \| `report-only` \| `enforce`. Defaults: SPAs `enforce` (proved by CI `csp-spa`, §7), storefront `report-only` until **14 days** on staging/production with zero unexplained first-party violations, then `enforce` (PO switch, logged in SECURITY-INCIDENT "Change log"). The storefront's enforced `frame-ancestors` header stays enforced in every mode. The API reads the same env and reports the modes (Figma tile "CSP mode", Q451) | Merchant content and third-party pixels make the storefront the risky surface |
| P9D-5 | **CSP reports are grouped, never stored raw** (Q433): per UTC hour × (app, disposition, directive, blocked origin, **page template**). Page template = path with ids, slugs, codes and tokens replaced from a fixed route table (`/p/[slug]`, `/pay/[token]`, `/orders/:id`…; unknown → `other`); query, fragment, referrer, sample, line, IP, user agent, cookies, tenant, store and host are never stored or logged. Extension schemes (`chrome-extension:`, `moz-extension:`, `safari-web-extension:`, `ms-browser-extension:`) are counted as blocked `extension` (class "Extensions"). **30-day retention.** Storefront responses carry report directives on a sample (`CSP_REPORT_SAMPLE_RATE`, default 0.1); SPAs on every response | Figma CSP table needs pages and noise share; templates carry no token or PII |
| P9D-6 | **Header set** (all surfaces, §2.4): `X-Content-Type-Options: nosniff`, `Referrer-Policy: strict-origin-when-cross-origin` (storefront token paths keep `no-referrer`), `Permissions-Policy` deny-list, `Cross-Origin-Opener-Policy` (`same-origin` SPAs/API, `same-origin-allow-popups` storefront), `X-Frame-Options: DENY` where framing is not allowed, no `X-Powered-By`/server version; authenticated API JSON `Cache-Control: no-store` | Pentest baseline findings, closed before the pentest |
| P9D-7 | **HSTS only in production/staging over HTTPS** (Q434): platform hosts `max-age=31536000; includeSubDomains` (no `preload` until the PO decides); custom shop domains `max-age=7776000` (90 d), never `includeSubDomains`/`preload`. `HSTS_ENABLED` false locally | We don't control a merchant's other subdomains or future hosting |
| P9D-8 | **Dependency policy** (Q435): CI fails on any **High/Critical** advisory in production dependencies (`composer audit`, `pnpm audit --prod`) and any **Critical** in dev dependencies; exceptions only in `.github/security/audit-exceptions.yml` (advisory id, package, reason, owner, **expiry ≤ 30 days**; expired = failure). Dependabot (composer, npm, github-actions, docker) weekly + security updates. **Security updates are exempt from the 14-day package-age rule**; everything else keeps it | "Fail on high" was promised in SECURITY §4 but never wired |
| P9D-9 | **Secrets and images**: gitleaks on every PR (diff) and once over full history (result in the 9d-A QA report); Trivy on every image we build (`storeplix-api`, `storeplix-postgres-backup`) failing on High/Critical **with a fix available**; third-party GitHub Actions pinned by full commit SHA | Supply chain + leaked secrets are the cheapest real attacks |
| P9D-10 | **Trusted proxies move into config** (closes the code half of Q428): `config/trustedproxy.php` (`TRUSTED_PROXIES`), `bootstrap/app.php` reads config only; `php artisan optimize` then stays correct | With cached config every client shared the proxy IP for per-IP limits |
| P9D-11 | **Pentest is external, on staging, against seeded accounts** (Q438, Q439): a vendor tests the scope in `docs/security/PENTEST-SCOPE.md`; `pentest:seed` / `pentest:clean` create two marked tenants with every merchant role, API keys, data and one platform account per platform role; both refuse production | Real tenants are never test data; cross-tenant tests need two shops |
| P9D-12 | **The findings register is the `security_findings` table**, shown on the Security page; `docs/security/PENTEST-FINDINGS.md` holds only the process, SLA and a per-pentest summary (counts, retest date) — no titles or exploit detail in git. The vendor PDF stays in the private document store, referenced by `report_ref` text only (Q440) | Figma `2167:12103`; the repo may be shared with contractors |
| P9D-13 | **Severity = vendor CVSS 4.0, with one override**: any cross-tenant read/write, auth bypass, payment-state forgery or merchant JavaScript execution is **Critical** whatever the score | Our non-negotiables (CLAUDE.md rules 1, 7, 8) |
| P9D-14 | **Remediation SLA** (Q440; drives the drawer's default due date): Critical — mitigate ≤ 24 h, fix ≤ 3 days; High ≤ 7 days; Medium ≤ 30 days; Low ≤ 90 days; Info none. **Go-live gate (9.4 AC)**: zero findings in `open`/`fixing` with severity Critical/High after the vendor's retest; Medium open only as `accepted_risk` (PO-signed, expiry) or with a due date | Makes "no high findings open" checkable. Figma's example due dates (30/60/90) are placeholders; the drawer renders the API's SLA |
| P9D-15 | **Audit chain per tenant + one platform chain** (Q441): chain key = `tenant_id` at seal time, or `platform` when null. Each chain is a sequence `chain_seq` 1, 2, 3… with `row_hash = sha256(canonical_v1(row, prev_hash))`. Rows from before the 9d-B migration stay **unchained** ("legacy") | No global hot lock; a tenant's chain can be verified alone |
| P9D-16 | **Asynchronous sealing, not hashing on insert**: rows are inserted exactly as today; `audit:seal` (every minute, one server) calls a SECURITY DEFINER function that assigns seq/prev/hash in `(created_at, id)` order per chain. No change to the 255 `AuditLogger::log` call sites' transactions | Hashing on insert would serialise every audited write per tenant inside business transactions (lock waits, deadlocks) |
| P9D-17 | **Canonical form v1 excludes `tenant_id`** (it carries `chain_key` instead) | Deleting a tenant sets `tenant_id` NULL (FK SET NULL, P9C); the hash must survive that |
| P9D-18 | **Guard trigger + tighter grants**: `audit_logs` rejects DELETE and any UPDATE other than (a) the sealer filling NULL chain columns, (b) the FK action setting `tenant_id` NULL. `storeplix_admin` loses UPDATE, DELETE and TRUNCATE (the app role never had them) | Append-only becomes true for every login role |
| P9D-19 | **Anchors** (Q442): daily, `audit:anchor` writes a checkpoint per advanced chain and one **anchor** (sha256 over every chain head) to `audit_chain_anchors`, a structured log line (`audit.chain_anchor`, Loki) and a JSON object on the private disk (`platform/audit-anchors/{date}.json`, versioned bucket). External notarisation is out | Rewriting history then also needs the logs and the bucket's old versions |
| P9D-20 | **Verification is independent of the sealer** (Q445): PHP re-implements canonical v1 (golden vectors shared with the SQL), reads sealed rows only, may use the admin replica (added to the 9c allowlist). Schedule: incremental nightly **03:00 Asia/Dhaka** (21:00 UTC), full weekly Friday 03:00 Dhaka; staff may start one from the audit log (single flight, queued, progress polled) | A bug or tamper in the SQL path can't vouch for itself; Figma `2167:12454` |
| P9D-21 | **Before/after diffs are opt-in and allowlisted, then redacted** (Q443): new `meta.diff` written by `AuditDiff` with a per-subject allowlist of non-secret scalar fields; secrets, tokens, credentials and contact values are recorded as changed **without values**; the stored diff also passes the 9a `Redactor` (BD phones, emails, key-like strings). The admin API derives `changes[]` from `meta.diff` and the legacy `from`/`to` / `changed` / `changes` keys; the UI renders Before/After JSON from it. Adopted on the security-relevant actions in §4.6 | Retrofitting 255 call sites would put PII into an append-only table forever |
| P9D-22 | **Permissions, no new platform permission** (Q444): Security page summary, advisories, CSP reports and verification reads → `view_system_health` (every staff role). Pentest finding rows and drawer → `manage_incidents` (super_admin, support); other roles see counts only. Status `accepted_risk` → also `manage_settings` (super_admin). Start a verification → `manage_incidents`. Audit-log rows keep `view_merchants`; **CSV export → `manage_settings`** (bulk emails/IPs) | Same model as 9a/9b; finding detail before a fix is sensitive |
| P9D-23 | **Two alert rules** (Q445), appended to `config('observability.alerts')` and mirrored in Prometheus: `audit_chain_broken` (**sev1**, component `postgres`, last finished verification failed) and `audit_seal_stale` (sev2, component `scheduler`, oldest unsealed row > 15 min). The 9a evaluator opens the incident and mails on-call (the "super admins emailed" line in Figma `2167:12680`) | Tampering evidence is a sev1 by our incident scale (designer suggested sev2; recorded in Q445) |
| P9D-24 | **Dependency audit reaches the API by pull, not push** (Q446): `security:pull-dependency-audit` (hourly, one server) downloads the newest successful `security-scheduled` workflow artifact `dependency-audit.json` from `api.github.com` with `GITHUB_AUDIT_TOKEN` (fine-grained, `actions:read` on this repository only; fixed host, no redirects off GitHub's artifact host allowlist, 5 MB cap, schema-validated). Empty token → no data ("No dependency audit yet" `2167:12328`). Stale after 36 h (banner `2167:12344`) | GitHub runners can't reach the internal listener (9b push pattern needs a network path in); an outbound read keeps every endpoint closed |
| P9D-25 | **Pentest findings are imported, then only updated** (Q447): `security:findings-import {file} {--pentest=}` (console, idempotent by `ref`) loads the person-entered JSON (title, area, severity, CVSS, found_at, report_ref, description); the drawer `2167:12189` changes status / owner / due date / retest with a **required note (≥ 10 chars)**, optimistic `version` (409 `finding_conflict`). Rules: `fixed` needs a passed retest (date + who); `accepted_risk` needs reason + `accepted_until` ≤ 90 days and `manage_settings`; severity/description read-only. Every save writes `security_finding_events` and `audit_logs` (`security_finding.updated`) | One small editable surface; history is append-only |
| P9D-26 | **Audit-log CSV export in 9d-B** (Q448 → answered by designer default): `GET /admin/audit-logs/export` with the list filters, ≤ 50,000 rows, streamed, `CsvCell` neutralisation, columns incl. chain seq/hash, audited (`audit_logs.exported`, filters + row count), throttle 5/hour per staff | Figma `39:16118` draws it; same pattern as 8.7 exports |
| P9D-27 | **`request_id` on audit rows**: nullable `varchar(64)` column filled by `AuditLogger` from the 9a request id (jobs: the dispatching request's id when present); part of canonical v1 | Figma "Request ID" in the expanded row; joins audit to logs |
| P9D-28 | **Super-admin mobile frames are reference only** (Q450): the super admin stays desktop-first (Q125/Q137 rule: cards 2-up then 1-up, tables scroll); `2170:13004` / `2170:13131` show the intended stacking; no separate mobile QA gate | Consistent with 9a/9b |
| P9D-29 | **Route `/security`**, sidebar item **Security** in the Platform group (`view_system_health`), also linked from Platform settings › Security (Q451) | Figma breadcrumb + designer default |

## 2. Headers and CSP (9d-A)

### 2.1 Storefront (SF; `proxy.ts`, `lib/csp.ts`)
Per request (page GET/HEAD and the 400/503 answers): 128-bit random nonce (`crypto.getRandomValues`, base64), set in the
request headers for rendering (Next extracts it from the `Content-Security-Policy` request header; also `x-nonce`) and in
the response. Production policy (dev adds `'unsafe-eval'` to `script-src` and drops `upgrade-insecure-requests`):
```
default-src 'self'; script-src 'self' 'nonce-{n}' {T}; style-src 'self' 'nonce-{n}'; style-src-attr 'unsafe-inline';
img-src 'self' data: blob: {media} {Ti}; font-src 'self' data:; connect-src 'self' {sentry} {Tc}; media-src 'self' {media};
frame-src {frames}; worker-src 'self' blob:; manifest-src 'self'; object-src 'none'; base-uri 'self';
form-action 'self' {gateways}; frame-ancestors <framingPolicy() as today>; upgrade-insecure-requests;
[report-uri /api/csp-report; report-to csp]   ← only on sampled responses (P9D-5), with Reporting-Endpoints: csp="/api/csp-report"
```
- `{T}` = `TRACKING_SCRIPT_HOSTS` entries **only for the providers this store has an active browser pixel for**;
  `{Ti}`/`{Tc}` = the matching image/beacon hosts, a fixed SF constant pinned by a test (e.g. `https://www.facebook.com`,
  `https://*.google-analytics.com`, `https://analytics.tiktok.com`). The proxy learns the providers from the same cached
  `GET /storefront/config` it already makes for suspension (`lib/suspension.ts` → one "host profile" cache, 15 s TTL).
  Lookup failure: use the union of all three providers for that response (pixels keep working; nothing cached).
- `{media}` from `STOREFRONT_MEDIA_ORIGINS`, `{sentry}` = origin of the storefront browser DSN (absent when unset),
  `{frames}` = hosts the themes really embed (verify `themes/**`; `'none'` if none), `{gateways}` = hosts a checkout form
  posts to (verify; redirects by `location` need none).
- `style-src-attr 'unsafe-inline'` is the one accepted relaxation (theme CSS variables on `<html style>`; style attributes
  can't run script). If report-only shows Next/React inline `<style>` without the nonce, SF may switch to
  `style-src 'self' 'unsafe-inline'` and must say so in its report (Q436).
- Coming soon, preview and suspended pages get the same policy. JSON-LD stays `type="application/ld+json"` (not executed).
- `Content-Security-Policy-Report-Only` in `report-only` mode, `Content-Security-Policy` in `enforce`; in report-only the
  existing enforced `frame-ancestors` header is still sent (two headers).
  **Amended (SF build, 2026-12-04):** Next copies proxy response headers onto the rendered request and reads
  `content-security-policy` before `-report-only`, so a framing-only enforced header hid the nonce. In report-only the
  enforced header is therefore `frame-ancestors …; script-src-attr 'nonce-{n}'` (only side effect: inline event-handler
  attributes are blocked; none are used). `upgrade-insecure-requests` is omitted from the report-only header (ignored
  there) and on `*.localhost`. Verified: `{frames}` = `'none'`, `{gateways}` = none (gateway hand-off is a redirect after
  a Server Action), so `frame-src 'none'; form-action 'self'`.
- Every first-party `<Script>`/inline script gets the nonce from `headers()`; the tracking loaders (no inline script, P89D-8)
  need none. A static test fails on any `dangerouslySetInnerHTML` or inline `<script>` without `nonce`.
- **Route `POST /api/csp-report`** (SF): accepts `application/csp-report`, `application/reports+json`, `application/json`,
  ≤ 16 KB (read with a cap), forwards the body to the API `POST /storefront/csp-reports` with the storefront key, host and
  client IP header (as other storefront calls); answers **204** always (also on API error) except 413. Never logs the body.

### 2.2 SPAs (INFRA nginx snippet; WEB/ADMIN code compliance)
`infrastructure/nginx/snippets/spa-security-headers.conf` (production values; origins from env via the nginx template
mechanism) — merchant and admin differ only in `frame-src` and the report surface:
```
default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com;
font-src 'self' https://fonts.gstatic.com; img-src 'self' data: blob: {media}; connect-src 'self' {sentry};
frame-src {merchant: https: (storefront preview, any shop domain) | admin: 'none'}; worker-src 'self' blob:;
object-src 'none'; base-uri 'self'; form-action 'self' {billing gateways}; frame-ancestors 'none'; upgrade-insecure-requests;
report-uri /api/v1/csp-reports?app={merchant|admin}; report-to csp
```
- `style-src 'unsafe-inline'` stays for the SPAs (component libraries inject `<style>`; Google Fonts CSS) — Q437.
- WEB and ADMIN: no inline script, no `eval`/`new Function`, no `javascript:` URLs; fix whatever CI `csp-spa` or
  report-only shows. ADMIN verifies whether any admin screen frames a storefront (then `frame-src` = the platform shop
  origins) and reports it.
- `spa.conf` (local dev) keeps its Vite policy but adds the other §2.4 headers.

### 2.3 API (API)
`SecurityHeaders` middleware (global, `api` + `web` groups): `X-Content-Type-Options: nosniff`, `Referrer-Policy:
strict-origin-when-cross-origin`, `X-Frame-Options: DENY`, `Content-Security-Policy: default-src 'none';
frame-ancestors 'none'; base-uri 'none'` **only when the response has none** (download/receipt/payment-return controllers
keep their own, e.g. `sandbox`), `Cache-Control: no-store, private` on responses to authenticated requests unless set,
HSTS when `HSTS_ENABLED` and the request is secure. Remove `X-Powered-By` (`expose_php=Off` in the image, INFRA).
`api.conf`/`spa.conf` keep their nginx headers (defence in depth; no conflicting duplicates — a test checks).

### 2.4 Shared header values (all surfaces)
`Permissions-Policy: camera=(), microphone=(), geolocation=(), payment=(), usb=(), serial=(), hid=(), bluetooth=(),
browsing-topics=()` (WEB checks whether the POS or anything else uses camera; then `camera=(self)` for the merchant SPA
only, reported). `Cross-Origin-Opener-Policy: same-origin` (SPAs, API) / `same-origin-allow-popups` (storefront:
gateway popups). `X-XSS-Protection` is not sent. nginx `server_tokens off` (already set).

### 2.5 CSP report intake (API; `App\Domain\Security\Csp\*`)
- `POST /api/v1/csp-reports?app=merchant|admin` (public, no auth, no tenant, no CSRF; reached same-origin through the
  SPA hosts) and `POST /api/v1/storefront/csp-reports` (storefront key; `app=storefront`; host validated by the existing
  storefront middleware but **never stored**). Both answer **204** for anything parseable or not, **413** over 16 KB,
  **429** `rate_limited` from limiter `csp-reports` (60/min per client IP + 3,000/min global).
- Parse both formats (legacy `csp-report` object; Reporting API array, max 20 items, `type == "csp-violation"` only).
  Keep only: `disposition` (`enforce` | `report`), `directive` = effective directive from `CSP_DIRECTIVES` (else
  `other`), `blocked` normalised to `inline` | `eval` | `wasm-eval` | `data` | `blob` | `self` | `extension` |
  `trusted-types-sink` | `scheme://host[:port]` (lowercase, valid hostname ≤ 253 chars) | `other`, and `page` = template
  of the document URL's path (P9D-5; route tables per app pinned by tests, SF/WEB/ADMIN confirm them). Everything else
  is dropped unread.
- Count in Redis (`PlatformCache` key helper, hash per UTC hour, TTL 48 h, ≤ 1,000 fields per hour — further new keys fold
  into `…|other`). `security:flush-csp-reports` (every 5 min, one server) **sets** the hour's totals into
  `csp_violation_counts` (idempotent upsert); daily prune of rows > 30 days.
- Class per group (shown as a pill): `extension` (blocked = extension), `investigate` (any `script-src*` directive with
  blocked `inline`/`eval`/`self` or a first-party origin), `content` (`img-src`/`media-src`/`font-src` from a non-platform
  origin on the storefront — merchant content), else `review`.
- Metrics: `storeplix_csp_reports_total{app,disposition}`, `storeplix_csp_reports_dropped_total{reason}` (fixed sets).

### 2.6 HSTS (P9D-7)
Storefront proxy sets it when `HSTS_ENABLED=true` and the forwarded proto is https (trusted proxy only): platform shop
hosts (`*.{PLATFORM_DOMAIN}`) get the platform value, every other (custom) host the 90-day value. nginx sets the platform
value for `app.`/`admin.`/`api.` hosts in the production snippet; the API middleware likewise. Never on `*.localhost`.

## 3. Dependency, secret and image scanning (INFRA; ingestion API)
- `ci.yml` jobs (added to `ci-ok`): **`deps-audit`** (`composer audit --locked` in `apps/api`; `pnpm audit --prod
  --audit-level high` and `pnpm audit --audit-level critical` at the root; exceptions file checked: schema + expiry),
  **`secrets-scan`** (gitleaks pinned by version + digest, PR diff; `.gitleaks.toml` allowlisting only the DEV-ONLY
  defaults named in SECURITY §4, by exact value/path), **`image-scan`** (build both images, Trivy pinned,
  `--severity HIGH,CRITICAL --ignore-unfixed --exit-code 1`), **`security-headers`** and **`csp-spa`** (§7).
- `.github/workflows/security-scheduled.yml`: daily on `main` (and on demand) — runs the same audits **without failing
  early**, writes **`dependency-audit.json`** (`DependencyAuditReport`, §9: run id, commit, started/finished, per ecosystem
  packages, advisories {advisory id, package, installed, fixed in, severity, dev_only, apps}, exceptions with expiry) and
  uploads it as artifact `dependency-audit` (retention 14 days). A failure also opens/updates one GitHub issue labelled
  `security` (advisory ids + packages only). Image scan runs here too.
- API `security:pull-dependency-audit` (P9D-24): stores the newest report into `dependency_audit_runs` (+ JSON
  `ecosystems`) and upserts `dependency_advisories` (U(ecosystem, package, advisory_id); `first_seen_at` kept;
  `resolved_at` set when absent from a newer run; `status` = `ignored` when an unexpired exception matches, else
  `open`). Unknown fields ignored, oversize/invalid report rejected with a fixed log event; never stores the raw file.
- `.github/dependabot.yml`: composer (`/apps/api`), npm (`/`, pnpm workspace), github-actions, docker (`/apps/api`,
  `/infrastructure/docker/postgres-backup`); weekly, grouped minor/patch, security updates unlimited.
- Pin every third-party action by commit SHA (comment with the tag); `permissions: contents: read` stays the default.
- The full-history gitleaks run happens once in 9d-A; any finding is rotated first, then reported (never pasted).

## 4. Hash-chained audit log (9d-B; API)

### 4.1 Migration `2026_12_20_*` (forward-only; Postgres-only parts are no-ops on sqlite)
Columns on the parent (propagate to every partition incl. `audit_logs_legacy` and `audit_logs_default`; nullable, no
default, so metadata-only): `request_id varchar(64)`, `chain_key varchar(26)`, `chain_seq bigint`, `prev_hash char(64)`,
`row_hash char(64)`, `hash_version smallint`, `sealed_at timestamptz`. A sealer index that never covers legacy rows (API
picks and measures on the 9c ≥ 1 M-row fixture, e.g. `(created_at, id) WHERE row_hash IS NULL AND created_at >= <cutover>`).
The cutover instant is stored in `audit_chain_settings` (single row) so verify can count legacy rows.
Platform tables `[P]` (no RLS; admin/owner only; app role no privileges):
- `audit_chain_heads` (chain_key PK, seq, hash, sealed_through_created_at, updated_at)
- `audit_chain_checkpoints` (id ULID, chain_key, seq, hash, created_at; U(chain_key, seq))
- `audit_chain_anchors` (id, anchor_date date U, heads_count, anchor_hash char(64), object_path, created_at)
- `audit_chain_verifications` (id, number bigint U from a sequence → `VER-n`, scope `incremental|full|tenant`, tenant_id
  null, status `queued|running|passed|failed|error`, triggered_by_type `schedule|staff`, triggered_by_id null,
  rows_total (estimate at start), rows_checked (updated every ≤ 1,000 rows), chains_checked, legacy_rows_skipped,
  breaks jsonb (≤ 20), error_code null, queued_at, started_at, finished_at). Partial unique index: at most one row in
  `queued|running`; a run with no progress for 15 min is marked `error` (`timed_out`) by the scheduler.
- 9d-A: `csp_violation_counts` (id, hour_start timestamptz, app, disposition, directive, blocked varchar(270), page
  varchar(120), count bigint, updated_at; U(hour_start, app, disposition, directive, blocked, page)).
- 9d-B: `dependency_audit_runs` (id, source_run_id U, commit_sha, started_at, finished_at, result `passed|failed`,
  ecosystems jsonb, counts jsonb, ignored_count, next_ignore_expiry, fetched_at),
  `dependency_advisories` (id, ecosystem `composer|pnpm`, package, advisory_id, title varchar(200), severity
  `critical|high|moderate|low`, installed_version, fixed_version null, dev_only, apps jsonb, status `open|ignored`,
  ignored_until null, ignore_reason null, linked_pr null, first_seen_at, last_seen_at, resolved_at null),
  `security_findings` (id, ref `PT-n` U, pentest_label, title varchar(160), area, severity `critical|high|medium|low|info`,
  cvss numeric(3,1) null, found_on, report_ref varchar(120), description text, owner_id null → users, due_on, status
  `open|fixing|fixed|accepted_risk`, retest_status `pending|passed|failed|not_needed`, retest_on null, retest_by
  varchar(120) null, linked_fix varchar(200) null, accepted_until null, accepted_reason null, version int, timestamps),
  `security_finding_events` (append-only: id, finding_id, kind `status|owner|due|retest|note|imported`, from, to, note,
  actor_id, created_at).

### 4.2 Canonical form v1
`sha256_hex( "sp-audit-v1\n" || f(hash_version) || f(chain_key) || f(chain_seq) || f(prev_hash) || f(id) || f(actor_type)
|| f(actor_id) || f(action) || f(subject_type) || f(subject_id) || f(ip) || f(user_agent) || f(request_id) ||
f(meta::text) || f(created_at as UTC 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') )` where `f(NULL) = "-1:"` and
`f(v) = octet_length(v) || ":" || v` (UTF-8). Genesis `prev_hash` = 64 × `0`. `meta` is hashed as stored text (column
type `json`, never rewritten). Golden vectors (≥ 8: nulls, Bangla text, emoji, empty meta, long UA, legacy timestamp
precision) live in `tests/Fixtures/audit-chain-v1.json` and are checked against **both** the SQL function and the PHP class.

### 4.3 Sealer
`audit_logs_seal(p_limit int)` SECURITY DEFINER owned by the schema owner (BYPASSRLS), `search_path = pg_catalog, public,
pg_temp`, `p_limit` 1–5000 checked in SQL, `pg_try_advisory_xact_lock` (one sealer), EXECUTE only to `storeplix_admin`.
Per chain in `(created_at, id)` order: lock the head row (`FOR UPDATE`, create at seq 0), assign seq/prev/hash/version
`1`/`sealed_at`, update the head. Returns rows sealed. `audit:seal {--limit=2000}` loops until fewer than limit (≤ 60 s),
every minute `onOneServer`. Daily 00:15 UTC `audit:anchor` writes checkpoints and the anchor (P9D-19).
sqlite: `AuditSealer` does the same in PHP in one transaction (dev/Pest parity; same golden vectors).

### 4.4 Guard
`audit_logs_guard()` BEFORE UPDATE OR DELETE FOR EACH ROW on the parent (inherited by every partition): DELETE → SQLSTATE
`SP902`; UPDATE allowed only when (a) every non-chain column is unchanged, OLD.`row_hash` IS NULL and `current_user` is
the schema owner (inside the definer) **or** (b) only `tenant_id` changes, to NULL. Anything else `SP902`. REVOKE UPDATE,
DELETE, TRUNCATE ON `audit_logs` FROM `storeplix_admin` (app role stays SELECT, INSERT). Partitions made by
`audit_logs_ensure_partitions` inherit the trigger (test it). Grep proves no code path updates or deletes audit rows
(tenant hard-delete relies on SET NULL; Pest truncates as the owner, which row triggers don't affect).

### 4.5 Verification
`AuditChainVerifier` (PHP, canonical v1) streams sealed rows per chain ordered by `chain_seq` (cursor; admin replica via
`ReplicaDb::platformRead` when healthy). Break reasons (`AUDIT_CHAIN_BREAK_REASONS`): `hash_mismatch`, `prev_mismatch`,
`seq_gap`, `head_mismatch`, `checkpoint_mismatch`, `anchor_mismatch`, `version_unknown`. Each break records chain,
seq, row id (when the row exists), action, created_at, **stored hash and recomputed hash** (Figma `2170:13131`).
Incremental = from each chain's newest checkpoint confirmed by a passed verification; full = from seq 1 and every
anchor. `audit:verify-chain {--scope=incremental|full} {--tenant=}`; schedule per P9D-20, `onOneServer`; staff start =
queued job (`platform` queue). Finishing writes the verification row, audit row `audit_chain.verified` /
`audit_chain.verification_failed`, and gauges `storeplix_audit_chain_last_verify_ok` (0/1),
`storeplix_audit_chain_last_verify_timestamp_seconds`, `storeplix_audit_unsealed_rows` (capped 10,000, cached 60 s),
`storeplix_audit_oldest_unsealed_seconds`. Rules P9D-23.

### 4.6 Diffs
`AuditDiff::between(array $before, array $after, string $subjectType)` → `meta.diff = {field: {before, after}}` for
allowlisted scalar fields (strings ≤ 200 chars), `{field: {redacted: true}}` for allowlisted-as-secret fields, other fields
omitted, then `Redactor`. Allowlist in `config/audit.php`. 9d-B adopts it on: `staff.role_changed`, merchant role
permission edits (8.3), platform staff role change, admin plan change / extend, `domain.primary_changed`, payment gateway
and courier account updates (mode/enabled only; credentials `redacted`), API key scope/rename, store settings non-contact
keys, `security_finding.updated`. `AuditChanges::present(meta)` builds `changes[]` (§5.2) from `diff`, then legacy
`from`/`to` (field `meta.field` or `value`), then `changed`/`changes` name lists (`kind: changed`).

## 5. API surface (openapi 1.30.0; ARCH wrote §9)

### 5.1 New endpoints
| Method / path | Who | Notes |
|---|---|---|
| `POST /csp-reports?app=merchant\|admin` | public | 204 / 413 / 429; §2.5 (9d-A) |
| `POST /storefront/csp-reports` | storefront key | 204 / 404 host / 413 / 429 (9d-A) |
| `GET /admin/security` | `view_system_health` | `SecurityOverview` (§9): open high+critical split, dependency audit summary, CSP 24 h summary + modes, pentest summary (counts only), audit chain summary; throttle `admin-health`; cached 15 s |
| `GET /admin/security/advisories` | `view_system_health` | moderate and above, unresolved; open first then severity; cursor |
| `GET /admin/security/csp-violations` | `view_system_health` | `filter[range]=24h\|7d\|30d` (default 24h), `filter[app]`, `filter[class]`; groups by (directive, app) with reports, pages, last seen, class, top 3 blocked origins; ≤ 100 groups |
| `GET /admin/security/findings` | `manage_incidents` | open first, then severity, due; cursor; `filter[status]`, `filter[severity]` |
| `GET /admin/security/findings/{finding}` | `manage_incidents` | detail + history |
| `PATCH /admin/security/findings/{finding}` | `manage_incidents` (+ `manage_settings` for `accepted_risk`) | `{version, note, status?, owner_id?, due_on?, retest?, linked_fix?, accepted_until?, accepted_reason?}`; 409 `finding_conflict`; 422 `finding_rule` (+ `details.rule`: `retest_required`, `acceptance_expiry`, `note_required`); throttle `admin-write` |
| `GET /admin/audit-logs/chain` | `view_system_health` | `AuditChainSummary` (state for the banner, polled while verifying) |
| `GET /admin/audit-logs/verifications` | `view_system_health` | cursor, newest first |
| `POST /admin/audit-logs/verifications` | `manage_incidents` | body `{scope, tenant_id?}`; 202 `AuditChainVerification` (queued); 409 `verification_running`; throttle `admin-write` |
| `GET /admin/audit-logs/verifications/{verification}` | `view_system_health` | detail incl. breaks |
| `GET /admin/audit-logs/export` | `manage_settings` | `text/csv`; list filters; 422 `export_too_large` (+ `details.limit` 50,000); throttle `audit-export` 5/h |

### 5.2 Changed shapes
`AdminAuditEntry` gains `request_id`, `chain: AuditChainState` (`status: sealed|pending|legacy|broken`, `chain_key`, `seq`,
`hash`, `prev_hash`) and `changes: AuditChange[]` (`field`, `kind: values|changed|redacted`, `before`, `after` — scalars
or null). `broken` = the row named by the newest failed verification. Both on `/admin/audit-logs` and
`/admin/tenants/{tenant}/audit-logs`; new filter `filter[chain_status]`. Merchant `AuditLog` is **unchanged**.
`AlertRuleKey` gains `audit_chain_broken`, `audit_seal_stale`. New error codes: `verification_running`,
`finding_conflict` (409), `finding_rule` (422).

### 5.3 Env (API `.env.example`; INFRA compose/prod docs)
`CSP_MODE_STOREFRONT` (report-only), `CSP_MODE_MERCHANT` / `CSP_MODE_ADMIN` (enforce), `CSP_REPORT_SAMPLE_RATE` (0.1),
`HSTS_ENABLED` (false), `PLATFORM_DOMAIN`, `TRUSTED_PROXIES` (now via config), `PENTEST_TOOLS_ENABLED` (false),
`GITHUB_AUDIT_TOKEN` + `GITHUB_AUDIT_REPOSITORY` (empty = no pull), `AUDIT_CHAIN_ENABLED` (true; false = sealer/verify
no-op, emergencies only, logged at boot). SF and nginx read the same CSP env names; INFRA keeps one env file per
environment so the API's reported modes match what is served (QA checks).
**Dev:** `security:fake {--scenario=clean|findings|broken} {--clear}` (refused in production) seeds a dependency audit,
advisories, CSP groups, findings with history and a verification (passed or broken) so ADMIN/QA can build without
GitHub, a pentest or tampering.

## 6. Pentest readiness (9d-A)
- **ARCH/QA** `docs/security/PENTEST-SCOPE.md`: targets (staging storefront on a platform and a custom domain, merchant and
  admin SPAs, `/api/v1` incl. external API keys and webhooks, upload paths, payment sandboxes), out of scope (DoS/load,
  social engineering, third-party providers' systems, Cloudflare), rules of engagement (staging only, tester IPs added to
  `platform.ip`, rate limits stay on, test windows, stop-and-call on Critical), accounts (from `pentest:seed`), contacts,
  report format (CVSS 4.0 + P9D-13 override, JSON annex in the `security:findings-import` shape), retest included.
- **API** `pentest:seed {--webhook-url=}` / `pentest:clean`: refuse `APP_ENV=production` and run only with
  `PENTEST_TOOLS_ENABLED=true`; tenants `Pentest Shop A/B` carrying the 9c HMAC marker pattern; per tenant owner, admin,
  staff and one custom limited role, an API key per scope set, products, customers (test phone range), orders across
  states, a pending custom domain, a webhook endpoint to the tester URL (through the existing URL guard); one platform
  account per platform role with TOTP enrolled. Credentials go to a 0600 file under `storage/app/private/pentest/` (path
  printed, contents never printed or logged); clean deletes by marker only.
- **ARCH** `docs/security/PENTEST-FINDINGS.md` (process, SLA, per-pentest summary only; P9D-12).
- **QA** pre-pentest self-check: OWASP ZAP baseline (passive) against the local stack, results in the 9d-A QA report (not a
  CI gate); every finding triaged like a vendor finding (imported with `--pentest=self-check`).

## 7. Super-admin screens (ADMIN, 9d-B; Figma `2167:11865` + `39:16118`)
- **Security `/security`** `2167:11866`: header pill (`n high open` / "No high findings"), only action **Read the security
  runbook** (`docs/deployment/SECURITY-INCIDENT.md`); six tiles; notice "Fix findings in code, not here" `2167:11933`;
  read-only Dependency audit panel `2167:11936` (policy text from `SecurityOverview.dependency_audit.policy`); advisories
  table `2167:11986` (Load more); CSP violations table `2169:13004` with class pills; pentest findings table `2167:12106`
  (rows only with `manage_incidents`; others see the tile counts and a "Restricted" note). States `2167:12284`.
- **Pentest finding drawer** `2167:12189`: read-only Finding block; Update form `2169:13307` (status radio cards, owner =
  platform staff, due date defaulting from the SLA by severity, required note ≥ 10 chars), History, Status rules box;
  `accepted_risk` card disabled without `manage_settings`; 409 banner `2169:13353` with Reload.
- **Audit log `39:16118`** (build the hidden Q100 parts): chain banner + pill from `GET /admin/audit-logs/chain` (states
  never verified `2169:13359`, verifying `2169:13365` with progress "n of N" polled every 5 s, intact `2169:13371`, broken
  `2169:13377` + **Show entry**, check failed / timed out `2169:13383`); **Verify chain** (hidden without
  `manage_incidents`, disabled while one runs); **Export CSV** (hidden without `manage_settings`); expanded row
  (AuditLogRow `43:3961`): Event ID, Request ID, user agent, IP, "Entry hash ← prev", Before/After JSON from `changes[]`
  (Copy JSON); broken row tinted `2167:12863`. Session field hidden (not stored).
- Sidebar item **Security** (Platform group, `view_system_health`), link from Platform settings › Security. Mobile frames
  are reference only (P9D-28).

## 8. CI and tests
**API (Pest; groups `security`, `csp`, `auditchain`, `findings`, `rls`, `race`)**: header middleware (presence, no
override of own CSP, no-store only when authenticated, HSTS only when enabled + secure); report intake both formats,
field dropping, origin + page-template vectors (tokens never survive), extension classification, 20-item cap, 16 KB,
limiter, field fold, flush idempotent, prune; trusted-proxy config with cached config; pentest tools refuse production /
disabled flag, marker-only clean. 9d-B: golden vectors in SQL and PHP; sealer order, concurrency (two sealers, inserts
during sealing; Postgres `race`), heads, function bounds/privileges; guard (delete, update of each column, legacy row,
tenant SET NULL keeps the hash valid, admin role denied, new partition inherits); verifier catches each break reason on a
tampered copy (the owner connection disables the trigger inside the test); anchors; dependency pull (schema, size cap,
host pinning, ignored/resolved transitions; fake HTTP); findings import idempotent, PATCH rules/409/permissions, events
append-only; export (permission, neutralisation, cap, audit row); endpoint permission matrix; `changes[]` derivation;
diff allowlist + Redactor never store a secret, phone or email.
**SF (Vitest)**: nonce per request and unique; policy per mode; tracking hosts only for configured providers, union on
lookup failure; sampled report directives; HSTS platform vs custom vs localhost; report route cap/forward/204; static
nonce test; framing tests unchanged; route-template table matches the app's routes.
**WEB / ADMIN (Vitest)**: no inline script/eval (static test); route-template tables; ADMIN Security page, tiles, tables,
drawer rules and 409, audit-log banner states, verify polling, diff rendering, permission hiding, states (`148:34032`).
**INFRA (`ci.yml`, added to `ci-ok`)**: `deps-audit`, `secrets-scan`, `image-scan`, **`security-headers`** (nginx config
test + curl of each surface in a compose run: header set and exact CSP per mode), **`csp-spa`** (build both SPAs, serve
`dist` through nginx with the production snippet, Playwright smoke over sign-in and five main routes per SPA: **zero**
`securitypolicyviolation` events). `api-rls` gains the chain guard/privilege checks (trigger on parent and every
partition, admin role has no UPDATE/DELETE/TRUNCATE on `audit_logs`, platform security tables not readable by the app role).
**QA (Playwright)**: `phase9d-headers.spec.ts` (storefront report-only and enforce: zero violations on home, collection,
product, cart, checkout, track, coming soon, preview in the editor iframe, Meta/GA4/TikTok pixels on and off);
`phase9d-security.spec.ts` (9d-B, on `security:fake`: Security page, drawer save/409/rules, verify chain progress,
broken banner + Show entry, diff, export permission).

## 9. File ownership (this phase)

| Agent | Owns |
|---|---|
| **API** | `apps/api/**` (incl. `.env.example`, Pest tests; not the Dockerfile) |
| **SF** | `apps/storefront/**` |
| **WEB** | `apps/merchant-dashboard/**` (CSP compliance only; no UI change) |
| **ADMIN** | `apps/super-admin/**` (9d-A compliance; 9d-B Security page + audit-log UI) |
| **INFRA** | `infrastructure/**`, `docker-compose.yml`, `.github/**` (incl. `dependabot.yml`, exceptions file), root `.gitleaks.toml`, `apps/api/Dockerfile`, `docs/deployment/**` (completes SECURITY-INCIDENT.md) |
| **QA** | `tests/e2e/**`, `docs/development/TESTING.md`, `docs/reviews/phase-9d-*.md` |
| **ARCH** | this file, every other `docs/**` file (incl. `docs/security/**`), `packages/**`, root `package.json` |

Seams: API → SF: `POST /storefront/csp-reports`, the host-profile fields; API ↔ INFRA: env names §5.3, alert rules for
the Prometheus mirror, `dependency-audit.json` schema (`DependencyAuditReport` in `packages/types`), `expose_php`;
INFRA → WEB/ADMIN: the SPA policy snippet and `csp-spa` output; SF/WEB/ADMIN → API: route-template tables (§2.5).
Working rules: PHASE-9C §6.1 unchanged, with prefix **`sp9d-<agent>-`** and lock `<scratchpad>/sp9d-heavy.lock`.
No new app dependency. INFRA tool images (gitleaks, Trivy) pinned by version + digest and ≥ 14 days old.

## 10. ARCH deliverables (written with this contract)
openapi **1.30.0** (§5); `packages/types` (Phase 9d block: CSP, security overview, advisories, dependency audit report,
findings, audit chain, `AdminAuditEntry` additions, `AlertRuleKey` +2, constants and helpers); `packages/api-client`
(`admin.security.*`, `admin.auditLogs` chain/verifications/export URL, `filter[chain_status]`), tests `phase9d.test.ts`.
ADR 0034, SECURITY T51, OPEN-QUESTIONS Q430–Q452 (Q100 answered), roadmap, DATABASE-DESIGN §5.19,
`docs/deployment/SECURITY-INCIDENT.md` skeleton. Later in 9d-A: `docs/security/PENTEST-SCOPE.md`, `PENTEST-FINDINGS.md`.

## 11. Definition of done and acceptance

### 11.1 Security checklist (SECURITY T51)
- **S388** storefront CSP: fresh nonce per response, no `unsafe-inline`/`unsafe-eval` in production `script-src`, tracking hosts only for the store's providers.
- **S389** SPA CSP: `script-src 'self'` only; CI shows zero violations on the built apps. · **S390** `frame-ancestors`/XFO unchanged for preview framing; everything else unframeable.
- **S391** CSP intake keeps groups only (no URL, query, IP, UA, sample, cookie, tenant; page templates without tokens); bounded fields; limited; 204 gives no oracle; 30-day retention.
- **S392** header set on every surface (incl. 400/404/503 and download responses); no conflicting duplicates. · **S393** HSTS only on HTTPS outside local; custom domains without `includeSubDomains`.
- **S394** dependency gates fail on High/Critical prod (Critical dev); exceptions expire. · **S395** gitleaks on every PR; full-history scan clean or rotated. · **S396** Trivy gate on built images; actions pinned by SHA.
- **S397** trusted proxies from config; per-IP limits correct with cached config.
- **S398** pentest tools refuse production and run only when enabled; credentials never printed or logged; clean by marker only.
- **S399** audit rows can't be updated or deleted by app or admin roles; only the sealer fills chain columns; the FK SET NULL keeps hashes valid.
- **S400** sealer function bounded, fixed search path, admin-only EXECUTE, single-runner.
- **S401** verifier detects every break reason; it is independent of the SQL implementation (golden vectors).
- **S402** chain, anchor, verification, advisory and finding tables are platform-only (no app-role privileges); anchors leave the DB daily.
- **S403** diffs never contain secrets, tokens, phones or emails (allowlist + Redactor; test over every adopting action).
- **S404** permissions per P9D-22 (findings detail, accepted risk, verify, export); merchant tokens never reach them; every finding save, verification start and export is audited.
- **S405** chain failure and stale sealing alert through the 9a evaluator and Prometheus.
- **S406** dependency pull: outbound to GitHub only, read-only token, size cap, schema validation, raw file never stored.
- **S407** CSV export neutralises formulas, caps rows, is throttled.

### 11.2 Acceptance criteria
1. (A) Every surface returns the §2 header set; the storefront runs in report-only with zero first-party violations over
   the QA route list with pixels on and off; switching `CSP_MODE_STOREFRONT=enforce` breaks nothing (same run).
2. (A) Both SPAs pass `csp-spa` in enforce mode.
3. (A) CI fails on a planted High advisory, a planted secret and an image with a fixable High; an expired exception fails.
4. (A) `pentest:seed` produces the accounts in PENTEST-SCOPE on staging; scope, process and SLA approved by the PO.
5. (B) New audit rows are sealed within 2 minutes; nightly verification passes; tampering any column of a sealed row,
   deleting a row or recomputing a chain without the anchor is reported as a break, opens `audit_chain_broken` and shows
   on the audit log (broken banner, Show entry) and the Security page.
6. (B) The Security page shows the latest dependency audit, advisories, CSP groups and pentest findings; a finding moves
   Open → Fixing → Fixed only with a note and a passed retest; every change is in its history and `audit_logs`.
7. **9.4 closes** when the vendor's retest shows no open Critical/High (P9D-14). **Open until that retest exists.**
8. S388–S407 each have a test or CI check; existing suites stay green.
