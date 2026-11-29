# Roll back

Pick the row that matches what went wrong, then follow that section only. Topology and naming as in
[DEPLOY.md](DEPLOY.md) (**ASSUMPTION Q412**). Write every step into the incident timeline
([INCIDENT-RESPONSE.md](INCIDENT-RESPONSE.md)).

| What went wrong | Do | Never | Time |
|---|---|---|---|
| New release errors / slow, **schema is fine** | [§2 previous image](#2-bad-release-previous-image) | — | 10 min |
| A migration broke something, **data intact** | [§3 forward fix](#3-bad-migration) (+ §2 if the old code still works on the new schema) | `migrate:rollback` in production | 30–60 min |
| RLS blocks legitimate reads (rows "disappear" for merchants) | RUNBOOK [§7.2](RUNBOOK.md#72-rls-back-to-app-level-isolation-only), Option A first | drop policies by hand | 10 min |
| **Data deleted or corrupted** for many merchants | [BACKUP-RESTORE.md §4 PITR](BACKUP-RESTORE.md#4-full-pitr-restore-of-production) | restore over the live volume | < 1 h |
| Data lost for **one** merchant | [BACKUP-RESTORE.md §6](BACKUP-RESTORE.md#6-one-merchants-rows-two-people) | whole-database restore | 1–2 h |
| Payments / couriers / documents misbehave | RUNBOOK §7.3, §7.4 | switch `*_FAKE` on | — |
| A config/env change broke it | put the previous value back, `up -d` (§2 step 3) | — | 5 min |

## 1. Decide quickly
Roll back first, debug later, when **all** of these hold: the problem started with the deploy, it affects merchants or
shoppers now, and the fix is not a one-line config change. The incident lead decides; nobody needs to be asked for
permission to roll back a release.

## 2. Bad release: previous image
Migrations are forward-only and backward compatible (DEPLOY.md §2.2), so the previous release runs on the new schema.
On **each** app VM (app-1 first):
```bash
cd /opt/storeplix
cat RELEASE                                              # the bad tag, e.g. v1.42.0
PREV=v1.41.0                                             # from the deploy timeline / GitHub releases
sed -i "s/^STOREPLIX_TAG=.*/STOREPLIX_TAG=${PREV}/" .env
docker compose -f compose.prod.yml pull
docker compose -f compose.prod.yml up -d --no-deps api nginx storefront
docker compose -f compose.prod.yml up -d --no-deps $(docker compose -f compose.prod.yml config --services | grep '^queue') gotenberg
docker compose -f compose.prod.yml up -d --no-deps scheduler   # app-1 only
echo "$PREV" > RELEASE
```
Speed over grace here: no need to drain the load balancer.

**Confirm** (5 minutes):
1. `docker compose -f compose.prod.yml images | grep "$PREV"` on both VMs; `curl -fsS http://127.0.0.1:8000/api/v1/health/ready`.
2. Grafana → 5xx rate back under 1 % within 5 minutes, p95 back to normal; Sentry events with the bad release tag stop.
3. [DEPLOY.md §6](DEPLOY.md#6-smoke-test-5-minutes) smoke test.
4. Post "rolled back to v1.41.0 at <time>" in the incident. Open a bug for the bad release with request ids.

If the previous image fails too → the cause is not the release (database, Redis, provider, config): ALERTS.md.

## 3. Bad migration
**Never run `migrate:rollback` in production.** Later migrations sit on top of earlier ones, `--step` undoes the wrong
ones, and `down()` methods drop tables with their data (RUNBOOK §7.2 explains the RLS case).

1. Is data damaged (rows deleted or overwritten by the migration)? → **yes**: PITR to just before the migration
   started ([BACKUP-RESTORE.md §4](BACKUP-RESTORE.md#4-full-pitr-restore-of-production); the migration start time is in
   the deploy timeline). Stop here.
2. Data intact, the **old** release works on the new schema → §2 now (merchants are fine again), then fix forward.
3. Data intact, neither release works → **forward fix**: a new migration that repairs the schema (re-add the column,
   drop the bad constraint, add the missing index `CONCURRENTLY` in a separate migration), through a normal PR with
   review and CI, then [DEPLOY.md](DEPLOY.md). For an emergency the reviewer may approve within the incident; CI must
   still pass.
4. Confirm: `php artisan migrate:status --database=pgsql_owner` (via the `migrate` service) shows the fix `Ran`; the
   symptom is gone; RUNBOOK §2.5 verification queries clean.

## 4. After any rollback
- Keep the bad release tag out of production until the fix is merged (note it in the release).
- Post-incident review within 2 working days ([INCIDENT-RESPONSE.md §6](INCIDENT-RESPONSE.md#6-post-incident-review)).
