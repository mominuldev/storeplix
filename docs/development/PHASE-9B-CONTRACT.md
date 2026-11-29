# Phase 9b contract: Backups, PITR, restore drills and runbooks (binding for ARCH, API, ADMIN, INFRA, QA)

Status: **Accepted, 2026-11-29 — PO (product owner) standing instruction: proposed defaults are accepted and recorded as
questions, nothing blocks**. Q393–Q408 defaults accepted; Q409 (backup bucket provider / region / account), Q410
(managed Postgres vs self-run), Q411 (who runs the monthly drill), Q412 (production topology, ties to Q390) and Q413
(repository passphrase escrow) stay **open — default in effect**; Q414 is a record-only later row (open).
Branch `feat/phase-9b-backups-runbooks` (from `main` after the 9a merge).
Roadmap tasks **9.2** "Backups PITR + restore drill" (AC: **documented restore < 1 h**) and **9.6** "Runbooks in
`docs/deployment/`" (AC: **on-call can deploy/rollback from the doc**). Figma section `2157:11252` "Platform · Backups
(Phase 9b)", FIGMA-INDEX "Phase 9b — Backups (super admin)". Acceptance in one sentence (§14): **"Postgres archives WAL
continuously and takes a weekly full + daily differential pgBackRest backup into an encrypted bucket in a separate
account; any point of the last 14 days can be restored, and a monthly timed drill proves it in under one hour with
twelve checks; every run, drill and 15-minute status snapshot reaches the API, which shows them read-only to platform
staff, turns staleness into health status and alert-opened incidents, and on-call staff can deploy, roll back, restore
and answer every alert from `docs/deployment/` alone"**.

