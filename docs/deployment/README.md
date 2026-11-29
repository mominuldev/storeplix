# Operations runbooks (`docs/deployment/`)

For the engineer on call — including someone who did not build Store Plix. Every procedure here has exact commands,
what you should see, the decision points, and a time budget. If a step does not match reality, stop, ask in the
on-call channel, and fix the runbook afterwards (PR to this folder).

## 1. Index

| File | Use it when |
|---|---|
| **[ALERTS.md](ALERTS.md)** | An alert mail or an alert-opened incident arrived: one playbook per alert (meaning, check, do, escalate) |
| **[INCIDENT-RESPONSE.md](INCIDENT-RESPONSE.md)** | Running an incident: severities, roles, super-admin workflow, roll back vs fix forward, review template |
| **[DEPLOY.md](DEPLOY.md)** | Releasing a tag to production (45 min) |
| **[ROLLBACK.md](ROLLBACK.md)** | A release, migration, RLS or config change went wrong (decision table) |
| **[BACKUP-RESTORE.md](BACKUP-RESTORE.md)** | Backups setup and daily check, **full PITR restore (< 1 h)**, monthly restore drill, one merchant's rows, Redis or media lost |
| [RUNBOOK.md](RUNBOOK.md) | Reference by phase: processes, env vars, DB roles/RLS, scheduler, Cloudflare, billing, super admin, observability (§13), backups (§14) |

## 2. On-call quick start (first 5 minutes)

