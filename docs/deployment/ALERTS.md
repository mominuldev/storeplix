# Alert playbooks

One section per alert. The section name is the **rule key** in super admin (Integration health → Alert rules, incident
"Rule") and the anchor in the Prometheus `runbook` annotation (`docs/deployment/ALERTS.md#<key>`). Two alerts exist only
in Prometheus: `StoreplixScrapeDown` and `StoreplixBackupReportMissing`.

Read [README.md](README.md) first if you have never been on call. Severity meanings and the incident workflow are in
[INCIDENT-RESPONSE.md](INCIDENT-RESPONSE.md).

**How alerts reach you.** Two paths, one set of thresholds:

- **In-app**: `alerts:evaluate` runs every minute on the scheduler. A firing rule **opens an incident** in super admin
  (Incidents) and mails on-call. It never resolves an incident: a person does.
- **Prometheus**: when the `observability` profile runs (monitoring VM), Prometheus → Alertmanager **mails** (sev1/sev2
  also call the webhook; sev3 is mail only). Grouped by rule and component, first mail after 30 s, repeated every 4 h.

Thresholds live in `apps/api/config/observability.php` and
`infrastructure/observability/prometheus/rules/storeplix.rules.yml` and must stay equal (Pest parity test). Change both
in one PR, never only one.