Everything in AGENT-CONTRACTS.md, PHASE-2 … PHASE-9A contracts and docs/api/API-CONVENTIONS.md still applies.
PHASE-9A in full (health model, `ComponentCatalog`, alert evaluator, incidents, internal Nginx listener `:8001`, rules
parity test, `Redactor`, `health:fake` pattern, permission `view_system_health`), PHASE-8-1 (platform staff, `platform.can`,
platform audit rows), PHASE-5B §2 / RUNBOOK §2 (DB roles, `pgsql_owner` / `pgsql_admin`, RLS) apply. **Amends**:
PHASE-9A §5 / §6.1 (a ninth internal component `backups` and three alert rules, §5–§6), PHASE-9A §8.2 (`metrics.conf`
serves three more internal paths, §9.3), DATABASE-DESIGN §7 and SECURITY §4 (restore drill **monthly**; SECURITY said
quarterly), ADR 0010 "managed Postgres where available" (default is now self-run Postgres + pgBackRest, Q410 open),
AGENT-CONTRACTS ownership for this phase only (§13: **INFRA** owns `docs/deployment/**`).
Machine-readable spec: `docs/api/openapi.yaml` **v1.29.0** (tags `internal`, `admin-observability`). ADR **0032** (new).
Product defaults: OPEN-QUESTIONS **Q393–Q414**; QA re-gate rows **Q415–Q417** (open, default in effect).
**QA re-gate (2026-11-29):** the amendments are listed in [§16](#16-qa-re-gate-amendments-2026-11-29) and written into
the sections below; openapi stays **1.29.0** (same unmerged change).

### Phase 9 split (roadmap, Q370)

| Sub-phase | Roadmap tasks | Contract |
|---|---|---|
| 9a | 9.1 observability | PHASE-9A-CONTRACT (merged) |
| **9b** | 9.2 backups / PITR + restore drill, 9.6 runbooks | this file |
| 9c | 9.3 load test (k6), 9.5 read replica, audit-log partitioning, Redis ISR cache handler | later |
| 9d | 9.4 security hardening (pentest, dependency audit, CSP) | later |

### Scope

**One INFRA PR, one API PR, one ADMIN PR, one QA gate.** All build against the types and client written here (§12).

| Area | Owner | Ships |
|---|---|---|
| **Postgres backups** | INFRA | pgBackRest image, `archive_command`, stanza, repo on S3-compatible bucket with encryption, systemd timers, reporter scripts (§3) |
| **Redis + object storage** | INFRA | AOF everysec documented and set; bucket versioning, noncurrent 30 d, replication (§3.4, §3.5) |
| **Reporting endpoints** | API | `POST /internal/backups/runs`, `/drills`, `/status` on the internal listener, bearer `BACKUP_REPORT_TOKEN` (§4) |
| **Health + alerts** | API, INFRA | Component `backups`, status rules, three alert rules in config mirrored in Prometheus, gauges (§5, §6) |
| **Admin read API** | API | `/admin/backups`, `/runs`, `/drills`, `/drills/{drill}` (§7) |
| **Restore drill** | INFRA, API | `restore-drill.sh` (timed stages) + `php artisan backups:verify-restore` (checks) (§8) |
| **Tenant row recovery** | API, INFRA | `backups:export-tenant-rows`, `backups:record-tenant-recovery` (audited), runbook procedure (§8.4) |
| **CI proof** | INFRA | `backup-restore` job: full + diff + PITR restore + verify with an S3-compatible server in Docker (§9.4) |
| **Super-admin screens** | ADMIN | Backups card, `/integration-health/backups`, drill drawer, states (§10) |
| **Runbooks (9.6)** | INFRA | `docs/deployment/` README, DEPLOY, ROLLBACK, BACKUP-RESTORE, INCIDENT-RESPONSE, ALERTS; RUNBOOK.md pointers (§11) |
| **Docs + types** | ARCH | openapi 1.29.0, `packages/types`, `packages/api-client` (**written**, §12), ADR 0032, DATABASE-DESIGN §5.18, SECURITY T49, SYSTEM-ARCHITECTURE §9, OPEN-QUESTIONS, roadmap |
| **QA** | QA | `phase9b-*.spec.ts`, Pest groups `backups` (+ `security`, `rls`), runbook dry run (§14) |

**Out of scope** (hide, never fake; Q414): starting a backup, restore or drill from the web (never); merchant-facing
restore or self-service export; object lock / WORM on the backup bucket; a second pgBackRest repository in another
region; cross-region disaster recovery; Redis backups; backups of Loki / Prometheus / Grafana data; HA standby and
automatic failover (9.5 read replica is 9c); scheduled automatic drills; `pgbackrest verify`; logical `pg_dump`
archives; PagerDuty/Slack (Q392); mobile super-admin frames.

### Conventions in this file
- **Run** = one pgBackRest operation reported on finish (`full`, `differential`, `expire`, `archive_check`). **Drill** =
  one timed restore into a scratch database with twelve checks, numbered `DRILL-n`. **Status snapshot** = the backup
  host's 15-minute report of `pgbackrest info` + `pg_stat_archiver`. **Backup host** = the machine that runs pgBackRest
  for the primary (the DB VM in the default topology, Q412). **Scratch** = a throw-away Postgres used only by a drill.
- **Recoverable window** = earliest restore point (oldest retained backup's start) … latest archived WAL.
- `[P]` = platform table (no `tenant_id`, no RLS). Times UTC `timestamptz`; super admin and schedules show Asia/Dhaka
  (02:00 Dhaka = 20:00 UTC the previous day).
- Local ports (profile `backups`, all on 127.0.0.1): S3-compatible server **:9000** (API) / **:9001** (console),
  `postgres-pitr` **:5433**, drill scratch **:5434**.

### Standing rules for every agent
- Browser checks: Playwright only. Shared working tree: never `git stash`, `git reset`, `git checkout -- <path>`; touch
  only owned files (§13). Re-read shared-read files before each Edit. **Never `migrate:fresh` the local dev DB**; the
  `backups` profile uses its own `pgdata_pitr` volume and never the dev `pgdata`.
- New dependencies: **none in the apps** (no composer or npm package). Container images and OS packages (INFRA) pinned
  exactly, released ≥ 14 days before install: **pgBackRest 2.x** (the newest 2.x release ≥ 14 days old at build time;
  exact version written into the Dockerfile and RUNBOOK; VERIFY it supports PostgreSQL 16 and S3 `repo1-s3-uri-style`),
  the `postgres:16-alpine` base **by digest** (same libc as the dev image, so a data directory stays collation-
  compatible), and one S3-compatible server image for dev/CI (**VERIFY availability**: MinIO stopped publishing new
  community images in late 2025 — a last published `minio/minio` tag pinned by digest is acceptable for dev/CI only;
  otherwise SeaweedFS or Garage; INFRA records the choice in the compose header).
- **No restore, backup, drill or delete action on any web surface, ever** (P9B-13). Reports come only from the backup
  host with `BACKUP_REPORT_TOKEN`.
- **Secrets never reach a report, row, log line, metric or response**: repository keys, cipher passphrase, DB passwords,
  endpoint credentials. Free text from reports (`error`, `notes`) is truncated and passed through `Redactor` (P9A-8).
- **Nothing changes for merchants or shoppers**; no merchant route or response shape changes.

---

## 0. Summary and goals
A SaaS that loses merchants' orders is finished. 9b makes the database recoverable to any minute of the last two weeks,
proves it monthly with a timed, checked restore, and makes failure loud: the backup host reports into the API, so a
stale backup, a broken WAL archive or a skipped drill shows on Integration health and opens an incident through 9a's
evaluator, with or without the Prometheus stack. 9.6 turns RUNBOOK.md (a reference written per phase) into task-shaped
runbooks an on-call engineer who did not build the system can follow under stress.

## 1. Decisions (with rationale)

| # | Decision | Why |
|---|---|---|
| P9B-1 | **Scope** (Q393): 9b = 9.2 + 9.6; out list above | Backups and runbooks share reviewers (ops) |
| P9B-2 | **Self-run PostgreSQL 16 + pgBackRest** (Q394, Q410 open): pgBackRest on the DB host; `wal_level=replica`, `archive_mode=on`, `archive_command='pgbackrest --stanza=storeplix archive-push %p'`, `archive_timeout=30`, `max_wal_senders ≥ 3`; `archive-async=y` with a local spool; `compress-type=zst`; `process-max=2`; stanza `storeplix`. **Managed Postgres** (provider PITR) is the documented alternative (`BACKUPS_MODE=managed`): no runs or snapshots are reported, the drill script restores via the provider and still reports (P9B-14) | Proven tool with PITR, parallel, encrypted S3 repos; ADR 0010's "managed where available" is not available at every BD-near provider |
| P9B-3 | **Targets** (Q395): **RPO ≤ 5 min** (archive_timeout 30 s + async push; worst case a few minutes of WAL on a lost host), **RTO < 1 h** (restore + replay + verify), PITR window **14 days** | 9.2 AC; cost |
| P9B-4 | **Schedule** (Q396, Asia/Dhaka): **full Sunday 02:00**; **differential daily 02:00 except Sunday**; `pgbackrest check` (archive round trip) **hourly at :17**; status snapshot **every 15 min**; expiry runs automatically after each backup (an explicit `expire` run is reported when run by hand). systemd timers with `Persistent=true` | Low-traffic hour; weekly full keeps restore chains short |
| P9B-5 | **Retention** (Q397): `repo1-retention-full-type=time`, `repo1-retention-full=14` (pgBackRest keeps the full needed to reach 14 days back, so 14–21 days on disk), `repo1-retention-diff=14`; WAL expires with its backups | PITR window = 14 days, no more |
| P9B-6 | **Repository** (Q398, Q409 open): S3-compatible bucket in a **separate cloud account** (own credentials, no delete permission for the app account; the backup host's key may write and list but the bucket's lifecycle is managed only from the backup account), `repo1-cipher-type=aes-256-cbc`, passphrase in the secret manager **and** escrowed offline (Q413) — a lost passphrase makes every backup useless. Bucket versioning on, noncurrent versions 30 days | A compromised app host or account cannot delete backups; encryption at rest independent of the provider |
| P9B-7 | **Reporting into the app** (Q401): three machine endpoints `POST /api/v1/internal/backups/{runs,drills,status}` on the **internal listener only** (`nginx:8001`, `metrics.conf`), bearer **`BACKUP_REPORT_TOKEN`** (≥ 32 chars in production, constant-time compare, empty = 404), throttle `backup-report` 60/min per IP, body ≤ 64 KB. Scripts retry 5× with backoff and spool to `/var/spool/storeplix-backup/` for the next run | Same protection as `/internal/metrics` (P9A-13); the app does not need to reach the backup host |
| P9B-8 | **Idempotency**: runs and drills carry the reporter's `run_id` (`^[A-Za-z0-9._:-]{8,80}$`, e.g. `db-1:20261129-200001F`); first report 201, replay 200 with the stored row unchanged (unique index, insert `ON CONFLICT DO NOTHING` then read). Status snapshots older than the newest stored one are ignored (202) | Spooled retries never duplicate |
| P9B-9 | **Freshness** (designer decision): the backup host reports at least every **15 min**; `stale = reported_at older than 2 × 15 min` (30 min) → status degraded "No report from the backup host for {n}", page banner (Figma `2157:12441`). The **WAL state** is read **live** by `health:check` from `pg_stat_archiver` on the platform connection when Postgres is the driver and mode is `pgbackrest`; otherwise from the newest snapshot ≤ 30 min old; otherwise `unknown`. WAL: `off` when `archive_mode` off; `failing` when `last_failed_time > last_archived_time`; `stale` when lag > 10 min; else `ok`. `failures_24h` = growth of the cumulative `failed_count` across the snapshots of the last 24 h (a counter reset counts from 0); `last_failure_message` = fixed text "Failed to archive {segment}" (never server text). The health:check writes rows every minute, so an idle production DB still switches WAL within `archive_timeout` | A dead reporter must not look like healthy backups; live WAL lag catches archiving breaks within minutes |
| P9B-10 | **Health component `backups`** (Q402): ninth internal component, Platform services group (last), kind internal, subtitle "Base backups · WAL · PITR", **shown only when `BACKUPS_MONITORED=true`** (like Gotenberg with its driver; false locally, true in production). Counted in `overall_status` like any component (a drill overdue turns the sidebar to "1 degraded" — intended), **not** in platform uptime (API, storefront, PostgreSQL, Redis only) | One status model; nag until drills happen |
| P9B-11 | **Status rules** (all reasons collected, worst first): **unknown** "No backup report yet" while nothing was ever reported (`configured=false`). Mode `pgbackrest` — **down**: newest successful full/differential older than **26 h** or none ("Last backup 31 h ago" / "No successful backup"), WAL `failing` ("WAL archiving failing · 37 failures in 24 h"), `off` ("WAL archiving off") or `stale` ("WAL archived 14 min ago"); **degraded**: snapshot stale, newest base-backup attempt failed while an older success is fresh ("Last backup failed"), newest `archive_check` failed, no passed drill within **35 days** ("Restore drill overdue (41 days)" / "No restore drill yet"), newest drill failed ("Last restore drill failed"); else **operational**. Mode `managed`: only the drill and staleness rules apply | Figma card states `2157:12447` |
| P9B-12 | **Alert rules** (Q403), appended to `config('observability.alerts')`, component `backups`, mirrored in Prometheus: `backup_stale` (sev2) newest successful full/differential > 26 h; `wal_archive_stale` (sev2) WAL failing / off / lag > 10 min; `restore_drill_overdue` (sev3) no passed drill within 35 days. `no_data` while not monitored, not configured, in `managed` mode (first two) or when the WAL state is unknown (second). Same evaluator, incidents and on-call mail as 9a (P9A-24) | One incident path |
| P9B-13 | **Read-only super admin** (Q404): `view_system_health` (every staff role) reads the overview, runs, drills and drill detail; there is **no** write endpoint for staff. Policy shows the bucket name and region **in full** (designer decision; they are not credentials); endpoint URL, keys and passphrase never leave config | Restores are deliberate shell work with two people (§8.4); a web button is an attack surface |
| P9B-14 | **Restore drill** (Q405, Q411 open): monthly, run by a person (`infrastructure/backup/restore-drill.sh --target <time> --run-by "<name>"`): provisions a scratch Postgres 16 (same image) on a separate VM or container, `pgbackrest restore --type=time --target=<T> --target-action=promote --delta` into it (stage **restore**), starts it and waits for recovery to finish (stage **wal_replay**), starts the API image against it and requests `/api/v1/health/ready` (check `api_boots`), runs `backups:verify-restore` (stage **verify**), tears down, posts the drill. **total = wall clock** incl. provisioning. Target default = now − 30 min | Measures the real RTO, not a lab number |
| P9B-15 | **Twelve checks** (designer list, Figma `2159:12614`): `migrations_current`, `rls_enabled`, `roles_present`, `row_counts_sane`, `latest_row_before_target`, `tenant_reads_isolated`, `foreign_keys_valid`, `sequences_ahead`, `extensions_present`, `media_references_resolve` (verify command, §8.2), `api_boots` (script), `within_rto` (API: total ≤ `rto_seconds`). Result = **failed** if any check failed, a mandatory check is missing (all but `media_references_resolve` and `within_rto`, §4.3) or the script reported failure; the API enforces it | A restore that starts but is wrong is worse than none |
| P9B-16 | **Drill numbering**: `DRILL-n` from sequence `restore_drill_number_seq` (sqlite: max + 1 in the transaction), `restoreDrillReference()` pads to 4 digits | Figma "DRILL-n" |
| P9B-17 | **Drill monthly, overdue after 35 days** (designer + PO): `drill_interval_days` 30, `drill_overdue_after_days` 35; `next_drill_due_at` = last passed drill + 30 d; overdue = more than 35 × 86,400 s since the last passed drill finished (exact seconds, as Prometheus); `drill_overdue_days` = whole days since it, set whenever the rule fires on that drill (§16 S8) | Five days of grace |
| P9B-18 | **Redis is not backed up** (Q399): production Redis runs `appendonly yes`, `appendfsync everysec` (lose ≤ 1 s on a crash) and is otherwise disposable. Losing the instance loses: queued jobs not yet run, delayed jobs and retries, sessions (staff and merchants sign in again), cache, rate-limit counters, `onOneServer` locks, 9a windows/counters (2 h) and the 9c ISR cache. Recovery = runbook (§11, BACKUP-RESTORE "Redis lost"): scheduled sweeps re-dispatch their work (`payments:*`, `domains:check`, courier sync, campaigns/automations ticks, `tracking` outbox from Postgres), list what cannot be recovered (individual notification SMS/emails that were only queued) | Postgres is the system of record; Redis backups would restore stale jobs |
| P9B-19 | **Object storage** (Q400): media/uploads bucket versioning on, noncurrent versions expire after **30 days**, replication to a bucket in the backup account when the provider supports it (`BACKUP_MEDIA_REPLICATED`); deletes in the app stay soft for 30 days by versioning. Documented, configured in the provider console by INFRA; the policy panel shows the three flags from env | Restored rows must find their files (`media_references_resolve`) |
| P9B-20 | **One tenant's rows** (Q408): never restore the whole database for one merchant. Restore a copy to scratch at T, `php artisan backups:export-tenant-rows {tenant} --connection=pgsql_restore` writes one CSV per tenant table in FK order + manifest (counts, target time), staff import into a `recovery_<ticket>` schema and reconcile with reviewed `INSERT … SELECT … ON CONFLICT DO NOTHING` per table as `storeplix_owner`, **two people**, then `php artisan backups:record-tenant-recovery --operator=… --reviewer=…` writes the `audit_logs` row (`backup.tenant_rows_restored`, tenant = that tenant, platform actor = the operator, meta: incident reference, tables, row counts, target time, `reviewer_id`) and a note on the incident naming both, in one transaction (§8.4). Cross-tenant only on the scratch copy (`// cross-tenant: tenant recovery export`) | Precise, reviewed, audited; no blanket rollback of other merchants |
| P9B-21 | **Local and CI** (Q406): docker compose **`backups` profile** (S3-compatible server + init, `postgres-pitr` from the pgBackRest image with its own volume, port 5433) — `docker compose up` without the profile is unchanged and the dev `postgres` is never touched. CI job `backup-restore` proves full + differential + PITR + verify end to end | Lab = production commands; CI catches a broken script |
| P9B-22 | **Runbooks** (Q407, Q412 open): task-shaped files in `docs/deployment/`, written for the default topology (compose on VMs: 2 app VMs behind the LB, 1 DB VM running Postgres + pgBackRest + Redis, monitoring VM per Q390, drill VM on demand) with each assumption marked **ASSUMPTION (Q412)**; RUNBOOK.md stays the per-phase reference and points to them | AC 9.6: someone who did not build it can operate it |
| P9B-23 | **Fake / dev path**: `php artisan backups:fake {--scenario=healthy|degraded|down|never} {--clear}` (refused in production) writes runs (5 weeks), drills (3, one failed), status snapshots and a fake WAL state honoured only outside production; with `BACKUPS_MONITORED=true` locally the screens and rules are demo-able and Playwright-testable without pgBackRest | Same as `health:fake` |

### 1.1 Product-owner questions (OPEN-QUESTIONS Q393–Q414)
**Accepted 2026-11-29 (standing instruction)** for Q393–Q408. Q409–Q413 **open — default in effect**; Q414 record only.

| Q | Topic | Default |
|---|---|---|
| Q393 | 9b scope | 9.2 + 9.6; out list (P9B-1) |
| Q394 | Backup tool | pgBackRest pinned, self-run Postgres 16 (P9B-2) |
| Q395 | Targets | RPO ≤ 5 min, RTO < 1 h, PITR 14 days (P9B-3) |
| Q396 | Schedule | Full Sun 02:00, differential daily 02:00 not Sunday, check hourly, snapshot every 15 min, Asia/Dhaka (P9B-4) |
| Q397 | Retention | Time-based 14 days (P9B-5) |
| Q398 | Repository protection | Separate account, aes-256-cbc, versioning (P9B-6) |
| Q399 | Redis | AOF everysec, not backed up, loss documented (P9B-18) |
| Q400 | Object storage | Versioning, noncurrent 30 d, replication when supported (P9B-19) |
| Q401 | Reporting | Internal endpoints + `BACKUP_REPORT_TOKEN` + three platform tables (P9B-7, P9B-8) |
| Q402 | Health component | `backups`, shown when monitored, counts in overall status, not in uptime (P9B-10, P9B-11) |
| Q403 | Alert rules | 26 h / 10 min / 35 d; sev2 / sev2 / sev3 (P9B-12) |
| Q404 | Super-admin access | Read-only for every staff role; bucket + region in full (P9B-13) |
| Q405 | Restore drill | Monthly, timed, twelve checks, overdue after 35 d (P9B-14 – P9B-17) |
| Q406 | Local + CI | `backups` profile; `backup-restore` CI job (P9B-21) |
| Q407 | Runbooks | Six task files + RUNBOOK pointers (P9B-22, §11) |
| Q408 | One tenant's rows | Export from scratch, two-person import, audited (P9B-20) |
| Q409 | Bucket provider / region / account | **Open — default in effect**: S3-compatible bucket in a separate account in Singapore (`ap-southeast-1` or the provider's nearest), provider unchosen; nothing is backed up off-host until set |
| Q410 | Managed Postgres vs self-run | **Open — default in effect**: self-run Postgres 16 + pgBackRest (`BACKUPS_MODE=pgbackrest`); managed documented |
| Q411 | Who runs the monthly drill | **Open — default in effect**: the platform engineer on call that week; the `restore_drill_overdue` incident is the reminder; QA observes the first production drill |
| Q412 | Production topology | **Open — default in effect** (ties to Q390): compose on VMs — 2 app, 1 DB (+ pgBackRest + Redis), monitoring, on-demand drill VM |
| Q413 | Passphrase escrow + backup-account break glass | **Open — default in effect**: secret manager + sealed offline copy held by two named people |
| Q414 | Later backup items (record) | Object lock/WORM, second repository/region, DR, `pgbackrest verify`, automated drills, Redis/Loki backups, HA standby, `pg_dump` archive |

## 2. Permissions
No new permission. Every `/admin/backups*` route: `surface:admin`, `platform`, `platform.ip`,
`platform.can:view_system_health`, throttle `admin-health`; never reads `X-Tenant-Id`. Merchant tokens and impersonation
sessions → 401/403 (8.1 rule). The internal endpoints have no session at all (bearer only).

## 3. Backups (owner INFRA)

### 3.1 Image and Postgres settings
`infrastructure/docker/postgres-backup/Dockerfile`: `FROM postgres:16-alpine@sha256:<digest>` + pgBackRest (exact
version) + `bash curl jq`; copies `infrastructure/backup/*.sh` to `/usr/local/bin/`. `infrastructure/backup/postgresql.backup.conf`
(included via `include_if_exists`): the P9B-2 settings. `infrastructure/backup/pgbackrest.conf.tmpl` rendered at start
from env (no secret in the file; secrets via `PGBACKREST_REPO1_S3_KEY`, `PGBACKREST_REPO1_S3_KEY_SECRET`,
`PGBACKREST_REPO1_CIPHER_PASS` env, which pgBackRest reads natively): `repo1-type=s3`, bucket, endpoint, region,
`repo1-s3-uri-style` (path for MinIO-likes), `repo1-path=/storeplix`, cipher, retention (P9B-5), `start-fast=y`,
`archive-async=y`, `spool-path`, `log-level-console=info`, `log-level-file=detail`.

### 3.2 Scripts (`infrastructure/backup/`, bash, `set -euo pipefail`, shellcheck-clean)
| Script | Does |
|---|---|
| `run-backup.sh full\|differential\|check\|expire` | Runs the pgBackRest command (`backup --type=full\|diff`, `check`, `expire`), times it, reads `pgbackrest info --output=json` for the new label and `backup.info.repository.delta`, exits with the tool's code after calling `report-run.sh` |
| `report-run.sh` | Builds `BackupRunReportInput` with `jq` (run_id `<reporter>:<label or kind-ISO time>`, `error` = last `ERROR: [nnn]` line, truncated), `curl --fail-with-body -H "Authorization: Bearer $BACKUP_REPORT_TOKEN"` to `$BACKUP_REPORT_URL/runs`; 5 tries (2, 4, 8, 16, 32 s), then spools the JSON; every call first flushes the spool |
| `report-status.sh` | Every 15 min: `pgbackrest info --output=json` (earliest backup start, repo size, full/diff counts, WAL size, cipher) + `psql -At` on `pg_stat_archiver` and `current_setting('archive_mode')` → `BackupStatusReportInput` → `/status` |
| `restore-drill.sh --target <ISO\|latest-30m> --run-by "<name>" [--docker] [--keep]` | §8.1 |
| `lib.sh` | Shared: timing, JSON helpers, spool, redaction of the AWS-style key pattern before anything is written |
Timers (`infrastructure/backup/systemd/`): `storeplix-backup-full.timer` (`OnCalendar=Sun *-*-* 02:00:00 Asia/Dhaka`),
`-differential.timer` (`Mon..Sat *-*-* 02:00:00 Asia/Dhaka`), `-check.timer` (`*-*-* *:17:00`), `-status.timer`
(`*:0/15`), all `Persistent=true`, units run as the `postgres` user with an env file `/etc/storeplix/backup.env` (0600).

### 3.3 First setup (documented in BACKUP-RESTORE.md, not automated)
Create the bucket in the backup account (versioning on, lifecycle noncurrent 30 d, no public access), an access key
limited to that bucket, the cipher passphrase (`openssl rand -base64 48`, Q413 escrow), `pgbackrest stanza-create`,
`pgbackrest check`, first full backup by hand, confirm the report reaches the API (Backups page shows it), set
`BACKUPS_MONITORED=true` on the API.

### 3.4 Redis (P9B-18) — production `redis.conf`: `appendonly yes`, `appendfsync everysec`, `maxmemory-policy noeviction`
(queues must never be evicted; VERIFY the current production value and record it). Compose keeps its dev settings.
### 3.5 Object storage (P9B-19) — provider console steps per Q409 choice in BACKUP-RESTORE.md; env flags §10.4.
### 3.6 Managed mode — `BACKUPS_MODE=managed`: no timers; `restore-drill.sh --managed` creates the provider's PITR
clone (documented provider CLI step, by hand), then runs the same verify/report stages against it.

## 4. Machine endpoints (owner API; `App\Domain\Backups\*`, `routes/api.php` internal lines)

### 4.1 Common
Controller checks `config('backups.report_token')`: empty → 404 `not_found`; missing/wrong bearer (`hash_equals`) →
401 `unauthenticated`. Form Requests (`BackupRunReportRequest`, `RestoreDrillReportRequest`, `BackupStatusReportRequest`)
validate exactly the openapi schemas; unknown keys ignored; times parsed as UTC; `finished_at`/`reported_at` ≤ now + 5
min and ≥ now − 30 days; `started_at` ≤ `finished_at`.
- **Times** (A4): every date-time is RFC 3339 (`BackupReportRules::TIME`: `YYYY-MM-DDTHH:MM:SS[.fraction](Z|±HH:MM)`,
  offset hours ≤ 14, `T`/`Z` in either case) with a year **1970–9999**; anything else (`yesterday`, year 0, year 10000)
  → 422. Runs and drills: `finished_at − started_at` ≤ **604,800 s** (7 days), else 422 `validation_failed` on
  `started_at`.
- **Single-line text** (A4): `tool_version`, `restored_from_label` and `release` contain no control character
  (`[\x00-\x1F\x7F]` → 422).
- **Integers** (S7): integer fields (`size_bytes`, `durations.*`, `repository.*` counts and sizes, `archiver.failed_count`)
  must be JSON integers (`integer:strict`): a numeric string (`"5"`) → 422, and so does a number written with a fraction
  or exponent (`5.0`, `5e0`), which JSON decodes as a float.

Writes through the **default connection** (app role has
`SELECT, INSERT` on the three tables, §11). Log line `backup.reported` (kind, status, run_id) — never the body.

### 4.2 `POST /internal/backups/runs` → 201/200 `{data: BackupRun}`
`label` pattern `^[0-9A-Za-z_-]+$` ≤ 64; `size_bytes` any int64 (negative allowed only for `expire`); `error` ≤ 2,000
in, stored ≤ 200 after `Redactor::text()`; `description` set by the API from the kind for label-less runs
("Expired backups older than 14 days", "WAL archive round trip"). `duration_seconds` = finished − started.

### 4.3 `POST /internal/backups/drills` → 201/200 `{data: RestoreDrill}`
`target_time` ≤ `started_at`; checks: ≤ 12, distinct keys from `RESTORE_DRILL_CHECK_KEYS`, `detail` ≤ 200 (redacted);
`durations.*` 0–86,400 and `total_seconds` ≥ sum of the given parts (422 otherwise); `notes` ≤ 2,000 (redacted). The API
adds/overrides `within_rto` = `total_seconds ≤ rto_seconds` (snapshot `rto_seconds` stored on the row), sets labels,
`checks_passed` / `checks_total`, `result = failed` when any check failed, assigns `number`.
**Mandatory checks** (A5, P9B-15): a drill reported `passed` is stored **`failed`** (still **201**, the report is kept)
unless every key of `MANDATORY_RESTORE_DRILL_CHECK_KEYS` is present — all of `RESTORE_DRILL_CHECK_KEYS` except
`media_references_resolve` (optional: omitted without storage credentials, must pass when present) and `within_rto`
(added by the API). API mirror: `RestoreDrill::MANDATORY_CHECKS` (same ten keys, same order). `checks_passed` /
`checks_total` count the **stored** checks only (a missing check is not counted). The API logs `backup.drill_incomplete`
(`run_id`, `missing` keys) when it does this to a new drill. A `run_id` already used by another drill is a replay
(200); any other unique conflict (a DRILL number already taken) is tried up to 3 times with the next number and is then an error, never a
replay.

### 4.4 `POST /internal/backups/status` → 202
Stored unless `reported_at` ≤ the newest stored snapshot (then ignored, still 202). `archiver` segments match
`WAL_SEGMENT_PATTERN`.

## 5. Health component and status (owner API; amends PHASE-9A §5)
- `ComponentCatalog::COMPONENTS` + `'backups' => ['platform', 'internal', 'Backups']` after `object_storage`;
  `components()` hides it unless `config('backups.monitored')`; subtitle "Base backups · WAL · PITR".
- `InternalChecks::run('backups')` → `BackupHealth::state()` (P9B-9, P9B-11) on the platform connection: four indexed
  reads (newest successful base backup, newest base attempt, newest archive_check, newest drill + newest passed drill),
  newest snapshot(s) of 24 h, live `pg_stat_archiver` + `current_setting('archive_mode')` (pgsql + pgbackrest only;
  any error → fall back). Returns status, first reason, metrics `base_backup_age_seconds`, `wal_lag_seconds`,
  `last_drill_age_seconds`, `last_drill_result`, `recovery_window_days`. Fixed reason strings only (P9A-33).
- **Card** (`CardMetrics` for `backups`, Figma `2157:12177`): rows **Last base backup** (`base_backup_age`,
  `seconds_ago`, warning > 26 h, danger when down), **WAL archive lag** (`wal_lag`, `seconds_ago`, warning > 10 min),
  **Last restore drill** (`last_drill`, `seconds_ago`, warning > 35 d or failed); `HealthComponent.backup =
  {recovery_window_days, last_drill_result}` (big value "14 d" in place of uptime; `uptime_percent` still computed).
- Rollup/samples as any component (P9A-20); excluded from platform uptime.
- `BackupSummary` (§7.1) uses the same `BackupHealth` code so card and page agree.
- **`reported_at` / `stale`** (A6, P9B-9): mode `pgbackrest` — the newest run or status snapshot only (a drill comes
  from the drill VM, so it must not make a silent backup host look fresh); mode `managed` — the newest drill counts too
  (it is the only report there).
- **WAL `unknown`** with no reason when `archive_mode` is on and nothing has been archived yet (rule `no_data`) — current
  behaviour, Q416.

## 6. Alert rules and metrics (owner API; mirror INFRA)

### 6.1 Rules (appended to `config('observability.alerts')`, component `backups`)
| Key | Name | Input | Default condition | Severity | Env override |
|---|---|---|---|---|---|
| `backup_stale` | Base backup age | newest successful full/differential | > 26 h (or none once configured) | sev2 | `OBSERVABILITY_ALERT_BACKUP_MAX_AGE_HOURS` |
| `wal_archive_stale` | WAL archiving | WAL state (P9B-9) | failing, off, or lag > 10 min | sev2 | `OBSERVABILITY_ALERT_WAL_MAX_LAG_MINUTES` |
| `restore_drill_overdue` | Restore drill | newest passed drill | > 35 × 86,400 s since it finished, exact seconds (or none once configured) | sev3 | `OBSERVABILITY_ALERT_DRILL_MAX_AGE_DAYS` |
`condition` strings: "No successful base backup for 26 h", "WAL not archived for 10 min or archiving failing",
"No passed restore drill for 35 days". Value sentences e.g. "Last successful base backup 31 h ago (threshold 26 h)".
`AlertRules::KEYS` gains the three (order = `ALERT_RULE_KEYS`). Incidents, cleared/refired updates and mail per P9A-24.

### 6.2 Gauges (`/internal/metrics`, no tenant labels; `kind` ∈ full, differential, archive_check, restore_drill)
`storeplix_backups_monitored` (0/1), `storeplix_backup_last_success_timestamp_seconds{kind}` (restore_drill = last
passed), `storeplix_backup_last_run_failed{kind}` (0/1, newest run of that kind), `storeplix_backup_last_report_timestamp_seconds`,
`storeplix_wal_last_archived_timestamp_seconds`, `storeplix_wal_archive_failing` (0/1, failing or off),
`storeplix_backup_repo_size_bytes`, `storeplix_restore_drill_duration_seconds` (last passed). Absent when unknown.
`storeplix_backup_last_report_timestamp_seconds` is **absent in managed mode while no status snapshot exists** (S8:
monthly drills alone would keep `StoreplixBackupReportMissing` firing for weeks); in managed mode with snapshots it
follows `reported_at` (drills included, A6).

### 6.3 Prometheus mirror (INFRA) — group `storeplix-backups` in `storeplix.rules.yml`:
`StoreplixBackupStale`: `storeplix_backups_monitored == 1 and on() (time() - max(storeplix_backup_last_success_timestamp_seconds{kind=~"full|differential"}) > 26*3600)`;
`StoreplixWalArchiveStale`: monitored and (`time() - storeplix_wal_last_archived_timestamp_seconds > 600` or
`storeplix_wal_archive_failing == 1`); `StoreplixRestoreDrillOverdue`: monitored and `time() -
storeplix_backup_last_success_timestamp_seconds{kind="restore_drill"} > 35*86400`; plus
`StoreplixBackupReportMissing` (Prometheus only, sev3): `time() - storeplix_backup_last_report_timestamp_seconds > 3600`.
Severity labels as §6.1, annotations `runbook` → `docs/deployment/ALERTS.md#<key>`. **Parity test** extended to the
three thresholds (hours/minutes/days → seconds).

## 7. Admin read API (owner API; `routes/admin-observability.php` lines; `App\Domain\Backups\Http\*`)

### 7.1 `GET /admin/backups` → `BackupOverview` (Figma `2158:11503`)
`summary` (`BackupSummary`: status + `status_reasons[]`, mode, monitored, configured, recovery_window, last_full,
last_differential, wal, repository (from the newest snapshot), last_drill, drill_overdue_days, next_drill_due_at,
reported_at, stale), `policy` (`BackupPolicy` from `config/backups.php`: schedule strings "Sunday 02:00", "Daily 02:00
except Sunday", archive timeout, timezone, retention, encryption, repository `{type, bucket, region}` in full, targets
`{rpo_seconds: 300, rto_seconds: 3600}`, drill interval / overdue, report interval, thresholds, object storage and Redis
flags), `alert_rules` (the three, from `obs:alerts`), `open_incidents` (≤ 5, components contain `backups`),
`runbook_url` (`BACKUPS_RUNBOOK_URL`, default `docs/deployment/BACKUP-RESTORE.md`). Cached 15 s.
### 7.2 `GET /admin/backups/runs` — `filter[kind]`, `filter[status]`; order `finished_at DESC, id DESC`; cursor (25,
≤ 100); `meta.total` = count of the filtered set.
### 7.3 `GET /admin/backups/drills` — `filter[result]`; order `started_at DESC, id DESC`; cursor; `meta.total`.
### 7.4 `GET /admin/backups/drills/{drill}` → `RestoreDrill` (drawer); invalid ULID / unknown → 404.
All reads on the platform connection (`ObservabilityDb`-style `BackupsDb`).

## 8. Restore drill and recovery tooling

### 8.1 `restore-drill.sh` (owner INFRA)
Stages per P9B-14. Env: drill host's `/etc/storeplix/backup.env` (repo **read** credentials are enough; INFRA documents
a read-only key), `DRILL_API_IMAGE` (the production release image), `BACKUP_REPORT_URL`, `BACKUP_REPORT_TOKEN`. The API
container gets `DB_RESTORE_*` pointing at scratch and **no production credentials**; for `row_counts_sane` the script
may pass `--compare-connection=pgsql_admin` only when run with `--compare` from an app VM (counts only). Always tears
down scratch unless `--keep`; posts the drill even on failure (result failed, stages reached). Prints the DRILL-n.
**As built (QA re-gate):** the WAL replay runs in a server that has the repository secrets and **no TCP listener**
(`listen_addresses=''`); the replayed copy is then stopped and **verification runs in a separate container** (server
started again without repository secrets) on a **drill-only network** created and removed by the run, where every TCP
login needs a **per-run random SCRAM password** (`drill_pg_hba.conf`; never on a command line; `--keep` writes it to a
0600 file). Only the restore and replay containers join the repository network `DRILL_DOCKER_NETWORK`; it is set
explicitly for a repository that runs in Docker (lab, CI) and is **never guessed** — there is no default to
`storeplix_default`. Option **`--target-timeline <current|latest|N|0xN>`** (not with `--managed`) and `--set <label>`.
The script prints and exits with the result **the API stored** (A5: a missing mandatory check makes it failed). The
repository image's entrypoint is **tini** (`/sbin/tini -s --`), so a failed `archive-push` child is reaped and never
mistaken for a crashed server process.

### 8.2 `php artisan backups:verify-restore` (owner API)
`{--connection=pgsql_restore} {--target=} {--compare-connection=} {--json}`. Connection `pgsql_restore` in
`config/database.php` from `DB_RESTORE_HOST/PORT/DATABASE/USERNAME/PASSWORD` (never used by the app otherwise).
**Refuses** a restore connection that is production (S374, `App\Domain\Backups\Restore\RestoreConnection`; the same
guard protects `backups:export-tenant-rows`):
1. **Configuration** (`refusal()`): the default connection's name; anything whose settings — `url` parsed as Laravel
   does — resolve to the same driver + host + port + database as the default connection, with host aliases resolved
   (`localhost`, this machine's names, `127.0.0.1`, `::1`, `0.0.0.0` → local; names via DNS to their addresses); a
   malformed URL; a restore connection without host or database, or with several hosts or read/write splits.
2. **Live check** (`open()`, before anything is read, and **again after every reconnect**): the restore session takes a
   random transaction-level advisory lock and the default connection (or another role of the same endpoint:
   `--compare-connection`, `pgsql_admin`, `pgsql_owner`) looks for it in `pg_locks`; seen → refused. Nothing is written
   on either side. A restore target **still in recovery** (a replica, an unpromoted copy) is refused; a default
   connection that is a **standby with the same system identifier** is refused (locks do not reach a standby). When
   production is **unreachable** (DNS, refused, timeout, starting up — the normal drill, `DB_HOST=….invalid`) it goes
   on; when production **answers but cannot be checked** (wrong password, no `pg_hba` entry) it is refused. With
   `--compare-connection`, the copy must not be that source either (marker only; a replica is a fine source).
Residual risks (SECURITY S374): transaction poolers between the tool and either server are **not tested**; a Unix-socket
host is covered **only by the live check**; a route that **looks unreachable while production is up** (a firewall
dropping the probe, split DNS) lets the tool go on, so the drill VM must have no route to production.
Read-only (`SET default_transaction_read_only = on`, `statement_timeout` 60 s), except check 6 which runs in a rolled-back
transaction. Checks (each `{key, passed, detail}`; JSON on stdout; exit 1 on any fail):
1. `migrations_current` — `migrations` table equals the release's migration files ("2 migrations not applied").
2. `rls_enabled` — every `RlsTables::TENANT` table has `relrowsecurity` and `relforcerowsecurity`; app role has no
   UPDATE/DELETE on `audit_logs`.
3. `roles_present` — `storeplix_owner`, `storeplix_app`, `storeplix_admin` exist; app role not superuser / BYPASSRLS.
4. `row_counts_sane` — tenants, stores, users, products, orders, audit_logs > 0; with `--compare-connection`, each ≥
   99.5 % of production's `count(*) WHERE created_at <= target` ("orders 12% below source at target time").
5. `latest_row_before_target` — `max(created_at)` of orders and audit_logs ≤ target + 60 s; detail = lag.
6. `tenant_reads_isolated` — `SET ROLE storeplix_app`, tenant GUC = the first tenant: `orders` and `customers` show
   no row of another tenant; without GUC: zero rows.
7. `foreign_keys_valid` — no FK with `convalidated = false`.
8. `sequences_ahead` — every column-owned sequence `last_value ≥ max(column)` (e.g. `incident_number_seq`).
9. `extensions_present` — the extensions the migrations create (list in `config/backups.php`, API builder fills it from
   the migrations; VERIFY).
10. `media_references_resolve` — 20 newest `media` rows ≤ target exist on the media disk (`exists()` only); skipped
    (omitted) when the drill host has no storage credentials.
`api_boots` and `within_rto` are added by the script / API.

### 8.3 Scheduled + console (API) — `backups:prune` daily 04:05 UTC (`archive_check` runs > 90 d, status snapshots
> 7 d; full/differential/expire runs and drills kept); `backups:fake` (P9B-23).
### 8.4 Tenant rows (P9B-20, API) — `backups:export-tenant-rows {tenant} {--connection=pgsql_restore} {--tables=*}
{--target=} {--out=}`: refuses production (§8.2 guard); CSV per tenant table (`RlsTables::TENANT` order resolved by FK
dependencies), `manifest.json` (tenant, target, counts, release); files 0600 in a 0700 directory of the current user,
never overwritten. `backups:record-tenant-recovery {tenant} --incident=INC-n --operator=<staff email>
--reviewer=<staff email> --tables= --rows= --target= --reason=` (R9): **`--reviewer` is required**; operator and
reviewer must each be **active staff whose role holds `manage_incidents`** and **different user ids**; the incident
must exist; each table appears **at most once** in `--tables` (add up its rows); `--rows` one total or one count per
table. Writes one `audit_logs` row `backup.tenant_rows_restored` (tenant id = that tenant, **actor = the operator** as
platform user; meta: incident, tables, rows, total_rows, target_time, reason, **`reviewer_id`**) and a System incident
note that **names both** ("Operator: … Reviewer: …"), **in one transaction** on the platform connection (`pgsql_admin`
with RLS on), so both are saved or neither; marked `// cross-tenant: tenant recovery`.

## 9. Infrastructure (owner INFRA)
### 9.1 Compose `backups` profile (in `docker-compose.yml`): `backup-s3` (127.0.0.1:9000/9001), `backup-s3-init` (bucket
`storeplix-backups-dev`, versioning), `postgres-pitr` (built image, 127.0.0.1:5433, volume `pgdata_pitr`, initdb roles,
backup conf, env from `.env`), `backup-reporter` optional loop for `report-status.sh`. Reporter URL
`http://nginx:8001/api/v1/internal/backups`. `docker compose up` without the profile unchanged (CI compose config test).
### 9.2 Env (`infrastructure/docker/.env.example`): `BACKUP_REPORT_TOKEN`, `BACKUP_S3_*` dev values, `PGBACKREST_*`.
### 9.3 Nginx `metrics.conf`: `location = /api/v1/internal/backups/runs|drills|status` (`limit_except POST`,
`client_max_body_size 64k`, same allow list); everything else still 404. Public `api.conf` unchanged (404).
### 9.4 CI job `backup-restore` (`.github/workflows/ci.yml`, added to `ci-ok.needs`): build the image, start the S3 server
+ `postgres-pitr`, `stanza-create`, migrate as owner, seed, full backup, marker A, `pg_switch_wal` + wait archived,
record T, marker B, differential, restore to T into scratch, `backups:verify-restore --target=T --json` (all pass),
assert A present / B absent, total < 15 min, `report-run.sh` + drill report against `php artisan serve` (201 then 200
replay), shellcheck on `infrastructure/backup/*.sh`, `systemd-analyze verify` on the units, parity test.