1. **Open super admin → Integration health** (`https://admin.<platform domain>/integration-health`). Read the status
   line: which component is down or degraded, and the reason under it. "Health data is stale" → the scheduler is down
   ([ALERTS.md `scheduler_heartbeat`](ALERTS.md#scheduler_heartbeat)).
2. **Open the incident** (Integration health → Incidents; an alert opens one by itself). Set yourself as **Owner**,
   check the severity ([INCIDENT-RESPONSE.md §1](INCIDENT-RESPONSE.md#1-severities)), post a first update: "Looking
   into it".
3. **Open the alert's playbook**: [ALERTS.md](ALERTS.md) → the section named like the incident's rule
   (`api_5xx_rate`, `wal_archive_stale`, …). Do the *Check* steps in order.
4. **Was there a deploy in the last hour?** If the problem started with it → [ROLLBACK.md §2](ROLLBACK.md#2-bad-release-previous-image)
   first, debug after.
5. **Escalate early** (sev1: if not clearly improving in 15 minutes) — [§6](#6-escalation-contacts). Tell support what
   to say to merchants.

Never, under stress or otherwise: `docker compose down -v`, `FLUSHALL`, `migrate:rollback` or `migrate:fresh` in
production, deleting files from `pg_wal`, restoring over the live database volume.

## 3. Topology

**ASSUMPTION (Q412, open — default in effect; ties to Q390).** Docker Compose on VMs in one region (Singapore or
nearest, Q409), private network between them. Every runbook marks steps that depend on this. If production differs,
update this section first, then the runbooks.

```
                      Internet ── Cloudflare (DNS, CDN, SSL for SaaS) ── Load balancer (public :443)
                                                                          │            │
            ┌─────────────────────────────────────────────────────────────┴──┐   ┌─────┴──────────────────────┐
            │ app-1  /opt/storeplix/compose.prod.yml                          │   │ app-2  (same, no scheduler) │
            │ nginx :8000 public · :8001 internal (metrics + backup reports)  │   │                             │
            │ api (php-fpm) · queue-* workers · gotenberg · storefront        │   │                             │
            │ scheduler (exactly ONE in the fleet)                            │   │                             │
            └───────────────┬────────────────────────────────▲──────────────┘   └──────────────▲──────────────┘
                            │ 5432 / 6379 (private)          │ :8001 reports (private)          │
            ┌───────────────▼────────────────────────────────┴──────────────┐   ┌───────────────┴──────────────┐
            │ db-1  Postgres 16 + pgBackRest (postgres-backup image), Redis   │   │ monitoring  (Q390)           │
            │ systemd timers: full Sun / diff Mon–Sat 02:00 Dhaka, check :17, │   │ Prometheus, Alertmanager,    │
            │ status every 15 min → reports to app :8001                      │   │ Grafana, Loki (observability │
            └───────────────┬─────────────────────────────────────────────┘   │ profile), scrapes :8001      │
                            │ WAL + backups, encrypted (aes-256-cbc)           └──────────────────────────────┘
            ┌───────────────▼────────────────────────────────┐   ┌──────────────────────────────────────────┐
            │ Backup bucket — SEPARATE cloud account (Q409)   │   │ drill VM (on demand, monthly, §5 drill)   │
            │ versioning on, noncurrent 30 d, no app delete   │◄──│ restores to scratch, reads with RO key    │
            └─────────────────────────────────────────────────┘   └──────────────────────────────────────────┘
            Media bucket (app account): versioning, noncurrent 30 d, replication to the backup account if supported
```

Assumptions the commands rely on (ASSUMPTION Q412):
- App VMs `app-1`, `app-2`; DB VM `db-1`; everything under `/opt/storeplix` with `compose.prod.yml` and `.env`
  (`STOREPLIX_TAG` = release tag; `PGDATA_VOLUME` = the DB data volume name on db-1); `RELEASE` file = running tag.
- Images from GHCR tagged with the release tag (ADR 0010). The `migrate` service = API image with owner credentials.
- The database container uses the postgres-backup image, superuser `postgres`, env file `/etc/storeplix/backup.env`.
- `:8001` on app VMs is reachable only from db-1, the drill VM and the monitoring VM; never on the load balancer.
- Staff reach Grafana over VPN or `ssh -L 3011:127.0.0.1:3011 monitoring`.

## 4. Where secrets live
No secret is in this repository, in a ticket, in chat, or in a log. Every `<…>` placeholder comes from the **secret
manager** (path `storeplix/<env>/<name>`). Defaults in `docker-compose.yml` and `infrastructure/docker/.env.example` are
DEV-ONLY and public.

| Secret | Secret manager name | Lives on | Rotation |
|---|---|---|---|
| App env (APP_KEY, DB passwords per role, provider keys, `INTEGRATION_CREDENTIALS_KEY`, `METRICS_TOKEN`, `BACKUP_REPORT_TOKEN`) | `storeplix/<env>/app/*` | app VMs `/opt/storeplix/.env` (0600) | RUNBOOK §4, §13.5, BACKUP-RESTORE §10 |
| DB superuser `postgres` password | `storeplix/<env>/db/postgres` | db-1 only | — |
| pgBackRest repository key (rw) + key secret | `storeplix/<env>/backup/repo-rw` | db-1 `/etc/storeplix/backup.env` (0600) | BACKUP-RESTORE §10 |
| Repository read-only key (drills) | `storeplix/<env>/backup/repo-ro` | drill VM `/etc/storeplix/drill.env`, only during a drill | BACKUP-RESTORE §10 |
| **pgBackRest cipher passphrase** | `storeplix/<env>/backup/cipher-pass` + **sealed offline copy, two named people (Q413)** | db-1 `backup.env`, drill VM during a drill | cannot change for existing backups (BACKUP-RESTORE §10) |
| Backup account break-glass login | offline, two named people (Q413) | — | yearly |
| Grafana admin, SMTP for Alertmanager | `storeplix/<env>/monitoring/*` | monitoring VM | RUNBOOK §13 |

## 5. Daily routine (on-call, 5 minutes)
1. Integration health: everything operational; no open incident without an owner.
2. Backups page: [BACKUP-RESTORE.md §3](BACKUP-RESTORE.md#3-daily-check-2-minutes).
3. Grafana → API & queues: nothing trending toward a threshold (5xx, p95, queue ages, Redis memory, DB CPU).

Monthly: the restore drill ([BACKUP-RESTORE.md §5](BACKUP-RESTORE.md#5-monthly-restore-drill)); the
`restore_drill_overdue` incident is the reminder (Q411).

## 6. Escalation contacts
**Q388 (open): fill in before go-live.** Keep phone numbers in the on-call tool / password manager, not here.

| Role | Who | How | When |
|---|---|---|---|
| On-call engineer (this week) | _rota_ | alert mail / `OBSERVABILITY_ONCALL_EMAILS` | first responder |
| Platform lead | _name_ | phone | sev1 not improving in 15 min; any production restore; repository unreachable; passphrase questions |
| Support lead (comms) | _name_ | phone / chat | every sev1/sev2: merchant wording |
| Backup-account owners (escrow, Q413) | _two names_ | phone | lost passphrase / backup account access |
| Cloud provider support | _account id_ | provider console | VM, network or bucket outage |
