# Backups and restore

Point-in-time recovery for PostgreSQL with pgBackRest, the monthly restore drill, recovering one merchant's rows, and
what to do when Redis or object storage is lost. Sources: PHASE-9B-CONTRACT (P9B-1 – P9B-23), ADR 0032, RUNBOOK §14.
Everything here runs from a shell, by a person. **No backup, restore, drill or delete action exists in any web
screen**; super admin → Integration health → **Backups** only shows what the backup host reported.

Commands are written for the default topology (**ASSUMPTION Q412**, [README.md §3](README.md#3-topology)): the database
runs in the `postgres` service of `/opt/storeplix/compose.prod.yml` on the DB VM, built from the same image as the lab
(`infrastructure/docker/postgres-backup/Dockerfile`), with superuser `postgres`. Shorthand used throughout, on the DB VM:

```bash
cd /opt/storeplix
x() { docker compose -f compose.prod.yml exec -T -u postgres postgres "$@"; }   # run as postgres in the DB container
```

| Section | When |
|---|---|
| [1. What is protected](#1-what-is-protected) | Read once |
| [2. First setup](#2-first-setup-once-per-environment) | New environment |
| [3. Daily check](#3-daily-check-2-minutes) | Every working day, 2 minutes |
| [4. Full PITR restore of production](#4-full-pitr-restore-of-production) | Data loss or corruption affecting many merchants |
| [5. Monthly restore drill](#5-monthly-restore-drill) | Monthly, or when `restore_drill_overdue` fires |
| [6. One merchant's rows](#6-one-merchants-rows-two-people) | One merchant lost data; everyone else is fine |
| [7. Redis lost](#7-redis-lost) | Redis instance or its disk lost |
| [8. Object storage](#8-object-storage-restore-a-deleted-or-overwritten-file) | A media file deleted or overwritten |
| [9. Local lab (`backups` profile)](#9-local-lab-backups-profile) | Practise, develop, QA dry run |
| [10. Rotating credentials and the passphrase](#10-rotating-credentials-and-the-passphrase) | Rotation or a suspected leak |
| [11. Managed Postgres variant](#11-managed-postgres-variant-backups_modemanaged) | Only if Q410 moves to managed Postgres |
| [12. Timings from the last drill](#12-timings-from-the-last-drill) | Update after every drill |

---

## 1. What is protected

| Data | How | Recover to | Kept |
|---|---|---|---|
| PostgreSQL (system of record) | pgBackRest: WAL archived continuously (`archive_timeout` 60 s, async push), **full Sunday 02:00**, **differential Mon–Sat 02:00** (Asia/Dhaka = 20:00 UTC the day before), hourly `check` at :17 | **any second of the last 14 days** | 14 days (14–21 on disk) |
| Media / uploads bucket | Bucket versioning, noncurrent versions 30 days, replication to the backup account when supported | any version of the last 30 days | 30 days |
| Redis | **Not backed up** (AOF `everysec` only) | — | — |
| Loki, Prometheus, Grafana | Not backed up | — | retention windows only |

Targets (P9B-3): **RPO ≤ 5 minutes** (worst case a few minutes of WAL on a destroyed DB host), **RTO < 1 hour**
(restore + WAL replay + verify), measured by the monthly drill (§12).

The repository is an S3-compatible bucket in a **separate cloud account** (Q409: provider and region open, default
Singapore), encrypted by pgBackRest with `aes-256-cbc`. The app account cannot delete from it. **Without the cipher
passphrase every backup is unreadable**: it lives in the secret manager and as a sealed offline copy held by two named
people (Q413).

Where things are:

| What | Where |
|---|---|
| Image | `infrastructure/docker/postgres-backup/Dockerfile` (Postgres 16.15 + pgBackRest 2.60.0) |
| pgBackRest config | rendered at start from `infrastructure/backup/pgbackrest.conf.tmpl` → `/etc/pgbackrest/pgbackrest.conf` (no secrets) |
| Archiving settings | `infrastructure/backup/postgresql.backup.conf`, included from `postgresql.conf` |
| Scripts | `run-backup.sh`, `report-run.sh`, `report-status.sh`, `restore-drill.sh`, `lib.sh` in `infrastructure/backup/` (in the image under `/usr/local/bin`) |
| Timers | `infrastructure/backup/systemd/storeplix-backup-{full,differential,check,status}.{service,timer}` |
| Secrets (DB VM) | `/etc/storeplix/backup.env`, `root:root 0600`; values from the secret manager |
| Reports | `POST /api/v1/internal/backups/{runs,drills,status}` on an app VM's internal listener `:8001`, bearer `BACKUP_REPORT_TOKEN` |
| Undelivered reports | `/var/spool/storeplix-backup/` in the DB container (sent again on the next run) |

## 2. First setup (once per environment)

Two people, about 1 hour. Staging first, then production.

### 2.1 Bucket in the backup account (provider console, Q409)
1. In the **backup** cloud account (not the app account), create bucket `storeplix-backups-<env>` in the region chosen
   for Q409 (default Singapore, `ap-southeast-1` or nearest).
2. **Block all public access.** Turn **versioning on**. Lifecycle rule: delete **noncurrent** versions after **30 days**
   (never expire current objects: pgBackRest expires its own files).
3. Create an access key limited to this bucket: list, get, put, delete objects (pgBackRest expires old backups itself)
   — **no** bucket-policy, lifecycle or versioning permissions. Name it `pgbackrest-<env>-rw`.
4. Create a second key for drills, read-only (list + get): `pgbackrest-<env>-ro` (§5).
5. Record bucket name and region (not keys) for `BACKUP_REPO_BUCKET` / `BACKUP_REPO_REGION` on the API (shown in super
   admin; they are not secrets).

### 2.2 Cipher passphrase and report token
```bash
openssl rand -base64 48   # → secret manager: storeplix/<env>/pgbackrest-cipher-pass
openssl rand -hex 32      # → secret manager: storeplix/<env>/backup-report-token (same value on the API)
```
Print the passphrase once, seal it in an envelope signed by both people, store it offline in two places (Q413). Never
paste it in a ticket, chat or the repo. **It can never change for existing backups** (§10).

### 2.3 Environment file on the DB VM
`/etc/storeplix/backup.env` — plain `KEY=value` lines, **no quotes, no `export`** (read by systemd `EnvironmentFile=` and
`docker --env-file`):
```bash
sudo install -d -m 0755 /etc/storeplix
sudo install -m 0600 /dev/null /etc/storeplix/backup.env
sudoedit /etc/storeplix/backup.env
```
```ini
PGBACKREST_STANZA=storeplix
PGBACKREST_REPO1_S3_BUCKET=storeplix-backups-prod
PGBACKREST_REPO1_S3_ENDPOINT=https://<provider s3 endpoint>
PGBACKREST_REPO1_S3_REGION=ap-southeast-1
PGBACKREST_REPO1_S3_URI_STYLE=host
PGBACKREST_REPO1_S3_KEY=<pgbackrest-prod-rw key id>
PGBACKREST_REPO1_S3_KEY_SECRET=<secret>
PGBACKREST_REPO1_CIPHER_PASS=<cipher passphrase>
PGBACKREST_PG1_USER=postgres
BACKUP_REPORT_URL=http://<app-vm-1 private ip>:8001/api/v1/internal/backups
BACKUP_REPORT_TOKEN=<backup report token>
BACKUP_REPORTER_NAME=db-1
```
`PGBACKREST_REPO1_S3_URI_STYLE=path` for providers that need path-style URLs (MinIO-likes). The DB container gets the
same file (`env_file: /etc/storeplix/backup.env` on the `postgres` service in `compose.prod.yml`, ASSUMPTION Q412):
`archive_command` runs inside it.

Firewall: the DB VM must reach `<app-vm>:8001` over the private network; `:8001` stays closed to everything else.

### 2.4 Database container with archiving
1. The `postgres` service in `compose.prod.yml` uses the postgres-backup image built from this repo at the release tag
   (`docker build -f infrastructure/docker/postgres-backup/Dockerfile -t storeplix-postgres-backup:<tag> infrastructure`
   or the GHCR copy), keeps its data volume, and gets `env_file: /etc/storeplix/backup.env`.
2. An **existing** data directory gets `include_if_exists = '/etc/postgresql/postgresql.backup.conf'` appended by the
   image entrypoint on start. `wal_level` and `archive_mode` need a restart: do this in a quiet window.
   ```bash
   docker compose -f compose.prod.yml up -d postgres
   x psql -Atc "select name || '=' || setting from pg_settings where name in ('wal_level','archive_mode','archive_timeout','archive_command')"
   ```
   Expect `archive_command=pgbackrest --stanza=storeplix archive-push %p`, `archive_mode=on`, `archive_timeout=60`,
   `wal_level=replica`.

### 2.5 Stanza, check, first full backup
```bash
x pgbackrest --stanza=storeplix stanza-create    # "stanza-create command end: completed successfully"
x pgbackrest --stanza=storeplix check            # "check command end: completed successfully" (WAL round trip)
x run-backup.sh full                             # minutes to an hour; ends with "report to /runs: HTTP 201"
x pgbackrest --stanza=storeplix info
```
`info` must show `status: ok`, `cipher: aes-256-cbc`, one `full backup: <date>-<time>F`, and a `wal archive min/max`.
If `cipher: none` → `PGBACKREST_REPO1_CIPHER_PASS` was missing at `stanza-create`: delete the stanza
(`x pgbackrest --stanza=storeplix stop && x pgbackrest --stanza=storeplix stanza-delete --force`), fix the env, repeat.

### 2.6 Timers
Copy the units and enable them. Default topology (database in a container): add the drop-in so each unit runs the
script **inside** the container.
```bash
sudo cp infrastructure/backup/systemd/storeplix-backup-*.service infrastructure/backup/systemd/storeplix-backup-*.timer \
  /etc/systemd/system/
# Container drop-ins: the same units, but the script runs inside the DB container (which has the env file).
for u in full differential check status; do
  case "$u" in status) cmd="report-status.sh" ;; *) cmd="run-backup.sh $u" ;; esac
  sudo mkdir -p "/etc/systemd/system/storeplix-backup-$u.service.d"
  printf '[Service]\nUser=root\nGroup=root\nEnvironmentFile=\nExecStart=\nExecStart=/usr/bin/docker compose -f /opt/storeplix/compose.prod.yml exec -T -u postgres postgres %s\n' "$cmd" \
    | sudo tee "/etc/systemd/system/storeplix-backup-$u.service.d/container.conf" >/dev/null
done
sudo systemctl daemon-reload
systemctl cat storeplix-backup-full.service | tail -6     # the drop-in's ExecStart is the last one
sudo systemctl enable --now storeplix-backup-full.timer storeplix-backup-differential.timer \
  storeplix-backup-check.timer storeplix-backup-status.timer
systemctl list-timers 'storeplix-backup-*'
```
Expected: four timers; *full* next `Sun … 20:00 UTC`, *differential* next `… 20:00 UTC`, *check* at `:17`, *status*
every 15 minutes. (Bare-metal Postgres with pgBackRest installed on the host: skip the drop-ins; the units run the
scripts from `/usr/local/bin` as `postgres`.)

### 2.7 Turn monitoring on
1. API env (web, workers, scheduler): `BACKUP_REPORT_TOKEN=<token>`, `BACKUPS_MONITORED=true`, `BACKUPS_MODE=pgbackrest`,
   `BACKUP_REPO_BUCKET`, `BACKUP_REPO_REGION`, `BACKUP_MEDIA_VERSIONING=true`, `BACKUP_MEDIA_REPLICATED=<true|false>`;
   rolling restart ([DEPLOY.md §5](DEPLOY.md#5-rolling-restart)).
2. Send a snapshot now: `sudo systemctl start storeplix-backup-status.service` and
   `journalctl -u storeplix-backup-status.service -n 20` → `report to /status: HTTP 202`.
3. Super admin → Integration health: the **Backups** card shows the PITR window and *Last base backup*; the Backups
   page lists the full backup run. "No backups reported yet" means the reports are not arriving (ALERTS.md
   [`StoreplixBackupReportMissing`](ALERTS.md#storeplixbackupreportmissing)).
4. The card stays **degraded** ("No restore drill yet") until the first drill passes: run §5 the same week.

### 2.8 Redis persistence (P9B-18)
Production `redis.conf` (or the managed Redis settings): `appendonly yes`, `appendfsync everysec`,
`maxmemory-policy noeviction`. **VERIFY** the running value and record it here on first setup:
`redis-cli config get appendonly`, `config get appendfsync`, `config get maxmemory-policy` → recorded: `____` (date, by).

### 2.9 Media bucket (P9B-19)
In the media bucket's account: versioning **on**, lifecycle *noncurrent versions expire after 30 days*, and (if the
provider supports it) replication to a bucket in the backup account. Set `BACKUP_MEDIA_REPLICATED=true` on the API only
when replication is actually on (it is shown in the policy panel).

## 3. Daily check (2 minutes)

Super admin → Integration health → **Backups**:
1. Status pill **Operational**. Anything else → the reason line tells you which alert playbook to open.
2. *Last base backup* < 26 h; *WAL archive lag* < 10 min; *Recoverable window* ≈ 14 days.
3. *Runs*: last night's full/differential **succeeded**, hourly `archive_check` rows succeeded.
4. *Next drill due* is in the future.

That is all. Before a deploy, [DEPLOY.md §2](DEPLOY.md#2-pre-checks-10-minutes) repeats checks 1–2.

## 4. Full PITR restore of production

Use only when data is lost or corrupted **for many merchants** (bad migration, mass delete, corruption). One merchant →
§6. A bad release without data damage → [ROLLBACK.md](ROLLBACK.md). Everything written after the target time is lost
from the live database (it stays in the old volume for reconciliation, step 10).

**Decision owner:** the incident lead **and** the platform lead agree on the target time and say "restore" in the
incident timeline. Two people at the keyboard (one types, one reads this page aloud and checks).

**Time budget (RTO < 1 h):**

| Step | Budget | Running total |
|---|---|---|
| 1–2 Decide target, maintenance on, stop writers | 10 min | 10 |
| 3–4 Stop Postgres, restore into a new volume | 15–25 min (see §12 for the measured value) | 35 |
| 5 Start, WAL replay to the target | 5–15 min | 50 |
| 6 Verify | 5 min | 55 |
| 7–8 Writers back, maintenance off | 5 min | 60 |

1. **Decide the target time T (UTC).** The last good moment: just before the bad migration / delete. Sources: the
   incident timeline, `audit_logs`, deploy time, Grafana logs. Write it as `YYYY-MM-DD HH:MM:SS+00`. Check it is inside
   the recoverable window (Backups page → *Recoverable window*). If unsure, pick earlier: later data can be re-entered,
   corrupted data cannot be trusted.
2. **Maintenance on, stop writers.** Storefront and dashboards go to the maintenance page (load balancer / Cloudflare
   maintenance rule, ASSUMPTION Q412). On **every** app VM:
   ```bash
   cd /opt/storeplix && docker compose -f compose.prod.yml stop scheduler $(docker compose -f compose.prod.yml config --services | grep '^queue') api
   ```
   On the DB VM: `sudo systemctl stop 'storeplix-backup-*.timer'`. Post in the incident: "Writers stopped at <time>".
3. **Stop Postgres; keep the old volume.**
   ```bash
   cd /opt/storeplix
   x pgbackrest --stanza=storeplix info | head -20     # note the newest backups and WAL max
   docker compose -f compose.prod.yml stop postgres
   OLD=$(docker volume ls -q | grep -E 'pgdata$' | head -1); echo "old volume: $OLD"   # never delete it today
   NEW=storeplix_pgdata_restore_$(date -u +%Y%m%d%H%M); docker volume create "$NEW"
   ```
4. **Restore into the new volume** (archiving stays on: the restored server continues on a new timeline):
   ```bash
   IMAGE=$(docker compose -f compose.prod.yml config --images | grep postgres-backup | head -1)
   T='2026-11-29 08:41:00+00'      # ← step 1
   time docker run --rm --env-file /etc/storeplix/backup.env -v "$NEW":/var/lib/postgresql/data "$IMAGE" bash -c \
     'chown postgres:postgres "$PGDATA" && chmod 700 "$PGDATA" &&
      su-exec postgres pgbackrest --stanza=storeplix --type=time --target="'"$T"'" --target-action=promote restore'
   ```
   Expected: `restore backup set <label>`, then `restore command end: completed successfully`. **Decision point:**
   `no backup set found to recover` → T is older than the oldest backup: pick a later T or escalate.
5. **Start on the new volume and wait for recovery.** Point the `postgres` service at `$NEW` (in
   `/opt/storeplix/.env`: `PGDATA_VOLUME=<value of $NEW>`; `compose.prod.yml` declares the data volume as
   `external: true, name: ${PGDATA_VOLUME}` — ASSUMPTION Q412), then:
   ```bash
   docker compose -f compose.prod.yml up -d postgres
   docker compose -f compose.prod.yml logs -f postgres    # "recovery stopping before commit …", "selected new timeline ID", "database system is ready"
   x psql -Atc 'select pg_is_in_recovery(), pg_last_xact_replay_timestamp()'   # → f | a time just before T
   ```
   **Decision point:** `FATAL: recovery ended before configured recovery target was reached` → WAL after the last
   archived segment is missing; T is later than what was archived. Restore again with an earlier T (back to step 3,
   new volume).
6. **Verify** from one app VM. The default connection is pointed away so the command does not refuse, and it connects
   as the database superuser (check `tenant_reads_isolated` switches to the app role; password from the secret manager,
   typed at the prompt, never on the command line):
   ```bash
   read -rs -p 'postgres superuser password: ' PGPW; echo
   DB_RESTORE_PASSWORD="$PGPW" docker compose -f compose.prod.yml run --rm --no-deps -e DB_HOST=verify.invalid \
     -e DB_RESTORE_HOST=<db private ip> -e DB_RESTORE_PORT=5432 -e DB_RESTORE_DATABASE=storeplix \
     -e DB_RESTORE_USERNAME=postgres -e DB_RESTORE_PASSWORD \
     api php artisan backups:verify-restore --connection=pgsql_restore --target="<T as ISO, e.g. 2026-11-29T08:41:00Z>"
   unset PGPW
   ```
   All rows `pass` (`media_references_resolve` may be omitted). Then check the thing that was broken is fixed (the
   deleted rows are back, the bad migration's columns are gone). **Decision point:** checks fail → do not open;
   escalate with the output.
7. **Writers back** (one app VM first, then the rest): `api` → queues → `scheduler`
   ([DEPLOY.md §5](DEPLOY.md#5-rolling-restart) order). Smoke: [DEPLOY.md §6](DEPLOY.md#6-smoke-test-5-minutes).
   If the bad release is still the running image, roll back the image first ([ROLLBACK.md](ROLLBACK.md)).
8. **Maintenance off.** Post in the incident: "Restored to T, open at <time>".
9. **New full backup now** and timers back on:
   ```bash
   sudo systemctl start storeplix-backup-full.service     # runs in the background; watch journalctl -fu …
   sudo systemctl start 'storeplix-backup-*.timer'
   ```
   Until it finishes, the old backups still restore to any point before T.
10. **Reconcile what was lost** (orders, payments after T). The old volume `$OLD` still holds them. Start it read-only
    on a spare port for exports, e.g.
    `docker run -d --name pg-old -v "$OLD":/var/lib/postgresql/data -p 127.0.0.1:5435:5432 "$IMAGE" postgres -c archive_mode=off -c default_transaction_read_only=on`,
    export what support needs, then stop it. Delete `$OLD` only after the post-incident review (≥ 7 days).

## 5. Monthly restore drill

Proves the backups restore, and measures the RTO. **About 1 hour of attention, ~30–60 min wall clock.** Owner: the
platform engineer on call this week (Q411); QA observes the first production drill. Never on the DB VM.

**You need:** a drill VM (on demand: same region and private network as the app VMs, 2 vCPU / 4 GB / disk ≥ 2× the
database size, Docker, `git`, `jq`, `curl`), the **read-only** repository key (§2.1 step 4), the cipher passphrase, the
report token, and the production release image name.

1. **Prepare the drill VM** (10 min):
   ```bash
   git clone https://github.com/<org>/store-plix.git && cd store-plix && git checkout <release tag>
   docker build -f infrastructure/docker/postgres-backup/Dockerfile -t storeplix-postgres-backup:dev infrastructure
   echo "$GHCR_TOKEN" | docker login ghcr.io -u <user> --password-stdin && docker pull ghcr.io/<org>/storeplix-api:<release tag>
   sudo install -m 0600 /dev/null /etc/storeplix/drill.env && sudoedit /etc/storeplix/drill.env
   ```
   `drill.env` = the §2.3 file with the **read-only** key, plus
   `DRILL_API_IMAGE=ghcr.io/<org>/storeplix-api:<release tag>`. `BACKUP_REPORT_URL` must be reachable from the drill VM
   (allow its private IP to `:8001`).
2. **Run** (target defaults to 30 minutes ago):
   ```bash
   sudo DRILL_ENV_FILE=/etc/storeplix/drill.env infrastructure/backup/restore-drill.sh --docker --run-by "<Your Name>"
   ```
   Expected output (times vary):
   ```
   … drill drill-20261129T091500Z: target 2026-11-29T08:45:00Z (2026-11-29 08:45:00+00), run by …, mode docker
   … stage restore: ok in 812 s (backup set 20261124-200002F_20261128-200003D)
   … stage wal_replay: ok in 141 s
   … check api_boots: passed (GET /api/v1/health/ready returned 200)
   … stage verify: 10/10 checks passed, in 74 s
   … drill passed: restore 812 s, WAL replay 141 s, verify 74 s, total 1102 s
   … report to /drills: HTTP 201
   DRILL-0007 passed (total 1102 s)
   ```
   `media_references_resolve` is omitted (9 checks) unless `DRILL_API_ENV_FILE` gives the API read-only media storage
   credentials.
3. **Decision points** (the drill always reports, even when it fails):

   | Output | Meaning | Do |
   |---|---|---|
   | `stage restore: FAILED` + `ERROR: [0xx]` | repository, key, passphrase or network | fix the credential/firewall; re-run. A wrong passphrase on a real restore is fatal: escalate now |
   | `stage wal_replay: FAILED`, `recovery ended before … target` | WAL gap before the target | ALERTS.md [`wal_archive_stale`](ALERTS.md#wal_archive_stale); re-run with an earlier `--target` to measure the rest |
   | `check api_boots: FAILED` | the release does not boot on the restored data, or needs config | read `docker logs` with `--keep`; config-only → put non-secret settings in `DRILL_API_ENV_FILE` and re-run |
   | a verify check failed | the restored copy is not usable as-is | open the drill drawer in super admin, file an incident (sev2 if `rls_enabled`, `roles_present` or `tenant_reads_isolated`) |
   | `NOT reported (exit 75)` | report did not arrive | it is spooled; fix the URL/token and re-run `report-run`… or simply re-run the drill |

4. **Check** super admin → Backups → *Restore drills*: the new DRILL-n row, durations, 10–11 checks green, `within_rto`.
5. **Record** the timings in §12 (and a one-line summary in the on-call channel). Destroy the drill VM.

Options: `--target 2026-11-20T03:00:00Z` (any UTC time in the window), `--set <label>` (force a backup set), `--keep`
(leave scratch running on `127.0.0.1:5434` for inspection; remove later with `docker rm -f` / `docker volume rm` of the
names printed), `--compare` (from an app VM only: row counts vs production at T), `--notes "…"`.

## 6. One merchant's rows (two people)

A merchant lost rows (deleted products, a bad bulk import) and **no one else is affected**. Never restore the whole
database for one merchant (P9B-20). Two people throughout; one types, the other reviews every SQL statement before it
runs. Needs an incident `INC-n` and the tenant id (ULID).

1. **Restore a copy at T** on the drill VM (§5 step 1), keeping scratch:
   ```bash
   sudo DRILL_ENV_FILE=/etc/storeplix/drill.env infrastructure/backup/restore-drill.sh --docker --keep \
     --target 2026-11-28T10:00:00Z --run-by "<name>" --notes "INC-<n> tenant row recovery"
   ```
   Note the scratch container (`storeplix-drill-…-pg`) and network (`storeplix-drill-…-net`) names it prints.
2. **Export that tenant's rows** (CSV per table in FK order + `manifest.json`), as root on the drill VM:
   ```bash
   sudo -s
   set -a; . /etc/storeplix/drill.env; set +a              # DRILL_API_IMAGE
   mkdir -p /srv/recovery/INC-<n>
   docker run --rm --user root --network <drill net> -v /srv/recovery/INC-<n>:/out \
     -e DB_HOST=export.invalid -e DB_RESTORE_HOST=<scratch container> -e DB_RESTORE_PORT=5432 \
     -e DB_RESTORE_DATABASE=storeplix -e DB_RESTORE_USERNAME=storeplix_owner -e DB_RESTORE_PASSWORD=x \
     -e APP_KEY=base64:$(head -c 32 /dev/urandom | base64) "$DRILL_API_IMAGE" \
     php artisan backups:export-tenant-rows <tenant ulid> --connection=pgsql_restore --target=2026-11-28T10:00:00Z \
       --tables=products --tables=product_variants --out=/out
   cat /srv/recovery/INC-<n>/manifest.json
   ```
   Omit `--tables` to export every tenant table. Files are `001_<table>.csv`, NULL written as `\N`.
3. **Copy to the DB VM** (`scp -r /srv/recovery/INC-<n> db-1:/srv/recovery/`) and **import into a recovery schema**
   as `storeplix_owner`, one table at a time, in the manifest order:
   ```sql
   CREATE SCHEMA recovery_inc_<n>;
   CREATE TABLE recovery_inc_<n>.products (LIKE public.products INCLUDING DEFAULTS);
   \copy recovery_inc_<n>.products FROM '/srv/recovery/INC-<n>/001_products.csv' WITH (FORMAT csv, HEADER, NULL '\N')
   SELECT count(*) FROM recovery_inc_<n>.products;   -- must equal the manifest count
   ```
4. **Reconcile** in one transaction per table; the second person checks the counts before `COMMIT`:
   ```sql
   BEGIN;
   INSERT INTO public.products SELECT * FROM recovery_inc_<n>.products
     WHERE tenant_id = '<tenant ulid>' ON CONFLICT DO NOTHING;
   -- "INSERT 0 <k>": k rows came back; rows that still exist are untouched
   COMMIT;   -- or ROLLBACK if k is not what you expected
   ```
   Parents before children (the manifest order). Rows that exist in both but differ are **not** overwritten; decide
   with the merchant (via support) whether to update them by hand.
5. **Record it** (audit row `backup.tenant_rows_restored` + an incident note), on an app VM:
   ```bash
   docker compose -f compose.prod.yml run --rm --no-deps api php artisan backups:record-tenant-recovery <tenant ulid> \
     --incident=INC-<n> --operator=<your staff email> --tables=products,product_variants --rows=12,30 \
     --target=2026-11-28T10:00:00Z --reason="Bulk delete by mistake, merchant request"
   ```
   The operator must be active staff with `manage_incidents`.
6. **Clean up**: `DROP SCHEMA recovery_inc_<n> CASCADE;`, delete `/srv/recovery/INC-<n>` on both VMs, remove the drill
   scratch (`docker rm -f <scratch>; docker volume rm <volume>; docker network rm <net>`), destroy the drill VM.

## 7. Redis lost

Redis is disposable by design (P9B-18): Postgres is the system of record. Losing the instance loses:

| Lost | Effect | Recovery |
|---|---|---|
| Queued jobs not yet run, delayed jobs, retries | e.g. a media resize, a revalidation, a webhook delivery attempt | Scheduled sweeps re-dispatch their work from Postgres: `payments:expire` / `reconcile` / `refund-status`, `domains:check`, `couriers:sync` + `reconcile-bookings`, `campaigns:dispatch-due` + `reap-stuck`, `automations:resume-due` + `reap-stuck`, `webhooks:dispatch-due`, `fraud:resolve-stale`, `tracking` outbox |
| **Individual SMS / emails that were only queued** | never sent | **Not recoverable**: support tells affected merchants if the incident window was long; list the window in the incident |
| Sessions | staff and merchants sign in again | none needed |
| Cache, rate-limit counters, `onOneServer` locks | cold cache for minutes | none needed |
| Observability windows/counters (2 h) | gaps in in-app health graphs | none needed |
| Storefront ISR cache (9c) | slower first page loads | none needed |

Steps: 1) start a new Redis with the production settings (§2.8) on the same address; 2) restart workers and the
scheduler (they reconnect, `onOneServer` locks are empty); 3) watch Integration health → queues drain and
[`scheduler_heartbeat`](ALERTS.md#scheduler_heartbeat) clears; 4) note the outage window in the incident for support.

## 8. Object storage: restore a deleted or overwritten file

Media deletes in the app are soft for 30 days through bucket versioning (P9B-19). In the provider console (or CLI) of
the media bucket: show versions for the object key (`media/<tenant>/…`, from the `media` row's `path`), and **restore**
the previous version (copy it over the current one, or delete the delete-marker). For many files use the provider CLI,
e.g. with an S3 CLI: `aws s3api list-object-versions --bucket <media bucket> --prefix <prefix>` then
`aws s3api copy-object --copy-source "<bucket>/<key>?versionId=<id>" --bucket <bucket> --key <key>`. If the media
bucket itself is lost and replication was on (`BACKUP_MEDIA_REPLICATED=true`), point `MEDIA_*` / the CDN origin at the
replica in the backup account and rolling-restart.

## 9. Local lab (`backups` profile)

The same image, scripts and commands as production, on your machine. It runs its **own** Postgres (`postgres-pitr`,
volume `pgdata_pitr`, `127.0.0.1:5433`) and a local S3-compatible server (SeaweedFS, `127.0.0.1:9000`, browser at
`http://localhost:9001`). The dev `postgres` and its `pgdata` volume are never touched. Never `migrate:fresh` the dev DB.

```bash
cp infrastructure/docker/.env.example .env              # first time only; it has the PGBACKREST_* and BACKUP_* dev values
docker compose up -d                                     # the normal stack (API + nginx :8001 receive the reports)
docker compose --profile backups up -d --build postgres-pitr
lx() { docker compose --profile backups exec -T -u postgres postgres-pitr "$@"; }
lx pgbackrest --stanza=storeplix stanza-create
# Schema + demo data into postgres-pitr (not the dev DB):
docker compose run --rm --no-deps -e DB_HOST=postgres-pitr -e CACHE_STORE=array -e QUEUE_CONNECTION=sync \
  api php artisan migrate --seed --force --database=pgsql_owner
lx run-backup.sh full                     # "report to /runs: HTTP 201"; 404 → BACKUP_REPORT_TOKEN empty on the API
lx run-backup.sh differential
lx report-status.sh                        # "report to /status: HTTP 202"
lx pgbackrest --stanza=storeplix info
```
Set `BACKUPS_MONITORED=true` in `apps/api/.env` (and restart `api scheduler`) to see the Backups card fill. With the
API down, the scripts log `API unreachable`, spool the report and exit 75; the backup itself still succeeds.

**Drill locally** (the QA dry run uses exactly this; budget 15 minutes). The internal listener `nginx:8001` is not
published to your machine (and the public port answers 404 for these paths by design), so the drill prints its report
and a container on the compose network posts it:
```bash
set -a; . ./.env; set +a                               # PGBACKREST_* for the scratch containers
lx run-backup.sh full                                   # the target must be after the end of a full backup
sleep 5; T=$(date -u +%Y-%m-%dT%H:%M:%SZ)                # macOS and Linux
# Recovery stops at the first commit AFTER T, so one must exist in the archive (production always has one):
sleep 2; lx psql -X -Atc "create table if not exists lab_tick (at timestamptz); insert into lab_tick values (now()); select pg_switch_wal()"
sleep 15
DRILL_API_IMAGE=storeplix-api:dev infrastructure/backup/restore-drill.sh --docker --no-report \
  --run-by "<your name>" --target "$T" > drill.json      # progress on stderr, report JSON on stdout
jq '{result, durations, checks: [.checks[] | {key, passed}]}' drill.json
docker compose exec -T postgres-pitr sh -c 'curl -s -w "\nHTTP %{http_code}\n" -H "Authorization: Bearer $BACKUP_REPORT_TOKEN" \
  -H "Content-Type: application/json" --data-binary @- http://nginx:8001/api/v1/internal/backups/drills' < drill.json
rm drill.json
```
Expected: `"result": "passed"`, then `HTTP 201` and a `DRILL-n` in the response; the drill appears on the Backups page.
`DRILL_API_IMAGE=storeplix-api:dev` is the image `docker compose` built for `api`; with PHP and `vendor/` installed on
your machine you can use `DRILL_API_PATH="$PWD/apps/api"` instead (as CI does). A target before the end of the newest
full backup fails with `no backup set found`.

Stop the lab: `docker compose --profile backups stop`. Start from scratch:
`docker compose --profile backups rm -sf postgres-pitr backup-s3 backup-s3-init backup-reporter && docker volume rm storeplix_pgdata_pitr storeplix_backup_s3_data`
(those two volumes only — **never** `docker compose down -v`, which also deletes the dev `pgdata`).

## 10. Rotating credentials and the passphrase

| Secret | How | Downtime |
|---|---|---|
| `BACKUP_REPORT_TOKEN` | new `openssl rand -hex 32` → API env (rolling restart) **and** `/etc/storeplix/backup.env` (+ drill.env). Between the two, reports get 401 and are spooled; the next run flushes them | none |
| Repository key (rw / ro) | create a new key in the backup account → update `backup.env` → `docker compose -f compose.prod.yml up -d postgres` (archiving needs the env; a restart of Postgres — quiet window) → `x pgbackrest --stanza=storeplix check` → delete the old key | Postgres restart |
| Cipher passphrase | **cannot be changed for existing backups.** To rotate: create a new bucket (or `repo1-path`), new passphrase, `stanza-create` + full backup there, keep the old repository and passphrase until its 14 days have expired, then delete both. Escrow the new passphrase (Q413) before the first backup | none |
| Suspected leak of the passphrase **and** a key | rotate the key now; start a new repository with a new passphrase; treat the old repository as readable by an attacker | — |

## 11. Managed Postgres variant (`BACKUPS_MODE=managed`)

Only if Q410 moves production to managed Postgres. The provider takes the backups and offers PITR; no timers, no runs
or status snapshots are reported (`backup_stale` and `wal_archive_stale` show **No data**). The drill still runs and
reports:
1. In the provider console/CLI, create a **PITR clone** at T; time it (minutes = `--clone-seconds`).
2. From a host that reaches the clone:
   ```bash
   DRILL_DB_HOST=<clone host> DRILL_DB_PORT=5432 DRILL_DB_USERNAME=<admin user> DRILL_DB_PASSWORD=<…> \
   DRILL_APP_USERNAME=storeplix_app DRILL_APP_PASSWORD=<…> DRILL_API_IMAGE=<release image> \
   BACKUP_REPORT_URL=… BACKUP_REPORT_TOKEN=… \
     infrastructure/backup/restore-drill.sh --managed --target <T> --clone-seconds <n> --clone-label <clone id> --run-by "<name>"
   ```
3. Delete the clone. A full restore of production = the provider's PITR into a new instance + switch `DB_HOST` + §4
   steps 6–9.

## 12. Timings from the last drill

Update after every drill (also visible in super admin → Backups → Restore drills).

| Date | DRILL | Where | DB size | Restore | WAL replay | Verify | Total | Within RTO | Run by |
|---|---|---|---|---|---|---|---|---|---|
| _first production drill pending (Q411)_ | | | | | | | | | |
| CI (`backup-restore` job, every PR touching backups) | — | GitHub runner, demo seed | ~50 MB | seconds | seconds | < 1 min | < 15 min (asserted) | yes | CI |