## 10. Super-admin screens (owner ADMIN; Figma section `2157:11252`)
- **Card** on Integration health `2157:11253` (card `2157:12177`, row `2157:12176`; group subtitle `2157:11287` "9
  services · app, data, storage and backups"): from the overview's `backups` component (+ `backup` extras); whole card
  links to `/integration-health/backups`; states `2157:12447` (Operational `2157:12448`, Degraded `2157:12473`, Down
  `2157:12500`, No data `2157:12527`) with the note strip = `status_reason`.
- **Page** `/integration-health/backups` (lazy `src/health/backups/**`, `2158:11503`): breadcrumb `2158:11514`, header
  `2158:11519` (status pill, **Read the runbook** → `runbook_url`, new tab when absolute, else shown as a path),
  tiles `2158:11525` + `2158:11840`, read-only notice `2158:11884`, policy `2158:11887`, runs `2158:12145` +
  `2158:11571` (`admin.backups.runs`, Load more), drills `2158:12148` + `2158:12014` (RESULT last; duration amber when ≥
  `target_seconds`; row opens the drawer). Polled every 60 s while visible.
- **Drawer** `?drill=<id>` (deep-linkable) `2159:12259` / failed `2159:12908`: Drill `2159:12594`, Durations `2159:12661`,
  Checks `2159:12614`, Notes `2159:12720` (plain text), report box `2159:12637`, footer `2159:12651` Close only.
- **States** `2157:12365`: loading `2157:12369`, error `2157:12401`, no backups reported `2157:12410` (`configured`
  false), no drills `2157:12418`, stale banner `2157:12441`.
- `ComponentIcon` maps `backups` (ARCH added `DatabaseBackup` so super-admin type-checks; ADMIN may swap for the Figma
  icon). No action buttons anywhere. No mobile frames.

## 11. Runbooks — 9.6 (owner INFRA; `docs/deployment/`)
| File | Must contain |
|---|---|
| `README.md` | Index, who this is for, on-call quick start (first 5 minutes: Integration health → incident → ALERTS.md), topology diagram with ASSUMPTION (Q412) marks, where secrets live, escalation contacts placeholder (Q388) |
| `DEPLOY.md` | Release from tag: pre-checks (CI green, migrations backward compatible, fresh backup ≤ 26 h + WAL ok on the Backups page), pull images, `migrate --force --database=pgsql_owner` (one-off container), rolling restart web → workers → scheduler, smoke (`/health/ready`, storefront `/api/health`, §8 post-deploy list of RUNBOOK), watch 5xx/p95 for 15 min; exact commands for compose-on-VM |
| `ROLLBACK.md` | Decision table (bad release → previous image; bad migration → forward fix, never `migrate:rollback`; RLS → RUNBOOK §7.2; data corruption → BACKUP-RESTORE PITR); exact commands; how to confirm |
| `BACKUP-RESTORE.md` | First setup (§3.3), daily checks, **full PITR restore of production** (decision owner, maintenance page, stop writers, restore to a new data directory, `--type=time`, verify, switch, re-enable), **restore drill** step by step, **one tenant's rows** (§8.4, two people), Redis lost (P9B-18 list), object storage restore of a version, passphrase/credential rotation, managed-mode variant, timings from the last drill |
| `INCIDENT-RESPONSE.md` | Severities sev1–3 with examples, roles (incident lead, comms = support), super-admin incident workflow (open, post updates, resolve, cause), when to roll back vs fix forward, post-incident review template; links Phase 9d security playbook later |
| `ALERTS.md` | One anchored playbook per alert: the 7 from 9a (moved from RUNBOOK §13.4) + `backup_stale`, `wal_archive_stale`, `restore_drill_overdue`, `StoreplixBackupReportMissing`, `StoreplixScrapeDown`: meaning, check, do, escalate |
QA re-gate: BACKUP-RESTORE.md's drill and `--keep` steps follow §8.1 as built (replay without a TCP listener,
verification container on the drill-only network with the per-run SCRAM password, `--target-timeline`, explicit
`DRILL_DOCKER_NETWORK`); the record step passes `--reviewer` (§8.4). **Go-live blockers** (R5, product owner
2026-11-29): `compose.prod.yml`, release image publishing, a deploy workflow and a storefront Dockerfile do not exist and
are recorded in `docs/deployment/README.md` §7 (Q412).
RUNBOOK.md keeps its sections and gets a pointer line at §7 (→ ROLLBACK.md), §8 (→ DEPLOY.md), §13.4 (→ ALERTS.md),
a new §14 "Backups (Phase 9b)" with env + processes + pointers. The Prometheus `runbook` annotations point to ALERTS.md.

