# Deploy a release

Release from a git tag to production (staging is the same with the staging hosts; `main` deploys to staging
automatically per ADR 0010). **Budget: 45 minutes** including 15 minutes of watching. Two people for production: one
deploys, one watches the dashboards and keeps the timeline.

Written for the default topology (**ASSUMPTION Q412**, [README.md §3](README.md#3-topology)): `app-1` and `app-2`
behind the load balancer each run `/opt/storeplix/compose.prod.yml` (web `api` + `nginx`, queue workers, `gotenberg`,
`storefront`); **only `app-1` runs `scheduler`**; images come from GHCR tagged with the release tag; the tag in use is
`STOREPLIX_TAG` in `/opt/storeplix/.env`; the `migrate` service in `compose.prod.yml` is the API image with the
**owner** DB credentials (RUNBOOK §2.4) and runs only on demand.

If anything below does not match what you see, stop and ask in the on-call channel before continuing.

## 1. When not to deploy
- An open **sev1/sev2** incident (Integration health → Incidents) unless this release is the fix.
- Friday after 16:00 or the evening before a sale event, unless it is a fix.
- The pre-checks in §2 fail.

## 2. Pre-checks (10 minutes)
1. **CI green** on the tag's commit: GitHub → Actions → CI → `ci-ok` passed (it covers every job, incl.
   `backup-restore` when backups changed).
2. **Migrations backward compatible**: the running release must work on the new schema (rolling restart runs old and
   new code side by side). In the PR list for this release, every migration was reviewed for: no column/table drop or
   rename used by the previous release, new columns nullable or defaulted, no long table rewrite. Unsure → ask the PR
   author; a breaking change needs a two-release plan, not this runbook.
3. **Fresh backup**: super admin → Integration health → **Backups**: status *Operational*, *Last base backup* < 26 h,
   *WAL archive lag* < 10 min. If not: fix it first ([ALERTS.md](ALERTS.md#backup_stale)), or take a backup now on the
   DB VM: `docker compose -f /opt/storeplix/compose.prod.yml exec -T -u postgres postgres run-backup.sh differential`.
   A bad migration is undone by PITR ([BACKUP-RESTORE.md §4](BACKUP-RESTORE.md#4-full-pitr-restore-of-production)),
   which needs a good backup.
4. **Health**: Integration health shows no component down; Grafana → API & queues: 5xx < 0.5 %, queues near zero.
5. Write down for the timeline: current tag (`cat /opt/storeplix/RELEASE` on app-1), new tag, time (UTC), who.

## 3. Pull images (5 minutes, no impact)
On **each** app VM:
```bash
ssh app-1                      # then app-2
cd /opt/storeplix
cat RELEASE                    # e.g. v1.41.0 — the previous tag, needed for a rollback
sed -i 's/^STOREPLIX_TAG=.*/STOREPLIX_TAG=v1.42.0/' .env
docker compose -f compose.prod.yml pull
docker compose -f compose.prod.yml images | grep v1.42.0      # every app image shows the new tag
```
Nothing restarts yet.

## 4. Migrate (one-off, as the schema owner)
On **app-1 only**:
```bash
docker compose -f compose.prod.yml run --rm migrate php artisan migrate --force --database=pgsql_owner
```
Expected: a list of `… DONE` lines, or `Nothing to migrate.` **Decision point:** an error → stop. Do not restart
anything; the old release still runs on the old (or partly migrated) schema. Read the error:
- a migration failed half-way inside its transaction → the database is unchanged; fix forward with a new release;
- data damage → [ROLLBACK.md §3](ROLLBACK.md#3-bad-migration) (never `migrate:rollback`).
Check: `docker compose -f compose.prod.yml run --rm migrate php artisan migrate:status --database=pgsql_owner | tail -5`
→ every migration `Ran`.

## 5. Rolling restart
Order: **web → workers → scheduler**, one VM at a time.
```bash
# app-1: take it out of the load balancer (LB console / API, ASSUMPTION Q412), wait 30 s for requests to drain
docker compose -f compose.prod.yml up -d --no-deps api nginx storefront
docker compose -f compose.prod.yml ps api nginx storefront          # all "running (healthy)"
curl -fsS http://127.0.0.1:8000/api/v1/health/ready | jq .data.status    # "ready"
# put app-1 back into the load balancer; repeat the same three commands on app-2
```
Then the workers on both VMs (jobs in flight finish or are retried):
```bash
docker compose -f compose.prod.yml up -d --no-deps $(docker compose -f compose.prod.yml config --services | grep '^queue') gotenberg
```
Then the scheduler on **app-1 only** (exactly one in the fleet):
```bash
docker compose -f compose.prod.yml up -d --no-deps scheduler
docker compose -f compose.prod.yml exec scheduler php artisan schedule:list | head -5
echo v1.42.0 > RELEASE          # on both VMs
```

## 6. Smoke test (5 minutes)
1. `curl -fsS https://<api host>/api/v1/health` → 200 (through the LB), and on each VM
   `curl -fsS http://127.0.0.1:8000/api/v1/health/ready` → `"status":"ready"`.
2. Storefront: `curl -fsS https://<a live store host>/api/health` → 200; open the store's home page in a browser.
3. Merchant dashboard: sign in with the staging/smoke merchant, open Orders.
4. Super admin → Integration health: nothing down; "Health data" fresh (scheduler running).
5. The RUNBOOK §8 post-deploy list: logs free of `RlsMisconfiguredException`, `storefront.client_ip_missing`, fake-flag
   refusals; `schedule:list` complete; queue depth near zero; one label renders (Gotenberg).

Any failure → [ROLLBACK.md §2](ROLLBACK.md#2-bad-release-previous-image) now, investigate after.

## 7. Watch for 15 minutes
Grafana → *Store Plix · API & queues*: **5xx rate** stays < 1 % (alert `api_5xx_rate`), **p95** stays < 500 ms, queue
ages stay < 5 min; Sentry: no new issue with the new release tag. At the end, post "v1.42.0 deployed, healthy" with the
times. If 5xx or p95 rise and stay up for 5 minutes → roll back ([ROLLBACK.md §2](ROLLBACK.md#2-bad-release-previous-image)).

## 8. Notes
- A release that changes env vars: update `/opt/storeplix/.env` (or the secret manager source) on both VMs **before**
  §5; `up -d` picks them up.
- A release that changes `postgres` or the backup image: that is a DB VM change, done separately in a quiet window
  ([BACKUP-RESTORE.md §2.4](BACKUP-RESTORE.md#24-database-container-with-archiving)); never in the same deploy.
- SPAs (merchant, super admin) are static assets: they deploy with the release's asset upload and roll back the same way.
