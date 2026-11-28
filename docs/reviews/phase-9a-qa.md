# QA gate: Phase 9a (observability, integration health, incidents)

Date: 2026-11-29 · Branch `feat/phase-9a-observability` (API `c074ceeb`, ADMIN `19260902`, WEB/SF `9ab4d175`, INFRA
`f2a5b827`) · Contract PHASE-9A §14.1 QA, §14.2 (S351–S356), §14.3 AC 5–7. Reviewer: QA.

**Verdict: FAIL** on two functional defects, P9A-QA-1 and P9A-QA-2.
**Re-gate: PASS** after both were fixed (see "Re-gate after fixes" at the end).

| ID | Severity | Owner | Summary |
|---|---|---|---|
| P9A-QA-2 | **Medium** | API | Resolving an incident in the minute it was opened fails with the dialog's default "Impact ended at": 422 "Impact must end between the incident start and now." |
| P9A-QA-1 | Low (dev/QA only) | API | `health:fake --clear` keeps the provider and HTTP minute windows, so after `--clear` → `--scenario=normal` Pathao still reads degraded for up to 2 h |
| P9A-QA-4 | Low (dev/QA only) | API | `health:fake` can collide with the scheduler's `health:check` on `UNIQUE(health_samples.component, bucket_start)` (seen once: the seed command failed) |
| P9A-QA-3 | Low (tests only) | API | A developer's live `health:fake --hold` flag file leaks into Pest: `HealthModelTest::test_health_check_command_writes_the_state` fails (bKash `operational` instead of `unknown`) while a hold is active |

## 0. Defects

### P9A-QA-2 (Medium): same-minute resolve is refused
- The Resolve dialog's "Impact ended at" is a `datetime-local` with minute precision. It defaults to "now", floored to the minute.
- `IncidentService::resolve` compared the value with `started_at` at second precision. So an incident opened at 10:15:40 and resolved at 10:15:45 sends `10:15:00`, which is before `started_at`, and gets a 422.
- **Repro:** open an incident at second ≥ 5 of a minute, click **Resolve incident** in the same minute, choose a cause, fill the summary and submit.
- **Fix:** the API accepts any value from the start of `started_at`'s minute and stores values inside that minute as `started_at`, so the duration is never negative. Values before that minute are still refused. Contract §7.7 is updated to match.

### P9A-QA-1 (Low): `--clear` leaves the provider windows
- `health:fake` writes 60 minutes of `obs:prov:{provider}:{minute}` and `obs:http:{minute}` windows. Provider status reads up to 2 h of them.
- `--clear` removed the live state and samples but not those windows. A following `--scenario=normal` adds to them, so Pathao stays degraded.
- **Fix:** `--clear` also forgets the windows of the last 130 minutes. The spec helper `resetWindows()` stays as a guard.
- **Related hardening:** `health:fake` now replays the live windows against the clock as it is *after* writing 30 days of samples. On a slow machine, the old start time left the newest windows minutes behind real time, and the outage scenario read bKash "degraded" instead of "down" (seen once under load).

### P9A-QA-3 (Low): dev hold file leaks into Pest
- `FakeScenarios::holdPath()` defaults to `storage/framework/observability-fake-hold`, and tests used the same path.
- **Fix:** the base `TestCase` points `observability.fake_hold_path` at a per-process temporary file and removes it. The dev flag file is now git-ignored.

### P9A-QA-4 (Low): seed vs scheduled rollup
- `health:fake` deletes the sample range and then bulk-inserts. The scheduler's `health:check` (every minute, with the hold on) rolls up the last completed bucket, which can land between the delete and the insert. The insert then failed on the unique key. Seen once, at 20:05:17 in the dev log.
- **Fix:** the seed upserts on `(component, bucket_start)` and the fake's values win.

## 1. What ran
- **API:** `composer dev` on :8010 with `PAYMENTS_FAKE COURIERS_FAKE DOMAINS_FAKE TRACKING_FAKE FEEDS_FAKE=true AI_DRIVER=fake AI_IMAGE_DRIVER=fake`, the three `OBSERVABILITY_*_URL` probe URLs and a `METRICS_TOKEN`.
- **Storefront:** `next dev` on :3010, pointed at :8010.
- **Merchant and super-admin:** vite on :5183 and :5184.
- **No observability profile:** no Prometheus, Grafana or Loki (AC 7).
- **Data:** `health:fake` seeds the data through `support/observability.ts`. QA incidents are titled `QA9A…` and removed afterwards.
- **Machine load:** another project's Vitest run kept the load average around 20–26 for most of the session. Every timeout seen during that time is recorded below and is not counted as a product defect.