## 12. API surface, errors, env, data, ARCH types/client

### 12.1 Routes (openapi 1.29.0 binding)
| Method | Path | Auth | Notes |
|---|---|---|---|
| POST | `/internal/backups/runs` | bearer `BACKUP_REPORT_TOKEN`; internal listener | §4.2 (201/200) |
| POST | `/internal/backups/drills` | same | §4.3 (201/200) |
| POST | `/internal/backups/status` | same | §4.4 (202) |
| GET | `/admin/backups` | `view_system_health` | §7.1 |
| GET | `/admin/backups/runs` · `/admin/backups/drills` · `/admin/backups/drills/{drill}` | `view_system_health` | §7.2–§7.4 |
**Error codes**: none new — `unauthenticated` (401), `not_found` (404), `validation_failed` (422), `rate_limited` (429),
`forbidden`.

### 12.2 Environment (defaults)
| Var | Default | App |
|---|---|---|
| `BACKUPS_MONITORED` | `false` (production `true`) | API |
| `BACKUPS_MODE` | `pgbackrest` | API |
| `BACKUP_REPORT_TOKEN` | empty (endpoints 404) | API, backup host |
| `BACKUP_REPO_TYPE`, `BACKUP_REPO_BUCKET`, `BACKUP_REPO_REGION` | `s3`, empty, empty (display only) | API |
| `BACKUP_REPO_ENCRYPTED` | `true` | API (display) |
| `BACKUP_MEDIA_VERSIONING`, `BACKUP_MEDIA_NONCURRENT_DAYS`, `BACKUP_MEDIA_REPLICATED` | `true`, `30`, `false` | API (display) |
| `BACKUPS_RUNBOOK_URL` | `docs/deployment/BACKUP-RESTORE.md` | API |
| `OBSERVABILITY_ALERT_BACKUP_MAX_AGE_HOURS` / `_WAL_MAX_LAG_MINUTES` / `_DRILL_MAX_AGE_DAYS` | 26 / 10 / 35 | API |
| `DB_RESTORE_HOST`, `_PORT`, `_DATABASE`, `_USERNAME`, `_PASSWORD` | empty | API (drill only) |
| `PGBACKREST_STANZA`, `PGBACKREST_REPO1_S3_BUCKET`, `_ENDPOINT`, `_REGION`, `_KEY`, `_KEY_SECRET`, `_CIPHER_PASS`, `BACKUP_REPORT_URL`, `BACKUP_REPORTER_NAME` | dev values in `.env.example` | backup host (INFRA) |
Schedule strings, retention, targets and intervals are constants in `config/backups.php` (P9B-3 – P9B-5, P9B-17).
Production boot refusal: `BACKUP_REPORT_TOKEN` set and shorter than 32 characters; `backups:fake` data flag present.

