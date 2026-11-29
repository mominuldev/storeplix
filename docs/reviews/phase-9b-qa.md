# QA gate: Phase 9b (backups, PITR, restore drills, runbooks)

Date: 2026-11-29 · Branch `feat/phase-9b-backups-runbooks` (built in `33aca11..34c9279`) · Contract PHASE-9B §14
(S364–S377, AC 1–7). Reviewers: QA-INFRA, QA-API, QA-SEC, QA-E2E, QA-RUNBOOK (agents), main session.

**Verdict: FAIL** on the first gate (image did not build; 13 High defects).
**Re-gate: PASS for code, infra and docs. AC 6 stays OPEN** — it needs a person who did not write the runbooks
(see `phase-9b-runbook-dry-run.md`), and DEPLOY / ROLLBACK cannot run for real until the go-live blockers (R5,
`docs/deployment/README.md` §7) are built. Not merge-blocking for the branch; blocking for go-live.

## 0. Defects

Severity: High = data loss, a secret leak, a broken restore, or CI that cannot catch a regression.

| ID | Sev | Owner | Summary | Status |
|---|---|---|---|---|
| P9B-QA-I1 | High | INFRA | postgres-backup image did not build (`ModuleNotFoundError: yaml`) | Fixed: `py3-yaml` |
| P9B-QA-I2 | High | INFRA | Postgres as PID 1: S3 outage → 11 crash/restarts in 100 s (pgBackRest async child, exit 103) | Fixed: `tini` ENTRYPOINT; CI outage step (0 restarts in 109 s) |
| P9B-QA-I3 | High | INFRA | Drill `php -S` from the wrong cwd → `api_boots` passed on a PHP fatal page; reporters accepted any 2xx (reports lost) | Fixed: run from `public/`, readiness JSON, per-endpoint status + body checks |
| Drill network | High | INFRA | Any container on the drill network: passwordless superuser on scratch, `COPY FROM PROGRAM` saw repo secrets | Fixed: replay without TCP listener holds the secrets; verify in a separate container on a drill-only network, per-run SCRAM password; negative probe test |
| P9B-QA-A1 | High | INFRA | No CI job ran `backups`; race test in no race list; verifier never ran on Postgres | Fixed: group in api / api-postgres / api-rls (strict), both race tests in both lists, superuser step |
| P9B-QA-A3 / S6 | High | API | Same-database refusal bypassed by host aliases and `DB_URL` | Fixed: URL parsing + alias resolution + live advisory-lock check |
| P9B-QA-S1 | High | ADMIN | Runs-table test passed only 00:10–08:34 Dhaka | Fixed: Date frozen; passes in Dhaka, UTC, Los Angeles |
| P9B-QA-R1–R7 | High | INFRA | Runbook: promote with archiving on before verify; image chosen after writers; `grep pgdata$` volume pick (picked the live dev volume here); unsafe local lab; R5 missing prod files; no lost-host restore; Redis after PITR | Fixed in docs and lab-verified (R1–R4); R6/R7 on paper; **R5 = go-live blocker (PO)** |
| P9B-QA-E1/E2/S2 | Medium | API, INFRA | Redaction gaps: empty-user URLs, `/` or `@` in passwords, JSON, `--password`, `TOKEN: Bearer X`, 64-char passphrase; shell redactor too | Fixed + vectors (PHP and `lib-test.sh`) |
| P9B-QA-S3 | Medium | INFRA | Drill passed DB passwords as `env` argv | Fixed; PATH-shim argv test in CI |
| P9B-QA-S4 | Medium | API | Tenant export files 0644 | Fixed: 0600 at creation, refuses open/foreign/symlinked dirs |
| P9B-QA-A2 | Medium | API | Read-only guard lost on Laravel's reconnect-and-retry (25006) | Fixed: guard re-applied on every connection |
| P9B-QA-A4 | Medium | API | Year-1000 `started_at` → 500 (int overflow) | Fixed: span ≤ 7 days, years 1970–9999 → 422 |
| P9B-QA-A5 | Medium | API | `checks: []` stored as passed and cleared the overdue rule | Fixed: missing mandatory check → stored failed |
| P9B-QA-R9 | Medium | API | "Two people" was procedural only | Fixed: required `--reviewer`, distinct user, both in audit + note, one transaction |
| P9B-QA-R8, R10–R15, R20, R21 | Medium | INFRA | Runbook gaps (audit service, import commands, writer/WAL checks, systemd, secret paths, deploy record/abort, drill VM, lab `.env`, rollback continues after a failed `cp`) | Fixed |
| P9B-QA-R24 | Medium | INFRA | `--target-timeline=1` to end of WAL fails `[055]`; `current` follows the newest backup | Fixed: `--set` + `current` documented, decision row |
| P9B-QA-I4–I7, S5, S7–S9, A6–A8, E3–E5, R16–R19, R22, R23 | Low | mixed | CI marker read, secret scan picked up config dumps, anonymous volumes, status snapshot with repo down, XFF limiter bypass, numeric strings, exact-seconds 35 d + managed gauge, arch allow-list, drill hides silent host, flaky clock test, drill-number conflict 404, truncated error / hint, fake recovery window, misc runbook | Fixed (R16 confirmed not a defect: audit rows come from services) |
| Q415 / AC 1 | — | PO | `archive_timeout=60` vs "within 60 s" (59.3 s measured) | **Decided: 30 s** (PO 2026-11-29) |