| Check | Result |
|---|---|
| `pnpm exec playwright test phase9a-` (first run, before fixes) | 24/24 (22 passed + 2 expected failures: QA-1, QA-2) |
| Pest `tests/Feature/Observability` + `HealthTest` (after fixes) | 88 (86 passed, 2 skipped) |
| Pest full suite (sqlite) | First run, alongside Playwright: 1 failure, `SmsLogApiTest::test_filters_validation_and_cursor`, which passes alone (3/3) and is not related to 9a. After all fixes, run alone: **1,822 passed, 0 failed**, 103 skipped |
| `tests/e2e` `tsc --noEmit` | clean |
| Pint on the touched files | clean |

Not run: Postgres, RLS, the incident race test, Sentry with a real DSN, or the Prometheus/Alertmanager forced-fire test (AC 4).

## 2. Acceptance criteria (Playwright evidence)

| # | Evidence | Result |
|---|---|---|
| 5 Live health | **Degraded:** the status line reads "1 degraded" → the page shows the banner, Pathao card degraded with "p95 …", 15 queue rows (tracking over threshold in red, notifications warn in amber) and 7 alert rules (Queue wait "Firing · tracking", Database CPU "No data", the rest OK). The nav badge and dashboard card link to the page. **Ranges:** the 24 h / 7 d / 30 d tabs drive `?range` (sparklines of 24 points; `range=1y` → 422). **Normal:** "all systems normal". **Outage:** "n down" with the Outage banner. **Stale** (> 3 min): "status unknown" + "Health data is delayed"; 2:59 is still fresh. **No checks yet**, and an overview error shows Try again. | Met |
| 6 Incidents | Open → update to identified → note → edit owner → resolve in the UI; every action writes an audit row. **Conflict:** a 409 across two tabs shows "Couldn’t post the update" + Reload. **List:** filters live in the URL, Load more pages at 25, an empty filter shows the empty state. **Unknown or malformed id:** 404 and "This incident doesn’t exist". **Permissions:** read-only and billing staff see no action buttons and get 403 on writes; support can work an incident. | Met after QA-2 |
| 7 Profile off | Everything above ran with no observability profile | Met |
| S351–S353 | Request ids: kept or replaced on 200/204/401/404/422, exposed by CORS, also on the storefront. Readiness: no host or driver names. Metrics: 401 without a bearer, with a wrong one or with Basic; Prometheus text with the token; no tenant, store, user or host labels. | Met |
| S354 | A merchant session or an anonymous call never reaches `/admin` health or incident routes | Met |

Screenshots: `tests/e2e/test-results/phase9a/{1440,1024}/`. At 1024 px the cards sit 2-up and the tables scroll inside their cards, with no page overflow.

## Re-gate after fixes (2026-11-29, main session)

| ID | Status | Fix and test |
|---|---|---|
| P9A-QA-1 | **Fixed** | `HealthFakeCommand --clear` forgets the windows. Pest: `HealthFakeTest::test_clear_then_normal_reads_all_systems_normal`, which fails without the fix. The E2E `test.fail()` was removed. |
| P9A-QA-2 | **Fixed** | `IncidentService::resolve` floors the lower bound to the minute and clamps the value to `started_at`. Pest: `IncidentsApiTest::test_resolve_accepts_impact_end_in_the_start_minute_and_clamps_it`, which fails without the fix. The E2E `test.fail()` was removed. |
| P9A-QA-3 | **Fixed** | `tests/TestCase.php` isolates the hold path; `storage/framework/.gitignore` lists the flag file. |

Spec timeouts raised: P9A-QA-1 runs three 30-day seeds (180 s), and P9A-QA-2 can wait up to 60 s for the right second (150 s). While the spec was marked `test.fail()`, its timeout was counted as the expected failure.

| P9A-QA-4 | **Fixed** | `HealthFakeCommand` writes samples with `upsert`. |

The specs now seed lighter. On the dev SQLite database, a 30-day seed (about 290k rows) holds the write lock for around 10 s on a busy machine, longer than the 5 s `busy_timeout`. During one run the queue workers logged "database is locked", and the overview request was still pending when the outage test timed out. `healthFake()` now takes `days`. Only the first degraded seed, which backs the 7 d / 30 d range test, writes 30 days; the other scenarios write 2. Postgres in CI does not have this problem.

Re-run results (`composer dev` stack, load average 16–18 from an unrelated project):
- `pnpm exec playwright test phase9a-` → **24 passed**, 0 failed, no `test.fail` left, no new API errors in `laravel.log`.
- A second full run: **24 passed** (3.9 min), again with no new API errors.
- Before the last two fixes, the only failures were timeouts and the QA-4 collision.
