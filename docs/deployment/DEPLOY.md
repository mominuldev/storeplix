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

## 9. Security headers and CSP (Phase 9d)
PHASE-9D-CONTRACT §2, P9D-4, P9D-7; switches and emergencies: [SECURITY-INCIDENT.md §9](SECURITY-INCIDENT.md#9-csp-rollout-and-emergencies-p9d-4).

**One env file per environment** (`/opt/storeplix/.env`) carries the names below for the API, the storefront and the SPA
nginx, so the modes the API reports (Security page) are the ones served:

| Name | Production default | Read by |
|---|---|---|
| `CSP_MODE_STOREFRONT` | `report-only` until the 14-day clean window, then `enforce` (PO, Change log) | storefront, API (reports) |
| `CSP_MODE_MERCHANT`, `CSP_MODE_ADMIN` | `enforce` (CI `csp-spa` proves it) | SPA nginx, API (reports) |
| `CSP_REPORT_SAMPLE_RATE` | `0.1` | storefront |
| `HSTS_ENABLED` | `true` on staging/production behind HTTPS, `false` elsewhere | storefront, API, SPA nginx |
| `PLATFORM_DOMAIN` | e.g. `storeplix.com` (platform hosts get HSTS 1 y + includeSubDomains; custom domains 90 d) | storefront, API |
| `SPA_MEDIA_ORIGINS`, `SPA_SENTRY_ORIGINS`, `SPA_BILLING_FORM_ORIGINS` | media CDN origin; origin of the SPA Sentry DSNs; empty | SPA nginx (`img-src`, `connect-src`, `form-action`) |
| `SPA_API_FASTCGI` | `api:9000` | SPA nginx (`/api`, `/sanctum/csrf-cookie` same-origin) |
| `PENTEST_TOOLS_ENABLED` | `false` (staging only `true` during a pentest) | API |
| `GITHUB_AUDIT_TOKEN`, `GITHUB_AUDIT_REPOSITORY` | fine-grained token, `actions:read` on this repo only; `owner/repo` | API (scheduler) |
| `AUDIT_CHAIN_ENABLED` | `true` (9d-B) | API |

**SPA hosts (Nginx option of Q412).** Serve the built `dist` of each SPA with the official `nginx` image and:
`infrastructure/nginx/nginx.conf` → `/etc/nginx/nginx.conf`, `conf.d/security-headers.conf` →
`/etc/nginx/conf.d/security-headers.conf`, `snippets/` → `/etc/nginx/snippets/`, `production/templates/` →
`/etc/nginx/templates/` (rendered into `conf.d` at start; every variable of the table above that it names must be **set**,
empty is fine), an empty file over `/etc/nginx/conf.d/default.conf`, the builds at `/usr/share/storeplix/merchant-dashboard`
and `/usr/share/storeplix/super-admin`. It listens on `:8080` behind the TLS terminator. Check after a change:
```bash
curl -sI -H 'Host: app.<platform domain>' http://127.0.0.1:8080/ | grep -iE 'content-security|strict-transport|permissions-policy|x-frame'
```
If another host is chosen (Cloudflare Pages), it must send exactly the headers CI `security-headers` asserts for the
production SPA; the CSP then has no env switch and changes by deploy.

**Storefront** (set by Next's `proxy.ts`, not nginx; policy and per-provider tracking hosts live in
`apps/storefront/lib/csp.ts`): `report-only` sends `Content-Security-Policy-Report-Only: <full policy>` **plus** an enforced
`Content-Security-Policy` carrying only `frame-ancestors …` and `script-src-attr 'nonce-…'` (blocks inline event-handler
attributes; lets Next find the nonce); `enforce` sends one full `Content-Security-Policy`. `upgrade-insecure-requests` is
left out in report-only and on `*.localhost`. HSTS needs `HSTS_ENABLED=true` **and** `TRUSTED_PROXY=true` (only then does
`X-Forwarded-Proto` from our nginx count). nginx's `storefront.conf` adds no security header (it only hides
`X-Powered-By`), so there is never a second copy.

