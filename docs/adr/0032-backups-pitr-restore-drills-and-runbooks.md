# ADR 0032 — Backups: pgBackRest PITR, reported runs, monthly timed restore drills and task runbooks

Status: Accepted (Phase 9b; PO standing instruction — defaults Q393–Q408 accepted 2026-11-29; Q409 bucket provider,
Q410 managed vs self-run Postgres, Q411 drill owner, Q412 production topology and Q413 passphrase escrow open, defaults
in effect) · Date: 2026-11-29 · Binding detail: PHASE-9B-CONTRACT §1 (P9B-1 – P9B-23), §3–§12, §14.2 (S364–S377)
Builds on: ADR 0010 (containers on VMs, deploy and rollback), 0012 (RLS, database roles), 0031 (health model, alert
evaluator, incidents, internal listener). Amends ADR 0010's "managed Postgres where available" (default now self-run,
Q410).

## Context
Roadmap 9.2 requires point-in-time recovery with a documented restore under one hour; 9.6 requires runbooks an on-call
engineer can deploy and roll back from. Until now DATABASE-DESIGN promised "PITR, daily base backup, 14 days, monthly
drill" (SECURITY said quarterly) but nothing was built or measured, and RUNBOOK.md had grown phase by phase into a
reference rather than procedures. Backups fail silently: the dangerous case is not the missing tool but the archive
that stopped three weeks ago, or the restore nobody tried. The team is small, hosting is Docker Compose on VMs in or
near Singapore, and not every candidate provider offers managed Postgres with PITR.

## Decision
1. **Self-run PostgreSQL 16 with pgBackRest** (pinned): continuous WAL archiving (`archive_timeout` 60 s, async push →
   RPO ≤ 5 min), full backup Sundays and differential the other days at 02:00 Asia/Dhaka, hourly `pgbackrest check`,
   time-based retention giving a 14-day PITR window. The repository is an S3-compatible bucket in a **separate cloud
   account** with pgBackRest `aes-256-cbc` encryption (passphrase in the secret manager plus offline escrow) and bucket
   versioning. Managed Postgres with provider PITR remains a documented mode; only drills are reported there.
2. **The backup host reports into the API** — each run, each drill and a 15-minute status snapshot — over three
   machine endpoints served only on the internal Nginx listener, behind `BACKUP_REPORT_TOKEN`, idempotent by the
   reporter's run id, into three immutable platform tables. Free text is truncated and redacted.
3. **Backups are a health component.** A ninth internal component `backups` (shown when monitored) derives its status
   from those rows plus the live `pg_stat_archiver`: down when the newest base backup is older than 26 h or WAL
   archiving fails/lags > 10 min; degraded when reports are stale (> 30 min), the last attempt failed or the monthly
   drill is overdue (> 35 days). Three alert rules (`backup_stale`, `wal_archive_stale`, `restore_drill_overdue`) join
   9a's evaluator and Prometheus mirror, so a silent failure opens an incident and pages.
4. **Restore drills are timed, checked and monthly.** A script restores to a chosen time into a scratch Postgres, boots
   the release against it and runs `backups:verify-restore` (twelve checks: migrations, forced RLS, roles, row counts,
   no rows after the target, tenant isolation as the app role, FKs, sequences, extensions, media, API boots, under the
   RTO). The measured wall-clock total is the RTO evidence for 9.2.
5. **Nothing destructive is reachable from the web.** Staff read backups, runs and drills in the super admin with
   `view_system_health`; backups, restores and drills run only from the shell following the runbook. Recovering one
   merchant's rows is an export from a restored copy, a reviewed two-person import and an audited record — never a
   whole-database rollback.
6. **Redis is not backed up** (AOF everysec only); Postgres is the system of record and the runbook lists what a lost
   Redis costs and how scheduled sweeps recover. **Object storage** relies on bucket versioning (30 days) and replication
   to the backup account.
7. **Runbooks are task files** in `docs/deployment/` (README/quick start, DEPLOY, ROLLBACK, BACKUP-RESTORE,
   INCIDENT-RESPONSE, ALERTS with one playbook per alert), written for the compose-on-VM topology with assumptions marked;
   RUNBOOK.md stays the per-phase reference. A person who did not write them must complete a dry run before 9b closes.
8. A compose `backups` profile and a CI job reproduce backup → PITR restore → verify end to end with an S3-compatible
   server, so the scripts cannot rot unnoticed.

## Consequences
+ Any minute of the last 14 days is recoverable, and a monthly drill proves it with a number.
+ Backup failures surface in the same health/incident/paging path as outages, even with the monitoring stack down.
+ No new application dependency; one OS package and one image.
− The DB host runs an extra tool and timers; the passphrase and the backup account become critical secrets.
− A drill takes an engineer about an hour a month; the sidebar shows "degraded" until it is done.
− Redis contents (queued jobs, sessions) are lost with the instance by design.
− Self-run Postgres is more operations than a managed service (Q410 may reverse this).

## Alternatives
- **WAL-G / Barman**: comparable; pgBackRest chosen for built-in encryption, parallelism, time-based retention and
  `check`. Barman needs a separate server; WAL-G's retention and verification story is thinner.
- **Nightly `pg_dump` only**: no PITR, restore time grows with data, RPO 24 h — rejected (kept as a possible long-term
  archive, Q414).
- **Managed Postgres PITR only**: simplest, but not available at every candidate provider and gives no reporting hook;
  kept as `BACKUPS_MODE=managed`.
- **Alertmanager only (no reporting into the API)**: would leave the super admin blind and depend on the monitoring
  stack; the in-app path matches ADR 0031.
- **Restore buttons in the super admin**: convenient, but a restore is an operations decision with downtime and two
  people; a web action is an attack surface — rejected permanently.
