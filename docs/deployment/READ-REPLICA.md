# Read replica (Phase 9c)

A streaming standby that takes the **allowlisted** heavy reads (admin and merchant audit-log lists, analytics and report
reads; PHASE-9C-CONTRACT §2.2) off the primary. It is **optional capacity, never an availability dependency** (P9C-2):
with `DB_REPLICA_HOST` empty, unreachable, not in recovery or lagging more than `DB_REPLICA_MAX_LAG_SECONDS` (10 s),
every read goes to the primary. There is **no automatic failover** and no promotion procedure for production here
(out of scope, Q427): if the primary is lost, follow [BACKUP-RESTORE.md §4](BACKUP-RESTORE.md#4-full-pitr-restore-of-production),
not the replica.

**ASSUMPTION (Q412, Q418, open).** Production topology: the standby is a second DB VM (`db-2`) on the private network,
same Postgres major version and image as `db-1`, reached by the app VMs on 5432. `compose.prod.yml` does not exist yet
([README §7](README.md#7-go-live-blockers)), so the production commands below are written for a plain Docker host and
must be re-checked when it exists. Everything was proven only in the local `replica` profile and in CI
(`replica-standby` job).

Files: `infrastructure/replica/` — `replication.sql` (role, slot, stats grant), `pg_hba.conf`,
`standby-entrypoint.sh` (first start = `pg_basebackup -R`), `standby-health.sh` (health check),
`tests/replica-check.sh` (live check used by CI).

## 1. How it works (read once)

| Piece | What | Why |
|---|---|---|
| `storeplix_replicator` | `LOGIN REPLICATION`, member of no role, no table privileges, connection limit 4 | pg_hba lets it open **replication** connections only, from the private network, SCRAM only. A base backup still copies the whole cluster: treat its password like a superuser's |
| Slot `storeplix_replica_1` | physical replication slot | the primary keeps the WAL the standby still needs, so a short outage of the standby needs no rebuild |
| `max_slot_wal_keep_size` (1 GB dev) | cap on the WAL a slot may keep | **a dead standby must not fill the primary's disk.** Past the cap the slot becomes `lost` and the standby must be rebuilt (§5) |
| `hot_standby_feedback=on`, `max_standby_streaming_delay=30s` | standby settings | long report reads are not cancelled by vacuum; some bloat on the primary while they run |
| `wal_receiver_timeout=10s` | standby setting | after 5 s of silence the standby asks the primary for a reply, so an idle primary is not "no contact" |
| `pg_read_all_stats` → `storeplix_admin` | granted by `replication.sql`; **required in production** | the API's lag probe (`pgsql_admin_replica`) must see `pg_stat_wal_receiver.status`. Without it `PgReplicaProbe` falls back to a receiver-pid check, and a restarting WAL receiver can then read as **lag 0 for up to 5 s** (stale reads served as current). Never granted to `storeplix_app` (the script fails if it is). Check after setup and after every restore: `SELECT pg_has_role('storeplix_admin', 'pg_read_all_stats', 'MEMBER');` → `t` |
| Health check | `standby-health.sh` | fails when not in recovery, no WAL receiver, not `streaming`, other slot, nothing heard for 20 s, replay paused, or replay > 60 s behind. `pg_isready` alone would call a standby that silently stopped streaming healthy |
| Passwords | replication password in a 0600 passfile written at each start | never on a command line, never in `postgresql.auto.conf` (`-R` records only the passfile path); CI greps every log for it |

App side (API, PHASE-9C §2.1): `DB_REPLICA_HOST`, `DB_REPLICA_PORT` (5432), `DB_REPLICA_MAX_LAG_SECONDS` (10). The
replica connections use the **same** `storeplix_app` / `storeplix_admin` credentials as the primary (the standby is a
copy of the primary, roles included). Metrics: `storeplix_db_replica_up`, `storeplix_db_replica_lag_seconds`,
`storeplix_db_replica_fallbacks_total{reason}` (only when a replica is configured).

## 2. Setup

### 2.1 Local lab (`replica` profile)

Never touches the dev `postgres` or `pgdata`: the profile has its own primary (`postgres-replica-primary`,
volume `pgdata_replica_primary`, 127.0.0.1:5434) and standby (`postgres-replica`, volume `pgdata_replica`,
127.0.0.1:5435). Streaming from the dev database would need a replication role, a slot, new pg_hba rules and a restart
of it, which the contract forbids.

```bash
# Its own project, services named: a plain `up -d` would also start the dev stack.
docker compose -p storeplix-replica --profile replica up -d --wait postgres-replica-primary postgres-replica
COMPOSE="docker compose -p storeplix-replica --profile replica" infrastructure/replica/tests/replica-check.sh
# expect: 20+ `ok` lines, then `replica check: PASS` (about 10 s)
```

Using it from the API (Pest or artisan in a container on the `storeplix-replica_replica` network, or from the host):
primary `127.0.0.1:5434`, replica `DB_REPLICA_HOST=127.0.0.1 DB_REPLICA_PORT=5435`, database `storeplix`, the dev role
passwords. Run migrations against the primary as `storeplix_owner`; the standby follows.

Remove it: `docker compose -p storeplix-replica --profile replica down -v` (deletes only this project's volumes).

### 2.2 Production (ASSUMPTION Q412: db-1 primary, db-2 standby)

Two people, a quiet hour, 30 min plus the base-backup time (about 1 min per 2 GB on a private 1 Gbit link: measure it).

1. **Primary settings** (db-1, Postgres config, then a **restart**, so plan it with the DB maintenance window):
   `wal_level=replica` (default), `max_wal_senders=5`, `max_replication_slots=5`,
   `max_slot_wal_keep_size=<10–20 % of the free WAL disk, e.g. 20GB>`, `wal_keep_size=0`, `wal_sender_timeout=30s`.
   Note: values set with `-c` on the command line override `ALTER SYSTEM`.
2. **pg_hba on db-1**, above any broader rule: `host replication storeplix_replicator <db-2 IP>/32 scram-sha-256`,
   plus `reject` rules for that role on every database (copy the first four lines of
   `infrastructure/replica/pg_hba.conf`, with the /32 address instead of `samenet`). Reload: `SELECT pg_reload_conf();`
   and check `SELECT * FROM pg_hba_file_rules WHERE error IS NOT NULL;` returns nothing.
3. **Role, slot and grant** on db-1 (the `pg_read_all_stats` grant to `storeplix_admin` is **required**, see §1), as the superuser, password from the secret manager
   (`storeplix/<env>/db/replicator`), never on the command line:
   ```bash
   read -rs STOREPLIX_REPLICATION_PASSWORD; export STOREPLIX_REPLICATION_PASSWORD STOREPLIX_REPLICATION_SLOT=storeplix_replica_1
   psql -X -v ON_ERROR_STOP=1 -U postgres -d storeplix -f replication.sql   # prints the role row and the slot row
   unset STOREPLIX_REPLICATION_PASSWORD
   ```
4. **Standby** (db-2): same image as db-1, an **empty** data volume, `infrastructure/replica/` mounted at
   `/etc/storeplix/replica`, entrypoint `standby-entrypoint.sh`, env `REPLICA_PRIMARY_HOST=<db-1 private IP>`,
   `REPLICA_NAME=storeplix_replica_1`, `STOREPLIX_REPLICATION_SLOT`, `STOREPLIX_REPLICATION_PASSWORD` (secret file),
   `PGDATA=<volume>/pgdata`, and the same `-c` settings as the `postgres-replica` service in `docker-compose.yml`.
   Health check = `standby-health.sh`. The first start runs the base backup (log: `base backup complete`).
5. **Check** on db-1: `SELECT application_name, state, sync_state FROM pg_stat_replication;` → `storeplix_replica_1 |
   streaming | async`; `SELECT slot_name, active, wal_status FROM pg_replication_slots;` → `t | reserved`.
6. **Turn it on in the app** (app VMs `.env`, then restart web + workers): `DB_REPLICA_HOST=<db-2>`,
   `DB_REPLICA_PORT=5432`. In Grafana / `/internal/metrics`: `storeplix_db_replica_up 1`, lag near 0, fallbacks flat.
7. **Turning it off** at any time: empty `DB_REPLICA_HOST`, restart the app. Nothing else changes.

## 3. Daily check and lag

- `storeplix_db_replica_up` = 1 and `storeplix_db_replica_lag_seconds` < 10. When the API sees lag > 10 s or the
  replica down, it **moves the reads to the primary by itself** (`storeplix_db_replica_fallbacks_total{reason}` rises);
  no user-visible error. The replica is never paged on by itself (no new alert rule in 9c).
- On the standby: `docker exec <standby> /etc/storeplix/replica/standby-health.sh` prints `ok` or the reason.

Lag that does not go away:
1. On db-1: `SELECT application_name, state, write_lag, flush_lag, replay_lag FROM pg_stat_replication;`
   - no row → the standby is not connected: §4.
   - `write_lag` / `flush_lag` large → network or standby disk is slow.
   - only `replay_lag` large → replay is blocked: on the standby
     `SELECT pg_get_wal_replay_pause_state();` (`paused` → `SELECT pg_wal_replay_resume();`) and look for a very long
     report query: `SELECT pid, now() - xact_start, left(query, 80) FROM pg_stat_activity WHERE state <> 'idle' ORDER BY 2 DESC;`
     (`max_standby_streaming_delay=30s` cancels a query that blocks replay longer than that).
2. While you look, the app is already reading from the primary. If the primary's CPU suffers, set `DB_REPLICA_HOST`
   empty and restart nothing else; it was going to the primary anyway.

## 4. Standby down or not streaming

`standby-health.sh` says why. Common cases:

| Health says | Do |
|---|---|
| `no WAL receiver: not connected to the primary` | Primary reachable from db-2 (`pg_isready -h <db-1>`)? pg_hba rule for db-2 present? Replication password changed (§6)? Standby log: `docker logs --tail 50 <standby>` |
| `could not receive data from WAL stream: … requested WAL segment … has already been removed` (log) | The slot is `lost` (its WAL passed `max_slot_wal_keep_size`): rebuild, §5 |
| `replay is paused` | `SELECT pg_wal_replay_resume();` on the standby |
| `not in recovery: this copy is writable` | Someone promoted it. It is no longer a replica: set `DB_REPLICA_HOST` empty, then rebuild (§5). The entrypoint refuses to start a data directory without `standby.signal` |
| `nothing received from the primary for 20 s` | Network between the hosts; then as the first row |

A standby restart is safe at any time (`docker restart <standby>`): it reconnects through its slot and catches up
(proven in CI: restart, then replay of a new row).

## 5. Dead slot, lost slot and rebuilding the standby

**A slot whose standby is gone keeps WAL until `max_slot_wal_keep_size`.** Check on db-1:

```sql
SELECT slot_name, active, wal_status, pg_size_pretty(safe_wal_size) AS headroom,
       pg_size_pretty(pg_wal_lsn_diff(pg_current_wal_lsn(), restart_lsn)) AS kept
  FROM pg_replication_slots;
```
- `wal_status = reserved|extended`, `active = f`: the standby is away but can still catch up. If it will not come back
  soon (more than a few hours, or `headroom` is falling fast), drop the slot so the primary can recycle WAL:
  `SELECT pg_drop_replication_slot('storeplix_replica_1');` and rebuild later.
- `wal_status = unreserved|lost`: the standby can no longer catch up. Rebuild.

**Rebuild** (proven in the lab after forcing a `lost` slot; 2 min plus the base backup):
1. App: nothing to do (it already reads from the primary while the standby is unhealthy). Optional: `DB_REPLICA_HOST=`.
2. Stop and remove the standby container. Keep its old volume until the new copy is healthy, or delete it if disk is short.
3. On db-1, recreate the slot: `SELECT pg_drop_replication_slot('storeplix_replica_1');` (if it still exists), then run
   `replication.sql` again (§2.2 step 3; it is idempotent and re-applies the grant).
4. Start the standby on an **empty** volume. It runs `pg_basebackup -R` through the new slot. An interrupted copy is
   thrown away and taken again on the next start; it is never started half-copied.
5. §2.2 step 5 checks; then `DB_REPLICA_HOST` back if you emptied it.

Lab equivalent (`-p storeplix-replica`): `docker compose … rm -sf postgres-replica`; on the primary drop the slot and
`psql … -f /etc/storeplix/replica/replication.sql`; `docker volume rm storeplix-replica_pgdata_replica`;
`docker compose … up -d --wait postgres-replica`.

## 6. Rotating the replication password

1. db-1: re-run `replication.sql` with the new `STOREPLIX_REPLICATION_PASSWORD` (it re-applies the password).
2. db-2: update the secret, restart the standby (the passfile is rewritten at every start). Until then the standby
   keeps its existing connection; a reconnect would fail with the old password.

## 7. The replica after a PITR restore of the primary

A restore ([BACKUP-RESTORE.md §4](BACKUP-RESTORE.md#4-full-pitr-restore-of-production)) creates a **new timeline**
and a new database history. The old standby holds data from *after* the restore point: **it must never serve reads
again.**

1. **Before** the restore starts: set `DB_REPLICA_HOST=` empty on every app VM (the restore runbook already stops the
   app). Stop the standby container.
2. After the restored primary is accepted (BACKUP-RESTORE §4 checks done, archiving back on): the restored cluster
   has **no** replication slot (slots are not in base backups or WAL) and may have the role from the backup. Run
   `replication.sql` on it (§2.2 step 3), check `pg_hba` still has the db-2 rule.
3. Rebuild the standby from scratch (§5 steps 2–5) on an **empty** volume. Do not try to re-point the old standby at
   the new timeline.
4. Only then set `DB_REPLICA_HOST` again. Confirm `storeplix_db_replica_up 1` and that the allowlisted pages show the
   restored data (e.g. the newest audit-log row matches the primary).

## 8. What was proven, and what was not

Proven on real containers (local lab and the CI job `replica-standby`): streaming through the slot, replay, write and
DDL rejection on the standby, no SQL session for the replication role, no table privileges for it, no weak pg_hba
rule, `max_slot_wal_keep_size` set, no password in process arguments / `postgresql.auto.conf` / logs, recovery after a
standby restart, health check failing while the primary is down and recovering after, `storeplix_admin` seeing the
receiver status. In the lab only: idle primary for 45 s still `ok`; paused replay detected; a slot driven to `lost`
with a 64 MB cap, health failing, and the rebuild of §5; a promoted copy refused at start.

CI job `replica-api`, its steps run locally on 2026-12-02 (php in the API `dev` image on the profile's network; CI uses
127.0.0.1:5434/5435): both app roles present on primary and standby (`3/0`); `migrate --seed` as the owner, replayed
by the standby; `api-live-check.php healthy` **PASS** (probe: reachable, in recovery, streaming visible to
`storeplix_admin`, caught up, lag 0.0, verdict healthy; platform and tenant reads served by the standby; no tenant =
0 rows on the replica vs 1 store on the primary; a write through the replica connection rejected as read-only); Pest
`--group=scale` with `DB_REPLICA_HOST` on the standby: 28 tests, 27 passed, 1 skipped, 0 failures; standby stopped →
`api-live-check.php down` **PASS** (verdict unreachable, lag never 0, both reads fell back to the primary). Not yet run
on GitHub Actions.

**Not proven**: anything on production hosts (they do not exist yet), base-backup and catch-up times on a
production-sized database, network partitions between two hosts, and the API's fallback behaviour against this
standby (API Pest group `scale`; AC 1 of PHASE-9C §7.2).