### 12.3 Data (owner API; forward-only; migrations prefix **`2026_12_17_`**; platform tables, no RLS)
DATABASE-DESIGN §5.18 is the long form. All three in `RlsTables::PLATFORM`. App role: **SELECT, INSERT** on the three
tables + `USAGE` on `restore_drill_number_seq`; no UPDATE/DELETE (rows are immutable; prune runs on `pgsql_admin`).
`BackupsRlsTest` (group `rls`, Postgres) asserts the grants.
- **backup_runs** `[P]` (`000100`): id · run_id varchar(80) **U** · kind CHECK `IN ('full','differential','expire',
  'archive_check')` · status CHECK `IN ('succeeded','failed')` · label varchar(64) null · size_bytes bigint null · error
  varchar(200) null · reporter varchar(64) null · tool_version varchar(32) null · started_at · finished_at (CHECK ≥
  started_at) · duration_seconds int · created_at. IX(finished_at DESC, id DESC); IX(kind, finished_at DESC, id DESC);
  IX(status, finished_at DESC).
- **restore_drills** `[P]` (`000200`): id · run_id varchar(80) **U** · number bigint **U** (sequence
  `restore_drill_number_seq`) · started_at · finished_at · target_time · result CHECK `IN ('passed','failed')` · run_by
  varchar(80) null · host varchar(64) null · restored_from_label varchar(64) null · recovered_to null · restore_seconds /
  wal_replay_seconds / verify_seconds int null · total_seconds int · rto_seconds int · within_rto bool · checks jsonb
  (array of `{key, passed, detail}`) · checks_passed smallint · checks_total smallint · notes text null (CHECK ≤ 2,000) ·
  release varchar(64) null · created_at. IX(started_at DESC, id DESC); IX(result, started_at DESC).
