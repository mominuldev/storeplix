# Roll back

Pick the row that matches what went wrong, then follow that section only. Topology and naming as in
[DEPLOY.md](DEPLOY.md) (**ASSUMPTION Q412**; not executable until the
[go-live blockers](README.md#7-go-live-blockers) are solved). Write every step into the incident timeline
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
First decide where the deploy stopped, from the last lines of `deploys.log` on app-1 and the **running** images. The
`RELEASE` file is only updated at the end of a deploy, so in the middle of one it still names the **good** tag:

| Last state | Do |
|---|---|
| `prepare`, or `migrate-FAILED`, and no container was restarted | [DEPLOY.md §3.1 Abort](DEPLOY.md#31-abort) |
| A container was restarted, with or without `released` | the steps below, on both VMs |
| The release already replaced an earlier **rolled-back** one, or `PREVIOUS` is not the tag you expect | stop: agree on the target tag with the incident lead |

On **each** app VM (app-1 first). This puts back the previous **tag and its environment**:
```bash
cd /opt/storeplix
docker compose -f compose.prod.yml images                # the running (bad) tag
PREV=$(cat PREVIOUS); tail -5 deploys.log; echo "rolling back to: $PREV"    # the tag before this deploy? else stop
```
Then paste this block as a whole. It runs in its own `bash -e`, so the first failing line stops it and nothing after
it runs; a missing `env-history/<PREV>.env` stops it before anything changes (P9B-QA-R21). Your SSH session stays open.
```bash
PREV="$PREV" bash -euo pipefail <<'EOF'
test -s "env-history/${PREV}.env" || { echo "STOP: env-history/${PREV}.env missing; nothing changed"; exit 1; }
sudo cp -p .env "env-history/bad-$(date -u +%Y%m%dT%H%M%SZ).env"
sudo cp -p "env-history/${PREV}.env" .env
grep -qx "STOREPLIX_TAG=${PREV}" .env || { echo "STOP: .env does not say STOREPLIX_TAG=${PREV}"; exit 1; }
docker compose -f compose.prod.yml pull
docker compose -f compose.prod.yml up -d --no-deps --wait api nginx storefront
docker compose -f compose.prod.yml up -d --no-deps $(docker compose -f compose.prod.yml config --services | grep '^queue') gotenberg
echo "$PREV" > RELEASE; echo "$(date -u +%FT%TZ) rollback tag=$PREV by=$USER" >> deploys.log
echo "rolled back to $PREV"
EOF
```
If it printed `STOP`, nothing after that line ran: fix the cause with the incident lead before trying again.
A secret that was rotated **during** this deploy: keep the new value (copy that line back into `.env` before the `up`).
Then the scheduler, as a **separate** command, on app-1 only (the first line refuses any other VM; the block runs in its
own `bash -e`, so a refusal does not close your SSH session, P9B-QA-R22):
```bash
bash -euo pipefail <<'EOF'
test "$(hostname -s)" = app-1 || { echo "NOT app-1: never start the scheduler here"; exit 1; }
cd /opt/storeplix && docker compose -f compose.prod.yml up -d --no-deps scheduler
EOF
ssh app-2 'cd /opt/storeplix && docker compose -f compose.prod.yml ps -q scheduler'      # prints nothing
```
**SPAs:** if this deploy also published new SPA builds, switch both back to the `previous-…` builds in `deploys.log`
(no command until hosting is decided, [DEPLOY.md §5](DEPLOY.md#5-rolling-restart)). An SPA that is newer than the API can
fail on its own.

Speed over grace here: no need to drain the load balancer.

**Confirm** (5 minutes):
1. `docker compose -f compose.prod.yml images` shows only the previous tag on both VMs;
   `curl -fsS http://127.0.0.1:8000/api/v1/health/ready | jq .data.status` → `"ready"`; the SPAs show the previous build;
   exactly one scheduler runs.
2. Grafana → 5xx rate back under 1 % within 5 minutes, p95 back to normal; Sentry events with the bad release tag stop.
3. [DEPLOY.md §6](DEPLOY.md#6-smoke-test-5-minutes) smoke test.
4. Post "rolled back to v1.41.0 at <time>" in the incident. Open a bug for the bad release with request ids.

If the previous image fails too → the cause is not the release (database, Redis, provider, config): ALERTS.md.

## 3. Bad migration
**Never run `migrate:rollback` in production.** Later migrations sit on top of earlier ones, `--step` undoes the wrong
ones, and `down()` methods drop tables with their data (RUNBOOK §7.2 explains the RLS case).

1. Is data damaged (rows deleted or overwritten by the migration)? → **yes**: PITR to just before its `migrate-start`
   line in `deploys.log` on app-1 ([BACKUP-RESTORE.md §4](BACKUP-RESTORE.md#4-full-pitr-restore-of-production)). The
   restored schema is the one **before** the migration, so the matching image is the tag **before** this deploy (`from=`
   in that line). It goes on the app VMs **before** the restored copy is verified and before any writer starts
   (BACKUP-RESTORE §4.1 steps 1 and 6). Not §2 after the restore, and never `migrate` on the restored copy: that would run
   the bad migration again. Stop here.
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