**Every playbook below has the same shape:** what it means → check (commands, what you should see) → do → escalate.
Commands assume the default topology (ASSUMPTION Q412, see [README.md §3](README.md#3-topology)): SSH to the VM named,
then `cd /opt/storeplix`. **Never run them on a development machine**, and never without `-f compose.prod.yml`: the same
command would then act on your own containers and data. To practise the backup commands, use only the isolated lab
([BACKUP-RESTORE.md §9](BACKUP-RESTORE.md#9-local-lab-backups-profile)).

| Key | Severity | Component | Threshold | In-app | Prometheus |
|---|---|---|---|---|---|
| [`api_5xx_rate`](#api_5xx_rate) | sev1 | api | 5xx > 1 % of ≥ 100 requests over 5 min | yes | `StoreplixApi5xxRate` |
| [`api_p95_latency`](#api_p95_latency) | sev3 | api | p95 > 500 ms over 10 min, ≥ 100 requests | yes | `StoreplixApiP95Latency` |
| [`queue_wait`](#queue_wait) | sev2 | queue:<name> | oldest ready job > 300 s | yes | `StoreplixQueueWait` |
| [`db_cpu`](#db_cpu) | sev2 | postgres | DB host CPU > 80 % over 10 min | yes | `StoreplixDbCpu` |
| [`redis_memory`](#redis_memory) | sev2 | redis | used > 85 % of maxmemory (else system) | yes | `StoreplixRedisMemory` |
| [`scheduler_heartbeat`](#scheduler_heartbeat) | sev2 | scheduler | no heartbeat > 180 s | yes | `StoreplixSchedulerHeartbeat` |
| [`provider_down`](#provider_down) | sev2 | provider | 3 failed 15-min windows | yes | `StoreplixProviderDown` |
| [`backup_stale`](#backup_stale) | sev2 | backups | newest successful full/differential > 26 h | yes | `StoreplixBackupStale` |
| [`wal_archive_stale`](#wal_archive_stale) | sev2 | backups | WAL failing, off, or last archived > 10 min | yes | `StoreplixWalArchiveStale` |
| [`restore_drill_overdue`](#restore_drill_overdue) | sev3 | backups | no passed drill for 35 days | yes | `StoreplixRestoreDrillOverdue` |
| [`audit_chain_broken`](#audit_chain_broken) | sev1 | postgres | last finished audit chain verification failed | yes | `StoreplixAuditChainBroken` |
| [`audit_seal_stale`](#audit_seal_stale) | sev2 | scheduler | oldest unsealed audit row > 15 min (900 s) | yes | `StoreplixAuditSealStale` |
| [`StoreplixBackupReportMissing`](#storeplixbackupreportmissing) | sev3 | backups | no backup host report for 1 h | — | yes |
| [`StoreplixScrapeDown`](#storeplixscrapedown) | sev2 | any target | target unreachable for 2 min | — | yes |

---

## api_5xx_rate

**sev1.** More than 1 % of at least 100 API requests over 5 minutes returned 5xx (`StoreplixApi5xxRate`). Merchants and
shoppers are seeing errors now.

**Check** (≤ 5 min)
1. Super admin → Integration health: is **PostgreSQL** or **Redis** down? If yes, that is the cause; go to that
   component (`db_cpu`, `redis_memory`, or the database host itself).
2. Was there a deploy in the last hour? (`#deploys` channel / `cat /opt/storeplix/RELEASE` on an app VM.)
3. Grafana → *Store Plix · API & queues* → *5xx rate* and *p95 by route*: one route or all?
4. Grafana → *Store Plix · Logs*, `service=api`, level `error`; Sentry → newest issue. Take one `request_id` and
   follow it.

**Do**
- Deploy in the last hour and errors started with it → **roll back** ([ROLLBACK.md §2](ROLLBACK.md#2-bad-release-previous-image)).
  Do not debug first; roll back, then debug.
- Database or Redis outage → fix that first; the 5xx follow.
- One provider route failing (checkout through one gateway) → see [`provider_down`](#provider_down).
- Post an update on the incident every 30 min ([INCIDENT-RESPONSE.md §4](INCIDENT-RESPONSE.md#4-running-an-incident)).

**Escalate**: not improving 15 minutes after a rollback, or no deploy and no obvious cause → page the platform lead.

## api_p95_latency

**sev3.** API p95 latency above 500 ms over 10 minutes with at least 100 requests (`StoreplixApiP95Latency`). Mail only.

**Check**
1. *p95 by route*: one route or all?
2. Postgres CPU and connections (Infrastructure dashboard, [`db_cpu`](#db_cpu)). Long queries, on the DB VM:
   ```bash
   docker compose -f compose.prod.yml exec postgres psql -U postgres -d storeplix -c \
     "select pid, now() - query_start as age, state, left(query, 120) from pg_stat_activity
      where state <> 'idle' order by age desc limit 20;"
   ```
3. Heavy scheduled work at the same time (`analytics:aggregate` at :20, CSV imports on `queue-bulk`).

**Do**: cancel a runaway query (`select pg_cancel_backend(<pid>);`), move the job off-peak, add a web replica. One
slow route → open a bug with the route name and three request ids.

**Escalate**: p95 > 2 s for 30 min → treat as sev2 and page the platform lead.

## queue_wait

**sev2.** The oldest ready job on one queue has waited more than 300 s (`StoreplixQueueWait`, label `queue`).

**Check**
1. Which queue? (incident component `queue:<name>`.) The worker for it is `queue-<name>` (compose header lists the
   mapping; `default,media` → `queue`).
2. On an app VM: `docker compose -f compose.prod.yml ps queue-<name>` → expect `running`.
3. Logs `service=queue-<name>` for `job.failed`; Integration health → failed jobs 24 h.
4. Is the provider behind that queue down (`sms`, `webhooks-out`, `tracking`)? → [`provider_down`](#provider_down).

**Do**: restart the worker (`docker compose -f compose.prod.yml restart queue-<name>`); add a replica for a backlog;
for a provider outage let the queue drain after recovery. **Never flush a queue key in Redis.**

**Escalate**: backlog still growing 15 min after a restart.

## db_cpu

**sev2.** CPU of the database host above 80 % averaged over 10 minutes (`StoreplixDbCpu`, node-exporter `job="node-db"`).
On managed Postgres this rule never fires and shows **No data**; use the provider console.

**Check**: Infrastructure → *CPU busy %*; the long-query SQL in [`api_p95_latency`](#api_p95_latency); connections by
state; is a **backup** running? (`pgbackrest` processes on the DB VM: `ps aux | grep '[p]gbackrest'`; full backups
start Sunday 02:00 Asia/Dhaka and use `process-max=2`.)

**Do**: cancel the offender. A backup at 02:00 Dhaka is expected load; never kill a running backup to save CPU unless
the site is down (it would only be retried the next night and `backup_stale` fires after 26 h). Steady load → plan the
read replica (9.5) or a bigger instance.

**Escalate**: CPU > 95 % with 5xx → sev1, page the platform lead.

## redis_memory

**sev2.** Redis used memory above 85 % of `maxmemory` (else of system memory) (`StoreplixRedisMemory`).

**Check**: `docker compose -f compose.prod.yml exec redis redis-cli info memory`; `redis-cli --bigkeys`; Infrastructure
→ *Keys by database* (db 2 = observability windows, TTL 2 h; db 0/1 = cache, sessions, queues). A queue backlog
([`queue_wait`](#queue_wait)) grows memory too.

**Do**: drain the backlog; raise `maxmemory` or the instance size. **Never `FLUSHALL`**: it drops queues and sessions.
Production runs `maxmemory-policy noeviction` (queues must never be evicted), so at 100 % writes fail: act before that.

**Escalate**: > 95 % → page the platform lead. Redis lost entirely → [BACKUP-RESTORE.md §7](BACKUP-RESTORE.md#7-redis-lost).

## scheduler_heartbeat

**sev2.** No scheduler heartbeat for more than 180 s (`StoreplixSchedulerHeartbeat`). Integration health shows "Health
data is stale" at the same time. Nothing scheduled is running: payment holds don't expire, domains aren't checked,
**health and alert evaluation stop** (so other in-app alerts can't fire).

**Check**: `docker compose -f compose.prod.yml ps scheduler` (exactly one in the whole fleet); logs `service=scheduler`;
Redis reachable (`onOneServer` locks live there).

**Do**: `docker compose -f compose.prod.yml restart scheduler`. Missed minutes are recorded by the evaluator. Then check
that `payments:expire`, `domains:check` and billing caught up (`php artisan schedule:list` in the scheduler container).

**Escalate**: will not stay up → page the platform lead.

## provider_down

**sev2.** A provider (courier, gateway, SMS, Cloudflare, AI) had ≥ 50 % errors/timeouts in each of the last 3 windows
with ≥ 3 calls (`StoreplixProviderDown`, label `component`).

**Check**: Integration health card for that provider (p95, error rate, merchants connected); Providers dashboard; the
provider's status page. Several providers down at once → our egress or DNS, not theirs (`curl -sI https://example.com`
from an app VM).

**Do**: nothing on our side fixes a provider outage. Keep the incident updated, tell support (they answer merchants),
watch for recovery. If only platform credentials fail (platform SMS, Cloudflare, Anthropic) → check those secrets and
quotas in the secret manager.

**Escalate**: > 2 h for a payment gateway → platform lead decides on a merchant notice.

## backup_stale

**sev2.** The newest **successful** full or differential pgBackRest backup is older than 26 h — or none exists although
the backup host has reported (`StoreplixBackupStale`; in-app value e.g. "Last successful base backup 31 h ago (threshold
26 h)"). Point-in-time recovery still works from the last good backup plus WAL, but every hour without a base backup
makes a restore longer, and if WAL is also broken the recovery window is shrinking.

**Check** (on the DB VM; `x` = run as postgres inside the database container)
```bash
x() { docker compose -f /opt/storeplix/compose.prod.yml exec -T -u postgres postgres "$@"; }
x pgbackrest --stanza=storeplix info            # expect "status: ok" and the newest full/diff label with today's date
systemctl list-timers 'storeplix-backup-*'      # full (Sun) / differential (Mon..Sat) last + next run
journalctl -u storeplix-backup-differential.service -n 80 --no-pager   # or -full on Sunday
```
1. Super admin → Integration health → **Backups** → *Runs*: the newest base-backup row. Failed → its error column
   (`ERROR: [nnn]`).
2. No row at all for last night → the timer did not run (VM was off, timer disabled) or the report did not arrive (see
   [`StoreplixBackupReportMissing`](#storeplixbackupreportmissing); `x ls /var/spool/storeplix-backup` shows spooled
   reports).
3. Common errors (pgBackRest 2.60): `[049]: unable to connect to …` / `unable to get address for …` repository
   unreachable (network, DNS, endpoint); `[039]: HTTP request failed with 403 (Forbidden)` the key was rejected, `404 (Not
   Found)` wrong bucket (check the bucket in the backup account); `[032]: … 'repo1-cipher-pass' must have a value` the
   passphrase is empty in `backup.env`; `[082]` WAL not archived in time → [`wal_archive_stale`](#wal_archive_stale); `[050]` lock
   held → another pgBackRest process is still running (`ps aux | grep '[p]gbackrest'`); disk full on the DB VM.

**Do**: fix the cause, then take a backup now (a differential is enough unless no full exists):
```bash
x run-backup.sh differential     # 5–30 min; prints "report to /runs: HTTP 201" at the end
x pgbackrest --stanza=storeplix info
```
The card turns operational at the next `health:check` (≤ 1 min). Resolve the incident with the cause.

**Escalate**: two nights in a row, or the repository is unreachable → page the platform lead (and check the backup
account for an access or billing problem, Q409).

## wal_archive_stale

**sev2 — treat as urgent.** WAL archiving is failing, is off, or the last segment was archived more than 10 minutes ago
(`StoreplixWalArchiveStale`). While this lasts **nothing after the last archived segment is recoverable** (RPO grows
every minute), and unarchived WAL piles up in `pg_wal` until the **DB disk fills and Postgres stops**.

**Check** (DB VM)
```bash
x() { docker compose -f /opt/storeplix/compose.prod.yml exec -T -u postgres postgres "$@"; }
x psql -X -c "select archived_count, last_archived_wal, last_archived_time, failed_count, last_failed_wal,
              last_failed_time, current_setting('archive_mode') as mode from pg_stat_archiver"
x pgbackrest --stanza=storeplix check             # pushes one segment and waits for it: the real test
x sh -c 'tail -n 50 /var/log/pgbackrest/storeplix-archive-push-async.log'
df -h /var/lib/docker                             # pg_wal grows while archiving fails
```
- `mode = off` → someone changed `postgresql.backup.conf` or removed the `include_if_exists` line; restore it and
  restart Postgres in a maintenance window (archive_mode needs a restart).
- The database restarts whenever a push fails (`docker logs` shows `terminating any other active server processes`) →
  Postgres is PID 1: someone overrode the image's entrypoint. `x cat /proc/1/comm` must print `tini`; remove the
  override and restart in a maintenance window.
- A restored database that has not been accepted yet has `mode = off` **on purpose**
  ([BACKUP-RESTORE.md §4](BACKUP-RESTORE.md#4-full-pitr-restore-of-production)): do not "fix" it.
- `last_failed_time` newer than `last_archived_time` → archive-push is failing: the async log shows the error
  (repository credentials, network, bucket, cipher passphrase).
- No failures but `last_archived_time` old → no WAL switch: is `archive_timeout = 30` set (`x psql -Atc "show
  archive_timeout"`)? Is the database idle and `health:check` not writing (scheduler down → [`scheduler_heartbeat`](#scheduler_heartbeat))?

**Do**: fix the cause; `x pgbackrest --stanza=storeplix check` must print `check command end: completed successfully`.
Then take a differential backup (`x run-backup.sh differential`) so the next restore does not need the gap. If `pg_wal`
is near full and the repository cannot be fixed within the hour: page the platform lead **before** touching
`archive_command` — never delete files from `pg_wal` by hand.

**Escalate**: immediately if `df` shows < 15 % free on the DB volume, or archiving is not fixed within 30 minutes.

## restore_drill_overdue

**sev3.** No **passed** restore drill in the last 35 days (`StoreplixRestoreDrillOverdue`; or no drill yet). Backups we
have not restored are a guess. The sidebar shows "1 degraded" until a drill passes — intended.

**Check**: super admin → Integration health → Backups → *Restore drills*: newest drill and its result. A recent
**failed** drill → open it (drawer) and read the failed checks and notes.

**Do**: run the monthly drill now: [BACKUP-RESTORE.md §5](BACKUP-RESTORE.md#5-monthly-restore-drill) (about 1 hour of
attention). Default owner: the platform engineer on call this week (Q411).

**Escalate**: a drill **fails** twice → sev2: our backups may not restore. Page the platform lead.

## audit_chain_broken

**sev1, security.** The newest finished audit chain verification (`VER-n`) found a break: a sealed `audit_logs` row
changed, a row is missing, or a chain no longer matches its checkpoint or daily anchor
(`StoreplixAuditChainBroken`, gauge `storeplix_audit_chain_last_verify_ok == 0`; component `postgres`). Treat it as
**possible tampering** until proven otherwise. The audit log shows the red "Chain broken" banner with **Show entry**.

**Do**: follow [SECURITY-INCIDENT.md §3](SECURITY-INCIDENT.md#3-audit-chain-broken-audit_chain_broken) — first 15
minutes, evidence, `audit:verify-chain --scope=full`, anchor comparison. **Never "repair" the chain** (no re-seal, no
UPDATE, no restore over production).

**Escalate**: page the platform lead at once (sev1); they decide on breach handling (SECURITY-INCIDENT §5).

## audit_seal_stale

**sev2.** The oldest audit row that is not yet chained is older than 15 min (`StoreplixAuditSealStale`, gauge
`storeplix_audit_oldest_unsealed_seconds > 900`; component `scheduler`). New audit rows are still **written** (nothing
is lost), but they are not hash-chained, so tampering with them would go unnoticed until sealing catches up.

**Do**: [SECURITY-INCIDENT.md §3a](SECURITY-INCIDENT.md#3a-audit-sealing-stale-audit_seal_stale). Usually the
scheduler is down (then `scheduler_heartbeat` fires too) or `AUDIT_CHAIN_ENABLED=false` was left on.

**Escalate**: not sealing again within 1 h, or `audit:seal` reports a database error → platform lead.

## StoreplixBackupReportMissing

**sev3, Prometheus only.** The API has not received any report from the backup host for more than 1 h (the in-app card
shows "No report from the backup host" after 30 min). Backups may be fine; we just cannot see them.

**Check** (DB VM)
```bash
systemctl list-timers 'storeplix-backup-status*'                       # expect a run in the last 15 min
journalctl -u storeplix-backup-status.service -n 30 --no-pager           # look for "report to /status: HTTP …"
docker compose -f /opt/storeplix/compose.prod.yml exec -T -u postgres postgres ls -l /var/spool/storeplix-backup
```
- `HTTP 404` → `BACKUP_REPORT_TOKEN` is empty on the API, or the URL is not the internal listener `:8001`.
- `HTTP 401` → the tokens differ between `/etc/storeplix/backup.env` and the API env (rotate: [BACKUP-RESTORE.md §10](BACKUP-RESTORE.md#10-rotating-credentials-and-the-passphrase)).
- `API unreachable` → firewall: the DB VM must reach each app VM's private IP on `:8001`.
- `no status snapshot sent: repository status …` → the API is fine, but the **repository** can't be read (or the stanza
  is missing). The script sends nothing then, because it would claim 0 backups. Go to [`wal_archive_stale`](#wal_archive_stale):
  archiving is probably failing too.
- `HTTP 2xx, but not the API's answer` → `BACKUP_REPORT_URL` reaches something else (a proxy, an error page). The report
  is kept in the spool; fix the URL.
- Timer not running → `systemctl enable --now storeplix-backup-status.timer`.

**Do**: fix; the next run flushes the spool (oldest first) and the card catches up.

**Escalate**: > 24 h → page the platform lead (we cannot prove backups exist).

## StoreplixScrapeDown

**sev2, Prometheus only.** A scrape target has been unreachable for 2 min (label `job`).

**Check**
- `job="storeplix-api"`: from the monitoring VM,
  ```bash
  docker compose --profile observability exec prometheus sh -c \
    'wget -qSO- --header "Authorization: Bearer $(cat /prometheus/metrics_token)" http://<app-vm>:8001/api/v1/internal/metrics | head'
  ```
  404 = `METRICS_TOKEN` empty on the API; 401 = tokens differ (RUNBOOK §13.5); 429 = scraped too often; connection
  refused = nginx or the internal listener, or the firewall. While it is down the API-based alerts are inhibited.
- Exporter, Loki or Alloy job: `docker compose --profile observability ps`, restart the container.

**Do**: fix and watch Prometheus → Status → Targets turn UP.

**Escalate**: the whole monitoring VM is down → RUNBOOK §13.9; the in-app path keeps working meanwhile.