- **backup_status_reports** `[P]` (`000300`): id · reported_at **U** · reporter varchar(64) null · earliest_recovery_at
  null · latest_recovery_at null · repo_size_bytes bigint · full_count int · differential_count int · wal_size_bytes
  bigint · encrypted bool · archiver jsonb null · created_at. IX(reported_at DESC). Kept 7 days.

### 12.4 ARCH: types and client (owner ARCH — **done in this change**)
openapi **1.29.0**. `packages/types`: `InternalComponentKey` + `backups`, `HEALTH_COMPONENTS` entry (last of Platform),
`HealthComponent.backup?` (`BackupCardExtras`), `AlertRuleKey` + three keys, `BACKUP_ALERT_RULE_KEYS`; backups block:
`BackupMode`, `BackupRunKind` + `BACKUP_RUN_KINDS` + labels, `BackupRunStatus`, `BackupRun`, `BackupRef`,
`BackupRunFilters`, `BackupRunListMeta`, `RestoreDrillResult`, `RestoreDrillCheckKey` + `RESTORE_DRILL_CHECK_KEYS` +
labels, `RestoreDrillCheck`, `RestoreDrillDurations`, `restoreDrillReference`, `RestoreDrillSummary`, `RestoreDrill`,
filters/meta, `BackupRecoveryWindow`, `WalArchiveState`, `BackupWalStatus`, `BackupRepository`, `BackupLastDrill`,
`BackupSummary`, `BackupPolicy`, `BackupOverview`, report inputs (`BackupRunReportInput`, `RestoreDrillReportInput`,
`BackupStatusReportInput`), `BACKUP_LIMITS` (+ `spanMaxSeconds`, re-gate), `MANDATORY_RESTORE_DRILL_CHECK_KEYS`,
`BACKUP_REPORT_TIME_PATTERN`, `BACKUP_REPORT_LINE_PATTERN` (re-gate), `BACKUP_RUN_ID_PATTERN`, `WAL_SEGMENT_PATTERN`, `BACKUP_AUDIT_ACTIONS`,
`formatBackupBytes`. `packages/api-client`: `admin.backups.{overview, runs, drills, drill}` (no write method),
`adminBackupRunQuery`, `adminRestoreDrillQuery`; tests `phase9b.test.ts` (+ `phase9a.test.ts` counts 9 internal / 10
rules). The internal report endpoints have no client method (shell reporters only). Super-admin `ICONS` gained
`backups` so it keeps type-checking.