**API / storefront hosts:** `conf.d/api.conf`, `spa.conf` (local only) and `storefront.conf` need
`conf.d/security-headers.conf` mounted with them (the whole `conf.d` directory, as in `docker-compose.yml`). nginx adds the
shared headers only when the upstream sent none, and hides `X-Powered-By`; the API image runs with `expose_php=Off`.

## 10. Hash-chained audit log and Security page (Phase 9d-B)
PHASE-9D-CONTRACT §4, P9D-15 – P9D-24; incidents: [SECURITY-INCIDENT.md §3, §3a, §10](SECURITY-INCIDENT.md#3-audit-chain-broken-audit_chain_broken).

**No new process.** The one `scheduler` (app-1 only, `schedule:work`, §5) runs the new entries of
`apps/api/routes/console.php`, all `onOneServer`:

| Command | When | Notes |
|---|---|---|
| `audit:seal` | every minute | chains new `audit_logs` rows (≤ 60 s per run); alert `audit_seal_stale` after 15 min behind |
| `audit:anchor` | daily 00:15 UTC | checkpoints + one anchor → `audit_chain_anchors`, Loki line `audit.chain_anchor`, private disk `platform/audit-anchors/{date}.json` |
| `audit:verify-chain --scope=incremental` / `--scope=full` | nightly 03:00 Asia/Dhaka / Fridays 03:00 Asia/Dhaka | staff can also start one (queued on `platform`); alert `audit_chain_broken` when the last finished one failed |
| `security:pull-dependency-audit` | hourly | outbound HTTPS to `api.github.com` + GitHub's artifact download host; no-op while `GITHUB_AUDIT_TOKEN` is empty |

After the deploy that ships the `2026_12_20_*` migrations: `docker compose -f compose.prod.yml exec scheduler php artisan
schedule:list | grep -E 'audit:|security:'` lists the four; within 2 minutes the audit log shows new rows as *sealed*.
Rows written before the migration stay **legacy** (unchained, by design, Q441).

**Env** (one env file, §9): `AUDIT_CHAIN_ENABLED=true` (false only in an emergency, decided by the platform lead,
SECURITY-INCIDENT §3); `GITHUB_AUDIT_TOKEN` + `GITHUB_AUDIT_REPOSITORY` (SECURITY-INCIDENT §10). Egress from app-1 must
allow `api.github.com:443` and the artifact host GitHub redirects to (the API pins the allowed hosts; nothing else).

**Private bucket for anchors.** In production `PRIVATE_DISK` is the shared private S3-compatible bucket (RUNBOOK §4). The
anchors live under `platform/audit-anchors/` in it and are only worth something if they can't be silently overwritten:
- turn on **bucket versioning** (S3 `PutBucketVersioning Status=Enabled`, or the provider's equivalent) before 9d-B goes
  live, and keep non-current versions of `platform/audit-anchors/` for at least **400 days** (lifecycle rule scoped to
  that prefix; other prefixes keep their own rules — exports and documents are pruned by the app);
- the app's bucket credentials need `PutObject`/`GetObject` on the prefix, but **no** `DeleteObjectVersion` /
  `PutLifecycleConfiguration` / `PutBucketVersioning`; those stay with the platform admin account;
- object lock / WORM and external notarisation are out of scope (Q442); if the provider offers object lock in
  governance mode for that prefix, it is a cheap later hardening — record it in OPEN-QUESTIONS rather than enabling it
  ad hoc.
Locally (`PRIVATE_DISK=local`) the files land in `apps/api/storage/app/private/platform/audit-anchors/` (no versioning;
fine for development).

**Grants (checked by CI `api-rls`).** After the migration the guard trigger `audit_logs_guard` is on `audit_logs` and every
partition (new monthly partitions inherit it), `storeplix_admin` has no UPDATE/DELETE/TRUNCATE on `audit_logs`, and the
app role has no privilege on `audit_chain_*`, `dependency_*`, `security_findings`, `security_finding_events`. A
production check after the deploy, as the DB superuser:
```bash
docker compose -f compose.prod.yml exec -T postgres psql -U postgres -d storeplix -AtX -c \
  "select has_table_privilege('storeplix_admin','public.audit_logs','UPDATE') or has_table_privilege('storeplix_admin','public.audit_logs','DELETE') or has_table_privilege('storeplix_admin','public.audit_logs','TRUNCATE')"   # f
```