Open product decisions (default in effect, OPEN-QUESTIONS): Q416 WAL `unknown` before the first archive (no reason,
rule `no_data`), Q417 provider reconciliation after PITR (BACKUP-RESTORE §4.6), Q409–Q413.

## 1. Re-gate evidence

| Check | Result |
|---|---|
| Pest sqlite, full suite | **1,897 passed, 0 failed, 123 skipped** (baseline 1,822/103; +94 backups tests) |
| Pest `--group=backups` sqlite (after the 30 s change) | 74 passed, 17 skipped |
| Postgres 18.6 (UTC scratch cluster), backups plain · RLS (strict) | 85/0/4 · 89/0/0 |
| Full `rls` group | 58/0/0 |
| Race tests ×10, plain + RLS (CI command) | 40/0 |
| super-admin `src/health` vitest | 53/53; backups 28/28 in UTC and America/Los_Angeles |
| api-client vitest · types / client typecheck | 287/287 · clean |
| Playwright `phase9b-*` ×2 · `phase9a-*` (BACKUPS_MONITORED=true) | 29/29 · 29/29 · 24/24; no `test.fail`, no skips |
| redocly 1.25.11 | valid, same 39 warnings as before |
| Lab (OrbStack, repo files, no workarounds): build, stanza, full + diff (encrypted), PITR to T (A=1, B=0), drill 11/11, S3 outage, failed-drill path, argv check, secret scan, drill network probe | pass |
| shellcheck, `bash -n`, nginx `-t` + route checks, compose config ± profile, ci.yml YAML + actionlint, 120 runbook links/anchors | pass |

**Not run / not proven:** GitHub Actions itself (the new `backup-restore` steps ran locally only); Postgres 16
(all Postgres evidence is 18.6); systemd units; Alertmanager mail (AC 3 in-app only); a connection pooler with the
live same-database check; the full super-admin vitest suite (~66 min here; `sms-settings.test.tsx` has hung); the
30 s `archive_timeout` was not re-measured in the lab (config + display + tests only).

## 2. Acceptance criteria

| # | Result |
|---|---|
| 1 Backups land encrypted, WAL within 60 s, runs shown | Met in lab (59.3 s at 60 s → now 30 s, not re-measured) |
| 2 Drill to a chosen time, checks pass, DRILL-n, < 15 min locally | Met (11/11; 9–77 s); production RTO pending the first real drill |
| 3 Stale/failing → card status, rule fires, one incident | Met in-app (Playwright); Alertmanager mail not tested |
| 4 Super admin read-only for every role, per Figma notes | Met |
| 5 One tenant's rows exported and the recovery audited | Met (two-tenant Postgres export; `--reviewer`) |
| 6 On-call can deploy, roll back and restore from `docs/deployment/` | **Open**: AI lab dry run passed; human dry run and R5 blockers outstanding |
| 7 S364–S377, suites green, lint | Met locally; CI not yet run |

## 3. Cleanup and side effects
Agents used scratch DB copies, scratch storage and the `storeplix-qa9b` compose project; the dev stack (project
`storeplix`, its containers and volumes) was never stopped or recreated. One QA seed wrote demo media into dev storage
before scratch storage was enforced: two tenant folders under `apps/api/storage/app/public/tenants/`
(`01m8jwzjkwat6tp8j5ha7d2hmg`, `01m8jx8xk67m2yp2wwfg6bb2dz`) and two anonymous Docker volumes (`e39883c9ca44…`,
`9db7efa546ee…`) were left for the PO to remove.