## 13. File ownership

| Agent | Owns (create/edit) |
|---|---|
| **API** | `apps/api/**`: `app/Domain/Backups/**` (models, `BackupHealth`, presenters, report + admin controllers and requests, commands `backups:verify-restore`, `export-tenant-rows`, `record-tenant-recovery`, `prune`, `fake`), lines in `app/Domain/Observability/Health/{ComponentCatalog,CardMetrics}.php`, `Checks/InternalChecks.php`, `Alerts/AlertRules.php`, `Support/Observability/Metrics/*` (gauges), `config/{backups,observability,database}.php`, `routes/api.php` internal lines, `routes/admin-observability.php` lines, `routes/console.php` lines, migrations `2026_12_17_*`, `RlsTables::PLATFORM`, boot check, `.env.example`, Pest tests (incl. parity test update) |
| **ADMIN** | `apps/super-admin/**`: `src/health/backups/**`, card in `src/health/**`, `App.tsx` route, fixtures/tests |
| **INFRA** | `infrastructure/backup/**`, `infrastructure/docker/postgres-backup/**`, `infrastructure/nginx/conf.d/metrics.conf`, `infrastructure/observability/prometheus/rules/storeplix.rules.yml` (backup group), `docker-compose.yml` (`backups` profile), `infrastructure/docker/.env.example`, `.github/workflows/ci.yml` (`backup-restore` job, `ci-ok`), **`docs/deployment/**`** (all runbooks + RUNBOOK.md pointers/§14) |
| **ARCH** | `docs/**` except `docs/deployment/**`, TESTING.md, `docs/reviews/**` and FIGMA-INDEX; `packages/types/**`, `packages/api-client/**` (done) |
| **QA** | `tests/e2e/**` (`phase9b-*.spec.ts`), `docs/development/TESTING.md`, `docs/reviews/phase-9b-*.md` |
Shared-read: re-read `docker-compose.yml`, `ci.yml`, `routes/api.php`, `routes/console.php`, `config/observability.php`,
`ComponentCatalog.php`, `AlertRules.php` before each Edit.

### 13.1 Order of work
1. ARCH: types + client + openapi (done), this file, ADR 0032, docs.
2. API: migrations → report endpoints → `BackupHealth` + component + rules + gauges → admin reads → `backups:fake` →
   verify/export/record commands → prune. INFRA in parallel: image + conf + scripts + profile → nginx → CI job →
   Prometheus rules → runbooks. ADMIN after the overview endpoint (build against `backups:fake`).
3. QA gate incl. the runbook dry run.

## 14. Definition of done / acceptance

