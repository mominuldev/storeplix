# Deploy a release

Release from a git tag to production. **Budget: 45 minutes** including 15 minutes of watching. Two people for
production: one deploys, one watches the dashboards and keeps the timeline.

> **Not executable yet: go-live blockers.** This repository has no `compose.prod.yml`, no storefront image, no job that
> builds or publishes release images, and **no deploy workflow**. Nothing deploys by itself: not to staging, not to
> production (ADR 0010 describes the plan, not something that exists). This page is the procedure for when those
> decisions are made. The list: [README.md §7](README.md#7-go-live-blockers).

Written for the default topology (**ASSUMPTION Q412**, [README.md §3](README.md#3-topology)): `app-1` and `app-2`
behind the load balancer each run `/opt/storeplix/compose.prod.yml` (web `api` + `nginx`, queue workers, `gotenberg`,
`storefront`); **only `app-1` ever starts `scheduler`**; images come from a registry, tagged with the release tag; the
tag in use is `STOREPLIX_TAG` in `/opt/storeplix/.env`; the `migrate` service in `compose.prod.yml` is the API image with
the **owner** DB credentials (RUNBOOK §2.4) and runs only on demand. Staging, when it exists, uses the same steps.

`/opt/storeplix/deploys.log` on **app-1** is the record that ROLLBACK and a point-in-time restore depend on. Nobody can
choose the image for a restore without it, so write each line when the step happens, not afterwards.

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
5. Write down for the timeline: current tag, new tag, the current build of each SPA, time (UTC), who. The current tag
   comes from three places that must agree on both VMs: `cat RELEASE`, `STOREPLIX_TAG` in `.env`, and the running images
   (`docker compose -f compose.prod.yml images`). They differ → an earlier deploy was not finished: stop.

## 3. Prepare and pull images (5 minutes, no impact)
On **each** app VM. The old tag and the old environment are saved **before** anything changes. After the `sed`, any
`up -d` would already start the new release, so either carry on to §5 or abort with [§3.1](#31-abort):
```bash
ssh app-1                      # then app-2
cd /opt/storeplix
NEW_TAG=v1.42.0                # the release
PREV_TAG=$(sed -n 's/^STOREPLIX_TAG=//p' .env); echo "previous: $PREV_TAG, RELEASE file: $(cat RELEASE)"   # the same tag twice, else stop
sudo install -d -m 0700 env-history
sudo cp -p .env "env-history/${PREV_TAG}.env"          # the environment that belongs to the previous release (secrets: 0700 directory)
echo "$PREV_TAG" > PREVIOUS
echo "$(date -u +%FT%TZ) prepare from=$PREV_TAG to=$NEW_TAG by=$USER" >> deploys.log
sudo sed -i "s/^STOREPLIX_TAG=.*/STOREPLIX_TAG=${NEW_TAG}/" .env
docker compose -f compose.prod.yml config --images | sort -u     # every app image has the new tag
docker compose -f compose.prod.yml pull                          # needs the registry login (ASSUMPTION Q412)
```
A release that adds or changes env vars: edit `.env` now, on both VMs. Nothing restarts yet.

### 3.1 Abort
**Before §4**, or after a failed §4 whose migration rolled back, put the old tag **and** environment back on **both**
VMs. The running containers were never touched, so nothing restarts:
```bash
cd /opt/storeplix && PREV_TAG=$(cat PREVIOUS)
sudo cp -p "env-history/${PREV_TAG}.env" .env && grep '^STOREPLIX_TAG=' .env        # the previous tag
echo "$(date -u +%FT%TZ) abort to=$PREV_TAG by=$USER" >> deploys.log
docker compose -f compose.prod.yml images                                           # still the previous tag
```
**After a migration was applied**, the same commands are correct (the previous release works on the new schema, §2 step
2), but the schema stays: write it down. **After a container was restarted** (§5) it is a rollback:
[ROLLBACK.md §2](ROLLBACK.md#2-bad-release-previous-image).

## 4. Migrate (one-off, as the schema owner)
On **app-1 only**. `migrate-start` is the latest safe target time for a restore, so log it first:
```bash
NEW_TAG=$(sed -n 's/^STOREPLIX_TAG=//p' .env); PREV_TAG=$(cat PREVIOUS)
sleep 2; echo "$(date -u +%FT%TZ) migrate-start tag=$NEW_TAG from=$PREV_TAG" | tee -a deploys.log; sleep 2
docker compose -f compose.prod.yml run --rm migrate php artisan migrate --force --database=pgsql_owner \
  && echo "$(date -u +%FT%TZ) migrate-done tag=$NEW_TAG" | tee -a deploys.log \
  || echo "$(date -u +%FT%TZ) migrate-FAILED tag=$NEW_TAG" | tee -a deploys.log
```
Expected: a list of `… DONE` lines, or `Nothing to migrate.`, then `migrate-done` (logged in both cases). Copy both times
into the timeline. **Decision point:** `migrate-FAILED` → stop. Do not restart anything; the old release still runs on
the old (or partly migrated) schema. See what was applied
(`docker compose -f compose.prod.yml run --rm migrate php artisan migrate:status --database=pgsql_owner | tail -5`):
- the failed migration rolled back, so the database has only whole migrations → [§3.1 Abort](#31-abort); fix forward
  with a new release;
- data damage, or a half-applied migration → [ROLLBACK.md §3](ROLLBACK.md#3-bad-migration) (never `migrate:rollback`).
After success, `migrate:status` shows every migration as `Ran`.

## 5. Rolling restart
Order: **web → workers → scheduler → SPAs**, one VM at a time.
```bash
# app-1: take it out of the load balancer (LB console / API, ASSUMPTION Q412), wait 30 s for requests to drain
docker compose -f compose.prod.yml up -d --no-deps --wait api nginx storefront       # --wait: until healthy, else it fails
docker compose -f compose.prod.yml ps api nginx storefront
curl -fsS http://127.0.0.1:8000/api/v1/health/ready | jq -e '.data.status == "ready"'    # true (the body, not only the 200)
# put app-1 back into the load balancer; then the same commands on app-2
```
Then the workers on both VMs (jobs in flight finish or are retried):
```bash
docker compose -f compose.prod.yml up -d --no-deps -t 330 $(docker compose -f compose.prod.yml config --services | grep '^queue') gotenberg
```
Then the scheduler, on **app-1 and nowhere else**. Two schedulers in the fleet send things twice. The first line stops
the block on any other VM. It runs in its own `bash -e`, so a refusal does not close your SSH session:
```bash
bash -euo pipefail <<'EOF'
test "$(hostname -s)" = app-1 || { echo "NOT app-1: never start the scheduler here"; exit 1; }
docker compose -f compose.prod.yml up -d --no-deps scheduler
docker compose -f compose.prod.yml exec scheduler php artisan schedule:list | sed -n 1,5p    # not head: under pipefail it fails the block (P9B-QA-R23)
EOF
ssh app-2 'cd /opt/storeplix && docker compose -f compose.prod.yml ps -q scheduler'      # prints nothing
```
**SPAs** (merchant dashboard, super admin): static files, not containers. They must work with the API that is now
running, so publish them **after** the API. Where they are hosted, and how a build is published and switched, is **not
decided** (Q412: Cloudflare or Nginx), and no job builds them for release; until then there is no command to give here.
Whatever is chosen must keep the previous build so that it can be switched back (ROLLBACK §2), and the builds must be
recorded:
```bash
echo "$(date -u +%FT%TZ) spa merchant=<build id> admin=<build id> previous-merchant=<id> previous-admin=<id>" >> deploys.log    # app-1
```
Finally, on both VMs: `echo <new tag> > RELEASE`, and
`echo "$(date -u +%FT%TZ) released tag=<new tag>" >> deploys.log`.

## 6. Smoke test (5 minutes)
1. `curl -fsS https://<api host>/api/v1/health` → 200 (through the LB), and on each VM
   `curl -fsS http://127.0.0.1:8000/api/v1/health/ready | jq .data.status` → `"ready"`.
2. Storefront: `curl -fsS https://<a live store host>/api/health` → 200; open the store's home page in a browser.
3. Merchant dashboard (the build id of §5 in the page source): sign in with the smoke merchant, open Orders. Then super
   admin, the same way.
4. Super admin → Integration health: nothing down; "Health data" fresh (scheduler running).
5. The RUNBOOK §8 post-deploy list: logs free of `RlsMisconfiguredException`, `storefront.client_ip_missing`, fake-flag
   refusals; `schedule:list` complete; queue depth near zero; one label renders (Gotenberg).

Any failure → [ROLLBACK.md §2](ROLLBACK.md#2-bad-release-previous-image) now, investigate after.

## 7. Watch for 15 minutes
Grafana → *Store Plix · API & queues*: **5xx rate** stays < 1 % (alert `api_5xx_rate`), **p95** stays < 500 ms, queue
ages stay < 5 min; Sentry: no new issue with the new release tag. At the end, post "v1.42.0 deployed, healthy" with the
times. If 5xx or p95 rise and stay up for 5 minutes → roll back ([ROLLBACK.md §2](ROLLBACK.md#2-bad-release-previous-image)).

## 8. Notes
- A release that changes env vars: change them in the secret manager source **and** in `/opt/storeplix/.env` on both VMs
  in §3, after the copy in `env-history/`. `up -d` picks them up in §5. Keep `env-history/` files for the last 14 days'
  releases (the restore window needs them); a secret that was rotated since must not be put back from one of them.
- A release that changes `postgres` or the backup image: that is a DB VM change, done separately in a quiet window
  ([BACKUP-RESTORE.md §2.4](BACKUP-RESTORE.md#24-database-container-with-archiving)); never in the same deploy.
- SPAs: §5. They have no deploy or rollback command until hosting is decided.
