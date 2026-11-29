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

**`compose.prod.yml` is not in this repository** (Q412 is open, [README.md §7](README.md#7-go-live-blockers)): the
production procedures below are written for the assumed file and cannot be followed as they are until it exists. What is
tested (CI and lab): the image, the scripts, and every `pgbackrest` command on this page, with the lab's names. The VMs,
systemd, the load balancer and the maintenance page are not tested.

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
| PostgreSQL (system of record) | pgBackRest: WAL archived continuously (`archive_timeout` 30 s, async push), **full Sunday 02:00**, **differential Mon–Sat 02:00** (Asia/Dhaka = 20:00 UTC the day before), hourly `check` at :17 | **any second of the last 14 days** | 14 days (14–21 on disk) |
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
3. Create an access key (secret manager: `storeplix/<env>/backup/repo-rw`) limited to this bucket: list, get, put, delete objects (pgBackRest expires old backups itself)
   — **no** bucket-policy, lifecycle or versioning permissions. Name it `pgbackrest-<env>-rw`.
4. Create a second key for drills (secret manager: `storeplix/<env>/backup/repo-ro`), read-only (list + get): `pgbackrest-<env>-ro` (§5).
5. Record bucket name and region (not keys) for `BACKUP_REPO_BUCKET` / `BACKUP_REPO_REGION` on the API (shown in super
   admin; they are not secrets).

### 2.2 Cipher passphrase and report token
```bash
openssl rand -base64 48   # → secret manager: storeplix/<env>/backup/cipher-pass
openssl rand -hex 32      # → secret manager: storeplix/<env>/backup/report-token (the API and backup.env both read this one)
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
   (`docker build -f infrastructure/docker/postgres-backup/Dockerfile -t storeplix-postgres-backup:<tag> infrastructure`;
   nothing publishes it to a registry yet). Its entrypoint starts `tini` as PID 1. **Never override `entrypoint:`**: with
   Postgres as PID 1, every failed archive push (repository unreachable) restarts the database. The service keeps its
   data volume, and gets `env_file: /etc/storeplix/backup.env`.
2. An **existing** data directory gets `include_if_exists = '/etc/postgresql/postgresql.backup.conf'` appended by the
   image entrypoint on start. `wal_level` and `archive_mode` need a restart: do this in a quiet window.
   ```bash
   docker compose -f compose.prod.yml up -d --no-deps postgres
   x cat /proc/1/comm      # tini
   x psql -Atc "select name || '=' || setting from pg_settings where name in ('wal_level','archive_mode','archive_timeout','archive_command')"
   ```
   Expect `archive_command=pgbackrest --stanza=storeplix archive-push %p`, `archive_mode=on`, `archive_timeout=30`,
   `wal_level=replica`.

### 2.5 Stanza, check, first full backup
```bash
x pgbackrest --stanza=storeplix stanza-create    # "stanza-create command end: completed successfully"
x pgbackrest --stanza=storeplix check            # "check command end: completed successfully" (WAL round trip)
x run-backup.sh full                             # minutes to an hour; ends with "report to /runs: HTTP 201"
x pgbackrest --stanza=storeplix info
```
`info` must show `status: ok`, `cipher: aes-256-cbc`, one `full backup: <date>-<time>F`, and a `wal archive min/max`.
The rendered config always asks for `aes-256-cbc`, so with an empty `PGBACKREST_REPO1_CIPHER_PASS` pgBackRest refuses
to run (`ERROR: [032]: … 'repo1-cipher-pass' must have a value`).
If `info` shows `cipher: none` anyway, the config is not ours: stop, take **no** backup, find out why. Never delete a
stanza that may hold a backup. Only on a **brand-new** stanza that `info` shows empty, and with Postgres stopped (pgBackRest
refuses while it runs, `ERROR: [038]`; **never** add its `--force`), both people may remove it (`stop`, then `stanza-delete`; `stanza-delete` removes the stop file
itself) and repeat this step.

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
every 15 minutes. Always name the four timers: `systemctl start 'storeplix-backup-*.timer'` silently skips units that are
not loaded, which is the state they are in after a `stop`. (Bare-metal Postgres with pgBackRest installed on the host: skip the drop-ins; the units run the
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
§6. A bad release without data damage → [ROLLBACK.md](ROLLBACK.md). The database host is gone → §4.4. Everything
written after the target time is lost from the live database (it stays in the old volume for reconciliation, step 12).

**Decision owner:** the incident lead **and** the platform lead agree on the target time and say "restore" in the
incident timeline. Two people at the keyboard (one types, one reads this page aloud and checks).

**The rule of this procedure:** the restored database runs with **archiving off** until it is verified and accepted
(step 9). Until then nothing is written to the backup repository, so a wrong target time can be retried and the old
volume can be put back at no risk. After step 9 neither is simple any more (§4.2, §4.3).

**Time budget (RTO < 1 h for steps 1–6).** Steps 7–10 depend on the size of the database and on how much there is to
reconcile with providers: they are **not** measured by the drill. Tell the incident lead early.

| Step | Budget | Running total |
|---|---|---|
| 1–2 Target time, release for that time, maintenance on, writers stopped | 10 min | 10 |
| 3–4 Stop Postgres, restore into a new volume | 15–25 min (§12 has the measured value) | 35 |
| 5 Start, WAL replay to the target | 5–15 min | 50 |
| 6 Verify with the matching release | 5 min | 55 |
| 7–8 Redis reset, provider reconciliation | not measured | — |
| 9 Archiving on, new full backup | one full backup (§12) | — |
| 10–11 Writers back, maintenance off | 10 min | — |

### 4.1 Steps

1. **Decide the target time T (UTC) and the release that belongs to it.**
   T = the last good moment, just before the bad migration / delete. Sources: the incident timeline, `audit_logs`,
   `/opt/storeplix/deploys.log` on app-1, Grafana logs. Check it is inside the recoverable window (Backups page →
   *Recoverable window*). Unsure → earlier: later data can be re-entered, corrupted data cannot be trusted.
   The database at T has the **schema of T**. Choose the tag **now**, before anything is verified: in `deploys.log` find
   the last `migrate-start` line **before** T. Its tag is `TAG_T` when T is after its `migrate-done`. T between
   `migrate-start` and `migrate-done` is a half-migrated schema: move T to just before `migrate-start`, so the previous
   entry applies. A `rollback` line between that entry
   and T means an older image was serving on the newer schema: verify (step 6) with `TAG_T`, but run step 10 with the
   rolled-back-to tag; write both down. No `deploys.log` → the release notes and the deploy timeline; agree on it with the platform lead.
2. **Maintenance on, stop writers.** Storefront and dashboards go to the maintenance page (load balancer / Cloudflare
   maintenance rule, ASSUMPTION Q412). On **every** app VM (the service names come from the file, so a new worker is
   not forgotten):
   ```bash
   cd /opt/storeplix
   docker compose -f compose.prod.yml stop -t 330 scheduler $(docker compose -f compose.prod.yml config --services | grep '^queue') api
   docker compose -f compose.prod.yml ps          # no api, queue* or scheduler is running
   ```
   (330 s lets the longest job, 310 s, finish. app-2 has no running scheduler; stopping it again is harmless.) On the
   **DB VM**, by name (systemd does not expand `*.timer` for units that are not loaded):
   ```bash
   TIMERS="storeplix-backup-full.timer storeplix-backup-differential.timer storeplix-backup-check.timer storeplix-backup-status.timer"
   sudo systemctl stop $TIMERS
   systemctl list-units --state=active,activating 'storeplix-backup-*.service'   # wait until none is listed
   ```
   Then prove that every writer is gone. Open consoles, one-off `run` containers and migrations count too:
   ```bash
   x psql -X -U postgres -d storeplix -c "select pid, usename, client_addr, application_name, state, query_start from pg_stat_activity
     where backend_type = 'client backend' and pid <> pg_backend_pid()"
   ```
   **Decision point:** any row (except the read-only metrics exporter) → find that process on its VM and stop it there.
   Do not continue with a writer connected. Post in the incident: "Writers stopped at <time>".
3. **Archive the last WAL, record the mounted volume, stop Postgres.** On the DB VM. The names go into a file, because a
   shell gets closed and they are needed again days later:
   ```bash
   cd /opt/storeplix
   x pgbackrest --stanza=storeplix info | head -20       # newest backups, "wal archive min/max"
   seg=$(x psql -X -U postgres -Atc "select pg_walfile_name(pg_switch_wal())"); echo "last segment: $seg"
   x psql -X -U postgres -Atc "select last_archived_wal, last_failed_time from pg_stat_archiver"   # repeat until the first value is >= $seg
   CID=$(docker compose -f compose.prod.yml ps -q postgres)
   OLD=$(docker inspect -f '{{range .Mounts}}{{if eq .Destination "/var/lib/postgresql/data"}}{{.Type}} {{.Name}}{{end}}{{end}}' "$CID")
   echo "container: $CID   mounted data: $OLD"            # must read: volume <name>
   ```
   **Decision point: stop here** when the container id is empty, when the mount is empty or not `volume <name>` (a bind
   mount or another layout is not covered by this page: platform lead), or when the last segment is not archived. If
   archiving is broken, WAL after the last archived segment exists **only** in the old volume: T must be before it, or
   fix archiving first ([`wal_archive_stale`](ALERTS.md#wal_archive_stale)). The second person reads the volume name
   aloud, compares it with `PGDATA_VOLUME` in `.env`, and confirms. Then:
   ```bash
   OLD=${OLD#volume }
   RESTORE=/opt/storeplix/restore-$(date -u +%Y%m%dT%H%M%SZ).env        # this restore's notes: no secrets
   printf 'OLD=%s\nNEW=storeplix_pgdata_restore_%s\nT="%s"\nTAG_T=%s\n' "$OLD" "$(date -u +%Y%m%d%H%M%S)" \
     '2026-11-29 08:41:00+00' 'v1.41.0' | sudo tee "$RESTORE"           # ← your T and TAG_T from step 1
   docker compose -f compose.prod.yml stop -t 600 postgres               # a shutdown checkpoint can take minutes
   docker inspect -f '{{.State.ExitCode}}' "$CID"                        # 0 = clean; 137 = killed at the timeout
   docker logs --tail 5 "$CID"                                           # "database system is shut down"
   docker ps --filter volume="$OLD"                                      # no container: the volume is free
   ```
   **Decision point:** exit code not 0 → the old volume needs crash recovery if it is ever started again; note it, go
   on. Any container still listed on `$OLD` → stop. **Never start a second Postgres on a volume that is in use:** that
   destroys it. Never delete `$OLD` today. In every new shell from here on: `cd /opt/storeplix`, define `x` again, and
   `. /opt/storeplix/restore-<time>.env`.
4. **Restore into a new, empty volume, with archiving off** (pgBackRest writes `archive_mode = off` into the restored
   `postgresql.auto.conf`):
   ```bash
   . /opt/storeplix/restore-<time>.env && test -n "$NEW" && test "$NEW" != "$OLD"
   docker volume create "$NEW"
   IMAGE=$(docker inspect -f '{{.Config.Image}}' "$(docker compose -f compose.prod.yml ps -aq postgres)")
   echo "IMAGE=$IMAGE" | sudo tee -a /opt/storeplix/restore-<time>.env
   time docker run --rm --env-file /etc/storeplix/backup.env -e T="$T" -v "$NEW":/var/lib/postgresql/data "$IMAGE" bash -c \
     'chown postgres:postgres "$PGDATA" && chmod 700 "$PGDATA" && exec su-exec postgres pgbackrest --stanza=storeplix \
      --type=time --target="$T" --target-action=promote --archive-mode=off "$@" restore' bash
   ```
   To add a pgBackRest option (§4.2), write it after the final `bash`. Expected: `restore backup set <label>`, then
   `restore command end: completed successfully`. **Decision points** (real pgBackRest 2.60 messages):

   | Message | Meaning | Do |
   |---|---|---|
   | `ERROR: [075]: unable to find backup set with stop time less than '<T>'` | no backup had finished before T | a later T, or escalate |
   | `WARN: … [FormatError] unable to load info file …`, then `ERROR: [075]: no backup set found to restore` | **wrong cipher passphrase** (or wrong path): the backups cannot be decrypted | compare with the escrowed copy (Q413). Escalate at once |
   | `ERROR: [049]` (cannot connect), `[039] … 403` / `404` | network; key; bucket | fix and repeat; the volume is still empty |
   | `ERROR: [058]: target timeline … forked from backup timeline …` | the repository holds another timeline | §4.2 |
   | `ERROR: [040]` | the volume is not empty | `docker volume ls`; use a new name. Never `--delta`, never `--force` |

5. **Start on the new volume and wait for recovery.** In `/opt/storeplix/.env` on the DB VM set `PGDATA_VOLUME` to the
   value of `$NEW` (`compose.prod.yml` declares the data volume as `external: true, name: ${PGDATA_VOLUME}`,
   ASSUMPTION Q412):
   ```bash
   grep '^PGDATA_VOLUME=' .env                                           # must be $OLD
   sudo sed -i "s/^PGDATA_VOLUME=.*/PGDATA_VOLUME=${NEW}/" .env
   docker compose -f compose.prod.yml config --format json | jq -r '.volumes[].name'    # lists $NEW, not $OLD
   docker compose -f compose.prod.yml up -d --no-deps postgres
   docker compose -f compose.prod.yml logs -f postgres   # "recovery stopping before commit …", "selected new timeline ID", "ready to accept connections" (Ctrl-C)
   docker inspect -f '{{range .Mounts}}{{.Name}} {{end}}' "$(docker compose -f compose.prod.yml ps -q postgres)"     # $NEW
   x psql -X -U postgres -Atc "select pg_is_in_recovery(), pg_last_xact_replay_timestamp(), current_setting('archive_mode')"
   ```
   → `f|<a time just before T>|off`. **Decision points:** the mount is not `$NEW` → stop it at once and find out why.
   `archive_mode` is not `off` → stop Postgres (`stop -t 600 postgres`): it would write a new timeline into the
   repository. `FATAL: recovery ended before configured recovery target was reached` → T is later than the last archived
   commit: take an earlier T, into another new volume (§4.2).
6. **Put the release of T on the app VMs, then verify with it.** Still nothing serves traffic and no worker runs. On
   **every** app VM: back up `.env`, set `STOREPLIX_TAG` to `TAG_T`, put back that release's environment
   (`/opt/storeplix/env-history/`, [DEPLOY.md §3](DEPLOY.md#3-prepare-and-pull-images-5-minutes-no-impact)), and
   `docker compose -f compose.prod.yml pull`. **Do not `up` anything.** A newer image against this schema fails at
   runtime, and its `migrate` would be run by someone in a hurry: that is how the bad migration comes back.
   On one app VM (the default connection points nowhere, so the command cannot refuse or touch another database; the
   password from the secret manager is typed at the prompt and never on the command line):
   ```bash
   docker compose -f compose.prod.yml config --images | grep storeplix-api      # all on TAG_T
   read -rs -p 'postgres superuser password: ' DB_RESTORE_PASSWORD; echo; export DB_RESTORE_PASSWORD
   docker compose -f compose.prod.yml run --rm --no-deps -e DB_HOST=verify.invalid -e DB_URL= \
     -e DB_RESTORE_HOST=<db private ip> -e DB_RESTORE_PORT=5432 -e DB_RESTORE_DATABASE=storeplix \
     -e DB_RESTORE_USERNAME=postgres -e DB_RESTORE_PASSWORD \
     api php artisan backups:verify-restore --connection=pgsql_restore --target="<T as ISO, e.g. 2026-11-29T08:41:00Z>"
   unset DB_RESTORE_PASSWORD
   ```
   Every row says `pass` (only `media_references_resolve` may be missing). `migrations_current` failing with
   `… not applied` or `… unknown migration` means the image does not belong to T: correct `TAG_T` and repeat this step.
   **Never fix it by running `migrate` now.** Then check that what was broken is fixed (the deleted rows are back, the
   bad migration's columns are gone).
   **Decision point, the incident lead chooses and writes it down:** *accept* → step 7. *Wrong T* → §4.2.
   *Give up, go back* → §4.3. Another failed check → do not open; escalate with the output.
7. **Redis.** Follow §4.5: workers must not see jobs, locks or sessions from after T.
8. **Reconcile with the providers before any worker or the scheduler starts.** Follow §4.6. **Open (product owner):** it
   contains decisions that nobody on call can take alone.
9. **Turn archiving on and take a new full backup.** This is the point of no simple return: from here on the repository
   contains the new timeline. Only after the *accept* of step 6, with step 8 signed off. On the DB VM:
   ```bash
   x psql -X -U postgres -c "ALTER SYSTEM RESET archive_mode"
   docker compose -f compose.prod.yml stop -t 600 postgres && docker compose -f compose.prod.yml up -d --no-deps postgres
   x psql -X -U postgres -Atc "select current_setting('archive_mode'), lpad(to_hex(timeline_id), 8, '0') from pg_control_checkpoint()"   # on|0000000N
   TL=0000000N        # ← the value just printed
   # Postgres does not archive the history file of a promotion that happened while archiving was off. Without it a
   # later restore could create the same timeline number again and collide with this one's WAL:
   x sh -c "pgbackrest --stanza=storeplix --no-archive-async archive-push \"\$PGDATA/pg_wal/${TL}.history\""   # "pushed WAL file '<TL>.history' to the archive"
   x pgbackrest --stanza=storeplix check          # "check command end: completed successfully"
   sudo systemctl start --no-block storeplix-backup-full.service      # returns at once
   journalctl -fu storeplix-backup-full.service                       # until "report to /runs" or "exit code 0" (Ctrl-C)
   x pgbackrest --stanza=storeplix info           # the new full backup, its WAL start begins with <TL>
   ```
   (The API is down, so the report is spooled; the next run delivers it.) **Decision point:** `check` fails → fix
   archiving before anything is opened. Point-in-time recovery of the new timeline starts at the end of **this** backup.
   If it is not finished, opening means that a DB failure can lose the new orders. Wait; only the incident lead **and**
   the platform lead together can decide otherwise, in writing. After it has finished, start the timers (they are
   `Persistent`: a missed one fires immediately, which is why they come second) and look at them:
   ```bash
   sudo systemctl start storeplix-backup-full.timer storeplix-backup-differential.timer storeplix-backup-check.timer storeplix-backup-status.timer
   systemctl list-timers 'storeplix-backup-*'     # exactly four, each with a NEXT time
   ```
10. **Writers back**, one app VM first, then the other, on `TAG_T`: `api` → queues → `scheduler` (**app-1 only**), in the
    order of [DEPLOY.md §5](DEPLOY.md#5-rolling-restart). Then [DEPLOY.md §6](DEPLOY.md#6-smoke-test-5-minutes). Newer
    releases stay blocked until the cause is fixed; then they go through DEPLOY.md, migrations included.
11. **Maintenance off.** Post in the incident: "Restored to T, open at <time>".
12. **Recover what was written after T** from `$OLD` (its orders and payments), after the site is open again. Start it
    without repository credentials, unable to write or archive, reachable from this host only:
    ```bash
    . /opt/storeplix/restore-<time>.env; docker ps --filter volume="$OLD"       # must be empty
    docker run -d --name pg-old -v "$OLD":/var/lib/postgresql/data -p 127.0.0.1:5435:5432 "$IMAGE" postgres \
      -c archive_mode=off -c default_transaction_read_only=on
    ```
    Export what support needs into a `0700` directory, then `docker rm -f pg-old`. WAL that `$OLD` writes
    while it runs like this is not archived: if you ever go back to it (§4.3), take a full backup at once. Delete `$OLD` only after the post-incident review (≥ 7 days), with
    `docker volume rm <the OLD name from the restore file>` typed by name, after `docker ps -a --filter volume=<name>`
    lists nothing.

### 4.2 Wrong target time: try again

**Before step 9** nothing was archived, so the repository does not know about the attempt. Repeat steps 3–6 with the new
T: stop Postgres (`stop -t 600 postgres`), choose another **new** `NEW` name and T in the restore file, restore without
any extra option. This also works for a **later** T. Delete the rejected volume by name after the restore is accepted.
Never restore over it, and never change `OLD` in the restore file.

**After step 9** (or after any restore that ran with archiving on) the repository has a second timeline, and the default
`latest` follows it. Verified in the lab with pgBackRest 2.60 and PostgreSQL 16:
- a T **after** the fork then restores **the new branch, without any error**: the rows of the original branch are
  silently missing;
- a backup of the original branch that was taken **after** the fork fails with `ERROR: [058]: target timeline 2 forked
  from backup timeline 1 at … which is before backup lsn of …`.

So name the timeline. List the branches and read where each one forked (archive id, here `16-1`, from `info`):
```bash
x pgbackrest --stanza=storeplix --recurse --filter='\.history$' repo-ls archive/storeplix        # 16-1/00000002.history, …
x pgbackrest --stanza=storeplix repo-get archive/storeplix/16-1/00000002.history                 # "1  0/C000338  before 2026-11-29 …" = forked from timeline 1 there
```
Add `--target-timeline=<N>` after the final `bash` in step 4: `1`, `2`, … as a **decimal** number, or hexadecimal with
`0x` (file names are hexadecimal: `0000000A` is `0xA`, or `10`). `current` = the timeline the chosen backup was taken on.
Rehearse it first when time allows: `restore-drill.sh --target <T> --target-timeline <N> …` (§5).

**Timeline 1 to the end of its WAL** (no `--type=time`, e.g. the new-host restore in §4.4 after a fork, P9B-QA-R24):
`--target-timeline=1` (or `0x1`) fails with `ERROR: [055]: unable to open missing file '…/16-1/00000001.history'`,
because timeline 1 never has a history file. And `current` without `--set` follows the **newest** backup, which may be
on timeline 2. Pick a backup taken on timeline 1 (`x pgbackrest --stanza=storeplix info`; its WAL start begins `00000001`)
and restore it with `--set=<that label> --target-timeline=current`. With a time target (`--type=time`), `=1` works.
Verified in the lab with pgBackRest 2.60.

### 4.3 Go back to the old volume

**Before step 9** this is safe: the old database is untouched, and the repository has nothing new.
```bash
. /opt/storeplix/restore-<time>.env
docker rm -f pg-old 2>/dev/null                                         # if §4.6 started it
docker compose -f compose.prod.yml stop -t 600 postgres
docker ps --filter volume="$OLD"                                        # must be empty
sudo sed -i "s/^PGDATA_VOLUME=.*/PGDATA_VOLUME=${OLD}/" .env
docker compose -f compose.prod.yml up -d --no-deps postgres
docker inspect -f '{{range .Mounts}}{{.Name}} {{end}}' "$(docker compose -f compose.prod.yml ps -q postgres)"          # $OLD
x psql -X -U postgres -Atc "select pg_is_in_recovery(), current_setting('archive_mode')"                                # f|on
x pgbackrest --stanza=storeplix check                                   # then a full backup, if pg-old ever ran on it
```
Put the app VMs back on the tag and environment they had, start the timers (step 9) and continue with steps 10–11. If
Redis was already replaced (step 7), it stays replaced: treat it as §7. The damage is still there, so the incident goes on.

**After step 9**: platform lead only. Everything written to the new database is lost from the live one. The old database
continues on its own timeline (verified in the lab: archiving, `check` and a full backup work), but the repository now
has a higher-numbered branch. So: take a full backup at once, and from then on **every** restore and drill needs
`--target-timeline=current` (§4.2), otherwise it fails with `[058]`. Write that at the top of this page until the other
branch's history file is gone.

### 4.4 The database host is lost: restore onto a new one

Use when db-1 (or its disk) is gone. Same rules as §4.1: two people, archiving off until accepted. **Expect to lose up
to 5 minutes of writes** (RPO). Not rehearsed on real VMs yet; only the pgBackRest commands were run in the lab.

1. **Make sure the old host cannot come back** (power off and detach its disk or network in the provider console). Two
   primaries writing to one repository damage it. Its disk is still readable → do not wipe it: it holds the newest WAL.
   Platform lead. Stop the writers on all app VMs (§4.1 step 2); Redis was on the same VM, so §4.5 and §4.6 apply.
2. **Create db-2**: same region, private network and CPU architecture; disk ≥ 2 × the database; Docker and the compose
   plugin, `jq`. Firewall: 5432 and 6379 from the app VMs only; out to the bucket and to `<app-vm>:8001`.
3. **Put the files in place** (nothing is copied from the old host): `/opt/storeplix/compose.prod.yml` and `.env` from
   their source (**go-live blocker**, [README.md §7](README.md#7-go-live-blockers)), registry login (§5 step 1), and
   `/etc/storeplix/backup.env` (§2.3) from the secret manager with the **rw** key, the **same** stanza and cipher
   passphrase, and `BACKUP_REPORTER_NAME=db-2`. Secret manager not reachable → the sealed passphrase (Q413). Build or
   pull the **same** postgres-backup image version (the base OS decides the collation order of indexes).
4. **Check that the repository can be read before anything else:**
   ```bash
   IMAGE=<postgres-backup image:tag>
   docker run --rm --env-file /etc/storeplix/backup.env "$IMAGE" su-exec postgres pgbackrest --stanza=storeplix info
   ```
   `status: ok`, `cipher: aes-256-cbc`, the expected newest backup and `wal archive max`. **Never** run `stanza-create`,
   `stanza-upgrade` or `stanza-delete` here: the stanza exists, and the restored database has the same system id.
5. **Restore to the end of the archived WAL**, archiving off (no `--type`, no target). Create the restore file of §4.1
   step 3 with an empty `OLD` (there is no volume to go back to) and `TAG_T` = the running tag, then
   ```bash
   docker volume create "$NEW"
   docker run --rm --env-file /etc/storeplix/backup.env -v "$NEW":/var/lib/postgresql/data "$IMAGE" bash -c \
     'chown postgres:postgres "$PGDATA" && chmod 700 "$PGDATA" && exec su-exec postgres pgbackrest --stanza=storeplix \
      --archive-mode=off "$@" restore' bash
   ```
   (§4.2 applies when the repository has several timelines. Lost to corruption, not hardware → use step 4 of §4.1 with
   a target.) Set `PGDATA_VOLUME` in `.env` and start Postgres as in §4.1 step 5, without its `grep … must be $OLD` line.
   Record the newest order's `created_at`: the gap to the failure is the real data loss.
6. **Point the app VMs at db-2**: `DB_HOST`, `REDIS_HOST` (and the DB host in the monitoring scrape config) in every
   `.env`, with a copy of the old file. Start nothing. Verify (§4.1 step 6), Redis (§4.5: start the empty one on db-2),
   reconcile (§4.6: T is the newest transaction that was recovered).
7. **Archiving on and a new full backup** (§4.1 step 9). Before it, install the units and timers on db-2 (§2.6) **without**
   `--now`, so that nothing runs early; start them after the full backup.
8. Open (§4.1 steps 10–11), check the daily list (§3), run a drill within the week, and destroy the old host's disk only
   after the review (≥ 7 days).

### 4.5 Redis after a restore to an earlier time

Redis still holds data from **after** T: queued and delayed jobs for rows that no longer exist (or exist in an older
state), `onOneServer` and `withoutOverlapping` locks, sessions, cached pages and permissions, rate-limit counters and
metric windows. Starting a worker on it would run jobs from a future that was undone. Redis is disposable and not
backed up (P9B-18), so after a PITR it is treated as **lost** (§7 lists what that means), by giving it an **empty
volume**. Do not use `FLUSHALL`: the old data is kept as evidence for §4.6 (it can show which messages were queued).

On the DB VM, with **all** workers, the scheduler and the API still stopped (ASSUMPTION Q412: the Redis data volume is
`external: true, name: ${REDISDATA_VOLUME}`):
```bash
cd /opt/storeplix; . /opt/storeplix/restore-<time>.env
RID=$(docker compose -f compose.prod.yml ps -q redis); test -n "$RID"
docker compose -f compose.prod.yml exec -T redis sh -c 'REDISCLI_AUTH="$REDIS_PASSWORD" redis-cli client list' | grep -v 'cmd=client'   # no app connection
ROLD=$(docker inspect -f '{{range .Mounts}}{{if eq .Destination "/data"}}{{.Type}} {{.Name}}{{end}}{{end}}' "$RID"); echo "$ROLD"       # volume <name>, else stop
ROLD=${ROLD#volume }; RNEW=storeplix_redisdata_$(date -u +%Y%m%d%H%M%S)
printf 'ROLD=%s\nRNEW=%s\n' "$ROLD" "$RNEW" | sudo tee -a /opt/storeplix/restore-<time>.env
docker compose -f compose.prod.yml stop redis && docker ps --filter volume="$ROLD"       # empty
docker volume create "$RNEW" && sudo sed -i "s/^REDISDATA_VOLUME=.*/REDISDATA_VOLUME=${RNEW}/" .env
docker compose -f compose.prod.yml up -d --no-deps redis
docker compose -f compose.prod.yml exec -T redis sh -c 'REDISCLI_AUTH="$REDIS_PASSWORD" redis-cli info keyspace; REDISCLI_AUTH="$REDIS_PASSWORD" redis-cli config get maxmemory-policy'
```
→ an empty keyspace and `noeviction` (§2.8). The way Redis gets its password depends on `compose.prod.yml`
(ASSUMPTION Q412). Managed Redis: use a new, empty instance instead. Delete `$ROLD` together with `$OLD` (step 12).
Application caches outside Redis (CDN) keep answers from after T: purge the platform zone in Cloudflare. Staff and
merchants must sign in again; Sanctum tokens issued after T are gone, and tokens **revoked after T are valid again**:
if a session or token was revoked for security reasons after T, revoke it again before opening.

### 4.6 Reconcile with the outside world (before workers and scheduler start)

The database went back to T; providers, merchants and shoppers did not. The scheduler re-sends and re-queries whatever
the old rows say is unfinished, so some of this happens **automatically within a minute** of starting it. Do it first.

**Make the lists** (read-only): start `$OLD` as in step 12 now, and compare `pg-old` with the restored database. Let
`<T>` be the target. If `$OLD` does not exist (§4.4), only the provider's own reports can be used.
```sql
-- in pg-old: what happened after T (ids, providers and references only; no customer data in tickets or chat)
SELECT tenant_id, id, order_id, provider, type, status, amount, currency, provider_payment_id, provider_trx_id
  FROM payments WHERE updated_at > '<T>' ORDER BY updated_at;
SELECT tenant_id, id, provider, status, amount, currency, provider_payment_id, provider_trx_id
  FROM billing_payments WHERE updated_at > '<T>';
SELECT tenant_id, id, order_id, provider, status, consignment_id, tracking_code, cod_amount, cod_collected_amount
  FROM shipments WHERE updated_at > '<T>';
SELECT tenant_id, provider_id, purpose, status, count(*) FROM sms_messages WHERE updated_at > '<T>' GROUP BY 1, 2, 3, 4;
SELECT campaign_id, status, count(*) FROM campaign_recipients WHERE updated_at > '<T>' GROUP BY 1, 2;
-- in the RESTORED database: what the scheduler would pick up
SELECT id, tenant_id, status FROM campaigns WHERE status IN ('scheduled', 'sending');
SELECT status, count(*) FROM webhook_deliveries GROUP BY 1;
```

| Area | Check against | Why it must come first | Rule |
|---|---|---|---|
| **Online payments and refunds** (bKash, SSLCommerz, Nagad; `payments`) | each gateway's transaction report from T to now | a customer paid for an order that no longer exists, or a refund paid out after T looks unpaid and could be paid twice | **Never mark anything paid from `pg-old` or a list**: only the normal server-side verification may (CLAUDE.md rule 8). **OPEN, product owner:** re-create the order, or refund the charge; who pays; who tells the customer |
| **Platform billing, SMS and AI credit purchases** (`billing_payments`, credit ledgers) | the gateway reports of the platform accounts | a paid plan or pack is missing; spent credits are back | **OPEN, product owner:** grant again, refund, or correct the credits |
| **Couriers** (Pathao, Steadfast, RedX; `shipments`) | each courier's consignment list from T to now, by our invoice | parcels booked after T are on their way and unknown here: booking again sends a second parcel; cash on delivery would be lost from the books | Nobody books or cancels a parcel for an affected order before it is matched. **OPEN, product owner:** how an unmatched consignment gets back into the system (there is no tool for it) |
| **SMS and email** (`sms_messages`, campaigns, automations, broadcasts) | the SMS provider's delivery report; the mail provider's log | recipients in an earlier state are sent to **again** by `campaigns:dispatch-due` and `automations:resume-due` | Pause every listed campaign and automation before the scheduler starts. **OPEN, product owner:** resume, complete or cancel them. Messages that were only queued are lost (§7) |
| **Outbound webhooks, product feeds, server-side tracking** (`webhook_deliveries`, `tracking_events`) | the receiving systems | deliveries after T are sent again, or refer to objects that are gone | Receivers must handle repeats. **OPEN, product owner:** whether to tell the merchants |
| **Inbound provider webhooks** (`webhook_events`) | the provider's "resend" function | events received after T are forgotten, and some providers do not repeat them | The scheduled queries recover payments and courier states (§7) **only** for rows that exist at T. Ask providers to resend only after payments and couriers are matched |
| **Custom domains** (Cloudflare) | hostnames in Cloudflare against `store_domains` | `domains:reconcile-provider` removes hostnames we do not know: a domain connected after T would go offline | List them with `domains:reconcile-provider --dry-run` (needs the scheduler service, as in §6 step 6) before 03:30 Asia/Dhaka; ask those merchants to connect again, or (**OPEN**) keep them by hand |
| **Media and documents** | — | rows point to files deleted after T; newer files have no row | `media_references_resolve` (step 6); restore versions as in §8. Do not clean up "orphans" until the review |

**Sign-off before step 9:** support (message for merchants), the incident lead, and **the product owner for every row
marked OPEN**. Write each decision into the incident. Without an agreed answer for payments and couriers, the workers and
the scheduler stay off. These policies do not exist yet: this is a go-live blocker ([README.md §7](README.md#7-go-live-blockers)).

## 5. Monthly restore drill

Proves the backups restore, and measures the RTO. **About 1 hour of attention, ~30–60 min wall clock.** Owner: the
platform engineer on call this week (Q411); QA observes the first production drill. Never on the DB VM.

**You need:** a drill VM (on demand: same region and private network as the app VMs, 2 vCPU / 4 GB / disk ≥ 2× the
database size, Docker, `git`, `jq`, `curl`), the **read-only** repository key (§2.1 step 4), the cipher passphrase, the
report token, and the production release image name.

1. **Prepare the drill VM** (10 min):
   A fresh VM has none of this: `/etc/storeplix` does not exist, and it needs **read** access to the private repository
   (a read-only deploy key, created for this VM and deleted with it) and to the registry (a token with `read:packages`
   only; `<registry user>` is the account that owns it). Both come from the secret manager: `storeplix/<env>/registry/pull`
   and the repository's deploy keys (who manages them: **OPEN, Q412**).
   ```bash
   git clone git@github.com:<org>/store-plix.git && cd store-plix && git checkout <release tag>
   docker build -f infrastructure/docker/postgres-backup/Dockerfile -t storeplix-postgres-backup:dev infrastructure
   read -rs -p 'registry token: ' REG; echo; printf '%s' "$REG" | sudo docker login ghcr.io -u <registry user> --password-stdin; unset REG
   sudo docker pull ghcr.io/<org>/storeplix-api:<release tag>      # no image is published yet: go-live blocker
   sudo install -d -m 0700 /etc/storeplix
   sudo install -m 0600 /dev/null /etc/storeplix/drill.env && sudoedit /etc/storeplix/drill.env
   ```
   The release must be the one whose schema the target time has (§4.1 step 1): with a newer image, `migrations_current`
   fails, correctly.
   `drill.env` = the §2.3 file with the **read-only** key, plus
   `DRILL_API_IMAGE=ghcr.io/<org>/storeplix-api:<release tag>`. Leave `DRILL_DOCKER_NETWORK` unset: it is only for a
   repository that runs in Docker (the lab), and the script never guesses a network. `BACKUP_REPORT_URL` must be reachable from the drill VM
   (allow its private IP to `:8001`).
2. **Run** (target defaults to 30 minutes ago):
   ```bash
   sudo DRILL_ENV_FILE=/etc/storeplix/drill.env infrastructure/backup/restore-drill.sh --docker --run-by "<Your Name>"
   ```
   Expected output (times vary):
   ```
   … drill drill-20261129T091500Z: target 2026-11-29T08:45:00Z (2026-11-29 08:45:00+00), run by …, timeline default (latest), mode docker
   … stage restore: ok in 812 s (backup set 20261124-200002F_20261128-200003D)
   … stage wal_replay: ok in 141 s
   … check api_boots: passed (GET /api/v1/health/ready returned 200 ready (database ok))
   … stage verify: 10/10 checks passed, in 74 s
   … drill passed: restore 812 s, WAL replay 141 s, verify 74 s, total 1102 s
   … report to /drills: HTTP 201
   DRILL-0007 passed (total 1102 s)
   ```
   **How the copy is protected:** it holds every merchant's data. The server that replays WAL has the repository key, and
   listens on no network address. It is then stopped, and the server used for the checks has no repository settings, runs
   on a network created for this drill only, and wants a random password (new every time) for every network login.
   The last line, and the exit code, are the result **the API stored**: a drill passes only when every mandatory check was
   sent and passed, and when it stayed inside the RTO.
   `media_references_resolve` is omitted (9 checks) unless `DRILL_API_ENV_FILE` gives the API read-only media storage
   credentials.
3. **Decision points** (the drill always reports, even when it fails):

   | Output | Meaning | Do |
   |---|---|---|
   | `ERROR: [075]: unable to find backup set with stop time less than …` | no backup had finished before the target | use a later `--target` |
   | `ERROR: [058]: target timeline … forked from backup timeline …` | the repository holds another timeline | §4.2, then re-run with `--target-timeline` |
   | `ERROR: [055]: unable to open missing file '…/00000001.history'` | `--target-timeline=1` without a time target | §4.2: `--set=<timeline-1 backup> --target-timeline=current` |
   | `stage restore: FAILED` + another `ERROR: [0xx]` | repository, key, passphrase or network | fix the credential/firewall; re-run. A wrong passphrase on a real restore is fatal: escalate now |
   | `stage wal_replay: FAILED`, `recovery ended before … target` | WAL gap before the target | ALERTS.md [`wal_archive_stale`](ALERTS.md#wal_archive_stale); re-run with an earlier `--target` to measure the rest |
   | `check api_boots: FAILED` | the release does not boot on the restored data, or needs config | read `docker logs` with `--keep`; config-only → put non-secret settings in `DRILL_API_ENV_FILE` and re-run |
   | a verify check failed | the restored copy is not usable as-is | open the drill drawer in super admin, file an incident (sev2 if `rls_enabled`, `roles_present` or `tenant_reads_isolated`) |
   | `checks missing: …` | the verify command gave no complete answer | the drill failed. Read the notes: wrong image, or the command could not run |
   | `the API stored this drill as failed` | `within_rto` or another check failed on the API's side | open the drill drawer; over the RTO → sev2, tell the platform lead |
   | `NOT reported (exit 75)` | the API did not accept the report (unreachable, wrong token, or another service answered) | it is in the spool (`/var/spool/storeplix-backup` on the drill VM). Fix the URL or token **before destroying the VM**, then re-run the drill |
   | `NOT reported (exit 1)` | the API refused it (422) | the payload is in the spool's `rejected/`: open a bug |

4. **Check** super admin → Backups → *Restore drills*: the new DRILL-n row, durations, 10–11 checks green, `within_rto`.
5. **Record** the timings in §12 (and a one-line summary in the on-call channel). Destroy the drill VM.

Options: `--target 2026-11-20T03:00:00Z` (any UTC time in the window), `--set <label>` (force a backup set), `--target-timeline current|latest|<N>|0x<N>` (§4.2; recorded in the notes), `--keep` (leave scratch
running on `127.0.0.1:5434` for inspection; it prints the container, **network** and volume names, the path of the 0600
file with the login, and the exact removal command: run it when you are done), `--compare` (from an app VM only: row
counts vs production at T; `DB_HOST` must be an address, not a compose service name), `--notes "…"`. Exit codes: 0 passed
(and reported), 1 failed, 2 wrong arguments, 75 passed but not reported. **Do not update the checkout (`git pull`) while a
drill runs**: bash reads the script as it goes.

## 6. One merchant's rows (two people)

A merchant lost rows (deleted products, a bad bulk import) and **no one else is affected**. Never restore the whole
database for one merchant (P9B-20). It needs an incident `INC-n`, the tenant id (ULID) and **two different people**, both
active staff with `manage_incidents`: the **operator** types; the **reviewer** reads every statement, and must approve
the row counts and the SQL **before COMMIT**. Both names go into the audit row (step 6). The files are a merchant's
customer data: they stay in directories with mode `0700`, on these two VMs only, and are deleted in step 7.

1. **Restore a copy at T** on the drill VM (§5 step 1), keeping scratch:
   ```bash
   sudo DRILL_ENV_FILE=/etc/storeplix/drill.env infrastructure/backup/restore-drill.sh --docker --keep \
     --target 2026-11-28T10:00:00Z --run-by "<name>" --notes "INC-<n> tenant row recovery"
   ```
   Note what it prints: the scratch container (`storeplix-drill-…-pg`), the **network** (`storeplix-drill-…-net`), the
   volume, and the path of `restore.env` (connection and one-time password, mode 0600).
2. **Export that tenant's rows** (one CSV per table in foreign-key order + `manifest.json`), as root on the drill VM. The
   password comes from the env file, never from the command line:
   ```bash
   sudo -s
   umask 077
   DRILL_API_IMAGE=$(sed -n 's/^DRILL_API_IMAGE=//p' /etc/storeplix/drill.env)
   install -d -m 0700 /srv/recovery /srv/recovery/INC-<n>
   docker run --rm --user root --network <drill net> --env-file <path of restore.env> -v /srv/recovery/INC-<n>:/out \
     "$DRILL_API_IMAGE" php artisan backups:export-tenant-rows <tenant ulid> --connection=pgsql_restore \
       --target=2026-11-28T10:00:00Z --tables=products --tables=product_variants --out=/out
   chmod -R go-rwx /srv/recovery/INC-<n>; jq '{tenant_id, target, order, counts}' /srv/recovery/INC-<n>/manifest.json
   ```
   Name every table that lost rows, **and** its children (a deleted product took its variants, images and stock along).
   The command refuses an output directory that
   others can open, and never overwrites a file: use a new, empty directory for a second attempt. Without `--tables` every
   tenant table is exported. NULL is written as `\N`.
3. **Copy to the DB VM.** Create the destination **first**, so that nothing is ever readable there by other users:
   ```bash
   ssh root@db-1 'install -d -m 0700 /srv/recovery /srv/recovery/INC-<n>'
   scp -p /srv/recovery/INC-<n>/* root@db-1:/srv/recovery/INC-<n>/
   ssh root@db-1 'chmod 0600 /srv/recovery/INC-<n>/*; ls -ld /srv/recovery /srv/recovery/INC-<n>'     # drwx------ root
   ```
   (Access to `root@db-1`, or your own equivalent with `sudo`: ASSUMPTION Q412.)
4. **Load into a recovery schema** on db-1, as root, with `bash` and `jq`. `psql` runs inside the DB container as
   `storeplix_owner`, and the files are piped in, so nothing is mounted or copied into the container. Any problem stops
   the block; it changes nothing outside the new schema. `HEADER MATCH` refuses a file whose columns differ; every table
   must have exactly the manifest's number of rows, and none of another merchant:
   ```bash
   sudo -s; cd /opt/storeplix; umask 077
   export DIR=/srv/recovery/INC-<n> TENANT=<tenant ulid, lower case> S=recovery_inc_<n>
   own() { docker compose -f /opt/storeplix/compose.prod.yml exec -T -u postgres postgres psql -X -q -At -v ON_ERROR_STOP=1 -U storeplix_owner -d storeplix "$@"; }
   export -f own
   cat >"$DIR/load.sh" <<'LOAD'
   test "$(jq -r .tenant_id "$DIR/manifest.json")" = "$TENANT"            # the export is this merchant's
   own -c "CREATE SCHEMA $S"
   for f in "$DIR"/[0-9]*_*.csv; do
     t=$(basename "$f" .csv); t=${t#*_}
     cols=$(head -n 1 "$f" | tr -d '"\r')
     own -c "CREATE TABLE $S.$t (LIKE public.$t INCLUDING DEFAULTS)"
     own -c "\\copy $S.$t ($cols) FROM STDIN WITH (FORMAT csv, HEADER MATCH, NULL '\\N')" <"$f"
     loaded=$(own -c "SELECT count(*) FROM $S.$t")
     other=$(own -c "SELECT count(*) FROM $S.$t WHERE tenant_id::text IS DISTINCT FROM '$TENANT'")
     want=$(jq -r --arg t "$t" '.counts[$t]' "$DIR/manifest.json")
     echo "$t: loaded $loaded, manifest $want, other tenants $other"
     test "$loaded" = "$want" && test "$other" = 0
   done
   echo "all tables match the manifest"
   LOAD
   bash -euo pipefail "$DIR/load.sh" </dev/null      # from a file: `exec -T` would swallow a script read from stdin
   ```
   (`own` must connect without a password on the container's local socket, the image's default. Error in the header →
   the schema changed since T: `DROP SCHEMA recovery_inc_<n> CASCADE`, stop, and agree with the reviewer on a mapping
   per column. No `jq` on the host → install it.) To start over: `own -c "DROP SCHEMA $S CASCADE"`.
5. **Reconcile: one transaction for all tables, approved counts, all or nothing.** First write the SQL; this only reads:
   ```bash
   cat >"$DIR/prepare.sh" <<'PREPARE'
   : >"$DIR/reconcile.sql"
   for t in $(jq -r '.order[]' "$DIR/manifest.json"); do
     cols=$(own -c "SELECT string_agg(quote_ident(a.attname), ', ' ORDER BY a.attnum) FROM pg_attribute a
       WHERE a.attrelid = '$S.$t'::regclass AND a.attnum > 0 AND NOT a.attisdropped AND EXISTS (SELECT 1 FROM pg_attribute p
         WHERE p.attrelid = 'public.$t'::regclass AND p.attname = a.attname AND p.attgenerated = '')")
     key=$(own -c "SELECT string_agg(quote_ident(a.attname), ', ' ORDER BY k.n) FROM pg_constraint c,
       unnest(c.conkey) WITH ORDINALITY AS k(attnum, n), pg_attribute a
       WHERE c.conrelid = 'public.$t'::regclass AND c.contype = 'p' AND a.attrelid = c.conrelid AND a.attnum = k.attnum")
     test -n "$key"                                                       # every tenant table has a primary key
     match=$(own -c "SELECT string_agg(format('p.%1\$s = r.%1\$s', trim(x)), ' AND ') FROM unnest(string_to_array('$key', ',')) x")
     read -r missing foreign <<<"$(own -F ' ' -c "SELECT count(*) FILTER (WHERE p IS NULL), count(*) FILTER (WHERE p.tenant_id IS DISTINCT FROM r.tenant_id AND p IS NOT NULL)
       FROM $S.$t r LEFT JOIN public.$t p ON $match")"
     echo "$t: $(jq -r --arg t "$t" '.counts[$t]' "$DIR/manifest.json") in the copy, $missing to insert, $foreign ids owned by another merchant"
     test "$foreign" = 0
     cat >>"$DIR/reconcile.sql" <<SQL
   DO \$\$ DECLARE n bigint; BEGIN
     INSERT INTO public.$t ($cols)
       SELECT $cols FROM $S.$t WHERE tenant_id = '$TENANT' ON CONFLICT ($key) DO NOTHING;
     GET DIAGNOSTICS n = ROW_COUNT;
     IF n <> $missing THEN RAISE EXCEPTION '$t: inserted %, approved $missing', n; END IF;
   END \$\$;
   SQL
   done
   sha256sum "$DIR/reconcile.sql"
   PREPARE
   bash -euo pipefail "$DIR/prepare.sh" </dev/null      # from a file: `exec -T` would swallow a script read from stdin
   ```
   What the SQL does: parents before children; only this merchant's rows; a row whose **primary key** still exists is
   left untouched; any **other** conflict (a slug, SKU or number that something newer now uses), any foreign-key error,
   and any count that differs from the approved one is an **error, and nothing of any table is kept**. A bare
   `ON CONFLICT DO NOTHING` would hide such a clash and silently lose the row. Never use it, and never disable triggers.

   **The reviewer now approves**, in the incident: the "to insert" number of every table against what the merchant
   reported lost, `less "$DIR/reconcile.sql"`, and its checksum. Then a **dry run** (it executes everything, then rolls
   back). The reviewer checks the checksum again and says "commit", and only then the real run:
   ```bash
   run() { { echo 'BEGIN;'; cat "$DIR/reconcile.sql"; echo "$1;"; } | own -f -; }
   sha256sum "$DIR/reconcile.sql"     # the approved checksum?
   run ROLLBACK && echo "dry run ok"  # any ERROR: stop, nothing was kept
   run COMMIT && echo "COMMITTED"     # only after the reviewer's approval
   ```
   **Decision points:** `duplicate key value violates unique constraint …` → decide with the merchant (via support)
   which row keeps the slug or SKU, change that through the app, and prepare again. `inserted %, approved %` → something
   changed since the approval: prepare again, with a new approval. Rows that exist in both but differ are **not**
   overwritten; the merchant decides, through the app. Afterwards check in the merchant's dashboard. Derived data (stock
   totals, counters, search) is not recomputed by this: **OPEN** per table; ask the platform lead for anything beyond
   catalogue rows, and never restore `orders`, `payments` or ledgers this way without them.
6. **Record it** (audit row `backup.tenant_rows_restored` + an incident note). The command needs the platform
   (`pgsql_admin`) credentials, which only the **`scheduler`** service has (RUNBOOK §2.4); with `api` it fails. `run` starts
   a one-off container with this command, not a second scheduler. On **app-1**:
   ```bash
   docker compose -f compose.prod.yml run --rm --no-deps scheduler php artisan backups:record-tenant-recovery <tenant ulid> \
     --incident=INC-<n> --operator=<operator's staff email> --reviewer=<reviewer's staff email> \
     --tables=products,product_variants --rows=12,30 \
     --target=2026-11-28T10:00:00Z --reason="Bulk delete by mistake, merchant request"
   ```
   `--rows` = the committed numbers, in the order of `--tables`; name each table once. Operator and reviewer must be **different** people, both
   active staff with `manage_incidents`; the command refuses anything else.
7. **Clean up**, operator and reviewer together: `own -c "DROP SCHEMA recovery_inc_<n> CASCADE"`; delete
   `/srv/recovery/INC-<n>` on **both** VMs (by its full name); run the removal command that the drill printed (container,
   volume, network and `restore.env`); destroy the drill VM and its deploy key.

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

This section is for losing Redis while the database is **current**. After a restore of the database to an earlier time,
Redis must be emptied on purpose and the providers reconciled first: §4.5 and §4.6.

On the VM that runs Redis (db-1): 1) stop the workers and the scheduler on the app VMs; 2) start a new Redis with the
production settings (§2.8) on the same address (`docker compose -f compose.prod.yml up -d --no-deps redis`) and check
`config get appendonly` and `maxmemory-policy`; 3) start the workers, then the scheduler on app-1 (they reconnect,
`onOneServer` locks are empty); 4) watch Integration health → queues drain and
[`scheduler_heartbeat`](ALERTS.md#scheduler_heartbeat) clears; 5) note the outage window in the incident for support.

## 8. Object storage: restore a deleted or overwritten file

Media deletes in the app are soft for 30 days through bucket versioning (P9B-19). In the provider console (or CLI) of
the media bucket: show versions for the object key (`media/<tenant>/…`, from the `media` row's `path`), and **restore**
the previous version (copy it over the current one, or delete the delete-marker). For many files use the provider CLI,
e.g. with an S3 CLI: `aws s3api list-object-versions --bucket <media bucket> --prefix <prefix>` then
`aws s3api copy-object --copy-source "<bucket>/<key>?versionId=<id>" --bucket <bucket> --key <key>`. If the media
bucket itself is lost and replication was on (`BACKUP_MEDIA_REPLICATED=true`), point `MEDIA_*` / the CDN origin at the
replica in the backup account and rolling-restart.

## 9. Local lab (`backups` profile)

The same image, scripts and pgBackRest commands as production, on your machine, **beside** your development stack and
never inside it. Rules:

- **Its own compose project: `-p storeplix-lab`** (its own containers, volumes and network). Your development data is in
  the project `storeplix`: volumes `storeplix_pgdata` and `storeplix_redisdata`, network `storeplix_default`.
- **Always name the services.** Never a plain `up -d` (it would start or recreate the whole stack), never `down`,
  `--remove-orphans`, `prune`, or a command from a production runbook.
- **Scratch storage and scratch databases for every `php` command.** `apps/api/.env` points at your development
  database, and the demo seed writes media files: without these settings they end up in `apps/api/storage`. Never
  `migrate:fresh`.

It needs Docker, `jq`, `curl`, and PHP with `apps/api/vendor` installed. **1. Settings**, in a new terminal (run all of
section 9 in this one `bash` shell, from the repository root):
```bash
# No repo-root .env: the dev stack reads it too, so creating one can change the dev services (P9B-QA-R20).
# The compose file already defaults every PGBACKREST_* / BACKUP_* value for the lab; set overrides with export only.
export COMPOSE_PROJECT_NAME=storeplix-lab LAB="$(mktemp -d)" POSTGRES_PITR_PORT=5433 BACKUP_S3_PORT=9000
mkdir -p "$LAB"/storage/{app/public,logs} "$LAB"/storage/framework/{cache/data,sessions,views}
export LARAVEL_STORAGE_PATH="$LAB/storage" MEDIA_DISK=public FILESYSTEM_DISK=local
export BACKUP_REPORT_TOKEN=lab-report-token-0123456789abcdef0123 BACKUP_REPORTER_NAME=lab-db
export BACKUP_REPORT_URL=http://host.docker.internal:8099/api/v1/internal/backups
lab() { docker compose -p storeplix-lab --profile backups "$@"; }
lx() { lab exec -T -u postgres postgres-pitr "$@"; }
docker volume ls -q | grep '^storeplix-lab_'                 # nothing: no earlier lab (else see "Remove the lab")
```
**2. Start it** (the first build compiles pgBackRest, a few minutes) **and add the schema and demo data.** The `DB_*`
values point at the lab's Postgres on port 5433 and nowhere else:
```bash
lab up -d --build backup-s3 backup-s3-init postgres-pitr
until [ "$(lab exec -T postgres-pitr psql -XAt -U storeplix -d storeplix -c 'show archive_mode' 2>/dev/null)" = on ]; do sleep 2; done
lab exec -T postgres-pitr cat /proc/1/comm                   # tini
(cd apps/api && export DB_CONNECTION=pgsql DB_URL= DB_OWNER_URL= DB_ADMIN_URL= DB_HOST=127.0.0.1 DB_PORT=5433 \
  DB_DATABASE=storeplix DB_USERNAME=storeplix_app DB_PASSWORD=storeplix_app DB_OWNER_USERNAME=storeplix_owner \
  DB_OWNER_PASSWORD=storeplix_owner DB_ADMIN_USERNAME=storeplix_admin DB_ADMIN_PASSWORD=storeplix_admin TENANCY_RLS=true \
  CACHE_STORE=array QUEUE_CONNECTION=sync SESSION_DRIVER=array STOREFRONT_REVALIDATE_URL= &&
  php -d memory_limit=1G artisan migrate --seed --force --database=pgsql_owner)
```
**3. Start a report receiver**: the API on a scratch sqlite file, on your machine only. `php -S` must run **in
`public/`**; from any other directory every request is a PHP error page with status 200:
```bash
(cd apps/api/public && export DB_CONNECTION=sqlite DB_URL= DB_DATABASE="$LAB/reports.sqlite" CACHE_STORE=array \
  QUEUE_CONNECTION=sync SESSION_DRIVER=array && : >"$DB_DATABASE" && php ../artisan migrate --force >/dev/null &&
  exec php -d variables_order=EGPCS -S 127.0.0.1:8099 \
    ../vendor/laravel/framework/src/Illuminate/Foundation/resources/server.php) >"$LAB/receiver.log" 2>&1 &
RECEIVER=$!
until [ "$(curl -s http://127.0.0.1:8099/api/v1/health | jq -r .data.status 2>/dev/null)" = ok ]; do sleep 1; done
```
(Docker Desktop and OrbStack reach `127.0.0.1` of your machine as `host.docker.internal`. On Linux use
`-S 0.0.0.0:8099` behind your firewall, as CI does.) **4. Backups:**
```bash
lx pgbackrest --stanza=storeplix stanza-create
lx run-backup.sh full                     # "report to /runs: HTTP 201"
lx run-backup.sh differential
lx report-status.sh                       # "report to /status: HTTP 202"
lx pgbackrest --stanza=storeplix info
```
With the receiver stopped, the scripts log `API unreachable`, spool the report and exit 75; the backup still succeeds. Any
answer that is not the API's own (even a 200) is spooled too. With the repository stopped (`lab stop backup-s3`),
Postgres keeps running, `report-status.sh` sends nothing and exits 69, and archiving catches up after
`lab start backup-s3`. (Screens without a lab: `backups:fake`, RUNBOOK §14.4.)

**5. Drill** (the QA dry run uses exactly this; budget 15 minutes). The target must be after the end of a full backup,
and a later commit must be in the archive. The demo seed already writes the rows that `row_counts_sane` needs, audit
rows included:
```bash
sleep 2; T=$(date -u +%Y-%m-%dT%H:%M:%SZ); sleep 2              # macOS and Linux
lab exec -T postgres-pitr psql -XAt -U storeplix -d storeplix \
  -c "create table if not exists lab_tick (at timestamptz)" -c "insert into lab_tick values (now())" -c "select pg_switch_wal()"
sleep 15
(eval "$(lab config --format json | jq -r '.services["postgres-pitr"].environment | to_entries[]
    | select(.key | startswith("PGBACKREST_") and . != "PGBACKREST_PG1_USER") | "export \(.key)=\(.value | @sh)"')"
 export DRILL_DOCKER_NETWORK=storeplix-lab_default DRILL_API_PATH="$PWD/apps/api" DRILL_KEEP_DIR="$LAB/keep"
 export BACKUP_SPOOL_DIR="$LAB/spool" BACKUP_REPORTER_NAME=lab-drill BACKUP_REPORT_URL=http://127.0.0.1:8099/api/v1/internal/backups
 infrastructure/backup/restore-drill.sh --docker --run-by "<your name>" --target "$T")
jq '{result, durations, checks: [.checks[] | {key, passed}]}' "$LAB/spool/last/last-drill.json"
```
Expected: `DRILL-0001 passed (total … s)`, and 11 checks. `DRILL_DOCKER_NETWORK` is required in a lab: without it the drill
uses only its own network, which cannot reach a repository in Docker. To use an API image instead of the checkout, build
one (`docker build --target app -t storeplix-api:lab apps/api`), set `DRILL_API_IMAGE=storeplix-api:lab` and leave
`DRILL_API_PATH` unset (10 checks: an image has no media files).

**Remove the lab**: exact names, nothing else. Read the two lists before you type the second half:
```bash
kill "$RECEIVER"
docker ps -a --filter label=com.docker.compose.project=storeplix-lab --format '{{.Names}}'     # only storeplix-lab-…
docker volume ls -q --filter label=com.docker.compose.project=storeplix-lab                    # only storeplix-lab_…
lab rm -sf postgres-pitr backup-s3 backup-s3-init backup-reporter
docker volume rm storeplix-lab_pgdata_pitr storeplix-lab_backup_s3_data && docker network rm storeplix-lab_default
rm -r "${LAB:?}"
```
**Never** `docker compose down -v`: in the wrong project it deletes your development database.

## 10. Rotating credentials and the passphrase

| Secret | How | Downtime |
|---|---|---|
| `BACKUP_REPORT_TOKEN` | new `openssl rand -hex 32` → secret manager `storeplix/<env>/backup/report-token` → API env (rolling restart) **and** `/etc/storeplix/backup.env` (+ drill.env). Between the two, reports get 401 and are spooled; the next run flushes them | none |
| Repository key (rw / ro) | create a new key in the backup account → update `backup.env` → `docker compose -f compose.prod.yml stop -t 600 postgres && docker compose -f compose.prod.yml up -d --no-deps postgres` (archiving needs the env; a restart of Postgres — quiet window) → `x pgbackrest --stanza=storeplix check` → delete the old key | Postgres restart |
| Cipher passphrase | **cannot be changed for existing backups.** To rotate: create a new bucket (or `repo1-path`), new passphrase, `stanza-create` + full backup there, keep the old repository and passphrase until its 14 days have expired, then delete both. Escrow the new passphrase (Q413) before the first backup | none |
| Suspected leak of the passphrase **and** a key | rotate the key now; start a new repository with a new passphrase; treat the old repository as readable by an attacker | — |

## 11. Managed Postgres variant (`BACKUPS_MODE=managed`)

Only if Q410 moves production to managed Postgres. The provider takes the backups and offers PITR; no timers, no runs
or status snapshots are reported (`backup_stale` and `wal_archive_stale` show **No data**). The drill still runs and
reports:
1. In the provider console/CLI, create a **PITR clone** at T; time it (minutes = `--clone-seconds`).
2. From a host that reaches the clone:
   ```bash
   # /etc/storeplix/drill-managed.env (0600, created as in §5): DRILL_DB_HOST, DRILL_DB_PORT=5432, DRILL_DB_USERNAME and
   # DRILL_DB_PASSWORD (admin user of the clone), DRILL_APP_USERNAME=storeplix_app, DRILL_APP_PASSWORD, DRILL_API_IMAGE,
   # BACKUP_REPORT_URL, BACKUP_REPORT_TOKEN. Never type a password into the command: it stays in the shell history.
   sudo DRILL_ENV_FILE=/etc/storeplix/drill-managed.env infrastructure/backup/restore-drill.sh --managed --target <T> --clone-seconds <n> --clone-label <clone id> --run-by "<name>"
   ```
3. Delete the clone. A full restore of production = the provider's PITR into a new instance + switch `DB_HOST`, then
   §4.1 steps 6–8 and 10–12 (the provider does archiving and backups, so step 9 does not apply).

## 12. Timings from the last drill

Update after every drill (also visible in super admin → Backups → Restore drills).

| Date | DRILL | Where | DB size | Restore | WAL replay | Verify | Total | Within RTO | Run by |
|---|---|---|---|---|---|---|---|---|---|
| _first production drill pending (Q411)_ | | | | | | | | | |
| CI (`backup-restore` job, every PR touching backups) | — | GitHub runner, demo seed | ~50 MB | seconds | seconds | < 1 min | < 15 min (asserted) | yes | CI |