### 14.1 Tests
**API (Pest, group `backups` + `security`, `rls`)**: report endpoints — 404 with empty token, 401 wrong/missing, 422
per field (patterns, time bounds, negative size outside expire, duplicate check keys, total < parts, drill target after
start), 201 then 200 replay unchanged, concurrent replay (Postgres race test) → one row, status snapshot older ignored,
`error`/`notes` redacted (vector: AWS key, bearer, password URL), limiter; status matrix for every P9B-11 rule (incl.
stale, live vs snapshot WAL, managed mode, unknown); card metrics and `backup` extras; each new rule ok / firing /
no_data and an evaluator incident on `backups`; gauges present without tenant labels; admin routes × SA/BI/SU/RO +
merchant token + impersonation; list filters/cursor/total; drill detail 404s; DRILL-n sequence; `verify-restore`
against a Postgres fixture (each check pass + a forced fail; refuses the default connection); export-tenant-rows (only
that tenant's rows, FK order, refuses default connection); record-tenant-recovery audit row + incident note; prune;
`backups:fake` refused in production; boot refusal; RLS grants; **rules parity** incl. the backup group; S364–S377.
**ADMIN (Vitest)**: card states (4), page tiles per summary, policy, runs table + Load more, drills table (RESULT last,
amber duration), drawer passed/failed, `?drill=` deep link, five states, no action buttons, runbook link.
**INFRA (CI)**: `backup-restore` job green; shellcheck; compose config with and without the profile; promtool.
**QA (Playwright)** on `backups:fake --scenario=degraded` with `BACKUPS_MONITORED=true`: `phase9b-backups.spec.ts` (card
degraded → page → reasons, tiles, drill drawer failed variant, deep link; `--scenario=never` → no-backups state;
read_only staff sees the page and no buttons). Screenshots 1440 and 1024 px. **Runbook dry run** (9.6 AC): a person who
did not write them performs DEPLOY.md, ROLLBACK.md (previous image) and the BACKUP-RESTORE.md drill on the local
`backups` profile, timing each, and files `docs/reviews/phase-9b-runbook-dry-run.md`.

### 14.2 Security checklist (SECURITY T49, S364–S377; each has a test or CI check)
- **S364** report endpoints: bearer required, constant-time compare, empty token = 404, never on the public Nginx
  (`api.conf` 404 test + `metrics.conf` allow list), 64 KB body cap, limiter.
- **S365** `BACKUP_REPORT_TOKEN` ≥ 32 chars in production (boot refusal); never logged; rotation documented.
- **S366** report free text (`error`, `notes`, check `detail`) redacted, then truncated, stored and rendered as plain
  text (no `dangerouslySetInnerHTML`). Redacted shapes (S2, `BackupText`): URL credentials incl. an empty user
  (`redis://:pass@host`) and raw `@` or `/` in the password (up to the last `@` of the word); `--password x` style
  options; `key=value`, JSON (`"password": "x"`, escaped quotes) and `=>` secrets; a secret-named label followed by
  `Bearer`/`Basic`/`Digest`/`Token`/`ApiKey` (the scheme stays, the credential goes); AWS key ids; bare 40-char
  AWS-style secrets and runs of 64+ base64 characters that look random (hex and lower-case paths stay); then the shared
  `Redactor`. Control characters are removed first. When a secret's end is ambiguous more text goes. **Fails closed**:
  any regex error → the whole field is stored as `[redacted]`.
- **S367** idempotency: unique `run_id`, replay changes nothing, race-safe.
- **S368** no web action can start a backup, restore, drill or delete (route list scan: no non-GET under
  `/admin/backups`).
- **S369** admin reads need `view_system_health`; merchant token 401/403; impersonation session cannot reach them.
- **S370** policy/summary never contain endpoint URLs, keys, passphrase or DB credentials (response scan against the
  config secrets).
- **S371** platform tables: app role SELECT + INSERT only (no UPDATE/DELETE); immutable rows.
- **S372** repository: separate account, aes-256-cbc with passphrase from the secret manager, app account cannot
  delete (runbook check + `pgbackrest info` shows `cipher: aes-256-cbc` in the CI job).
- **S373** backup scripts: no secret on a command line or in a report/log (env only; CI grep of script output for the
  dev keys).
- **S374** `verify-restore` and `export-tenant-rows` refuse production by configuration **and** by the live check
  (§8.2: advisory-lock marker, rerun on reconnect, recovery / same-system-identifier standby refused, unreachable →
  continue, answers-but-uncheckable → refuse); every restore session is read-only (`default_transaction_read_only` as a
  connection option, kept across reconnects).
- **S375** tenant recovery: export limited to one tenant (private files, no overwrite); operator **and a different
  reviewer** (active staff, `manage_incidents`); audit row `backup.tenant_rows_restored` (actor = operator,
  `meta.reviewer_id`) + incident note naming both, in one platform-connection transaction; each table once;
  cross-tenant marker allowlisted in the arch test.
- **S376** `backups:fake` refused in production (command + boot check).
- **S377** gauges carry no tenant / host / bucket labels.

### 14.3 Acceptance criteria
1. With the `backups` profile, a full and a differential backup land encrypted in the bucket and WAL is archived within
   60 s of activity; the API shows each run. (QA measured 59.3 s with `archive_timeout=60`: no margin. PO 2026-11-29: lowered to **30 s**, Q415.)
2. `restore-drill.sh` restores to a chosen time, all twelve checks pass, the drill reports DRILL-n with stage durations,
   and total < 1 h for the production-sized database (first production drill recorded; locally/CI < 15 min).
3. Stopping archiving, aging a backup past 26 h or a drill past 35 days turns the `backups` card down/degraded, fires
   the rule, opens one incident and (profile on) Alertmanager mails.
4. Super admin shows the Backups card, page, runs, drills and drawer read-only for every staff role, per Figma.
5. One tenant's rows can be exported from a restored copy and the recovery is audited.
6. Following `docs/deployment/` only, the dry-run person deploys, rolls back and restores (QA report).
7. S364–S377 pass; `pnpm -r test`, `pnpm -r typecheck`, Pest (sqlite + Postgres + `api-rls`), Playwright `phase9b-*`,
   `backup-restore` and `observability-config` CI jobs green; `npx --yes @redocly/cli@1.25.11 lint docs/api/openapi.yaml`
   passes.

## 15. Figma notes for the PO
- Bucket name and region are shown in full (designer decision, Q404); keys, endpoint and passphrase never.
- The card's big value is the **PITR window** ("14 d"), not uptime; uptime is still computed but not shown on this card.
- A missing or failed monthly drill makes the platform status line **degraded** (P9B-10) — intended pressure.
- "No backups reported yet" appears until the backup host's first report; "stale" after 30 min without a report
  (the designer's 15-minute interval × 2 to avoid flapping).
- Drill durations: Figma shows restore, WAL replay, verification and total; provisioning time is inside total only.
- The drawer's "run by" is free text from the drill report (the person's name), not a staff account.

## 16. QA re-gate amendments (2026-11-29)
Code is the source of truth; each item is written into the section named. openapi stays **1.29.0** (same unmerged
change; the info text has a "1.29.0 QA re-gate" paragraph). `packages/types` / `packages/api-client` updated with it.

| QA id | Change | Where |
|---|---|---|
| A4 | RFC 3339 date-times, year 1970–9999; `finished_at − started_at` ≤ 604,800 s for runs and drills (422 on `started_at`); no control characters in `tool_version`, `restored_from_label`, `release` | §4.1; openapi report inputs (`pattern`); `BACKUP_REPORT_TIME_PATTERN`, `BACKUP_REPORT_LINE_PATTERN`, `BACKUP_LIMITS.spanMaxSeconds` |
| S7 | Integer fields must be JSON integers; numeric strings (and `5.0` / `5e0`) → 422 | §4.1; openapi input descriptions |
| A5 | `passed` drill without every mandatory check → stored `failed`, 201; counts = stored checks; log `backup.drill_incomplete` | §4.3, P9B-15; `MANDATORY_RESTORE_DRILL_CHECK_KEYS` = `RestoreDrill::MANDATORY_CHECKS` |
| R9 | `--reviewer` required, active staff with `manage_incidents`, different user from `--operator`; `meta.reviewer_id`; actor = operator; note names both; one `pgsql_admin` transaction; each table once | §8.4, S375; SECURITY §4; DATABASE-DESIGN §5.18 |
| A6 | `reported_at` / `stale`: runs + snapshots in `pgbackrest` mode; drills count too in `managed` | §5; openapi/types `BackupSummary.reported_at` |
| S8 | Overdue = > 35 × 86,400 s since the last passed drill; `drill_overdue_days` = whole days, set whenever the rule fires on that drill; `storeplix_backup_last_report_timestamp_seconds` absent in managed mode without snapshots | P9B-17, §6.1, §6.2; openapi/types |
| S374 | Same-database guard: URL parsing + host aliases, then the live advisory-lock check (rerun on reconnect; recovery target and same-identifier standby refused; unreachable → go on; answers but uncheckable → refuse); residual risks | §8.2, §14.2; SECURITY §4 |
| S2 / S366 | Redacted shapes listed; redaction fails closed | §14.2; SECURITY §4 |
| Drill script | Replay with repository secrets and no TCP listener; verification in a separate container, drill-only network, per-run SCRAM password, no repository secrets; `--target-timeline`; no default network; tini entrypoint | §8.1, §11 |
| R5 | `compose.prod.yml`, image publishing, deploy workflow, storefront Dockerfile = go-live blockers (`docs/deployment/README.md` §7) | §11; OPEN-QUESTIONS Q412 |
| — | New open rows: Q415 AC 1 margin, Q416 WAL `unknown` before the first archive, Q417 provider reconciliation policies (BACKUP-RESTORE §4.6) | OPEN-QUESTIONS; §5, §14.3 |
